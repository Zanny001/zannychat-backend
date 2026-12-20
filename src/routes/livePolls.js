const express = require('express');
const { requireAuth } = require('../middleware/requireAuth');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');
const { getStream, canViewLiveReplay, canModerateLive, requireJoined, validId } = require('./liveStreams');

const router = express.Router();
router.use(requireAuth, makeLimiter({ windowMs: 60 * 1000, max: 60, error: 'LIVE interaction actions are rate-limited.' }));

const MAX_POLLS = 10;
const MIN_DURATION_SECONDS = 15;
const MAX_DURATION_SECONDS = 600;

function cleanOptions(value) {
  if (!Array.isArray(value) || value.length < 2 || value.length > 5) return null;
  const options = value.map((item) => typeof item === 'string' ? item.trim() : '');
  if (options.some((item) => !item || item.length > 60)) return null;
  if (new Set(options.map((item) => item.toLocaleLowerCase())).size !== options.length) return null;
  return options;
}

async function getPollResults(poll, viewerId, streamIsLive = true) {
  const { data, error } = await supabaseAdmin.rpc('get_live_stream_poll_results', {
    p_poll_id: poll.id,
    p_viewer_id: viewerId,
  });
  if (error) throw error;
  const rows = data || [];
  const counts = rows.map((row) => Number(row.vote_count || 0));
  const totalVotes = counts.reduce((sum, count) => sum + count, 0);
  const viewerOption = rows[0]?.viewer_option;
  const expired = poll.status === 'active' && (!streamIsLive || new Date(poll.ends_at).getTime() <= Date.now());
  const resolvedStatus = expired ? 'closed' : poll.status;
  const result = {
    id: poll.id,
    streamId: poll.stream_id,
    question: poll.question,
    kind: poll.kind === 'quiz' ? 'quiz' : 'poll',
    options: Array.isArray(poll.options) ? poll.options : [],
    counts,
    totalVotes,
    myVote: viewerOption === null || viewerOption === undefined ? null : Number(viewerOption),
    status: resolvedStatus,
    createdAt: poll.created_at,
    endsAt: poll.ends_at,
    closedAt: poll.closed_at,
  };
  if (poll.kind === 'quiz' && resolvedStatus === 'closed' && Number.isInteger(poll.correct_option_index)) {
    const { count, error: scoreError } = await supabaseAdmin.from('live_stream_poll_votes')
      .select('id', { count: 'exact', head: true }).eq('poll_id', poll.id).eq('option_index', poll.correct_option_index);
    if (scoreError) throw scoreError;
    result.correctOptionIndex = poll.correct_option_index;
    result.correctAnswerCount = count || 0;
  }
  return result;
}

router.get('/stream/:streamId', async (req, res) => {
  const { streamId } = req.params;
  if (!validId(streamId)) return res.status(400).json({ error: 'Invalid LIVE stream id' });
  try {
    const stream = await getStream(streamId);
    if (!stream) return res.status(404).json({ error: 'LIVE stream not found' });
    if (!await canViewLiveReplay(stream, req.user.id)) return res.status(403).json({ error: 'You cannot view this LIVE interaction feed' });
    const { data: polls, error } = await supabaseAdmin.from('live_stream_polls')
      .select('id,stream_id,creator_id,question,options,kind,correct_option_index,status,created_at,ends_at,closed_at')
      .eq('stream_id', streamId).order('created_at', { ascending: false }).limit(MAX_POLLS);
    if (error) throw error;
    const [results, canManage, participant] = await Promise.all([
      Promise.all((polls || []).map((poll) => getPollResults(poll, req.user.id, stream.status === 'live'))),
      stream.status === 'live' ? canModerateLive(stream, req.user.id) : false,
      stream.status === 'live' ? requireJoined(streamId, req.user.id) : false,
    ]);
    return res.json({ polls: results, canManage, canVote: Boolean(participant) });
  } catch (error) {
    console.error('[live-polls] list failed:', error?.message || error);
    return res.status(503).json({ error: 'LIVE polls are temporarily unavailable' });
  }
});

