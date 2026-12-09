#!/usr/bin/env node
// Connects the tablet over a USB cable (no Wi-Fi needed) using "adb reverse".
//   node usb.js            map the tablet's localhost:PORT to this PC and print the tablet URL
//   node usb.js --remove   remove the mapping
// Options: --adb <path>  adb executable (default: "adb" from PATH, or $ADB)
// Needs: Android platform-tools (adb), USB debugging on in the tablet, server.js running here.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };

const PORT = Number(process.env.PORT) || 4777;
const adb = val('--adb') || process.env.ADB || 'adb';

const run = (a) => spawnSync(adb, a, { encoding: 'utf8' });
const fail = (m) => { console.error(m); process.exit(1); };

const v = run(['version']);
if (v.error) fail(`Could not run "${adb}". Install Android platform-tools, add it to PATH, or pass --adb <path-to-adb>.`);

if (has('--remove')) {
  const r = run(['reverse', '--remove', `tcp:${PORT}`]);
  console.log(r.status === 0 ? 'Removed tcp:' + PORT + ' mapping.' : (r.stderr || r.stdout).trim());
  process.exit(0);
}

const list = run(['devices']).stdout.split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter((p) => p[0]);
const ready = list.filter((p) => p[1] === 'device');
const unauth = list.filter((p) => p[1] === 'unauthorized');
if (unauth.length && !ready.length) fail('Tablet found but not authorised: accept the "Allow USB debugging?" prompt on the tablet, then run again.');
if (!ready.length) fail('No tablet found. Check: cable supports data, USB debugging is on (Developer options), and the laptop allows USB data.');
if (ready.length > 1) fail('More than one device attached (' + ready.map((p) => p[0]).join(', ') + '). Unplug the others.');

const r = run(['-s', ready[0][0], 'reverse', `tcp:${PORT}`, `tcp:${PORT}`]);
if (r.status !== 0) fail('adb reverse failed: ' + (r.stderr || r.stdout).trim());

let token = process.env.TOKEN;
if (!token) { try { token = fs.readFileSync(path.join(__dirname, 'token.txt'), 'utf8').trim(); } catch {} }
if (!token) console.log('(token.txt not found yet: start server.js once so it is created)');

console.log(`Tablet ${ready[0][0]} is linked over USB. Open this on the tablet:`);
console.log(`  http://localhost:${PORT}/?t=${token || '<token>'}`);
console.log('The mapping is lost when the cable is unplugged: run this again after replugging.');
