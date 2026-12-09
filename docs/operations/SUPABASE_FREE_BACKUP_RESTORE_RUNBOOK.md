# Supabase Free-plan backup and restore runbook

**Project:** ZannyChat (`vithpppgyjmazxvogvno`)  
**Status:** Runbook only. No production backup has been created by this document or by the current operations check.  
**Plan constraint:** Keep the current Supabase Free and Render Free plans; do not enable paid backups, PITR, branches, or a second project without explicit approval.

## 1. What this runbook protects

A complete recovery set must be assembled from separate sources:

1. PostgreSQL roles, schema, and application data.
2. Auth records required to preserve user accounts and identities.
3. Actual Storage objects, not only the `storage.objects` metadata rows.
4. Edge Function source and dependency/import-map configuration.
5. Project configuration inventory and environment-variable names.
6. Encrypted copies of secret values, kept in a separate password manager or secure secret store.

A database dump alone is **not** a complete Supabase project backup. The Supabase CLI intentionally excludes managed `auth`, `storage`, and extension schemas from its normal dump. The default dump is schema-only and does not include data or custom roles. Storage object bytes are not in the database dump.

## 2. Prerequisites

Run this on a trusted computer with disk space for the database and Storage objects:

- Current Supabase CLI.
- Docker (the CLI runs `pg_dump` in a container).
- PostgreSQL client tools (`psql`).
- `age` for public-key encryption.
- An **independent off-site destination** controlled by the project owner.
- A securely stored `age` private key and a separately stored database password.

In the Supabase Dashboard, open **Connect** and copy the **Session pooler** connection string. Use the direct connection only when the network supports IPv6 or the project has the IPv4 add-on.

Do not paste connection strings, database passwords, service-role keys, Storage S3 secrets, Auth exports, or private encryption keys into GitHub, source code, issue comments, or ordinary chat messages.

## 3. Export PostgreSQL

Set the connection string in a private terminal session. Avoid saving it in shell history:

```bash
read -rsp "Supabase database URL: " SUPABASE_DB_URL
echo
export SUPABASE_DB_URL
mkdir -p "$HOME/zannychat-backups/$(date -u +%Y%m%dT%H%M%SZ)"
cd "$HOME/zannychat-backups/$(ls -1t | head -n1)"
```

Export roles, schema, and data separately:

```bash
supabase db dump --remote="$SUPABASE_DB_URL" -f roles.sql --role-only
supabase db dump --remote="$SUPABASE_DB_URL" -f schema.sql
supabase db dump --remote="$SUPABASE_DB_URL" -f data.sql --use-copy --data-only \
  -x "storage.buckets_vectors" -x "storage.vector_indexes"
```

Check that all three files exist and are non-empty. Record the CLI version and checksums:

```bash
supabase --version
sha256sum roles.sql schema.sql data.sql > SHA256SUMS
```

The SQL dump does not include managed Auth and Storage schemas. If the project has custom triggers or RLS policies inside `auth` or `storage`, capture and review those separately; do not blindly restore managed schemas over a new Supabase project.

## 4. Export Auth records securely

If preserving existing user accounts is required, export the required Auth records separately using the Supabase Dashboard SQL Editor or an approved Auth export process. The relevant records may include `auth.users` and `auth.identities`; review the current Auth schema before choosing fields.

Auth exports contain highly sensitive account data and may include password hashes, identity metadata, and provider information. Keep them encrypted and access-restricted. Never put them in this repository or a public artifact. Do not assume that copying only `auth.users` is sufficient to reproduce every sign-in provider configuration. Record the Auth settings that must be reconfigured separately.

For a restore rehearsal, use synthetic test accounts unless the owner has explicitly approved handling a production Auth export.

## 5. Export Storage objects

Database backups contain Storage metadata, not the actual object bytes.

- Inventory every bucket and whether it is public or private.
- Export the objects from each bucket using the Storage Dashboard or the project's S3-compatible Storage endpoint and a trusted S3 client such as `rclone`.
- Keep the bucket/object path structure and a manifest containing object paths, sizes, and checksums.
- Keep the Storage S3 access key and secret out of scripts and repository files.
- Verify the exported object count and total bytes against the source bucket inventory.

