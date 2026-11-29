-- Expense Ledger: admin approval for new accounts + phone notifications.
-- Run after setup.sql. Anyone can sign up and verify their email; they then wait
-- until an admin approves them in the Ledger Admin app (/admin/).
-- Also deploy supabase/functions/notify (verify_jwt off: the function checks its own secret)
-- and replace PROJECT_REF below with your project's ref.

create extension if not exists pg_net;

create table if not exists public.app_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  added_at timestamptz not null default now()
);
alter table public.app_admins enable row level security;
grant select on public.app_admins to authenticated, service_role;
revoke all on public.app_admins from anon;
drop policy if exists "see own admin row" on public.app_admins;
create policy "see own admin row" on public.app_admins for select to authenticated using (user_id = auth.uid());

create or replace function public.is_admin() returns boolean
language sql security definer stable set search_path = public as $$
  select exists (select 1 from app_admins where user_id = auth.uid());
$$;
revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;


-- ---------- private config (never exposed through the API) ----------
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
create table if not exists private.push_config (
  id int primary key default 1 check (id = 1),
  hook_secret text not null default encode(gen_random_bytes(24), 'hex'),
  vapid_public text,
  vapid_private text,
  vapid_subject text not null default 'https://tith24801.github.io/Expense_Tracker/'
);
insert into private.push_config (id) values (1) on conflict do nothing;

create or replace function public.ledger_push_config() returns json
language sql security definer stable set search_path = '' as $$
  select json_build_object('hook_secret', hook_secret, 'vapid_public', vapid_public,
    'vapid_private', vapid_private, 'vapid_subject', vapid_subject) from private.push_config where id = 1;
$$;
revoke all on function public.ledger_push_config() from public, anon, authenticated;
grant execute on function public.ledger_push_config() to service_role;

create or replace function public.ledger_set_vapid(p_public text, p_private text) returns void
language sql security definer set search_path = '' as $$
  update private.push_config set vapid_public = p_public, vapid_private = p_private where id = 1 and vapid_public is null;
$$;
revoke all on function public.ledger_set_vapid(text, text) from public, anon, authenticated;
grant execute on function public.ledger_set_vapid(text, text) to service_role;

create or replace function public.vapid_public_key() returns text
language sql security definer stable set search_path = '' as $$
  select vapid_public from private.push_config where id = 1;
$$;
grant execute on function public.vapid_public_key() to anon, authenticated;

-- ---------- who is approved ----------
create table if not exists public.user_access (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  status text not null default 'unverified' check (status in ('unverified', 'pending', 'approved', 'rejected')),
  requested_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by uuid references auth.users(id) on delete set null
);
alter table public.user_access enable row level security;
grant select on public.user_access to authenticated, service_role;
revoke all on public.user_access from anon;
drop policy if exists "see own or admin sees all" on public.user_access;
create policy "see own or admin sees all" on public.user_access for select to authenticated
  using (user_id = auth.uid() or public.is_admin());

create or replace function public.is_approved() returns boolean
language sql security definer stable set search_path = public as $$
  select exists (select 1 from user_access where user_id = auth.uid() and status = 'approved');
$$;
revoke all on function public.is_approved() from public, anon;
grant execute on function public.is_approved() to authenticated;

