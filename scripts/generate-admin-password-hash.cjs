#!/usr/bin/env node
// Generate a scrypt password hash without placing the password in shell history or process arguments.
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const readline = require('node:readline');
const scrypt = promisify(crypto.scrypt);
(async () => {
  if (!process.stdin.isTTY) {
    process.stderr.write('Run this command in an interactive trusted terminal.\n');
    process.exitCode = 1; return;
  }
  process.stdout.write('Enter a unique administrator password (minimum 16 characters): ');
  const chunks = [];
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', (chunk) => {
    for (const byte of chunk) {
      if (byte === 3) { process.stdout.write('\n'); process.exit(130); }
      if (byte === 13 || byte === 10) { process.stdin.setRawMode(false); process.stdin.pause(); process.stdout.write('\n'); finish(); return; }
      if (byte === 127 || byte === 8) { if (chunks.length) chunks.pop(); continue; }
      if (byte >= 32 && byte <= 126 && chunks.length < 256) chunks.push(String.fromCharCode(byte));
    }
  });
  async function finish() {
    const password = chunks.join('');
    if (password.length < 16) { process.stderr.write('Password must contain at least 16 characters.\n'); process.exitCode = 1; return; }
    const salt = crypto.randomBytes(32);
    const hash = await scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    process.stdout.write('Password hash (store only in Render ADMIN_AUTH_USERS):\n');
    process.stdout.write('scrypt$32768$8$1$' + salt.toString('hex') + '$' + hash.toString('hex') + '\n');
  }
})();