Do not treat a copy of `storage.objects` rows as a Storage backup.

## 6. Capture configuration and functions

Create a text inventory that contains **names and non-secret settings only**:

- Supabase project ref, region, Postgres version, enabled extensions, Realtime publication settings, Auth providers and redirect URLs, Storage bucket settings, and Edge Function names.
- Render service name, region, health-check path, deployment commit, and environment-variable **names**.
- Vercel project name, production domain, and deployment commit.
- GitHub repository names, default branches, and current migration commit.

Export Edge Function source and its `deno.json`, import maps, and relative dependencies from the repository or Supabase CLI. Keep actual secret values in a password manager/secret store and include only the secret names in the inventory.

## 7. Encrypt and store off-site

Create an archive only after the PostgreSQL, Auth, Storage, and configuration exports are complete:

```bash
cd ..
tar -czf zannychat-backup.tar.gz "$(basename "$PWD")"
age -r "$BACKUP_AGE_RECIPIENT" -o zannychat-backup.tar.gz.age zannychat-backup.tar.gz
sha256sum zannychat-backup.tar.gz.age > zannychat-backup.tar.gz.age.sha256
```

Upload the encrypted archive, checksum, and a short manifest to the independent off-site destination. Keep the decryption key separate from the archive. Verify the uploaded checksum and perform a decrypt/list test before calling the backup valid. Never store an unencrypted production backup in GitHub or in the same Supabase project being backed up.

## 8. Restore rehearsal — disposable target only

Do not point these commands at production. Use a local disposable PostgreSQL/Supabase environment or a separately approved disposable target.

1. Create a clean target and enable the required extensions.
2. Decrypt the archive into a protected working directory.
3. Verify `SHA256SUMS` before restoring.
4. Restore roles, schema, and data using the Supabase restore procedure, adapting any Supabase-managed role statements only after reviewing the dump:

```bash
psql --single-transaction --variable ON_ERROR_STOP=1 \
  --file roles.sql \
  --file schema.sql \
  --command 'SET session_replication_role = replica' \
  --file data.sql \
  --dbname "$RESTORE_DB_URL"
```

5. Restore Auth and Storage through their supported, separately reviewed procedures. Recreate Auth provider settings, redirect URLs, Storage buckets/policies, Edge Functions, Realtime publications, and project secrets manually where required.
6. Compare schema/migration history, row counts for critical tables, object counts/bytes, RLS and grants, and key application health checks.
7. Test sign-in, user/profile access, chat data access, Storage access, and LIVE wallet reconciliation with synthetic test accounts.
8. Record restore duration, missing components, and the observed recovery point. Do not connect the rehearsal target to production clients.

A restore is accepted only when the backup can be decrypted, the database restore completes, the Auth/Storage/config gaps are accounted for, and the application-level checks pass.

## 9. Current acceptance state

- [ ] Owner selects an independent off-site destination.
- [ ] Owner confirms who holds the encryption private key and how recovery access is preserved.
- [ ] PostgreSQL roles/schema/data export is created and checksum-verified.
- [ ] Required Auth records are exported securely or a documented decision is made to recreate accounts.
- [ ] Storage objects are exported and verified.
- [ ] Edge Functions and configuration inventory are captured.
- [ ] Encrypted backup is uploaded off-site and independently verified.
- [ ] Disposable restore rehearsal passes.
- [ ] Recovery duration and recovery point are recorded.

**No production backup, production restore, or data export is claimed complete until the corresponding evidence exists.**

## Official references

- [Supabase CLI database dump](https://supabase.com/docs/reference/cli/supabase-config)
- [Supabase backup and restore using the CLI](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore)
- [Supabase database backups and Free-plan guidance](https://supabase.com/docs/guides/platform/backups)
- [Supabase Storage object download](https://supabase.com/docs/guides/storage/management/download-objects)
