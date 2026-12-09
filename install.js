#!/usr/bin/env node
// Installs (or removes) the Copilot hooks that talk to this server.
//   node install.js              write ~/.copilot/hooks/tablet-approval.json
//   node install.js --dry-run    show what would be written, change nothing
//   node install.js --uninstall  remove that file
// Options: --node-path  use the absolute path of the current node instead of plain "node"
//          --dir <path>  hooks folder (default ~/.copilot/hooks, or $COPILOT_HOME/hooks)
//          --log         also record raw hook payloads to hook-payloads.log (for debugging)
const fs = require('fs');
const os = require('os');
const path = require('path');

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };

const hooksDir = val('--dir') || path.join(process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot'), 'hooks');
const target = path.join(hooksDir, 'tablet-approval.json');

if (has('--uninstall')) {
  if (fs.existsSync(target)) { fs.unlinkSync(target); console.log('Removed ' + target); }
  else console.log('Nothing to remove (' + target + ' not found).');
  process.exit(0);
}

// Forward slashes work on Windows and avoid JSON escaping trouble.
const hookJs = path.join(__dirname, 'hook.js').replace(/\\/g, '/');
// Plain "node" on purpose: a command that STARTS with a quoted path (e.g. "C:/Program Files/...")
// is a parse error in PowerShell. Quoting only the argument works in cmd, PowerShell and sh.
const nodeBin = has('--node-path') ? process.execPath.replace(/\\/g, '/') : 'node';
if (/\s/.test(nodeBin)) console.warn('Warning: --node-path contains spaces and may not run under PowerShell. Prefer plain "node" on PATH.');
const q = (s) => (/\s/.test(s) ? `"${s}"` : s);
if (/\s/.test(hookJs)) console.warn('Warning: the path contains spaces. It is quoted, but moving this folder to a path without spaces is safer.');
const prefix = (has('--log') ? (process.platform === 'win32' ? 'set LOG_PAYLOADS=1&& ' : 'LOG_PAYLOADS=1 ') : '');
const cmd = (mode) => `${prefix}${nodeBin} ${q(hookJs)}${mode ? ' ' + mode : ''}`;

const config = {
  version: 1,
  hooks: {
    permissionRequest: [{ type: 'command', command: cmd(''), timeoutSec: 60 }],
    preToolUse: [{ type: 'command', command: cmd('ask'), timeoutSec: 60 }],
    notification: [{ type: 'command', command: cmd('notify'), timeoutSec: 10 }],
    postToolUse: [{ type: 'command', command: cmd('done'), timeoutSec: 10 }],
    sessionStart: [{ type: 'command', command: cmd('session start'), timeoutSec: 10 }],
    sessionEnd: [{ type: 'command', command: cmd('session end'), timeoutSec: 10 }],
    subagentStart: [{ type: 'command', command: cmd('session subagentstart'), timeoutSec: 10 }],
    subagentStop: [{ type: 'command', command: cmd('session subagentstop'), timeoutSec: 10 }],
    userPromptSubmitted: [{ type: 'command', command: cmd('session prompt'), timeoutSec: 10 }],
    postToolUseFailure: [{ type: 'command', command: cmd('done'), timeoutSec: 10 }],
  },
};
const text = JSON.stringify(config, null, 2) + '\n';

if (has('--dry-run')) { console.log('Would write ' + target + ':\n\n' + text); process.exit(0); }

fs.mkdirSync(hooksDir, { recursive: true });
if (fs.existsSync(target) && fs.readFileSync(target, 'utf8') !== text) {
  fs.copyFileSync(target, target + '.bak');
  console.log('Existing file backed up to ' + target + '.bak');
}
fs.writeFileSync(target, text);
console.log('Installed ' + target);
console.log('\nNext: run "node server.js", open the printed URL on the tablet, tap "send test",');
console.log('then restart Copilot CLI so it picks up the hooks.');
