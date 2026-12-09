#!/usr/bin/env node
// Generate an environment-safe scrypt password hash. Never commit the output.
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);
(async () => {
  const password = process.argv[2];
  if (!password || password.length < 16 || password.length > 256) {
    process.stderr.write('Usage: node scripts/generate-admin-password-hash.cjs "a-unique-password-of-at-least-16-characters"\n');
    process.exitCode = 1; return;
  }
  const salt = crypto.randomBytes(32);
  const hash = await scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  process.stdout.write('scrypt$32768$8$1$' + salt.toString('hex') + '$' + hash.toString('hex') + '\n');
})();
