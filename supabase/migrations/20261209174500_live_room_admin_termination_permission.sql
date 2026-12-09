-- Applied through the guarded production migration workflow; super-admin only.
-- Ledger reconciliation remains scoped to this exact migration version.
insert into private.platform_admin_role_permissions(role_key,permission_key)
values ('super_admin','live.rooms.terminate')
on conflict do nothing;
