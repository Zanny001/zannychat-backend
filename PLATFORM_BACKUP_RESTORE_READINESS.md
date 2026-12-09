# ZannyChat production backup and restore readiness

**Last reviewed:** 2026-12-09  
**Project:** `vithpppgyjmazxvogvno`  
**Current Supabase plan:** Free  
**Readiness:** NOT COMPLETE — no verified off-site backup set or restore rehearsal exists.

## Why this is an open production gate

Supabase confirms that automatic daily database backups are provided for Pro, Team, and Enterprise projects, not Free projects. Free-plan projects are advised to export their data with the Supabase CLI and maintain off-site backups. Point-in-Time Recovery is a paid add-on and is not enabled.

References:
- https://supabase.com/docs/guides/platform/backups
- https://supabase.com/docs/reference/cli/supabase-db-dump
- https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore

Do not describe the production database as backed up until an encrypted export has been stored outside Supabase and a restore has been tested.

## Read-only production baseline

The checks on 2026-12-09 reported:

- PostgreSQL database size: approximately 26 MB.
- Storage objects: 27 total across the application buckets, approximately 22.6 MB based on object metadata.
- Buckets: `avatars` (public), `chat-media`, `live-purchase-receipts`, `live-replays`, `private-avatars`, and `status-media`.
- No object backup or restore rehearsal has been verified.

These are point-in-time inventory measurements, not a guarantee that future backup size remains the same.

## What must be backed up

A complete recovery set must account for all of the following separately:

1. **Application database schema** — tables, indexes, constraints, functions, triggers, and RLS policies.
2. **Application database data** — user-generated application records, wallet/economy ledgers, LIVE records, support records, and other business data.
3. **Database roles and grants** — export roles separately and protect the file as sensitive material.
4. **Authentication data and configuration** — confirm which Auth records are included in the chosen export method; provider credentials, SMTP, OAuth redirect settings, JWT/API secrets, and dashboard configuration must be restored separately.
5. **Storage objects** — database dumps contain Storage metadata, not the actual uploaded files. Export each bucket's object bytes and preserve the bucket name and object path.
6. **Operational configuration** — environment variables, provider credentials, webhook secrets, LiveKit configuration, and deployment settings must be kept in a separate encrypted secrets-management system, never in a database dump or Git commit.

The Supabase CLI dump filters managed schemas such as `auth` and `storage` by default. Do not assume a default `supabase db dump` is a complete export of Auth or Storage. Explicitly validate the exact export scope and the restore target before calling the recovery set complete.

## Logical database export

Use the official Supabase CLI in a trusted environment with Docker available. Link the intended project and use the database password from a secret store; never put it in shell history, a committed file, a workflow log, or chat.

The official CLI flow exports roles, schema, and application data as separate files:

```bash
supabase link --project-ref vithpppgyjmazxvogvno
supabase db dump --linked --file roles.sql --role-only
supabase db dump --linked --file schema.sql
supabase db dump --linked --file data.sql --use-copy --data-only -x "storage.buckets_vectors" -x "storage.vector_indexes"
```

Before adopting this as the production routine:

- Review the CLI output and record the exact included schemas and tables.
- Verify that sensitive production data is not committed to the application repository.
- Encrypt all output before it leaves the trusted environment.
- Generate a separate backup-encryption key; do not reuse the database password or service-role key.
- Store the encryption identity separately from the encrypted backup.
- Upload the encrypted files to a private off-site destination with retention and access controls.
- Record a checksum, export timestamp, CLI version, Postgres version, and project reference in a non-secret manifest.

The commands above are a logical-export starting point, not proof that Auth or Storage objects are covered.

## Storage object export

For every bucket listed in the production inventory:

- Enumerate objects through the Storage API using a service-role credential kept only in a secret store.
- Download object bytes without making private buckets public.
- Preserve the exact bucket and object path, content type, size, cache metadata where relevant, and last-modified metadata.
- Encrypt the archive before off-site transfer.
- Compare object counts and total bytes against the source inventory after export.
- Test a restore into a private test bucket and verify private/public bucket settings and policies.

Do not store a service-role key, signed download URL, or private object in a public artifact or repository commit.

## Restore rehearsal

The first restore must be isolated. Never use `restore_project`, `db reset --linked`, or any other destructive restore command against the production project for a rehearsal.

Use a disposable local Supabase stack or a separately provisioned recovery project. A separate Supabase project may incur charges; obtain cost approval before creating one.

The rehearsal must:

1. Decrypt the backup in a restricted environment.
2. Restore roles, schema, and data in the documented order.
3. Apply the project's migration history and confirm there is no unexpected schema drift.
4. Restore Auth data only through a documented, version-compatible process.
5. Restore Storage objects and bucket policies separately.
6. Verify row counts for key tables without exposing personal data.
7. Verify RLS is enabled and expected grants/policies remain in force.
8. Verify auth sign-in, OAuth redirects, email delivery configuration, and application API connectivity with test accounts.
9. Verify wallet/economy ledger consistency and LIVE replay/object references.
10. Record restore duration, missing objects, failed rows, and recovery point.

A restore rehearsal is successful only when the recovered application can authenticate test users and read representative private and public objects without weakening security controls.

## Automation design (not yet activated)

A scheduled GitHub Actions workflow can run the logical export and upload encrypted artifacts. It must not be enabled until all required credentials and encryption keys exist in repository/environment secrets. Recommended controls:

- Use a dedicated backup-encryption key, not a production service credential.
- Do not print secrets, connection strings, signed URLs, or dump contents to logs.
- Encrypt before artifact upload.
- Use a private repository/environment and minimum artifact retention that fits the free storage quota.
- Fail closed if any export stage or checksum verification fails.
- Alert on missed/failed runs and periodically verify that artifacts can be decrypted.
- Back up Storage object bytes as a separate stage; a database dump alone is insufficient.

No backup workflow is currently active. No new credentials or external storage account have been configured by this document.

## Current acceptance checklist

- [ ] Automated logical database export is running.
- [ ] Auth data and Auth provider configuration have a verified recovery path.
- [ ] All Storage bucket objects are exported and encrypted off-site.
- [ ] Encryption key is stored separately from backup artifacts.
- [ ] Backup integrity checks and failure alerts are active.
- [ ] A restore has succeeded in an isolated environment.
- [ ] RLS, permissions, authentication, wallet ledger, and object access passed restore checks.
- [ ] Recovery point objective (RPO) and recovery time objective (RTO) are documented.

**Current decision:** keep this gate open. The Free plan does not provide automatic daily database backups, and the production project must not be described as disaster-recovery ready until the checklist is satisfied.
