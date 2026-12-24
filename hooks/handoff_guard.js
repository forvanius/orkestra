#!/usr/bin/env node
// Orkestra context limit (PostToolUse hook). In a session that loaded the orkestra skill, once the conductor's
// context passes LIMIT it says: start nothing new, bring the board up to date, then move the job to a sub-session
// or have it compacted. It repeats every further STEP. Past SOFT it says once that a break between parts is a
// good moment to move on, and to carry on otherwise. After a compaction it says once: read the board again.
// The total counts, not the growth: it is what every further call re-reads, and it leaves room to wrap up
// before a 1 M window fills. A hook can neither compact nor open a session itself, so it tells the conductor.
//
// Reads only the transcript bytes added since its last call (state per session in the plugin's
// data folder), stays silent in sessions that never loaded orkestra, and never fails the tool call.
const fs = require('fs'), path = require('path'), os = require('os');

const SOFT = 400_000, LIMIT = 600_000, STEP = 50_000;
const COMPACTED = 0.5, WORTH_NOTING = 100_000;   // a context that halves from at least this size was compacted (or cleared)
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

function message(ctx) {
  return `Orkestra context limit: the conductor's context is ~${Math.round(ctx / 1000)} K (limit ${LIMIT / 1000} K). Start no new part and write no new brief. Let running parts finish, bring the board up to date (Next session too) and get board_check.js --handoff to pass. Then, without waiting to be asked, do one of these: `
    + `(1) parts are still open: move the job to a sub-session. If you have a tool that starts a session, use it: fresh context, same checkout and no new worktree (the board is git-ignored), prompt "/orkestra:orkestra continue from <board path>"; from then on change nothing here. Without such a tool, tell the user: "open a new session and say: /orkestra:orkestra continue from <board path>". `
    + `(2) only the close is left, or the next step needs this conversation: ask the user to type "/compact keep the board path <board path>, open decisions and the next action". Every further call re-reads this whole context.`;
}
const softMessage = ctx => `Orkestra: the conductor's context is ~${Math.round(ctx / 1000)} K. This is a hint, not a limit (that is ${LIMIT / 1000} K). At the next break between parts, if nothing is running and the next part doesn't need this conversation, it is a good moment to move on: get board_check.js --handoff to pass and continue in a sub-session ("/orkestra:orkestra continue from <board path>"). Otherwise carry on; never cut a part short for this.`;
const AFTER_COMPACT = 'Orkestra: this context was just compacted. Before the next step read the board again (its Next session section first); the board, not the summary, says what is merged, running and decided.';

function guard(input, dataDir) {
  const { session_id: sid, transcript_path: tp } = input || {};
  if (!sid || !tp || !fs.existsSync(tp)) return null;
  const stateFile = path.join(dataDir, 'handoff', sid.replace(/[^\w-]/g, '') + '.json');
  let st = { offset: 0, orkestra: false, warnedAt: 0, hinted: false, ctx: 0 }, compacted = false;
  try { st = { ...st, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch {}

  const size = fs.statSync(tp).size;
  if (size < st.offset) st = { ...st, offset: 0 };                 // transcript rewritten
  if (size > st.offset) {
    const fd = fs.openSync(tp, 'r'), buf = Buffer.alloc(size - st.offset);
    fs.readSync(fd, buf, 0, buf.length, st.offset); fs.closeSync(fd);
    const text = buf.toString('utf8'), end = text.lastIndexOf('\n') + 1;   // whole lines only
    for (const line of text.slice(0, end).split('\n')) {
      if (!line || (!line.includes('"usage"') && !line.includes('orkestra'))) continue;
      try {
        const j = JSON.parse(line);
        if (!st.orkestra && loadsOrkestra(j)) st.orkestra = true;
        const m = j.type === 'assistant' && j.message, u = m && m.usage;
        if (!u) continue;
        const ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        if (!ctx) continue;                                             // synthetic messages carry zero usage
        if (st.ctx >= WORTH_NOTING && ctx < st.ctx * COMPACTED) compacted = true;
        if (ctx <= LIMIT) st.warnedAt = 0;
        if (ctx <= SOFT * COMPACTED) st.hinted = false;                 // after a compaction, not after a small dip
        st.ctx = ctx;
      } catch {}
    }
    st.offset += Buffer.byteLength(text.slice(0, end), 'utf8');
  }

  let msg = null;
  if (st.orkestra && st.ctx > LIMIT && (!st.warnedAt || st.ctx - st.warnedAt >= STEP)) {
    st.warnedAt = st.ctx; st.hinted = true;
    msg = message(st.ctx);
  } else if (st.orkestra && compacted && st.ctx <= LIMIT) msg = AFTER_COMPACT;
  else if (st.orkestra && st.ctx > SOFT && st.ctx <= LIMIT && !st.hinted) { st.hinted = true; msg = softMessage(st.ctx); }
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(st));
  return msg;
}

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', d => { raw += d; });
  process.stdin.on('end', () => {
    try {
      const dataDir = process.env.CLAUDE_PLUGIN_DATA || path.join(os.tmpdir(), 'orkestra-plugin-data');
      const msg = guard(JSON.parse(raw), dataDir);
      if (msg) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: msg } }));
    } catch {}
    process.exit(0);
  });
}

module.exports = { guard, LIMIT, STEP };
