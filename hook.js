#!/usr/bin/env node
// Copilot permissionRequest hook: forwards the request to the approval server
// and prints the decision. If anything goes wrong it prints nothing and exits 0,
// so Copilot simply shows its normal permission prompt.
const http = require('http');
const fs = require('fs');
const path = require('path');

// Usage: hook.js            -> permissionRequest hook (waits for a tablet decision)
//        hook.js notify     -> notification hook (shows a card, never blocks Copilot)
const notify = process.argv[2] === 'notify';
const url = new URL(process.env.APPROVAL_URL || 'http://127.0.0.1:4777/hook');
if (notify) url.pathname = '/notify';
let token = process.env.APPROVAL_TOKEN;
if (!token) { try { token = fs.readFileSync(path.join(__dirname, 'token.txt'), 'utf8').trim(); } catch {} }
const waitMs = notify ? 3000 : ((Number(process.env.WAIT_SEC) || 40) + 10) * 1000;

let data = '';
process.stdin.on('data', (c) => (data += c));
process.stdin.on('end', () => {
  const req = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-token': token || '' }, timeout: waitMs }, (res) => {
    let b = '';
    res.on('data', (c) => (b += c));
    res.on('end', () => {
      if (!notify && res.statusCode === 200 && b.trim() && b.trim() !== '{}') process.stdout.write(b);
      process.exit(0);
    });
  });
  req.on('error', () => process.exit(0));
  req.on('timeout', () => { req.destroy(); process.exit(0); });
  req.end(data || '{}');
});
