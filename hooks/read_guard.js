#!/usr/bin/env node
// Orkestra read guard (PreToolUse hook on Read, Bash and PowerShell). In a session that loaded the orkestra
// skill it stops two reads the conductor makes itself although the written rule says to delegate them:
// opening an image, and reading more than MAX_LINES lines of source code in one call. What such a read
// costs is not its size but that every later call re-reads it.
//
// Free: subagents (their calls carry agent_id, the conductor's never do), sessions without orkestra, short
// ranges, output that is filtered (`cat x | grep y`), files that are not source code, .orkestra/ and
// board/AGENTS/CLAUDE.md. A shell command it cannot read with certainty (variables, globs, loops) passes.
// Way through: the same call again within PASS_MINUTES passes once, so the conductor is never locked out.
// audit_run.js counts blocks and passes from the transcript (it looks for MARK).
// It never fails a call: on any error, or when it can't note the block, the call goes ahead.
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { loadsOrkestra, safeId, stateFile, loadState, readNew, runHook } = require('./transcript.js');

const MAX_LINES = 80, PASS_MINUTES = 10;
const READ_LIMIT = 2000;                         // what Read returns when no limit is given
const WIDE = 100;                                // lines cut to fewer characters than this are an outline, not a read
const MARK = 'Orkestra read guard:';
const IMAGE = /\.(png|jpe?g|gif|webp|bmp)$/i;
const SOURCE = /\.([mc]?[jt]sx?|py|gd|cs|c|cc|cpp|h|hpp|rs|go|java|kts?|swift|rb|php|vue|svelte|css|scss|less|html?|sql|sh|ps1|lua|dart|tscn|gdshader|glsl|hlsl)$/i;
const FREE = /(^|[\\/])\.orkestra[\\/]|(^|[\\/])(board|AGENTS|CLAUDE)\.md$/i;

const isSource = p => SOURCE.test(p) && !FREE.test(p);

// An absolute path, or null when it can't be known. Git Bash writes C:\x as /c/x.
function resolve(p, cwd) {
  if (/^~(?=[\\/]|$)/.test(p)) p = os.homedir() + p.slice(1);
  if (process.platform === 'win32') p = p.replace(/^\/([a-z])(?=\/|$)/i, '$1:');
  if (path.isAbsolute(p)) return p;
  return cwd ? path.resolve(cwd, p) : null;
}

function countLines(file) {
  const buf = fs.readFileSync(file);
  let n = 0;
  for (let i = buf.indexOf(10); i >= 0; i = buf.indexOf(10, i + 1)) n++;
  return buf.length && buf[buf.length - 1] !== 10 ? n + 1 : n;
}

// --- shell -----------------------------------------------------------------------------------------------

// Splits a command into pipelines of stages: [[{ args: [{ t, dyn }], out }]]. dyn = holds a variable or glob.
// out = stdout goes to a file. What follows `||` is left out: it runs only when the first command failed.
// Returns null for anything that needs a real shell to understand.
function parse(cmd, ps) {
  const pipelines = [[]];
  let stage = { args: [], out: false }, tok = null, redirect = null, piped = false, fallback = false;
  const add = (c, dyn) => { tok = tok || { t: '', dyn: false }; tok.t += c; if (dyn) tok.dyn = true; };
  const endTok = () => {
    if (!tok) return;
    if (redirect === 'in') stage.args.push({ ...tok, input: true });
    else if (!redirect) stage.args.push(tok);
    redirect = null; tok = null;
  };
  const endStage = () => { endTok(); if (stage.args.length && !fallback) pipelines[pipelines.length - 1].push(stage); stage = { args: [], out: false }; };
  const endPipeline = () => { endStage(); if (pipelines[pipelines.length - 1].length) pipelines.push([]); };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i], next = cmd[i + 1];
    if (c === "'") {
      const end = cmd.indexOf("'", i + 1);
      if (end < 0) return null;
      add(cmd.slice(i + 1, end)); i = end;
    } else if (c === '"') {
      add('');
      for (i++; cmd[i] !== '"'; i++) {
        if (i >= cmd.length) return null;
        if (cmd[i] === '$' && cmd[i + 1] === '(') return null;
        if (cmd[i] === '`') { if (!ps) return null; i++; add(cmd[i] || ''); }
        else if (!ps && cmd[i] === '\\' && /["\\$`]/.test(cmd[i + 1] || '')) add(cmd[++i]);
        else add(cmd[i], cmd[i] === '$');
      }
    } else if (c === '`') { if (!ps) return null; i++; if (cmd[i] === '\r') i++; if (cmd[i] !== '\n') add(cmd[i] || ''); }
    else if (c === '\\' && !ps) { i++; if (cmd[i] === '\r') i++; if (cmd[i] !== '\n') add(cmd[i] || ''); }
    else if (c === '$' && next === '{') { const end = cmd.indexOf('}', i); if (end < 0) return null; add(cmd.slice(i, end + 1), true); i = end; }
    else if (/[(){}]/.test(c)) return null;
    else if (c === '#' && !tok) { while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++; }
    else if (c === '<') { if (next === '<') return null; endTok(); redirect = 'in'; }
    else if (c === '>') {
      const fd = tok && /^[\d*]$/.test(tok.t) ? tok.t : ''; if (fd) tok = null; else endTok();
      if (fd === '' || fd === '1' || fd === '*') stage.out = true;
      if (next === '>') i++;
      if (cmd[i + 1] === '&') { i++; while (/[\d-]/.test(cmd[i + 1] || '')) i++; } else redirect = 'out';
    } else if (c === '&' && next === '>') { endTok(); }
    else if (c === '|' && next !== '|') { endStage(); piped = true; if (next === '&') i++; continue; }
    else if (c === '\n' && !tok && !stage.args.length && (piped || fallback)) continue;   // `cat x |` goes on in the next line
    else if (/[;&|\n]/.test(c)) { if (next === c) i++; endPipeline(); fallback = c === '|'; }
    else if (/\s/.test(c) || (ps && c === ',')) endTok();
    else add(c, /[$*?[\]]/.test(c));
    if (tok) piped = false;
  }
  endPipeline();
  return pipelines.filter(p => p.length);
}

