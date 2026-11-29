begin;
-- The fixed search path and owner execution avoid recursive participant RLS.
create or replace function public.has_live_ride_access(target_ride uuid)
returns boolean language sql stable security definer
set search_path = pg_catalog, public
as $$
  select exists (
    select 1 from public.rides r
    join public.ride_participants p on p.ride_id = r.id
    where r.id = target_ride and r.status = 'ongoing'
      and p.user_id = auth.uid() and p.rsvp_status = 'going' and p.live_active
  );
$$;
revoke all on function public.has_live_ride_access(uuid) from public;
grant execute on function public.has_live_ride_access(uuid) to authenticated;
drop policy if exists participants_select on public.ride_participants;
create policy participants_select on public.ride_participants
for select to authenticated using (
  user_id = auth.uid() or
  public.has_live_ride_access(ride_id)
);
-- Discard coordinates whenever consent ends, including direct privileged updates.
create or replace function public.clear_inactive_coordinates()
returns trigger language plpgsql set search_path = pg_catalog, public as $$
begin
  if not new.live_active then
    new.last_coords = null;
    new.current_speed_kmh = 0;
  end if;
  return new;
end;
$$;
create trigger clear_inactive_coordinates before insert or update
on public.ride_participants for each row execute function public.clear_inactive_coordinates();
update public.ride_participants set last_coords = null where not live_active;
commit;
