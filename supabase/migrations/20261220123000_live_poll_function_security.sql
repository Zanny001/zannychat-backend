-- These RPCs are called only by the trusted backend service role.
-- SECURITY INVOKER keeps execution under the caller's privileges; service_role
-- already has the required table grants and bypasses RLS by design.
ALTER FUNCTION public.get_live_stream_poll_results(uuid, uuid) SECURITY INVOKER;
ALTER FUNCTION public.get_live_stream_poll_results(uuid, uuid) SET search_path = '';
REVOKE ALL ON FUNCTION public.get_live_stream_poll_results(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_live_stream_poll_results(uuid, uuid) TO service_role;

ALTER FUNCTION public.cast_live_stream_poll_vote(uuid, uuid, integer) SECURITY INVOKER;
ALTER FUNCTION public.cast_live_stream_poll_vote(uuid, uuid, integer) SET search_path = '';
REVOKE ALL ON FUNCTION public.cast_live_stream_poll_vote(uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cast_live_stream_poll_vote(uuid, uuid, integer) TO service_role;