const inRange = (from, to, total) => Math.max(0, Math.min(to, total) - Math.max(from, 1) + 1);

// `10,200p;250p` -> [[10,200],[250,250]]; `40q` ends at line 40; null for a script that does anything else.
function sedRanges(script) {
  const out = [];
  let quit = Infinity;
  for (const part of script.split(/[;\n]/).map(s => s.trim()).filter(Boolean)) {
    if (/^\d+q$/.test(part)) { quit = Math.min(quit, parseInt(part, 10)); continue; }
    if (part === 'p') { out.push([1, Infinity]); continue; }
    const m = part.match(/^(\d+|\$)(?:\s*,\s*(\+?\d+|\$))?\s*p$/);
    if (!m) return null;
    if (m[1] === '$') { out.push([Infinity, Infinity]); continue; }
    const from = +m[1], to = m[2] === undefined ? from : m[2] === '$' ? Infinity : m[2][0] === '+' ? from + +m[2] : +m[2];
    out.push([from, to]);
  }
  return out.length ? out.map(([f, t]) => [f, Math.min(t, quit)]) : null;
}

function awkRanges(script) {
  const m = script.trim().match(/^([^{}]*?)\s*(\{\s*print(?:\s+\$0|\s+F?NR[^{}]*\$0)?\s*;?\s*\})?$/);
  if (!m) return null;
  const cond = m[1].replace(/\s+/g, '').replace(/FNR/g, 'NR');
  if (cond === '1' || (!cond && m[2])) return [[1, Infinity]];
  let r = cond.match(/^NR==(\d+),NR==(\d+)$/); if (r) return [[+r[1], +r[2]]];
  let from = 1, to = Infinity;
  for (const part of cond.split('&&')) {
    r = part.match(/^NR(>=|<=|==|>|<)(\d+)$/); if (!r) return null;
    const n = +r[2];
    if (r[1] === '>=') from = n; else if (r[1] === '>') from = n + 1; else if (r[1] === '<=') to = n; else if (r[1] === '<') to = n - 1; else from = to = n;
  }
  return [[from, to]];
}

