-- Fix 42P17 infinite recursion in ride_participants SELECT policy
-- by moving the self-check into a SECURITY DEFINER helper function.

create or replace function public.is_live_ride_participant(p_ride_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.ride_participants rp
    where rp.ride_id = p_ride_id
      and rp.user_id = auth.uid()
      and rp.rsvp_status = 'going'
      and rp.live_active = true
  );
$$;

revoke all on function public.is_live_ride_participant(uuid) from public;
grant execute on function public.is_live_ride_participant(uuid) to authenticated;

drop policy if exists participants_select on public.ride_participants;
create policy participants_select on public.ride_participants
  for select to authenticated
  using (
    user_id = auth.uid()
    or public.is_ride_captain(ride_id)
    or public.is_live_ride_participant(ride_id)
  );
