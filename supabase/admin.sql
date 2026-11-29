-- Expense Ledger: admin-managed sign-up list. Run after setup.sql.
-- Only emails on public.allowed_emails can create an account; admins manage the list
-- from the app's Settings -> App access. At the end, replace the two placeholders
-- with your own account's email (Authentication -> Users) to make yourself admin.

create table if not exists public.app_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  added_at timestamptz not null default now()
);

create table if not exists public.allowed_emails (
  email text primary key check (email = lower(trim(email)) and email like '%@%'),
  note text not null default '',
  added_by uuid references auth.users(id) on delete set null default auth.uid(),
  added_at timestamptz not null default now()
);

create or replace function public.is_admin() returns boolean
language sql security definer stable set search_path = public as $$
  select exists (select 1 from app_admins where user_id = auth.uid());
$$;
revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

alter table public.app_admins enable row level security;
alter table public.allowed_emails enable row level security;
grant select on public.app_admins to authenticated;
grant select, insert, delete on public.allowed_emails to authenticated;
revoke all on public.app_admins, public.allowed_emails from anon;

drop policy if exists "see own admin row" on public.app_admins;
create policy "see own admin row" on public.app_admins for select to authenticated using (user_id = auth.uid());
drop policy if exists "admins read allowlist" on public.allowed_emails;
create policy "admins read allowlist" on public.allowed_emails for select to authenticated using (public.is_admin());
drop policy if exists "admins add to allowlist" on public.allowed_emails;
create policy "admins add to allowlist" on public.allowed_emails for insert to authenticated with check (public.is_admin());
drop policy if exists "admins remove from allowlist" on public.allowed_emails;
create policy "admins remove from allowlist" on public.allowed_emails for delete to authenticated using (public.is_admin());

create or replace function public.enforce_email_allowlist() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.email is null or not exists (select 1 from public.allowed_emails where email = lower(trim(new.email))) then
    raise exception 'EMAIL_NOT_INVITED: This email is not invited to use the app';
  end if;
  return new;
end $$;
revoke all on function public.enforce_email_allowlist() from public, anon, authenticated;

drop trigger if exists enforce_email_allowlist on auth.users;
create trigger enforce_email_allowlist before insert on auth.users
  for each row execute function public.enforce_email_allowlist();

-- Make yourself admin (replace YOUR_EMAIL with your sign-in email, in lower case):
-- insert into public.app_admins (user_id) select id from auth.users where email = 'YOUR_EMAIL';
-- insert into public.allowed_emails (email, note) values ('YOUR_EMAIL', 'Admin') on conflict do nothing;
