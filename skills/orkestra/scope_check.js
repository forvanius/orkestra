#!/usr/bin/env node
// Orkestra scope check: what a change touched that nobody asked for, read from git instead of trusted to
// the reviewer. review_package.js writes it into the review package (and warns before a review is paid
// for); close_part.js refuses to merge on it unless the conductor passes --accept-scope "<reason>".
//
//   node scope_check.js <board.md> <part> <base> <head> [--repo <dir>]
//
// outside        files the part changed that its write surface in the lane matrix does not cover. A folder
//                covers everything in it and a glob counts as its folder, as in next_parts.js; a glob with no
//                folder (*.md, **/*.test.js) covers only what it matches. Only "." covers the whole repo. A lockfile is
//                covered by its manifest (package.json covers package-lock.json). A board without a surface
//                for the part is not asked.
// deleted_tests  test files that existed at base and are gone at head (moved to another test name is fine).
// generated      caches and installed packages the change added (__pycache__, node_modules, .DS_Store ...).
// fewer_tests    test files that stay but hold fewer running test cases than at base (removed, commented out or
//                marked skip), when the part's test files together lost cases (moved to another file is fine).
// The net change counts: a test deleted and restored before the merge is not reported.
// Known limit: a case replaced by another one, or a weakened assertion, is not seen here; the reviewer looks for that.
// Prints {ok, outside, deleted_tests, generated} and fewer_tests when there are any. Exit: 0 = clean, 1 = findings, 2 = bad input.
const fs = require('fs');
const { git } = require('./board_check.js');
const { laneMatrix, normalize } = require('./next_parts.js');

