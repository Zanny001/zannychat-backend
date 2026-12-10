-- A database-backed admin credential is valid only while its linked Supabase identity
-- remains present, email-confirmed, and enabled in the platform staff registry.
create or replace function public.get_platform_admin_credential(p_email text)
returns table(admin_id uuid,email text,password_hash text)
language sql security definer set search_path = ''
as $function$
  select c.admin_id,c.email,c.password_hash
  from private.platform_admin_credentials c
  join private.platform_admin_staff s on s.user_id=c.admin_id and s.enabled
  join auth.users u on u.id=c.admin_id and u.email_confirmed_at is not null
    and lower(u.email)=c.email
  where c.enabled and c.email=lower(trim(p_email))
  limit 1;
$function$;

create or replace function public.is_platform_admin_identity_active(p_admin_id uuid,p_email text)
returns boolean language sql security definer set search_path = ''
as $function$
  select exists(
    select 1 from private.platform_admin_staff s
    join private.platform_admin_credentials c on c.admin_id=s.user_id
    join auth.users u on u.id=s.user_id and u.email_confirmed_at is not null
      and lower(u.email)=c.email
    where s.user_id=p_admin_id and s.enabled and c.enabled
      and lower(c.email)=lower(trim(p_email))
  );
$function$;

revoke all on function public.get_platform_admin_credential(text) from public,anon,authenticated;
revoke all on function public.is_platform_admin_identity_active(uuid,text) from public,anon,authenticated;
grant execute on function public.get_platform_admin_credential(text) to service_role;
grant execute on function public.is_platform_admin_identity_active(uuid,text) to service_role;
