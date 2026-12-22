#!/usr/bin/env node
// Orkestra scope check: what a change touched that nobody asked for, read from git instead of trusted to
// the reviewer. review_package.js writes it into the review package (and warns before a review is paid
// for); close_part.js refuses to merge on it unless the conductor passes --accept-scope "<reason>".
//
//   node scope_check.js <board.md> <part> <base> <head> [--repo <dir>]
//
// outside        files the part changed that its write surface in the lane matrix does not cover. A folder
//                covers everything in it and a glob counts as its folder, as in next_parts.js. A lockfile is
//                covered by its manifest (package.json covers package-lock.json). A board without a surface
//                for the part is not asked.
// deleted_tests  test files that existed at base and are gone at head (moved to another test name is fine).
// generated      caches and installed packages the change added (__pycache__, node_modules, .DS_Store ...).
// The net change counts: a test deleted and restored before the merge is not reported.
// Known limit: a test case removed inside a file that stays is not seen here; the reviewer looks for that.
// Prints {ok, outside, deleted_tests, generated}. Exit: 0 = clean, 1 = findings, 2 = bad input.
const fs = require('fs');
const { git } = require('./board_check.js');
const { laneMatrix, normalize } = require('./next_parts.js');

const TEST_FILE = /(^|\/)(tests?|__tests__|specs?)\/(.*\/)?[^/]+\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|cs|php|swift|dart|lua|ex|exs|sh|c|cc|cpp)$|(^|\/)(test_[^/]+\.py|[^/]+_test\.(?:py|go|rb|dart|exs|c|cc|cpp)|[^/]+_spec\.rb|[^/]+[.-](?:test|spec)\.[cm]?[jt]sx?|[^/]+Tests?\.(?:java|kt|cs|php|swift))$/;
const GENERATED = /(^|\/)(__pycache__|node_modules|\.pytest_cache|\.mypy_cache|\.ruff_cache)\/|\.py[co]$|(^|\/)(\.DS_Store|Thumbs\.db)$/;
const LOCKS = { 'package.json': ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb'], 'cargo.toml': ['cargo.lock'], 'pyproject.toml': ['poetry.lock', 'uv.lock'], 'go.mod': ['go.sum'], 'gemfile': ['gemfile.lock'], 'composer.json': ['composer.lock'] };

// The part's write surface as path prefixes; null when the board names none (nothing to compare with).
function surfaceOf(boardText, part) {
  const row = (laneMatrix(boardText || '') || []).find(r => r.part === part);
  if (!row || !row.surface.length) return null;
  // next_parts.js drops words without a dot or slash as notes; `Makefile` or `src` may be real paths, so allow them here.
  const words = row.surfaceText.replace(/\([^()]*\)/g, ' ').split(/[,;`\s]+/).filter(Boolean);
  const out = new Set([...row.surface, ...words].map(p => normalize(p.replace(/[{?[].*$/, '*'))));
  for (const p of [...out]) { const i = p.lastIndexOf('/') + 1; for (const l of LOCKS[p.slice(i)] || []) out.add(p.slice(0, i) + l); }
  return [...out];
}
const covered = (surface, file) => { const f = file.toLowerCase(); return surface.some(s => !s || s === '.' || f === s || f.startsWith(s + '/')); };

function scopeCheck(boardText, part, base, head, repo) {
  const z = r => r.stdout.split('\0').filter(Boolean);
  const diff = git(repo, ['diff', '--name-status', '-M', '-z', base, head]);
  // Only the part's own commits: files that came in by merging main into the branch are not its work.
  const log = git(repo, ['log', '--first-parent', '--no-merges', '--no-renames', '--name-only', '--format=', '-z', `${base}..${head}`]);
  if (diff.status !== 0 || log.status !== 0) return { error: (diff.stderr || log.stderr).trim().split('\n')[0] };
  const own = new Set(z(log).map(f => f.replace(/^\n+/, ''))), surface = surfaceOf(boardText, part);
  const outside = new Set(), deleted_tests = [], generated = [];
  const f = z(diff);
  for (let i = 0; i < f.length;) {
    const s = f[i++][0], from = f[i++], to = s === 'R' || s === 'C' ? f[i++] : from;
    if (!own.has(from) && !own.has(to)) continue;
    if ((s === 'D' || (s === 'R' && !TEST_FILE.test(to))) && TEST_FILE.test(from)) deleted_tests.push(from);
    if (s !== 'D' && s !== 'M' && s !== 'T' && GENERATED.test(to)) { generated.push(to); continue; }
    if (surface) for (const p of s === 'R' ? [from, to] : [to]) if (!covered(surface, p)) outside.add(p);
  }
  return { outside: [...outside], deleted_tests, generated };
}

const hasFindings = r => !!(r.outside.length || r.deleted_tests.length || r.generated.length);
// One line per kind, capped so a committed node_modules does not flood the conductor's context.
function describe(r) {
  const list = a => a.slice(0, 8).join(', ') + (a.length > 8 ? ` and ${a.length - 8} more` : '');
  return [['outside the write surface', r.outside], ['test files deleted', r.deleted_tests], ['generated files added', r.generated]]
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
