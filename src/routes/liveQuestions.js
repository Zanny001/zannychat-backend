const express = require('express');
const { requireAuth } = require('../middleware/requireAuth');
const { makeLimiter } = require('../middleware/rateLimit');
const { supabaseAdmin } = require('../config/supabaseAdmin');
const { getStream, canViewLiveReplay, canModerateLive, requireJoined, validId } = require('./liveStreams');

const router = express.Router();
router.use(requireAuth, makeLimiter({ windowMs: 60 * 1000, max: 45, error: 'LIVE Q&A actions are rate-limited.' }));

const MAX_QUESTION_LENGTH = 500;
const MAX_QUESTIONS_PER_STREAM = 100;
const MAX_OPEN_QUESTIONS_PER_USER = 5;

function shape(row) {
  return {
    id: row.id, streamId: row.stream_id,
    question: row.question, status: row.status, answer: row.answer || null,
    answeredAt: row.answered_at || null, pinned: row.pinned === true,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

router.get('/stream/:streamId', async (req, res) => {
  const { streamId } = req.params;
  if (!validId(streamId)) return res.status(400).json({ error: 'Invalid LIVE stream id' });
  try {
    const stream = await getStream(streamId);
    if (!stream) return res.status(404).json({ error: 'LIVE stream not found' });
    if (!await canViewLiveReplay(stream, req.user.id)) return res.status(403).json({ error: 'You cannot view this LIVE Q&A' });
    const { data, error } = await supabaseAdmin.from('live_stream_questions')
      .select('id,stream_id,asker_id,question,status,answer,answered_at,pinned,created_at,updated_at')
      .eq('stream_id', streamId)
      .order('pinned', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(MAX_QUESTIONS_PER_STREAM);
    if (error) throw error;
    return res.json({ questions: (data || []).map(shape), canManage: stream.status === 'live' ? await canModerateLive(stream, req.user.id) : false,
      canAsk: stream.status === 'live' ? await requireJoined(streamId, req.user.id) : false });
  } catch (error) {
    console.error('[live-questions] list failed:', error?.message || error);
    return res.status(503).json({ error: 'LIVE Q&A is temporarily unavailable' });
  }
});

router.post('/stream/:streamId', async (req, res) => {
  const { streamId } = req.params;
  const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
  if (!validId(streamId)) return res.status(400).json({ error: 'Invalid LIVE stream id' });
  if (!question || question.length > MAX_QUESTION_LENGTH) return res.status(400).json({ error: 'Question must be between 1 and 500 characters' });
  try {
    const stream = await getStream(streamId);
    if (!stream) return res.status(404).json({ error: 'LIVE stream not found' });
    if (stream.status !== 'live') return res.status(409).json({ error: 'Questions can only be submitted during an active LIVE session' });
    if (!await requireJoined(streamId, req.user.id)) return res.status(403).json({ error: 'Join this LIVE session before asking a question' });
    const [streamCount, userCount] = await Promise.all([
      supabaseAdmin.from('live_stream_questions').select('id', { count: 'exact', head: true }).eq('stream_id', streamId),
      supabaseAdmin.from('live_stream_questions').select('id', { count: 'exact', head: true }).eq('stream_id', streamId).eq('asker_id', req.user.id).eq('status', 'open'),
    ]);
    if (streamCount.error || userCount.error) throw streamCount.error || userCount.error;
    if ((streamCount.count || 0) >= MAX_QUESTIONS_PER_STREAM) return res.status(429).json({ error: 'This LIVE session has reached its question limit' });
    if ((userCount.count || 0) >= MAX_OPEN_QUESTIONS_PER_USER) return res.status(429).json({ error: 'You have reached the open-question limit for this LIVE session' });
    const { data, error } = await supabaseAdmin.from('live_stream_questions')
      .insert({ stream_id: streamId, asker_id: req.user.id, question })
      .select('id,stream_id,asker_id,question,status,answer,answered_at,pinned,created_at,updated_at').single();
    if (error) throw error;
    return res.status(201).json({ question: shape(data) });
  } catch (error) {
    console.error('[live-questions] create failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not submit your LIVE question' });
  }
});

router.patch('/:questionId', async (req, res) => {
  const { questionId } = req.params;
  if (!validId(questionId)) return res.status(400).json({ error: 'Invalid question id' });
  const hasAnswer = Object.hasOwn(req.body || {}, 'answer');
  const hasPinned = Object.hasOwn(req.body || {}, 'pinned');
  if (!hasAnswer && !hasPinned) return res.status(400).json({ error: 'Provide an answer or pin state' });
  if (Object.keys(req.body || {}).some((key) => !['answer', 'pinned'].includes(key))) return res.status(400).json({ error: 'Unsupported question update' });
  if (hasAnswer && (typeof req.body.answer !== 'string' || req.body.answer.trim().length > 1000)) return res.status(400).json({ error: 'Answer must be 1 to 1000 characters' });
  if (hasPinned && typeof req.body.pinned !== 'boolean') return res.status(400).json({ error: 'Pinned must be a boolean' });
  try {
    const { data: current, error: lookupError } = await supabaseAdmin.from('live_stream_questions')
      .select('id,stream_id,asker_id').eq('id', questionId).maybeSingle();
    if (lookupError) throw lookupError;
    if (!current) return res.status(404).json({ error: 'LIVE question not found' });
    const stream = await getStream(current.stream_id);
    if (!stream) return res.status(404).json({ error: 'LIVE stream not found' });
    if (stream.status !== 'live' || !await canModerateLive(stream, req.user.id)) return res.status(403).json({ error: 'Only the LIVE creator or an assigned moderator can manage questions' });
    const update = {};
    if (hasAnswer) {
      update.answer = req.body.answer.trim() || null;
      update.status = update.answer ? 'answered' : 'open';
      update.answered_at = update.answer ? new Date().toISOString() : null;
      update.answered_by = update.answer ? req.user.id : null;
    }
    if (hasPinned) update.pinned = req.body.pinned;
    update.updated_at = new Date().toISOString();
    const { data, error } = await supabaseAdmin.from('live_stream_questions').update(update).eq('id', questionId)
      .select('id,stream_id,asker_id,question,status,answer,answered_at,pinned,created_at,updated_at').single();
    if (error) throw error;
    return res.json({ question: shape(data) });
  } catch (error) {
    console.error('[live-questions] update failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not update this LIVE question' });
  }
});

router.delete('/:questionId', async (req, res) => {
  const { questionId } = req.params;
  if (!validId(questionId)) return res.status(400).json({ error: 'Invalid question id' });
  try {
    const { data: current, error: lookupError } = await supabaseAdmin.from('live_stream_questions')
      .select('id,stream_id,asker_id').eq('id', questionId).maybeSingle();
    if (lookupError) throw lookupError;
    if (!current) return res.status(404).json({ error: 'LIVE question not found' });
    const stream = await getStream(current.stream_id);
    if (!stream) return res.status(404).json({ error: 'LIVE stream not found' });
    const canManage = stream.status === 'live' && await canModerateLive(stream, req.user.id);
    if (current.asker_id !== req.user.id && !canManage) return res.status(403).json({ error: 'Only the question author or a LIVE moderator can remove this question' });
    const { error } = await supabaseAdmin.from('live_stream_questions').delete().eq('id', questionId);
    if (error) throw error;
    return res.json({ deleted: true });
  } catch (error) {
    console.error('[live-questions] delete failed:', error?.message || error);
    return res.status(503).json({ error: 'Could not remove this LIVE question' });
  }
});

module.exports = router;
