const express = require('express');
const { requireAuth } = require('../middleware/requireAuth');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');
const { validId } = require('./liveStreams');

const router = express.Router();
router.use(requireAuth, makeLimiter({ windowMs: 60 * 1000, max: 45, error: 'LIVE highlight actions are rate-limited.' }));

const MAX_HIGHLIGHTS_PER_REPLAY = 20;
const MAX_HIGHLIGHT_SECONDS = 60;

router.get('/', async (req, res) => {
  try {
    const { data: rows, error } = await supabaseAdmin.from('live_replay_highlights')
      .select('id,replay_id,stream_id,creator_id,title,start_seconds,end_seconds,created_at')
      .eq('creator_id', req.user.id).order('created_at', { ascending: false }).limit(100);
    if (error) throw error;
    const replayIds = [...new Set((rows || []).map((row) => row.replay_id))];
    const streamIds = [...new Set((rows || []).map((row) => row.stream_id))];
    const [replayResult, streamResult] = await Promise.all([
      replayIds.length ? supabaseAdmin.from('live_stream_replays')
        .select('id,status,duration_seconds,expires_at').in('id', replayIds) : Promise.resolve({ data: [], error: null }),
      streamIds.length ? supabaseAdmin.from('live_streams')
        .select('id,title').in('id', streamIds) : Promise.resolve({ data: [], error: null }),
    ]);
    if (replayResult.error) throw replayResult.error;
    if (streamResult.error) throw streamResult.error;
    const replays = new Map((replayResult.data || []).map((row) => [row.id, row]));
    const streams = new Map((streamResult.data || []).map((row) => [row.id, row]));
    const highlights = (rows || []).map((row) => {
      const replay = replays.get(row.replay_id) || {};
      const stream = streams.get(row.stream_id) || {};
      const available = replay.status === 'ready' && replay.expires_at && new Date(replay.expires_at).getTime() > Date.now();
      return {
        id: row.id,
        replayId: row.replay_id,
        streamId: row.stream_id,
        creatorId: row.creator_id,
        title: row.title,
        startSeconds: row.start_seconds,
        endSeconds: row.end_seconds,
        durationSeconds: replay.duration_seconds || null,
        replayStatus: replay.status || 'unavailable',
        expiresAt: replay.expires_at || null,
        available: Boolean(available),
        streamTitle: stream.title || 'LIVE replay',
        createdAt: row.created_at,
      };
    });
    return res.json({ highlights });
  } catch (error) {
    console.error('[live-highlights] list failed:', error?.message || error);
    return res.status(503).json({ error: 'Your LIVE highlights are temporarily unavailable' });
  }
});

router.post('/replay/:replayId', async (req, res) => {
  const { replayId } = req.params;
  if (!validId(replayId)) return res.status(400).json({ error: 'Invalid replay id' });
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  const startSeconds = Number(req.body?.startSeconds);
  const endSeconds = Number(req.body?.endSeconds);
  if (!title || title.length > 80) return res.status(400).json({ error: 'Highlight title must be between 1 and 80 characters' });
  if (!Number.isInteger(startSeconds) || !Number.isInteger(endSeconds) || startSeconds < 0 || endSeconds <= startSeconds || endSeconds - startSeconds > MAX_HIGHLIGHT_SECONDS) {
    return res.status(400).json({ error: 'Choose a valid time range of up to 60 seconds' });
  }
  try {
    const { data: replay, error } = await supabaseAdmin.from('live_stream_replays')
      .select('id,stream_id,creator_id,status,duration_seconds,expires_at')
      .eq('id', replayId).maybeSingle();
    if (error) throw error;
    if (!replay) return res.status(404).json({ error: 'Replay not found' });
    if (replay.creator_id !== req.user.id) return res.status(403).json({ error: 'Only the replay creator can save highlights' });
    if (replay.status !== 'ready' || !replay.expires_at || new Date(replay.expires_at).getTime() <= Date.now()) {
      return res.status(409).json({ error: 'Only an available, completed replay can be highlighted' });
    }
    const durationSeconds = Number(replay.duration_seconds);
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || endSeconds > durationSeconds) {
      return res.status(400).json({ error: 'The selected time range is outside this replay' });
    }
    const { count, error: countError } = await supabaseAdmin.from('live_replay_highlights')
      .select('id', { count: 'exact', head: true }).eq('replay_id', replayId).eq('creator_id', req.user.id);
    if (countError) throw countError;
    if ((count || 0) >= MAX_HIGHLIGHTS_PER_REPLAY) return res.status(429).json({ error: 'This replay has reached its 20-highlight limit' });

    const { data: highlight, error: insertError } = await supabaseAdmin.from('live_replay_highlights')
      .insert({
        replay_id: replay.id,
        stream_id: replay.stream_id,
        creator_id: req.user.id,
        title,
        start_seconds: startSeconds,
        end_seconds: endSeconds,
      })
      .select('id,replay_id,stream_id,creator_id,title,start_seconds,end_seconds,created_at').single();
    if (insertError) throw insertError;
    return res.status(201).json({
      highlight: {
        id: highlight.id,
        replayId: highlight.replay_id,
        streamId: highlight.stream_id,
        creatorId: highlight.creator_id,
        title: highlight.title,
        startSeconds: highlight.start_seconds,
        endSeconds: highlight.end_seconds,
        durationSeconds,
        replayStatus: replay.status,
        expiresAt: replay.expires_at,
        available: true,
        createdAt: highlight.created_at,
      },
    });
  } catch (error) {
    console.error('[live-highlights] create failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not save this LIVE highlight' });
  }
});

router.delete('/:highlightId', async (req, res) => {
  const { highlightId } = req.params;
  if (!validId(highlightId)) return res.status(400).json({ error: 'Invalid highlight id' });
  try {
    const { data: highlight, error } = await supabaseAdmin.from('live_replay_highlights')
      .select('id,creator_id').eq('id', highlightId).eq('creator_id', req.user.id).maybeSingle();
    if (error) throw error;
    if (!highlight) return res.status(404).json({ error: 'Highlight not found' });
    const { error: deleteError } = await supabaseAdmin.from('live_replay_highlights')
      .delete().eq('id', highlightId).eq('creator_id', req.user.id);
    if (deleteError) throw deleteError;
    return res.json({ deleted: true });
  } catch (error) {
    console.error('[live-highlights] delete failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not delete this LIVE highlight' });
  }
});

module.exports = router;
