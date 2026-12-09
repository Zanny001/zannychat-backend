-- Database-derived security posture for authorized super administrators.
insert into private.platform_admin_role_permissions(role_key, permission_key)
values ('super_admin', 'platform.security.read')
on conflict do nothing;

create or replace function public.get_admin_security_posture()
returns jsonb
language sql
set search_path to ''
as $function$
with rls_metrics as (
  select
    count(*) filter (where c.relrowsecurity) as rls_enabled_tables,
    count(*) filter (
      where c.relrowsecurity
        and not exists (
          select 1 from pg_policies p
          where p.schemaname = n.nspname and p.tablename = c.relname
        )
    ) as rls_without_policy_tables,
    count(*) filter (
      where c.relrowsecurity and n.nspname = 'public'
        and not exists (
          select 1 from pg_policies p
          where p.schemaname = n.nspname and p.tablename = c.relname
        )
    ) as public_rls_without_policy_tables,
    count(*) filter (
      where c.relrowsecurity and n.nspname = 'private'
        and not exists (
          select 1 from pg_policies p
          where p.schemaname = n.nspname and p.tablename = c.relname
        )
    ) as private_rls_without_policy_tables,
    count(*) filter (
      where c.relrowsecurity
        and not exists (
          select 1 from pg_policies p
          where p.schemaname = n.nspname and p.tablename = c.relname
        )
        and (
          has_table_privilege('anon', c.oid, 'select')
          or has_table_privilege('anon', c.oid, 'insert')
          or has_table_privilege('anon', c.oid, 'update')
          or has_table_privilege('anon', c.oid, 'delete')
          or has_table_privilege('authenticated', c.oid, 'select')
          or has_table_privilege('authenticated', c.oid, 'insert')
          or has_table_privilege('authenticated', c.oid, 'update')
          or has_table_privilege('authenticated', c.oid, 'delete')
        )
    ) as no_policy_tables_with_client_grants
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where c.relkind = 'r' and n.nspname in ('public', 'private')
),
function_metrics as (
  select
    count(*) filter (
      where p.prosecdef and has_function_privilege('authenticated', p.oid, 'execute')
    ) as security_definer_authenticated_functions,
    count(*) filter (
      where p.prosecdef and has_function_privilege('anon', p.oid, 'execute')
    ) as security_definer_anon_functions,
    count(*) filter (
      where p.prosecdef
        and has_function_privilege('authenticated', p.oid, 'execute')
        and not coalesce(array_to_string(p.proconfig, ','), '') ilike '%search_path=%'
    ) as security_definer_unpinned_search_path_functions
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
),
staff_metrics as (
  select
    count(*) filter (where enabled = true) as enabled_staff,
    count(*) filter (where enabled = false) as disabled_staff,
    count(distinct role_key) filter (where enabled = true) as enabled_roles
  from private.platform_admin_staff
),
session_metrics as (
  select
    count(*) filter (where revoked_at is null and expires_at > now()) as active_admin_sessions,
    count(*) filter (where revoked_at is not null) as revoked_admin_sessions,
    max(coalesce(last_seen_at, issued_at)) as latest_admin_activity_at
  from private.platform_admin_sessions
),
audit_metrics as (
  select
    count(*) filter (where created_at >= now() - interval '7 days' and outcome = 'success') as successful_admin_actions_7d,
    count(*) filter (where created_at >= now() - interval '7 days' and outcome <> 'success') as unsuccessful_admin_actions_7d,
    max(created_at) as latest_admin_audit_event_at
  from private.admin_audit_events
)
select jsonb_build_object(
  'generated_at', now(),
  'rls', (select jsonb_build_object(
    'enabled_tables', rls_enabled_tables,
    'without_policy_tables', rls_without_policy_tables,
    'public_without_policy_tables', public_rls_without_policy_tables,
    'private_without_policy_tables', private_rls_without_policy_tables,
    'without_policy_with_client_grants', no_policy_tables_with_client_grants
  ) from rls_metrics),
  'functions', (select jsonb_build_object(
    'security_definer_authenticated', security_definer_authenticated_functions,
    'security_definer_anon', security_definer_anon_functions,
    'security_definer_unpinned_search_path', security_definer_unpinned_search_path_functions
  ) from function_metrics),
  'schema_privileges', jsonb_build_object(
    'anon_can_create_in_public', has_schema_privilege('anon', 'public', 'create'),
    'authenticated_can_create_in_public', has_schema_privilege('authenticated', 'public', 'create')
  ),
  'staff', (select jsonb_build_object(
    'enabled', enabled_staff,
    'disabled', disabled_staff,
    'enabled_roles', enabled_roles
  ) from staff_metrics),
  'sessions', (select jsonb_build_object(
    'active', active_admin_sessions,
    'revoked', revoked_admin_sessions,
    'latest_activity_at', latest_admin_activity_at
  ) from session_metrics),
  'audit', (select jsonb_build_object(
    'successful_actions_7d', successful_admin_actions_7d,
    'unsuccessful_actions_7d', unsuccessful_admin_actions_7d,
    'latest_event_at', latest_admin_audit_event_at
  ) from audit_metrics)
);
$function$;

revoke all on function public.get_admin_security_posture() from public, anon, authenticated;
grant execute on function public.get_admin_security_posture() to service_role;
