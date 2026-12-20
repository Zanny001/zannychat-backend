const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const route = fs.readFileSync(path.join(__dirname, '../src/routes/livePolls.js'), 'utf8');
const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261220135909_live_poll_quizzes.sql'), 'utf8');

test('LIVE quiz creation validates mode and a valid answer index without changing normal polls', () => {
  assert.match(route, /const kind = req\.body\?\.kind \?\? 'poll'/);
  assert.match(route, /!\['poll', 'quiz'\]\.includes\(kind\)/);
  assert.match(route, /kind === 'quiz' && \(!Number\.isInteger\(correctOptionIndex\)/);
  assert.match(route, /kind === 'poll' && req\.body\?\.correctOptionIndex !== undefined/);
  assert.match(route, /correct_option_index: kind === 'quiz' \? correctOptionIndex : null/);
});

test('Quiz answer keys are withheld until a quiz is closed or expires', () => {
  assert.match(route, /resolvedStatus === 'closed'/);
  assert.match(route, /result\.correctOptionIndex = poll\.correct_option_index/);
  assert.match(route, /result\.correctAnswerCount = count \|\| 0/);
  assert.match(route, /status: resolvedStatus/);
});

test('Quiz answer keys are private database fields and must match a valid option', () => {
  assert.match(migration, /kind text NOT NULL DEFAULT 'poll'/);
  assert.match(migration, /correct_option_index integer/);
  assert.match(migration, /kind = 'quiz'/);
  assert.match(migration, /correct_option_index < jsonb_array_length\(options\)/);
  assert.match(migration, /correct_option_index IS NULL/);
});