const TEST_FILE = /(^|\/)(tests?|__tests__|specs?)\/(.*\/)?[^/]+\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|cs|php|swift|dart|lua|ex|exs|sh|c|cc|cpp)$|(^|\/)(test_[^/]+\.py|[^/]+_test\.(?:py|go|rb|dart|exs|c|cc|cpp)|[^/]+_spec\.rb|[^/]+[.-](?:test|spec)\.[cm]?[jt]sx?|[^/]+Tests?\.(?:java|kt|cs|php|swift))$/;
const GENERATED = /(^|\/)(__pycache__|node_modules|\.pytest_cache|\.mypy_cache|\.ruff_cache)\/|\.py[co]$|(^|\/)(\.DS_Store|Thumbs\.db)$/;
const LOCKS = { 'package.json': ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb'], 'cargo.toml': ['cargo.lock'], 'pyproject.toml': ['poetry.lock', 'uv.lock'], 'go.mod': ['go.sum'], 'gemfile': ['gemfile.lock'], 'composer.json': ['composer.lock'] };

// [a running test case, a mark that stops one] per language. Line starts (in JS also after { or ;), so commented-out cases don't count.
const JS_CASE = '(?:^|[;{])[ \\t]*(?:await[ \\t]+)?(?:test|it)(?:\\.(?:only|concurrent|serial|each|failing))*[ \\t]*[(`]';
const JS = [new RegExp(JS_CASE, 'gm'), new RegExp(JS_CASE + '\\s*([\'"`])(?:\\\\.|(?!\\1)[^\\\\])*\\1\\s*,\\s*\\{[^}]*\\b(?:skip|todo)[ \\t]*:[ \\t]*(?:true|[\'"`])', 'gm')];
const JVM = [/^[ \t]*@(?:Test|ParameterizedTest)\b/gm, /^[ \t]*@(?:Disabled|Ignore)\b/gm];
const CASES = { py: [/^[ \t]*(?:async[ \t]+)?def[ \t]+test/gm, /^[ \t]*@(?:pytest\.mark\.skip\b|(?:unittest\.)?skip\b)/gm], go: [/^func[ \t]+Test\w*\(/gm, null],
  rs: [/^[ \t]*#\[(?:\w+::)?test\b/gm, /^[ \t]*#\[ignore\b/gm], rb: [/^[ \t]*(?:it[ \t]+['"]|def[ \t]+test_)/gm, null], java: JVM, kt: JVM };
const caseCount = (text, file) => {
  const ext = file.split('.').pop().toLowerCase(), [run, stop] = /^[cm]?[jt]sx?$/.test(ext) ? JS : CASES[ext] || [];
  if (run === JS[0]) text = text.replace(/^[ \t]*\/\/.*$/gm, '');
  return run ? Math.max(0, (text.match(run) || []).length - (stop ? (text.match(stop) || []).length : 0)) : 0;
};

// A glob without a leading folder, as a pattern over the whole path.
function globPattern(glob) {
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), g = glob.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
  const tr = t => t.replace(/\*\*\/|\*\*|\*|\?|\{([^{}]*)\}|\[(\w+)\]|[^]/g, (m, alt, set) => m === '**/' ? '(?:.*/)?' : m === '**' ? '.*' : m === '*' ? '[^/]*' : m === '?' ? '[^/]'
    : alt !== undefined ? `(?:${alt.split(',').map(tr).join('|')})` : set ? `(?:[${set}]|${esc(m)})` : esc(m));   // [id] may also be a folder's real name
  const re = tr(g);
  return new RegExp(`^${re}${/[*}][^/]*$/.test(g) ? '' : '(?:/.*)?'}$`);   // a named folder (**/tests) covers what is in it
}

// The part's write surface as path prefixes and patterns; null when the board names none (nothing to compare with).
function surfaceOf(boardText, part) {
  const row = (laneMatrix(boardText || '') || []).find(r => r.part === part);
  if (!row) return null;
  // next_parts.js drops words without a dot or slash as notes and splits at every comma; `Makefile` or `src` may be real
  // paths, and a comma inside {a,b} belongs to the glob, so the cell is read again here.
  const words = row.surfaceText.replace(/\([^()]*\)/g, ' ').match(/(?:\{[^{}]*\}|[^,;`\s])+/g) || [];
  if (!row.surface.length && !words.some(w => w.includes('*'))) return null;
  const whole = row.surface.filter(p => (p.match(/\{/g) || []).length === (p.match(/\}/g) || []).length);
  const out = new Set(), patterns = [];
  for (const p of new Set([...whole, ...words])) {
    if (/^[/\\]+$/.test(p)) continue;                              // "a.js / b.js": a separator
    const folder = normalize(p.replace(/[{?[].*$/, '*'));
    if (folder || !/[*{?[]/.test(p)) out.add(folder); else patterns.push(globPattern(p));   // no folder left must not mean "everything"
  }
  for (const p of [...out]) { const i = p.lastIndexOf('/') + 1; for (const l of LOCKS[p.slice(i)] || []) out.add(p.slice(0, i) + l); }
  return { paths: [...out], patterns };
}
const covered = (surface, file) => { const f = file.toLowerCase(); return surface.paths.some(s => !s || s === '.' || f === s || f.startsWith(s + '/')) || surface.patterns.some(p => p.test(f)); };

function scopeCheck(boardText, part, base, head, repo) {
  const z = r => r.stdout.split('\0').filter(Boolean);
  const diff = git(repo, ['diff', '--name-status', '-M', '-z', base, head]);
  // Only the part's own commits: files that came in by merging main into the branch are not its work. A side branch
  // merged into it is: its commits are not on HEAD yet (the branch close_part.js merges to), so they would be merged too.
  // Run from the part's own branch (review_package.js may be) HEAD holds them, so the side branch shows only at the close.
  const commits = (...sel) => git(repo, ['log', '--no-merges', '--no-renames', '--name-only', '--format=%x01%H', '-z', ...sel]);
  // What HEAD already has, as the same commit or (side branch) the same patch, is not merged again.
  const inHead = git(repo, ['merge-base', '--is-ancestor', head, 'HEAD']).status === 0;
  const log = commits('--first-parent', `${base}..${head}`, ...(inHead ? [] : ['--not', 'HEAD'])), side = commits('--cherry-pick', '--right-only', `HEAD...${head}`, '--not', base);
  const bad = [diff, log, side].find(r => r.status !== 0);
  if (bad) return { error: bad.stderr.trim().split('\n')[0] };
  const own = new Set(), sideOnly = new Set(), touched = new Map();   // touched: commit -> its files
  for (const [r, isSide] of [[log, false], [side, true]]) {
    let sha = null;
    for (let t of z(r)) {
      t = t.replace(/^\n+/, '');
      if (t[0] === '\x01') { sha = t.match(/[0-9a-f]+/)[0]; t = t.slice(1 + sha.length).replace(/^\n+/, ''); if (!touched.has(sha)) touched.set(sha, new Set()); }
      if (!t) continue;
      touched.get(sha).add(t);
      if (isSide && !own.has(t)) sideOnly.add(t);
      own.add(t);
    }
  }
  const surface = surfaceOf(boardText, part);
  const outside = new Set(), deleted_tests = [], generated = [];
  const f = z(diff), seen = new Set();
  for (let i = 0; i < f.length;) {
    const s = f[i++][0], from = f[i++], to = s === 'R' || s === 'C' ? f[i++] : from;
    seen.add(from); seen.add(to);
    if (!own.has(from) && !own.has(to)) continue;
    if ((s === 'D' || (s === 'R' && !TEST_FILE.test(to))) && TEST_FILE.test(from)) deleted_tests.push(from);
    if (s !== 'D' && s !== 'M' && s !== 'T' && GENERATED.test(to)) { generated.push(to); continue; }
    if (surface) for (const p of s === 'R' ? [from, to] : [to]) if (!covered(surface, p)) outside.add(p);
  }
  // The merge can drop a side branch's change (-s ours), but its commits are still cherry-picked one by one.
  if (surface) for (const p of sideOnly) if (!seen.has(p) && !covered(surface, p)) outside.add(p);

  // Counted commit by commit, as they are cherry-picked: tests main gained meanwhile don't hide a loss.
  const casesAt = (rev, file) => { const r = git(repo, ['show', `${rev}:${file}`]); return r.status === 0 ? caseCount(r.stdout, file) : 0; };
  const lost = new Map();
  for (const [sha, files] of touched) for (const p of files) if (TEST_FILE.test(p) && !deleted_tests.includes(p)) lost.set(p, (lost.get(p) || 0) + casesAt(sha + '^', p) - casesAt(sha, p));
  const total = [...lost.values()].reduce((a, n) => a + n, 0);
  const fewer_tests = total > 0 ? [...lost].filter(([, n]) => n > 0).map(([p, n]) => { const now = casesAt(head, p); return `${p} (${now + n} -> ${now})`; }) : [];
  return { outside: [...outside], deleted_tests, generated, ...(fewer_tests.length ? { fewer_tests } : {}) };
}

const hasFindings = r => !!(r.outside.length || r.deleted_tests.length || r.generated.length || r.fewer_tests);
// One line per kind, capped so a committed node_modules does not flood the conductor's context.
function describe(r) {
  const list = a => a.slice(0, 8).join(', ') + (a.length > 8 ? ` and ${a.length - 8} more` : '');
  return [['outside the write surface', r.outside], ['test files deleted', r.deleted_tests], ['generated files added', r.generated], ['test cases removed or skipped', r.fewer_tests || []]]
    .filter(([, a]) => a.length).map(([k, a]) => `${k}: ${list(a)}`);
}

if (require.main === module) {
  const a = process.argv.slice(2), k = a.indexOf('--repo'), repo = k >= 0 ? a.splice(k, 2)[1] : process.cwd();
  if (a.length !== 4 || !repo || !fs.existsSync(a[0])) { console.error('usage: node scope_check.js <board.md> <part> <base> <head> [--repo <dir>]'); process.exit(2); }
  const r = scopeCheck(fs.readFileSync(a[0], 'utf8'), a[1], a[2], a[3], repo);
  if (r.error) { console.error(r.error); process.exit(2); }
  console.log(JSON.stringify({ ok: !hasFindings(r), ...r }));
  process.exit(hasFindings(r) ? 1 : 0);
}

module.exports = { scopeCheck, hasFindings, describe };
