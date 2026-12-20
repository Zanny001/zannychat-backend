const test = require('node:test');
const assert = require('node:assert/strict');
const { sendRoomCaption } = require('../src/services/livekitRoomAdmin');

const room = 'zlive_0123456789abcdef0123456789abcdef';
const config = { url: 'wss://example.livekit.cloud', apiKey: 'test-key', apiSecret: 'test-secret' };

test('manual LIVE captions are broadcast as short-lived, ASCII-safe room data', async () => {
  let request;
  const result = await sendRoomCaption(room, 'Hello 👋 audience', 'en-NG', config, async (url, options) => {
    request = { url, options };
    return { ok: true, status: 200, json: async () => ({}) };
  });
  const body = JSON.parse(request.options.body);
  const message = JSON.parse(Buffer.from(body.data, 'base64').toString('utf8'));
  assert.equal(body.room, room);
  assert.equal(body.topic, 'zanny.live.caption.v1');
  assert.equal(body.kind, 'RELIABLE');
  assert.equal(decodeURIComponent(message.text), 'Hello 👋 audience');
  assert.equal(message.language, 'en-NG');
  assert.equal(message.type, 'caption');
  assert.ok(message.expiresAt > Date.now());
  assert.equal(result.sent, true);
  assert.equal(result.expiresAt, message.expiresAt);
});

test('manual LIVE caption broadcasts reject invalid room names and oversized text', async () => {
  await assert.rejects(sendRoomCaption('attacker-room', 'hello', 'en', config, async () => ({ ok: true, json: async () => ({}) })), /Invalid ZannyChat LiveKit room name/);
  await assert.rejects(sendRoomCaption(room, 'x'.repeat(281), 'en', config, async () => ({ ok: true, json: async () => ({}) })), /between 1 and 280 characters/);
});

test('manual LIVE caption route requires host or moderator authorization and does not persist text', () => {
  const fs = require('node:fs');
  const route = fs.readFileSync(require('node:path').join(__dirname, '../src/routes/liveStreams.js'), 'utf8');
  assert.match(route, /router\.post\('\/:streamId\/captions', liveCaptionLimiter/);
  assert.match(route, /canModerateLive\(stream, req\.user\.id\)/);
  assert.match(route, /stored: false/);
  assert.match(route, /max: 15/);
});
