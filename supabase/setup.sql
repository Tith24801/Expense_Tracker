-- Expense Ledger: database setup for Supabase.
-- Run this once: Supabase dashboard -> SQL Editor -> New query -> paste everything -> Run.
-- It creates the tables, the sharing rules (only members of a household can see its data),
-- the private "receipts" photo bucket, and live updates.

create extension if not exists pgcrypto;

-- ---------- tables ----------
create table if not exists public.households (
  id uuid primary key default gen_random_uuid(),
  name text not null default 'Our home',
  invite_code text not null unique default upper(substr(encode(gen_random_bytes(5), 'hex'), 1, 8)),
  created_by uuid not null default auth.uid() references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.household_members (
  household_id uuid not null references public.households(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  display_name text not null default 'Me',
  role text not null default 'member',
  joined_at timestamptz not null default now(),
  primary key (household_id, user_id)
);

create table if not exists public.household_settings (
  household_id uuid primary key references public.households(id) on delete cascade,
  currency text not null default 'USD',
  start_day int not null default 25 check (start_day between 1 and 28),
  categories jsonb not null default '[]'::jsonb,
  budgets jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists public.expenses (
  id text primary key,
  household_id uuid not null references public.households(id) on delete cascade,
  created_by uuid not null default auth.uid() references auth.users(id),
  date date not null,
  amount numeric(12, 2) not null check (amount > 0),
  category text not null,
  description text not null default '',
  method text not null default '',
  receipt_path text,
  deleted boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists expenses_household_updated on public.expenses (household_id, updated_at);

-- updated_at is always set by the server, so both phones agree on what changed when.
create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at = clock_timestamp();
  return new;
end $$;

drop trigger if exists expenses_touch on public.expenses;
create trigger expenses_touch before insert or update on public.expenses
  for each row execute function public.touch_updated_at();
drop trigger if exists settings_touch on public.household_settings;
create trigger settings_touch before insert or update on public.household_settings
  for each row execute function public.touch_updated_at();

-- Let signed-in app users reach these tables through the Data API.
-- (Row level security below still decides which rows each person can see or change.)
grant usage on schema public to authenticated;
grant select, insert, update on public.households, public.household_members,
  public.household_settings, public.expenses to authenticated;
grant delete on public.household_members to authenticated;
revoke all on public.households, public.household_members,
  public.household_settings, public.expenses from anon;

-- ---------- who belongs where ----------
create or replace function public.is_member(hh uuid) returns boolean
language sql security definer stable set search_path = public as $$
  select exists (select 1 from household_members where household_id = hh and user_id = auth.uid());
$$;
revoke all on function public.is_member(uuid) from public, anon;
grant execute on function public.is_member(uuid) to authenticated;

-- ---------- row level security ----------
alter table public.households enable row level security;
alter table public.household_members enable row level security;
alter table public.household_settings enable row level security;
alter table public.expenses enable row level security;

drop policy if exists "members read household" on public.households;
create policy "members read household" on public.households for select to authenticated using (public.is_member(id));
drop policy if exists "members rename household" on public.households;
create policy "members rename household" on public.households for update to authenticated
  using (public.is_member(id)) with check (public.is_member(id));

drop policy if exists "members read members" on public.household_members;
create policy "members read members" on public.household_members for select to authenticated using (public.is_member(household_id));
drop policy if exists "change own name" on public.household_members;
create policy "change own name" on public.household_members for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "leave household" on public.household_members;
create policy "leave household" on public.household_members for delete to authenticated using (user_id = auth.uid());

drop policy if exists "members read settings" on public.household_settings;
create policy "members read settings" on public.household_settings for select to authenticated using (public.is_member(household_id));
drop policy if exists "members add settings" on public.household_settings;
create policy "members add settings" on public.household_settings for insert to authenticated with check (public.is_member(household_id));
drop policy if exists "members change settings" on public.household_settings;
create policy "members change settings" on public.household_settings for update to authenticated
  using (public.is_member(household_id)) with check (public.is_member(household_id));

drop policy if exists "members read expenses" on public.expenses;
create policy "members read expenses" on public.expenses for select to authenticated using (public.is_member(household_id));
drop policy if exists "members add expenses" on public.expenses;
create policy "members add expenses" on public.expenses for insert to authenticated with check (public.is_member(household_id));
drop policy if exists "members change expenses" on public.expenses;
create policy "members change expenses" on public.expenses for update to authenticated
  using (public.is_member(household_id)) with check (public.is_member(household_id));
-- No delete policy: the app marks expenses as deleted so the other phone hears about it.

-- ---------- create / join a household ----------
create or replace function public.create_household(p_name text, p_display_name text) returns uuid
language plpgsql security definer set search_path = public as $$
declare hh uuid;
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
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

revoke all on function public.create_household(text, text) from public, anon;
revoke all on function public.join_household(text, text) from public, anon;
grant execute on function public.create_household(text, text) to authenticated;
grant execute on function public.join_household(text, text) to authenticated;

-- ---------- receipt photos (private bucket) ----------
insert into storage.buckets (id, name, public) values ('receipts', 'receipts', false)
  on conflict (id) do nothing;

drop policy if exists "household reads receipts" on storage.objects;
create policy "household reads receipts" on storage.objects for select to authenticated
  using (bucket_id = 'receipts' and public.is_member(((storage.foldername(name))[1])::uuid));
drop policy if exists "household adds receipts" on storage.objects;
create policy "household adds receipts" on storage.objects for insert to authenticated
  with check (bucket_id = 'receipts' and public.is_member(((storage.foldername(name))[1])::uuid));
drop policy if exists "household replaces receipts" on storage.objects;
create policy "household replaces receipts" on storage.objects for update to authenticated
  using (bucket_id = 'receipts' and public.is_member(((storage.foldername(name))[1])::uuid));
drop policy if exists "household removes receipts" on storage.objects;
create policy "household removes receipts" on storage.objects for delete to authenticated
  using (bucket_id = 'receipts' and public.is_member(((storage.foldername(name))[1])::uuid));

-- ---------- live updates between phones ----------
do $$
begin
  begin alter publication supabase_realtime add table public.expenses; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.household_settings; exception when duplicate_object then null; end;
end $$;
