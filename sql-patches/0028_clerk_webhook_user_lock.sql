-- 0028: serialize Clerk webhook events per user (fixes a lost-update race)
--
-- Problem: process_clerk_webhook() used `select ... for update` on
-- clerk_user_sync_state, which locks NOTHING while the user has no sync row yet.
-- Two concurrent first events for a new user could both see "no state" and both
-- apply; whichever committed last won, even if it carried the OLDER timestamp.
--
-- Fix: take a per-user advisory lock before touching any state.
-- Safe to run on a live database: `create or replace` keeps the existing grants.

create or replace function public.process_clerk_webhook(
  p_event_id text,
  p_event_type text,
  p_event_timestamp timestamptz,
  p_user_id text,
  p_profile jsonb default null
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  inserted_event_id text;
  s public.clerk_user_sync_state%rowtype;
  should_apply boolean;
begin
  if not public.is_service_role() then raise exception 'Service role required'; end if;
  if p_event_id is null or btrim(p_event_id) = ''
     or p_event_type is null or btrim(p_event_type) = ''
     or p_event_timestamp is null
     or p_user_id is null or btrim(p_user_id) = ''
  then
    raise exception 'Invalid Clerk webhook arguments';
  end if;
  if p_event_type not in('user.created','user.updated','user.deleted') then
    raise exception 'Unsupported Clerk webhook event: %', p_event_type;
  end if;

  -- Serialize every event for one user. The FOR UPDATE below locks nothing while
  -- the sync row does not exist yet, so two concurrent first events could both
  -- "win" and the OLDER one could commit last. (Found by the convergence property test.)
  perform pg_advisory_xact_lock(hashtextextended('clerk_user:' || p_user_id, 0));

  insert into public.webhook_events(id,provider,event_type)
  values(p_event_id,'clerk',p_event_type)
  on conflict(id) do nothing
  returning id into inserted_event_id;

  if inserted_event_id is null then
    return jsonb_build_object('status','duplicate','event_id',p_event_id);
  end if;

  select * into s from public.clerk_user_sync_state where clerk_user_id = p_user_id for update;

  should_apply := s.clerk_user_id is null
    or p_event_timestamp > s.last_event_at
    or (p_event_timestamp = s.last_event_at and p_event_id > s.last_event_id);

  if should_apply then
    if p_event_type in('user.created','user.updated') then
      if p_profile is null then raise exception 'Profile payload required'; end if;

      begin
        insert into public.profiles(id,email,full_name,avatar_url,username,phone,role,updated_at)
        values(
          p_user_id,
          nullif(p_profile->>'email',''),
          nullif(p_profile->>'full_name',''),
          nullif(p_profile->>'avatar_url',''),
          nullif(p_profile->>'username',''),
          nullif(p_profile->>'phone',''),
          'customer',
          p_event_timestamp
        )
        on conflict(id) do update set
          email = excluded.email,
          full_name = excluded.full_name,
          avatar_url = excluded.avatar_url,
          username = excluded.username,
          phone = excluded.phone,
          role = public.profiles.role,
          updated_at = excluded.updated_at;
      exception when unique_violation then
        raise warning 'clerk webhook %: username % is already taken; username left unchanged',
          p_event_id, p_profile->>'username';

        insert into public.profiles(id,email,full_name,avatar_url,phone,role,updated_at)
        values(
          p_user_id,
          nullif(p_profile->>'email',''),
          nullif(p_profile->>'full_name',''),
          nullif(p_profile->>'avatar_url',''),
          nullif(p_profile->>'phone',''),
          'customer',
          p_event_timestamp
        )
        on conflict(id) do update set
          email = excluded.email,
          full_name = excluded.full_name,
          avatar_url = excluded.avatar_url,
          phone = excluded.phone,
          role = public.profiles.role,
          updated_at = excluded.updated_at;
      end;

      insert into public.clerk_user_sync_state(clerk_user_id,last_event_at,last_event_id,deleted,updated_at)
      values(p_user_id,p_event_timestamp,p_event_id,false,now())
      on conflict(clerk_user_id) do update set
        last_event_at = excluded.last_event_at,
        last_event_id = excluded.last_event_id,
        deleted = false,
        updated_at = now();
    else
      update public.profiles
      set email = null, full_name = null, avatar_url = null,
          username = null, phone = null, role = 'customer', updated_at = now()
      where id = p_user_id;

      perform public.scrub_user_personal_data(p_user_id);

      insert into public.clerk_user_sync_state(clerk_user_id,last_event_at,last_event_id,deleted,updated_at)
      values(p_user_id,p_event_timestamp,p_event_id,true,now())
      on conflict(clerk_user_id) do update set
        last_event_at = excluded.last_event_at,
        last_event_id = excluded.last_event_id,
        deleted = true,
        updated_at = now();
    end if;
  end if;

  update public.webhook_events set processed_at = now() where id = p_event_id;

  return jsonb_build_object(
    'status', case when should_apply then 'processed' else 'stale' end,
    'event_id', p_event_id,
    'event_type', p_event_type,
    'user_id', p_user_id
  );
end;
$$;