// One command of a pipeline as { files, take, joined }: take(lines) = how many of a file's lines it prints;
// joined = it numbers the lines of all its files as one text (sed, awk's NR).
// null when it isn't a plain reader, so its output is something else than the file.
function reader(stage, ps) {
  if (!stage.args.length || stage.args[0].dyn) return null;
  const name = path.basename(stage.args[0].t).toLowerCase().replace(/\.exe$/, '');
  const args = stage.args.slice(1).filter(a => a.t !== '--'), files = [], ALL = n => n;
  const ranges = list => list && (n => list.reduce((a, [f, t]) => a + inRange(f === Infinity ? n : f, t, n), 0));
  if (ps && /^(get-content|gc|cat|type)$/.test(name)) {
    let take = ALL;
    for (let i = 0; i < args.length; i++) {
      const a = args[i].t;
      if (!/^-[a-z]/i.test(a)) files.push(args[i]);
      else if (/^-(totalcount|head|first)$/i.test(a)) { const k = +args[++i]?.t; take = n => Math.min(n, k); }
      else if (/^-(tail|last)$/i.test(a)) { const k = +args[++i]?.t; take = n => Math.min(n, k); }
      else if (/^-(encoding|erroraction|ea|delimiter|readcount)$/i.test(a)) i++;
      else if (!/^-(path|literalpath|raw|force)$/i.test(a)) return null;
    }
    return { files, take };
  }
  if (ps && /^(select-object|select)$/.test(name)) {
    let first = Infinity, skip = 0;
    for (let i = 0; i < args.length; i++) {
      if (/^-(first|last)$/i.test(args[i].t)) first = +args[++i]?.t;
      else if (/^-skip$/i.test(args[i].t)) skip = +args[++i]?.t;
      else return null;
    }
    return { files, take: n => Math.min(Math.max(0, n - skip), first) };
  }
  if (ps && /^out-(string|host)$/.test(name)) return { files, take: ALL };
  if (/^(cat|nl)$/.test(name)) {
    for (const a of args) if (!/^-./.test(a.t)) files.push(a);
    return { files, take: ALL };
  }
  if (name === 'cut') {                                             // `| cut -c1-900` keeps every line
    const m = args.length === 1 && args[0].t.match(/^-c1?-(\d+)$/);
    return m && +m[1] >= WIDE ? { files, take: ALL } : null;
  }
  if (name === 'head' || name === 'tail') {
    let v = '10';
    for (let i = 0; i < args.length; i++) {
      const a = args[i].t, m = a.match(/^(?:-n|--lines=|-)([+-]?\d+)$/);
      if (m) v = m[1];
      else if (a === '-n' || a === '--lines') v = args[++i]?.t || '';
      else if (/^-[qv]$/.test(a)) continue;
      else if (/^-./.test(a)) return null;                          // -c bytes, -f follow
      else files.push(args[i]);
    }
    const k = Math.abs(+v);
    if (!/^[+-]?\d+$/.test(v)) return null;
    if (name === 'head') return { files, take: v[0] === '-' ? n => Math.max(0, n - k) : n => Math.min(n, k) };
    return { files, take: v[0] === '+' ? n => inRange(k, Infinity, n) : n => Math.min(n, k) };
  }
  if (name === 'sed') {
    let quiet = false, script = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i].t;
      if (/^(-n|--quiet|--silent)$/.test(a)) quiet = true;
      else if (/^-[nEr]*e$/.test(a)) { if (a.includes('n')) quiet = true; script = (script ? script + ';' : '') + (args[++i]?.t || ''); }
      else if (/^-[nEr]+$/.test(a)) { if (a.includes('n')) quiet = true; }
      else if (/^-./.test(a)) return null;
      else if (script === null) script = a;
      else files.push(args[i]);
    }
    const take = quiet && script !== null && ranges(sedRanges(script));
    return take ? { files, take, joined: true } : null;
  }
  if (/^[gm]?awk$/.test(name)) {
    let script = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i].t;
      if (/^-[Fv]$/.test(a)) i++;
      else if (/^-./.test(a)) { if (!/^-[Fv]/.test(a)) return null; }
      else if (script === null) script = a;
      else files.push(args[i]);
    }
    const take = script !== null && ranges(awkRanges(script));
    return take ? { files, take, joined: !/FNR/.test(script) } : null;
  }
  return null;
}

