begin;

-- Finance/economy writes are distinct from read access and payout review.
-- Only the already-provisioned super_admin role receives this management scope.
insert into private.platform_admin_role_permissions (role_key, permission_key)
values ('super_admin', 'finance.economy.manage')
on conflict (role_key, permission_key) do nothing;

commit;
