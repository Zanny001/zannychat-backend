-- Resolve PL/pgSQL output-column ambiguity in the staff invitation acceptance upsert.
-- The function returns a column named admin_id, so ON CONFLICT(admin_id) is ambiguous.
create or replace function public.accept_platform_admin_invite(
  p_invite_id uuid, p_user_id uuid, p_email text, p_password_hash text
)
returns table(admin_id uuid, email text, role_key text)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_invite private.platform_admin_invites%rowtype;
  v_auth_email text;
begin
  if p_invite_id is null or p_user_id is null or p_email is null
     or p_password_hash !~ '^scrypt\$[0-9]+\$[0-9]+\$[0-9]+\$[a-f0-9]{32,128}\$[a-f0-9]{64,128}$' then
    raise exception 'Invalid invitation acceptance';
  end if;

  select lower(u.email) into v_auth_email
    from auth.users u
   where u.id = p_user_id and u.email_confirmed_at is not null;

  if v_auth_email is null or v_auth_email <> lower(trim(p_email)) then
    raise exception 'Verified email does not match the invitation';
  end if;

  select * into v_invite
    from private.platform_admin_invites i
   where i.id = p_invite_id
   for update;

  if not found or v_invite.accepted_at is not null
     or v_invite.revoked_at is not null or v_invite.declined_at is not null
     or v_invite.expires_at <= now() or v_invite.email <> v_auth_email
     or (v_invite.recipient_user_id is not null and v_invite.recipient_user_id <> p_user_id) then
    raise exception 'Invitation is invalid, expired, revoked, declined or already used';
  end if;

  if exists (
    select 1 from private.platform_admin_staff s
     where s.user_id = p_user_id and s.enabled
  ) then
    raise exception 'This account already has active platform staff access';
  end if;

  insert into private.platform_admin_staff(user_id, role_key, enabled, reason, created_by, updated_by)
  values (p_user_id, v_invite.role_key, true, v_invite.reason, v_invite.invited_by, v_invite.invited_by)
  on conflict(user_id) do update
    set role_key = excluded.role_key, enabled = true, reason = excluded.reason,
        updated_by = excluded.updated_by, updated_at = now();

  insert into private.platform_admin_credentials(admin_id, email, password_hash, enabled)
  values (p_user_id, v_auth_email, p_password_hash, true)
  on conflict on constraint platform_admin_credentials_pkey do update
    set email = excluded.email, password_hash = excluded.password_hash,
        enabled = true, updated_at = now();

  update private.platform_admin_invites set accepted_at = now() where id = p_invite_id;

  perform public.record_admin_audit_event(
    p_user_id, 'platform.staff.invite.accepted', 'platform_staff', p_user_id,
    v_invite.reason, null, 'success',
    jsonb_build_object('inviteId', p_invite_id, 'roleKey', v_invite.role_key)
  );

  return query select p_user_id, v_auth_email, v_invite.role_key;
end;
$function$;

revoke all on function public.accept_platform_admin_invite(uuid,uuid,text,text) from public, anon, authenticated;
grant execute on function public.accept_platform_admin_invite(uuid,uuid,text,text) to service_role;