// Source lines a shell command would print: { lines, file } (file = the first one read).
function shellLines(cmd, cwd, ps) {
  let lines = 0, file = null;
  const pipelines = parse(cmd, ps) || [];
  if (pipelines.some(p => /^(for|foreach|while|until|if|case|switch|function)$/i.test(p[0].args[0].t))) return { lines, file };
  for (const stages of pipelines) {
    const head = stages[0].args;
    if (/^(cd|pushd|set-location|sl|chdir)$/i.test(head[0].t)) {
      const to = head.slice(1).find(a => !/^-/.test(a.t));
      cwd = to && !to.dyn ? resolve(to.t, cwd) : null;
      continue;
    }
    const read = stages.map(s => s.out ? null : reader(s, ps));
    if (read.some(r => !r) || read.slice(1).some(r => r.files.length)) continue;
    // A command that names files ignores its input: `cat a.js < b.js` prints a.js.
    const named = read[0].files.filter(f => !f.input), counts = [];
    let first = null;
    for (const f of named.length ? named : read[0].files.slice(-1)) {
      const p = !f.dyn && isSource(f.t) && resolve(f.t, cwd);
      if (!p || FREE.test(p)) continue;
      try { counts.push(countLines(p)); first = first || p; } catch {}
    }
    const sum = list => list.reduce((a, b) => a + b, 0);
    if (read[0].joined && named.length > 1 && counts.length < named.length) continue;   // where the source starts is unknown
    let n = read[0].joined ? read[0].take(sum(counts)) : sum(counts.map(read[0].take));
    for (const r of read.slice(1)) n = r.take(n);
    if (n > 0) { lines += n; file = file || first; }
  }
  return { lines, file };
}

// --- decision --------------------------------------------------------------------------------------------

// The costly read this call would make, or null: { image } or { lines }, with the file.
function costlyRead(tool, input, cwd) {
  if (tool === 'Read') {
    const file = resolve(String(input.file_path || ''), cwd);
    if (!file) return null;
    if (IMAGE.test(file)) return { image: true, file };
    const limit = Number(input.limit) || READ_LIMIT;
    if (!isSource(file) || limit <= MAX_LINES) return null;
    const lines = Math.min(limit, countLines(file) - (Math.max(1, Number(input.offset) || 1) - 1));
    return lines > MAX_LINES ? { lines, file } : null;
  }
  if ((tool !== 'Bash' && tool !== 'PowerShell') || input.run_in_background) return null;   // a background run prints to a file
  const r = shellLines(String(input.command || ''), cwd, tool === 'PowerShell');
  return r.lines > MAX_LINES ? r : null;
}

// The same call again = the same tool on the same target; a reworded description doesn't matter.
const callKey = (tool, i) => crypto.createHash('sha1').update(JSON.stringify(tool === 'Read'
  ? [tool, i.file_path, i.offset ?? null, i.limit ?? null] : [tool, String(i.command || '').trim()])).digest('hex').slice(0, 16);

function message(r) {
  const name = path.basename(r.file);
  const what = r.image
    ? `the conductor doesn't open images (${name}). Send it to the user, or have the designer (visual-check) or the verifier look and answer in a line.`
    : `this would put ${r.lines} lines of source into the conductor's context (${name}; limit ${MAX_LINES} per call). Narrow it: grep for the name, then read a range of up to ${MAX_LINES} lines. Or give the question to a worker or the researcher and take the answer.`;
  return `${MARK} ${what} Every later call would re-read it. If a decision of yours rests on this read, say why in one sentence and repeat exactly this call within ${PASS_MINUTES} minutes: it passes once and the audit counts it.`;
}

function orkestraLoaded(input, dataDir) {
  const st = loadState(stateFile(dataDir, input.session_id));
  let on = st.orkestra === true;
  if (!on) readNew(input.transcript_path, st.offset || 0, line => {
    if (on || !line.includes('orkestra')) return;
    try { on = loadsOrkestra(JSON.parse(line)); } catch {}
  });
  return on;
}

// The reason to refuse this call, or null to let it go ahead.
function guard(input, dataDir, now = Date.now()) {
  if (!input || !input.session_id || input.agent_id) return null;
  try {
    const args = input.tool_input || {};
    const read = costlyRead(input.tool_name, args, input.cwd);
    if (!read || !orkestraLoaded(input, dataDir)) return null;
    // One small file per blocked call: parallel calls run this hook at the same time and must not share one.
    const dir = path.join(dataDir, 'reads', safeId(input.session_id)), note = path.join(dir, callKey(input.tool_name, args));
    let at = NaN;
    try { at = Number(fs.readFileSync(note, 'utf8')); } catch {}
    if (now - at <= PASS_MINUTES * 60_000) {
      // Whoever removes the note has the pass. Gone already: a parallel twin took it. Any other failure
      // (a locked file) must not lock the conductor out.
      try { fs.unlinkSync(note); return null; } catch (e) { if (e.code !== 'ENOENT') return null; }
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(note, String(now));
    return message(read);
  } catch { return null; }
}

if (require.main === module) runHook('PreToolUse', (input, dir) => {
  const reason = guard(input, dir);
  return reason && { permissionDecision: 'deny', permissionDecisionReason: reason };
});

module.exports = { guard, callKey, shellLines, MARK, MAX_LINES, PASS_MINUTES };
