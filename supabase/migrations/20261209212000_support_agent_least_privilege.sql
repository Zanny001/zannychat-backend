-- Support agents need case operations, not global people or audit visibility.
delete from private.platform_admin_role_permissions
where role_key = 'support_agent'
  and permission_key in ('people.read','platform.audit.read','platform.overview.read');