-- ---------- phone notification subscriptions ----------
create table if not exists public.push_subscriptions (
  endpoint text primary key,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  app text not null check (app in ('main', 'admin')),
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now()
);
alter table public.push_subscriptions enable row level security;
grant select, insert, update, delete on public.push_subscriptions to authenticated;
grant select, delete on public.push_subscriptions to service_role;
revoke all on public.push_subscriptions from anon;
drop policy if exists "own subscriptions" on public.push_subscriptions;
create policy "own subscriptions" on public.push_subscriptions for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ---------- send a notification through the edge function ----------
create or replace function private.notify(p_type text, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare s text;
begin
  select hook_secret into s from private.push_config where id = 1;
  perform net.http_post(
    url := 'https://PROJECT_REF.supabase.co/functions/v1/notify',
    body := jsonb_build_object('type', p_type, 'user_id', p_user),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-ledger-hook', s),
    timeout_milliseconds := 10000);
exception when others then
  raise warning 'ledger notify failed: %', sqlerrm;  -- never block sign-up or approval
end $$;
revoke all on function private.notify(text, uuid) from public, anon, authenticated;

-- ---------- new accounts start as requests ----------
create or replace function public.on_auth_user_created() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.user_access (user_id, email, status)
    values (new.id, lower(coalesce(new.email, '')), case when new.email_confirmed_at is not null then 'pending' else 'unverified' end)
    on conflict (user_id) do nothing;
  if new.email_confirmed_at is not null then perform private.notify('new_request', new.id); end if;
  return new;
end $$;
revoke all on function public.on_auth_user_created() from public, anon, authenticated;

create or replace function public.on_auth_user_confirmed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.user_access set status = 'pending', requested_at = now()
    where user_id = new.id and status = 'unverified';
  if found then perform private.notify('new_request', new.id); end if;
  return new;
end $$;
revoke all on function public.on_auth_user_confirmed() from public, anon, authenticated;

drop trigger if exists ledger_user_created on auth.users;
create trigger ledger_user_created after insert on auth.users
  for each row execute function public.on_auth_user_created();
drop trigger if exists ledger_user_confirmed on auth.users;
create trigger ledger_user_confirmed after update of email_confirmed_at on auth.users
  for each row when (old.email_confirmed_at is null and new.email_confirmed_at is not null)
  execute function public.on_auth_user_confirmed();

-- ---------- admin decisions ----------
create or replace function public.admin_decide(p_user uuid, p_status text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Admins only'; end if;
  if p_status not in ('approved', 'rejected') then raise exception 'Unknown decision'; end if;
  if p_user = auth.uid() then raise exception 'You cannot change your own access'; end if;
  update user_access set status = p_status, decided_at = now(), decided_by = auth.uid()
    where user_id = p_user and status <> 'unverified';
  if not found then raise exception 'Request not found'; end if;
  if p_status = 'approved' then perform private.notify('approved', p_user); end if;
end $$;
revoke all on function public.admin_decide(uuid, text) from public, anon;
grant execute on function public.admin_decide(uuid, text) to authenticated;

create or replace function public.send_test_notification(p_app text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or p_app not in ('main', 'admin') then raise exception 'Not allowed'; end if;
  perform private.notify('test_' || p_app, auth.uid());
end $$;
revoke all on function public.send_test_notification(text) from public, anon;
grant execute on function public.send_test_notification(text) to authenticated;

-- ---------- only approved people can use shared data ----------
create or replace function public.is_member(hh uuid) returns boolean
language sql security definer stable set search_path = public as $$
  select exists (
    select 1 from household_members m
    join user_access a on a.user_id = m.user_id and a.status = 'approved'
    where m.household_id = hh and m.user_id = auth.uid());
$$;

create or replace function public.create_household(p_name text, p_display_name text) returns uuid
language plpgsql security definer set search_path = public as $$
declare hh uuid;
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  if not public.is_approved() then raise exception 'Your account is waiting for approval'; end if;
  insert into households (name, created_by) values (coalesce(nullif(trim(p_name), ''), 'Our home'), auth.uid()) returning id into hh;
  insert into household_members (household_id, user_id, display_name, role)
    values (hh, auth.uid(), coalesce(nullif(trim(p_display_name), ''), 'Me'), 'owner');
  insert into household_settings (household_id) values (hh);
  return hh;
end $$;

create or replace function public.join_household(p_code text, p_display_name text) returns uuid
language plpgsql security definer set search_path = public as $$
declare hh uuid; n int;
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  if not public.is_approved() then raise exception 'Your account is waiting for approval'; end if;
  select id into hh from households where invite_code = upper(trim(p_code));
  if hh is null then raise exception 'Invite code not found'; end if;
  select count(*) into n from household_members where household_id = hh;
  if n >= 6 and not exists (select 1 from household_members where household_id = hh and user_id = auth.uid()) then
    raise exception 'This household is full';
  end if;
  insert into household_members (household_id, user_id, display_name)
    values (hh, auth.uid(), coalesce(nullif(trim(p_display_name), ''), 'Me'))
    on conflict (household_id, user_id) do update set display_name = excluded.display_name;
  return hh;
end $$;

-- accounts that already exist when this runs are approved
insert into public.user_access (user_id, email, status, decided_at)
  select id, lower(email), 'approved', now() from auth.users
  on conflict (user_id) do update set status = 'approved';

do $$
begin
  begin alter publication supabase_realtime add table public.user_access; exception when duplicate_object then null; end;
end $$;

-- Make yourself admin (replace YOUR_EMAIL with your sign-in email, in lower case):
-- insert into public.app_admins (user_id) select id from auth.users where email = 'YOUR_EMAIL';
-- update public.user_access set status = 'approved' where email = 'YOUR_EMAIL';
