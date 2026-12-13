const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const workflows = path.join(__dirname, '../.github/workflows');
const preview = fs.readFileSync(path.join(workflows, 'status-production-migrations-preview.yml'), 'utf8');
const apply = fs.readFileSync(path.join(workflows, 'apply-approved-status-migrations.yml'), 'utf8');
const expected = ['20261211095000','20261211100000','20261211101000','20261211102000','20261211103000','20261211104000','20261211105000','20261211110000'];

test('Status migration preview is manual, main-only and dry-run only', () => {
  assert.match(preview, /workflow_dispatch/);
  assert.match(preview, /github\.ref == 'refs\/heads\/main'/);
  assert.match(preview, /supabase db push --dry-run --linked/);
  assert.doesNotMatch(preview, /supabase db push --linked --yes/);
  for (const version of expected) assert.ok(preview.includes(version));
  for (const laterVersion of ['20261120120000','20261120140000','20261209070000','20261209080000','20261212153628','20261212225742','20261212231517']) {
    assert.ok(preview.includes(`! -name '${laterVersion}*'`));
  }
});

test('Status production apply requires explicit confirmation and exact pending migrations', () => {
  assert.match(apply, /workflow_dispatch:[\s\S]*confirm_production_apply:[\s\S]*type: boolean[\s\S]*default: false/);
  assert.match(apply, /inputs\.confirm_production_apply == true/);
  assert.match(apply, /github\.ref == 'refs\/heads\/main'/);
  assert.match(apply, /cancel-in-progress: false/);
  assert.match(apply, /supabase db push --dry-run --linked/);
  assert.match(apply, /supabase db push --linked --yes/);
  for (const version of expected) assert.ok(apply.includes(version));
  for (const laterVersion of ['20261120120000','20261120140000','20261209070000','20261209080000','20261212153628','20261212225742','20261212231517']) {
    assert.ok(apply.includes(`! -name '${laterVersion}*'`));
  }
});
