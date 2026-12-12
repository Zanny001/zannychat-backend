insert into private.platform_admin_role_permissions(role_key,permission_key)
values
 ('super_admin','live.participants.moderate'),
 ('trust_safety','live.participants.moderate')
on conflict do nothing;
