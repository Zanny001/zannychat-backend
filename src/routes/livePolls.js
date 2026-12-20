const express = require('express');
const { requireAuth } = require('../middleware/requireAuth');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');
const { getStream, canViewLiveReplay, canModerateLive, requireJoined, validId } = require('./liveStreams');

const router = express.Router();
router.use(requireAuth, makeLimiter({ windowMs: 60 * 1000, max: 60, error: 'LIVE interaction actions are rate-limited.' }));

const MAX_POLLS = 10;
const MAX_VOTES_TO_AGGREGATE = 5000;
const MIN_DURATION_SECONDS = 15;
const MAX_DURATION_SECONDS = 600;

function cleanOptions(value) {
  if (!Array.isArray(value) || value.length < 2 || value.length > 5) return null;
  const options = value.map((item) => typeof item === 'string' ? item.trim() : '');
  if (options.some((item) => !item || item.length > 60)) return null;
  if (new Set(options.map((item) => item.toLocaleLowerCase())).size !== options.length) return null;
  return options;
}

function buildPoll(poll, votes, viewerId) {
  const options = Array.isArray(poll.options) ? poll.options : [];
  const pollVotes = votes.filter((vote) => vote.poll_id === poll.id);
  const counts = options.map((_, index) => pollVotes.filter((vote) => Number(vote.option_index) === index).length);
  const now = Date.now();
  const expired = poll.status === 'active' && new Date(poll.ends_at).getTime() <= now;
  const myVote = pollVotes.find((vote) => vote.user_id === viewerId);
  return {
    id: poll.id,
    streamId: poll.stream_id,
    question: poll.question,
    options,
    counts,
    totalVotes: counts.reduce((sum, count) => sum + count, 0),
    myVote: myVote ? Number(myVote.option_index) : null,
    status: expired ? 'closed' : poll.status,
    createdAt: poll.created_at,
    endsAt: poll.ends_at,
    closedAt: poll.closed_at,
  };
}

router.get('/stream/:streamId', async (req, res) => {
  const { streamId } = req.params;
  if (!validId(streamId)) return res.status(400).json({ error: 'Invalid LIVE stream id' });
  try {
    const stream = await getStream(streamId);
    if (!stream) return res.status(404).json({ error: 'LIVE stream not found' });
    if (!await canViewLiveReplay(stream, req.user.id)) return res.status(403).json({ error: 'You cannot view this LIVE interaction feed' });
    const { data: polls, error } = await supabaseAdmin.from('live_stream_polls')
      .select('id,stream_id,creator_id,question,options,status,created_at,ends_at,closed_at')
      .eq('stream_id', streamId).order('created_at', { ascending: false }).limit(MAX_POLLS);
    if (error) throw error;
    const pollIds = (polls || []).map((poll) => poll.id);
    const { data: votes, error: votesError } = pollIds.length
      ? await supabaseAdmin.from('live_stream_poll_votes')
        .select('poll_id,user_id,option_index').in('poll_id', pollIds).limit(MAX_VOTES_TO_AGGREGATE)
      : { data: [], error: null };
    if (votesError) throw votesError;
    const safeVotes = votes || [];
    return res.json({ polls: (polls || []).map((poll) => buildPoll(poll, safeVotes, req.user.id)) });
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
  const requestedDuration = Number(req.body?.durationSeconds ?? 120);
  const durationSeconds = Number.isInteger(requestedDuration) ? requestedDuration : 0;
  if (!question || question.length > 180) return res.status(400).json({ error: 'Poll question must be between 1 and 180 characters' });
  if (!options) return res.status(400).json({ error: 'Provide between 2 and 5 unique options of up to 60 characters each' });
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
      .insert({ stream_id: streamId, creator_id: req.user.id, question, options, status: 'active', ends_at: endsAt })
      .select('id,stream_id,creator_id,question,options,status,created_at,ends_at,closed_at').single();
    if (error?.code === '23505') return res.status(409).json({ error: 'A poll is already active in this LIVE session' });
    if (error) throw error;
    return res.status(201).json({ poll: buildPoll(poll, [], req.user.id) });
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
    if (poll.status !== 'active' || new Date(poll.ends_at).getTime() <= Date.now()) {
      return res.status(409).json({ error: 'This poll is closed' });
    }
    if (!Array.isArray(poll.options) || optionIndex >= poll.options.length) return res.status(400).json({ error: 'Choose a valid poll option' });
    const { error: voteError } = await supabaseAdmin.from('live_stream_poll_votes')
      .insert({ poll_id: poll.id, stream_id: poll.stream_id, user_id: req.user.id, option_index: optionIndex });
    if (voteError?.code === '23505') return res.status(409).json({ error: 'You have already voted in this poll' });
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
