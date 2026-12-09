insert into private.platform_admin_role_permissions(role_key,permission_key)
values
 ('super_admin','platform.security.sessions.read'),
 ('super_admin','platform.security.sessions.manage'),
 ('security_admin','platform.security.sessions.read'),
 ('security_admin','platform.security.sessions.manage')
on conflict do nothing;
