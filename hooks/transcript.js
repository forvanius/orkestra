// What the orkestra hooks share: is this session running orkestra, and what is new in its transcript.
// The transcript can be tens of MB, so a hook reads only the bytes added since the offset it kept.
const fs = require('fs'), path = require('path'), os = require('os');

const SKILL = /^orkestra(?::orkestra)?$/;
const SLASH = /<command-name>\/(?:orkestra:)?orkestra<\/command-name>/;

// Only a real load counts: file names like onboard.md, or a tool reading this plugin's source, don't.
function loadsOrkestra(entry) {
  const content = entry.message && entry.message.content;
  if (entry.type === 'assistant') return Array.isArray(content) && content.some(b => b.type === 'tool_use' && b.name === 'Skill' && SKILL.test(String((b.input || {}).skill)));
  if (entry.type !== 'user') return false;
  if (typeof content === 'string') return SLASH.test(content);
  return Array.isArray(content) && content.some(b => b.type === 'text' && SLASH.test(b.text || ''));
}

const dataDir = () => process.env.CLAUDE_PLUGIN_DATA || path.join(os.tmpdir(), 'orkestra-plugin-data');
const safeId = sid => String(sid).replace(/[^\w-]/g, '');
// handoff_guard.js writes this file after every tool call; read_guard.js only reads it.
const stateFile = (dir, sid) => path.join(dir, 'handoff', safeId(sid) + '.json');
const loadState = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };

// Calls onLine for each whole line added since offset and returns the new offset.
function readNew(file, offset, onLine) {
  const size = fs.statSync(file).size;
  if (size < offset) offset = 0;                                   // transcript rewritten
  if (size === offset) return offset;
  const fd = fs.openSync(file, 'r'), buf = Buffer.alloc(size - offset);
  try { fs.readSync(fd, buf, 0, buf.length, offset); } finally { fs.closeSync(fd); }
  const text = buf.toString('utf8'), end = text.lastIndexOf('\n') + 1;   // whole lines only
  for (const line of text.slice(0, end).split('\n')) if (line) onLine(line);
  return offset + Buffer.byteLength(text.slice(0, end), 'utf8');
}

// Runs a hook: JSON on stdin, fn's answer (or nothing) on stdout. An error never reaches the tool call.
function runHook(event, fn) {
  let raw = '';
  process.stdin.on('data', d => { raw += d; });
  process.stdin.on('end', () => {
    try {
      const out = fn(JSON.parse(raw), dataDir());
      if (out) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, ...out } }));
    } catch {}
    process.exitCode = 0;
  });
}

module.exports = { loadsOrkestra, safeId, stateFile, loadState, readNew, runHook };