router.post('/stream/:streamId', async (req, res) => {
  const { streamId } = req.params;
  if (!validId(streamId)) return res.status(400).json({ error: 'Invalid LIVE stream id' });
  const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
  const options = cleanOptions(req.body?.options);
  const kind = req.body?.kind ?? 'poll';
  const correctOptionIndex = Number(req.body?.correctOptionIndex);
  const requestedDuration = Number(req.body?.durationSeconds ?? 120);
  const durationSeconds = Number.isInteger(requestedDuration) ? requestedDuration : 0;
  if (!['poll', 'quiz'].includes(kind)) return res.status(400).json({ error: 'Choose a valid audience interaction type' });
  if (!question || question.length > 180) return res.status(400).json({ error: 'Poll question must be between 1 and 180 characters' });
  if (!options) return res.status(400).json({ error: 'Provide between 2 and 5 unique options of up to 60 characters each' });
  if (kind === 'quiz' && (!Number.isInteger(correctOptionIndex) || correctOptionIndex < 0 || !options || correctOptionIndex >= options.length)) return res.status(400).json({ error: 'Choose the correct answer for this quiz' });
  if (kind === 'poll' && req.body?.correctOptionIndex !== undefined) return res.status(400).json({ error: 'Correct answers are only supported for quizzes' });
  if (durationSeconds < MIN_DURATION_SECONDS || durationSeconds > MAX_DURATION_SECONDS) {
    return res.status(400).json({ error: 'Poll duration must be between 15 and 600 seconds' });
  }
  try {
    const stream = await getStream(streamId);
    if (!stream) return res.status(404).json({ error: 'LIVE stream not found' });
    if (stream.status !== 'live') return res.status(409).json({ error: 'Polls can only be created during an active LIVE session' });
    if (!await canModerateLive(stream, req.user.id)) return res.status(403).json({ error: 'Only the LIVE creator or an assigned moderator can create polls' });

    const now = new Date();
    const { data: activePoll, error: activeError } = await supabaseAdmin.from('live_stream_polls')
      .select('id,ends_at').eq('stream_id', streamId).eq('status', 'active').maybeSingle();
    if (activeError) throw activeError;
    if (activePoll && new Date(activePoll.ends_at).getTime() > now.getTime()) {
      return res.status(409).json({ error: 'End the current poll before creating another one' });
    }
    if (activePoll) {
      const { error: closeError } = await supabaseAdmin.from('live_stream_polls')
        .update({ status: 'closed', closed_at: now.toISOString() }).eq('id', activePoll.id).eq('status', 'active');
      if (closeError) throw closeError;
    }

    const endsAt = new Date(now.getTime() + durationSeconds * 1000).toISOString();
    const { data: poll, error } = await supabaseAdmin.from('live_stream_polls')
      .insert({ stream_id: streamId, creator_id: req.user.id, question, options, kind, correct_option_index: kind === 'quiz' ? correctOptionIndex : null, status: 'active', ends_at: endsAt })
      .select('id,stream_id,creator_id,question,options,kind,correct_option_index,status,created_at,ends_at,closed_at').single();
    if (error?.code === '23505') return res.status(409).json({ error: 'A poll is already active in this LIVE session' });
    if (error) throw error;
    return res.status(201).json({ poll: await getPollResults(poll, req.user.id, true) });
  } catch (error) {
    console.error('[live-polls] create failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not create this LIVE poll' });
  }
});

router.post('/:pollId/vote', async (req, res) => {
  const { pollId } = req.params;
  const optionIndex = Number(req.body?.optionIndex);
  if (!validId(pollId)) return res.status(400).json({ error: 'Invalid poll id' });
  if (!Number.isInteger(optionIndex) || optionIndex < 0) return res.status(400).json({ error: 'Choose a valid poll option' });
  try {
    const { data: poll, error } = await supabaseAdmin.from('live_stream_polls')
      .select('id,stream_id,options,status,ends_at').eq('id', pollId).maybeSingle();
    if (error) throw error;
    if (!poll) return res.status(404).json({ error: 'LIVE poll not found' });
    const stream = await getStream(poll.stream_id);
    if (!stream) return res.status(404).json({ error: 'LIVE stream not found' });
    if (stream.status !== 'live') return res.status(409).json({ error: 'This LIVE session has ended' });
    if (!await requireJoined(poll.stream_id, req.user.id)) return res.status(403).json({ error: 'Join this LIVE session before voting' });
    if (!Array.isArray(poll.options) || optionIndex >= poll.options.length) return res.status(400).json({ error: 'Choose a valid poll option' });
    const { error: voteError } = await supabaseAdmin.rpc('cast_live_stream_poll_vote', {
      p_poll_id: poll.id,
      p_user_id: req.user.id,
      p_option_index: optionIndex,
    });
    if (voteError?.code === '23505') return res.status(409).json({ error: 'You have already voted in this poll' });
    if (voteError?.code === 'P0001' || voteError?.message?.includes('POLL_CLOSED')) return res.status(409).json({ error: 'This poll is closed' });
    if (voteError?.code === 'P0002') return res.status(404).json({ error: 'LIVE poll not found' });
    if (voteError?.code === 'P1001') return res.status(409).json({ error: 'This LIVE session has ended' });
    if (voteError?.code === 'P1002') return res.status(403).json({ error: 'Join this LIVE session before voting' });
    if (voteError?.code === '22023') return res.status(400).json({ error: 'Choose a valid poll option' });
    if (voteError) throw voteError;
    return res.status(201).json({ voted: true, pollId: poll.id, optionIndex });
  } catch (error) {
    console.error('[live-polls] vote failed:', error?.message || error);
    return res.status(503).json({ error: 'Your LIVE poll vote could not be recorded' });
  }
});

router.post('/:pollId/end', async (req, res) => {
  const { pollId } = req.params;
  if (!validId(pollId)) return res.status(400).json({ error: 'Invalid poll id' });
  try {
    const { data: poll, error } = await supabaseAdmin.from('live_stream_polls')
      .select('id,stream_id,status').eq('id', pollId).maybeSingle();
    if (error) throw error;
    if (!poll) return res.status(404).json({ error: 'LIVE poll not found' });
    const stream = await getStream(poll.stream_id);
    if (!stream) return res.status(404).json({ error: 'LIVE stream not found' });
    if (!await canModerateLive(stream, req.user.id)) return res.status(403).json({ error: 'Only the LIVE creator or an assigned moderator can end this poll' });
    if (poll.status === 'closed') return res.json({ ended: true, alreadyEnded: true });
    const { error: updateError } = await supabaseAdmin.from('live_stream_polls')
      .update({ status: 'closed', closed_at: new Date().toISOString() }).eq('id', pollId).eq('status', 'active');
    if (updateError) throw updateError;
    return res.json({ ended: true });
  } catch (error) {
    console.error('[live-polls] end failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not end this LIVE poll' });
  }
});

module.exports = router;
