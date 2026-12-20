-- Keep replay highlight markers immutable except for creator-authorized deletion.
-- Supabase default privileges can grant service_role broad rights on public tables.
REVOKE ALL ON public.live_replay_highlights FROM service_role;
GRANT SELECT, INSERT, DELETE ON public.live_replay_highlights TO service_role;
