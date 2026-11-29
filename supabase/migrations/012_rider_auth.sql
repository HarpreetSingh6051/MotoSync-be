begin;
create schema rider_auth;
revoke all on schema rider_auth from public, anon, authenticated;
-- Business records continue referencing profiles.id. New Nest identities do not need GoTrue rows.
alter table public.profiles drop constraint profiles_id_fkey;
create table rider_auth.accounts (
 id uuid primary key references public.profiles(id) on delete cascade,
 supabase_user_id uuid unique,
 email text unique check(email = lower(trim(email))),
 password_hash text, name text not null, is_guest boolean not null,
 check ((is_guest and email is null and password_hash is null) or not is_guest)
);
insert into rider_auth.accounts(id,supabase_user_id,email,password_hash,name,is_guest)
select p.id,u.id,lower(trim(u.email)),case when u.email_confirmed_at is not null then nullif(u.encrypted_password,'') end,p.full_name,false
from public.profiles p join auth.users u on u.id=p.id
where p.is_rider and not exists(select 1 from public.admin_users a where a.id=p.id);
create table rider_auth.sessions (
 id uuid primary key, account_id uuid not null references rider_auth.accounts(id) on delete cascade,
 digest text unique not null, expires_at timestamptz not null
);
create index sessions_account_idx on rider_auth.sessions(account_id);
create table rider_auth.rate_windows (key text primary key, count integer not null, until_at timestamptz not null);
create index rate_expiry_idx on rider_auth.rate_windows(until_at);
revoke all on all tables in schema rider_auth from public,anon,authenticated;
insert into supabase_migrations.schema_migrations(version,name,statements)
values ('012','rider_auth',array['012_rider_auth.sql']) on conflict(version) do nothing;
commit;
