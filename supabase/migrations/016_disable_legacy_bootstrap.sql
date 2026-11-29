begin;
-- Neutralize only the original unrotated bootstrap account.
-- The comparison value is the already-public legacy password from migration 007.
-- Previously rotated accounts are unaffected. Restoration requires a new secret.
do $$
declare legacy_id uuid;
begin
  select id into legacy_id from auth.users
  where email = 'admin@motosync.com'
    and raw_app_meta_data->>'motosync_bootstrap' = 'true'
    and encrypted_password = crypt('password', encrypted_password)
  for update;
  if legacy_id is not null then
    update auth.users set encrypted_password = crypt(encode(gen_random_bytes(48),'hex'),gen_salt('bf')),
      updated_at=now() where id=legacy_id;
    update public.admin_users set status='suspended',updated_at=now() where id=legacy_id;
    delete from auth.sessions where user_id=legacy_id;
  end if;
end $$;
commit;

