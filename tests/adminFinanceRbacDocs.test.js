const fs = require('node:fs');
const path = require('node:path');

const liveAccess = fs.readFileSync(path.join(__dirname, '../docs/LIVE_ECONOMY_ADMIN_ACCESS.md'), 'utf8');
const independentAuth = fs.readFileSync(path.join(__dirname, '../docs/INDEPENDENT_ADMIN_AUTH.md'), 'utf8');
const envExample = fs.readFileSync(path.join(__dirname, '../.env.example'), 'utf8');

describe('admin finance authorization runbook', () => {
  test('documents platform finance RBAC rather than the deprecated LIVE UUID allowlist', () => {
    expect(liveAccess).toMatch(/finance\.economy\.read/);
    expect(liveAccess).toMatch(/finance\.economy\.manage/);
    expect(liveAccess).toMatch(/LIVE_ECONOMY_ADMIN_USER_IDS is deprecated/);
    expect(liveAccess).not.toMatch(/explicit backend allowlist entry/);
    expect(envExample).toMatch(/Deprecated: LIVE finance routes now use platform_admin_staff RBAC/);
  });

  test('documents the password generator as an interactive prompt with no command-line password', () => {
    expect(independentAuth).toMatch(/node scripts\/generate-admin-password-hash\.cjs/);
    expect(independentAuth).toMatch(/prompts interactively/);
    expect(independentAuth).toMatch(/Do not pass the password as a command-line argument/);
    expect(independentAuth).not.toMatch(/generate-admin-password-hash\.cjs \"YOUR/);
  });
});
