-- Publish conversation participant changes so authenticated clients can receive
-- read-state, membership and inbox invalidation events. RLS remains authoritative.
-- Some earlier migration paths already add this relation to the publication;
-- guard the operation so a clean replay across both histories is safe.
BEGIN;

DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_publication
    WHERE pubname = 'supabase_realtime'
  ) AND NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'conversation_participants'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.conversation_participants';
  END IF;
END;
$migration$;

COMMIT;
