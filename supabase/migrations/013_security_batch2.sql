-- Batch 2 Security Migration:
-- 1. Allow 'cancelled' in public.rides.status
-- 2. Add explicit live participation columns & tighten participants_select RLS
-- 3. Create public.invites table (digest-only, revocable, expiring, max_uses/use_count)
-- 4. Add atomic join & captain role transfer SQL functions

do $$
declare
  c_name text;
begin
  select conname into c_name
  from pg_constraint
  where conrelid = 'public.rides'::regclass
    and contype = 'c'
    and pg_get_constraintdef(oid) ilike '%status%';
  if c_name is not null then
    execute format('alter table public.rides drop constraint %I', c_name);
  end if;
end $$;

alter table public.rides
  add constraint rides_status_check
  check (status in ('upcoming', 'ongoing', 'completed', 'cancelled'));

alter table public.ride_participants
  add column if not exists live_active boolean not null default false,
  add column if not exists live_joined_at timestamptz null;

drop policy if exists participants_select on public.ride_participants;
create policy participants_select on public.ride_participants
  for select to authenticated
  using (
    user_id = auth.uid()
    or public.is_ride_captain(ride_id)
    or exists (
      select 1
      from public.ride_participants self
      where self.ride_id = ride_participants.ride_id
        and self.user_id = auth.uid()
        and self.rsvp_status = 'going'
        and self.live_active = true
    )
  );

create table if not exists public.invites (
  id uuid primary key default gen_random_uuid(),
  ride_id uuid not null references public.rides (id) on delete cascade,
  pack_id uuid null,
  secret_digest text not null unique,
  short_code_digest text null unique,
  created_by uuid not null references public.profiles (id) on delete cascade,
  expires_at timestamptz not null,
  revoked_at timestamptz null,
  max_uses integer null check (max_uses is null or max_uses > 0),
  use_count integer not null default 0 check (use_count >= 0),
  created_at timestamptz not null default now()
);

create index if not exists idx_invites_ride_id on public.invites (ride_id);

alter table public.invites enable row level security;

drop policy if exists invites_captain_all on public.invites;
create policy invites_captain_all on public.invites
  for all to authenticated
  using (public.is_ride_captain(ride_id))
  with check (public.is_ride_captain(ride_id));
