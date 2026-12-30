// Creates a website login (hashed password) as an SQL file.  Usage:
//   node tools/make-user.mjs <username> "<Display Name>"
// You type the password at the prompt (not shown). Output: tools/new-user.sql
// Then run it with:  wrangler d1 execute easytrack-reports --local --file tools/new-user.sql
//                    (add --remote instead of --local for the live site)
import { webcrypto as crypto } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const [username, display = ''] = process.argv.slice(2);
if (!username || !/^[A-Za-z0-9._-]{2,40}$/.test(username)) { console.error('Usage: node tools/make-user.mjs <username> "<Display Name>"  (username: letters, digits . _ -)'); process.exit(1); }

function ask(prompt) {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin; let buf = '';
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.resume(); stdin.setEncoding('utf8');
    const onData = (ch) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n' || c === '\u0004') { if (stdin.isTTY) stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); process.stdout.write('\n'); return resolve(buf); }
        if (c === '\u0003') process.exit(1);
        if (c === '\u007f' || c === '\b') buf = buf.slice(0, -1); else buf += c;
      }
    };
    stdin.on('data', onData);
  });
}
const pw = await ask('New password (min 10 characters): ');
const pw2 = await ask('Repeat password: ');
if (pw !== pw2) { console.error('Passwords do not match.'); process.exit(1); }
if (pw.length < 10) { console.error('Too short: use at least 10 characters.'); process.exit(1); }

const b64 = (u8) => Buffer.from(u8).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const ITER = 100000;
const salt = crypto.getRandomValues(new Uint8Array(16));
const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
const hash = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITER }, key, 256));
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const sql = `INSERT OR REPLACE INTO web_users (username, pw_hash, display, active) VALUES (${q(username.toLowerCase())}, ${q(`pbkdf2$${ITER}$${b64(salt)}$${b64(hash)}`)}, ${q(display || username)}, 1);\n`;
const out = join(dirname(fileURLToPath(import.meta.url)), 'new-user.sql');
writeFileSync(out, sql);
console.log('Wrote ' + out + '. Run it with wrangler d1 execute (see README), then delete the file.');
