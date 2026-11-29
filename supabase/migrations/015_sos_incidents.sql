begin;
create table public.sos_incidents (
 id uuid primary key,
 ride_id uuid not null references public.rides(id) on delete restrict,
 rider_id uuid not null references public.profiles(id) on delete restrict,
 latitude double precision check(latitude between -90 and 90),
 longitude double precision check(longitude between -180 and 180),
 created_at timestamptz not null default now(),
 resolved_at timestamptz,
 resolved_by uuid references public.profiles(id) on delete set null,
 check ((latitude is null) = (longitude is null))
);
create unique index sos_one_open_per_rider on public.sos_incidents(ride_id,rider_id) where resolved_at is null;
create index sos_open_ride on public.sos_incidents(ride_id,created_at) where resolved_at is null;
create table public.sos_responders (
 incident_id uuid not null references public.sos_incidents(id) on delete cascade,
 rider_id uuid not null references public.profiles(id) on delete restrict,
 acknowledged_at timestamptz not null default now(),
 primary key(incident_id,rider_id)
);
alter table public.sos_incidents enable row level security;
alter table public.sos_responders enable row level security;
revoke all on public.sos_incidents, public.sos_responders from anon, authenticated;
commit;

