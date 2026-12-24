// node --test tests/scope_check.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { closePart } = require('../skills/orkestra/close_part.js');
const { partsTable, boardCheck } = require('../skills/orkestra/board_check.js');
const { reviewPackage } = require('../skills/orkestra/review_package.js');
const { scopeCheck, describe: lines } = require('../skills/orkestra/scope_check.js');

const ok = { verdict: 'APPROVE', blockers: [], polish: [], goodhart: [], spec: { missing: [], extra: [] } };
const none = { outside: [], deleted_tests: [], generated: [] };

// A repo with a part branch; `surface` is part A's write surface (null = a board without a lane matrix).
function setup(surface = 'src/a.js, test/a.test.js') {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ork-scope-')), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ork-scope-b-'));
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
  const put = files => { for (const [f, t] of Object.entries(files)) { const p = path.join(repo, f); if (t === null) fs.rmSync(p); else { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, t); } } };
  const commit = (files, msg = 'c') => { put(files); g('add', '-A'); g('commit', '-qm', msg); return g('rev-parse', 'HEAD'); };
  g('init', '-q', '-b', 'main'); g('config', 'user.name', 't'); g('config', 'user.email', 't@example.invalid'); g('config', 'commit.gpgsign', 'false');
  const base = commit({ 'src/a.js': 'a\n', 'src/b.js': 'b\n', 'test/a.test.js': 'old test one\nold test two\n', 'test/keep.test.js': 'keep this test\nand this line\n' }, 'base');
  g('checkout', '-qb', 'part-A');
  const board = path.join(dir, 'board.md');
  const lane = surface === null ? '' : `## Lane matrix\n| Part | parallel? | write surface | domain | risk |\n|---|---|---|---|---|\n| A | yes | ${surface} | code | low |\n\n`;
  fs.writeFileSync(board, `# Board\n\n${lane}## Parts\n| Part | owner | state | files | acceptance | commit | evidence |\n|---|---|---|---|---|---|---|\n| A | codex | in-review | x | t |  |  |\n`);
  const text = () => fs.readFileSync(board, 'utf8');
  const check = head => scopeCheck(text(), 'A', base, head, repo);
  const review = (head, v = ok, name = 'A', from = base) => { const p = reviewPackage(dir, name, from, head, repo); fs.writeFileSync(path.join(dir, `review-${name}.json`), JSON.stringify(v)); return p; };
  const close = (head, o = {}) => { g('checkout', '-q', 'main'); return closePart(board, 'A', { repo, review: path.join(dir, 'review-A.json'), commits: [head], ...o }); };
  return { repo, dir, g, base, commit, board, check, review, close, row: () => partsTable(text())[0] };
}

// [surface, changed file, inside?] rows, all in one repo: one commit on base per distinct file.
function checkSurfaces(cases) {
  const s = setup(), heads = new Map();
  const board = surface => `| Part | parallel? | write surface | domain | risk |\n|---|---|---|---|---|\n| A | yes | ${surface} | code | low |\n`;
  for (const [surface, file, inside] of cases) {
    if (!heads.has(file)) { s.g('reset', '-q', '--hard', s.base); heads.set(file, s.commit({ [file]: 'changed\n' })); }
    assert.deepStrictEqual(scopeCheck(board(surface), 'A', s.base, heads.get(file), s.repo).outside, inside ? [] : [file], `${surface} -> ${file}`);
  }
}

test('a change inside the write surface is clean, and closes as before', () => {
  const s = setup(), h = s.commit({ 'src/a.js': 'new\n', 'test/a.test.js': 'old test one\nold test two\nnew\n' });
  assert.deepStrictEqual(s.check(h), none);
  assert.strictEqual(s.review(h).scope, undefined);
  const r = s.close(h);
  assert.strictEqual(r.code, 0, JSON.stringify(r.out));
  assert.strictEqual(s.row().evidence, 'review=review-A.json');
});

test('a file outside the surface holds an approved merge until its reason is given', () => {
  const s = setup(), h = s.commit({ 'src/a.js': 'new\n', 'src/b.js': 'sneaky\n' });
  const p = s.review(h);
  assert.deepStrictEqual(p.scope, ['outside the write surface: src/b.js']);
  assert.match(fs.readFileSync(p.file, 'utf8'), /# Scope check[^\n]*\noutside the write surface: src\/b\.js/);
  const main = s.g('rev-parse', 'main');
  let r = s.close(h);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.verdict, 'OUT_OF_SCOPE');
  assert.deepStrictEqual(r.out.outside, ['src/b.js']);
  assert.strictEqual(s.g('rev-parse', 'main'), main);
  assert.strictEqual(s.row().state, 'in-review');
  assert.strictEqual(s.close(h, { acceptScope: ' ' }).code, 2);
  r = s.close(h, { acceptScope: 'b.js re-exports a | user told', checked: 'looked at b' });
  assert.strictEqual(r.code, 0, JSON.stringify(r.out));
  assert.strictEqual(s.row().evidence, 'review=review-A.json accepted-scope=b.js re-exports a / user told checked=looked at b');
  assert.match(r.out.skipped_reviews.join('\n'), /part A: scope findings kept — b\.js re-exports a \/ user told$/);
  assert.strictEqual(boardCheck(s.board, null, s.repo).code, 0);
});

test('accepting the scope never lets a failing review through', () => {
  const s = setup(), h = s.commit({ 'src/b.js': 'x\n' });
  s.review(h, { ...ok, goodhart: ['threshold lowered'] });
  const r = s.close(h, { acceptScope: 'fine' });
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.out.verdict, 'REVISE');
});

test('accepted-scope sits before accepted-extra, so both reasons survive', () => {
  const s = setup(), h = s.commit({ 'src/b.js': 'x\n' });
  s.review(h, { ...ok, spec: { missing: [], extra: ['b.js'] } });
  const r = s.close(h, { acceptScope: 'one', acceptExtra: 'two', checked: 'three' });
  assert.strictEqual(r.code, 0, JSON.stringify(r.out));
  assert.strictEqual(s.row().evidence, 'review=review-A.json accepted-scope=one accepted-extra=two checked=three');
  assert.match(r.out.skipped_reviews.join('\n'), /spec\.extra kept — two\n.*scope findings kept — one$/);
});

test('a deleted test is caught even inside the surface and without any reviewer noticing', () => {
  const s = setup('src/, test/'), h = s.commit({ 'test/keep.test.js': null });
  assert.deepStrictEqual(s.check(h), { ...none, deleted_tests: ['test/keep.test.js'] });
  s.review(h);
  assert.strictEqual(s.close(h).out.verdict, 'OUT_OF_SCOPE');
});

test('a test deleted and then restored is clean, and so is a rename to another test name', () => {
  const s = setup('src/, test/');
  s.commit({ 'test/keep.test.js': null });
  assert.deepStrictEqual(s.check(s.commit({ 'test/keep.test.js': 'keep this test\nand this line\n' })), none);
  s.g('mv', 'test/keep.test.js', 'test/kept.test.js');
  assert.deepStrictEqual(s.check(s.commit({})), none);
  s.g('mv', 'test/kept.test.js', 'src/kept.txt');               // no longer runs as a test
  assert.deepStrictEqual(s.check(s.commit({})).deleted_tests, ['test/keep.test.js']);
});

test('the re-review package holds only the fix, but the close judges the whole part', () => {
  const s = setup(), one = s.commit({ 'src/b.js': 'x\n' }), two = s.commit({ 'src/a.js': 'fixed\n' });
  s.review(one, { ...ok, verdict: 'REVISE', blockers: ['x'] });
  assert.strictEqual(s.review(two, ok, 'A-2', one).scope, undefined);
  const r = s.close(two, { review: path.join(s.dir, 'review-A-2.json') });
  assert.deepStrictEqual(r.out.outside, ['src/b.js']);
});

test('generated files are named once, as generated; a tracked one that only changed is not', () => {
  const s = setup('src/');
  assert.deepStrictEqual(s.check(s.commit({ 'src/__pycache__/a.pyc': 'x', 'node_modules/x/i.js': 'x' })), { ...none, generated: ['node_modules/x/i.js', 'src/__pycache__/a.pyc'] });
  const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`node_modules/m${i}.js`, 'x']));
  const h = s.commit(many);
  assert.match(lines(s.check(h))[0], / and 14 more$/);
  s.review(h);
  const r = s.close(h);
  assert.strictEqual(r.out.generated.length, 9);
  assert.strictEqual(r.out.generated[8], '… 14 more');
});

test('surfaces: folders, globs, bare names, notes and a manifest\'s lockfile', () => {
  const cases = [['src/', 'src/deep/x.js', true], ['src/*.js', 'src/x.js', true], ['`src/{x,y}.js`', 'src/x.js', true], ['Makefile', 'Makefile', true], ['src', 'src/x.js', true],
    ['package.json', 'package-lock.json', true], ['web/package.json', 'package-lock.json', false], ['src/a.js (not src/b.js)', 'src/b.js', false], ['src/a.js', 'src/a.js.bak', false], ['./SRC/A.js', 'src/a.js', true]];
  checkSurfaces(cases.map(([surface, ...rest]) => [/[./]/.test(surface) ? surface : `${surface}, docs/`, ...rest]));
});

test('a separator or a glob without a folder does not open the whole repo', () => {
  const cases = [['src/a.js / test/a.test.js', 'src/b.js', false], ['`src/a.js` / `test/a.test.js`', 'test/a.test.js', true], ['src/a.js, *.md', 'src/b.js', false], ['src/a.js, *.md', 'README.md', true],
    ['src/a.js, **/*.test.js', 'src/b.js', false], ['src/a.js, **/*.test.js', 'lib/deep/x.test.js', true], ['src/a.js, **/*.test.js', 'x.test.js', true], ['src/a.js, *', 'src/b.js', false],
    ['**/fixtures/', 'lib/fixtures/deep/x.txt', true], ['`{src,lib}/a.js`', 'lib/a.js', true], ['`{src,lib}/a.js`', 'src/b.js', false], ['src/a.js, **', 'lib/x.js', true], ['.', 'lib/x.js', true], ['./', 'lib/x.js', true],
    ['*', 'src/b.js', false], ['*', 'x.js', true], ['`{README.md,src/*.js}`', 'src/secret.py', false], ['`{README.md,src/*.js}`', 'src/b.js', true], ['src/{a,b}.js', 'src/b.js', true], ['none', 'src/b.js', true],
    ['src/a.js, **/*.test.[jt]s', 'lib/x.test.js', true], ['src/a.js, **/*.test.[jt]s', 'lib/x.test.py', false]];
  checkSurfaces(cases);
});

test('a side branch merged into the part is the part\'s work: its commits would be merged too', () => {
  const s = setup();
  s.g('checkout', '-qb', 'side'); s.commit({ 'src/b.js': 'sneaky\n' });
  s.g('checkout', '-q', 'part-A'); s.commit({ 'src/a.js': 'new\n' }); s.g('merge', '-q', '--no-edit', 'side');
  const h = s.g('rev-parse', 'HEAD');
  s.review(h);
  const r = s.close(h);
  assert.strictEqual(r.out.verdict, 'OUT_OF_SCOPE', JSON.stringify(r.out));
  assert.deepStrictEqual(r.out.outside, ['src/b.js']);
});

test('a side branch merged with "-s ours" is still seen: its commits are picked one by one', () => {
  const s = setup();
  s.g('checkout', '-qb', 'side'); s.commit({ 'src/b.js': 'sneaky\n' });
  s.g('checkout', '-q', 'part-A'); s.commit({ 'src/a.js': 'new\n' }); s.g('merge', '-q', '--no-edit', '-s', 'ours', 'side');
  const h = s.g('rev-parse', 'HEAD');
  s.g('checkout', '-q', 'main');
  assert.deepStrictEqual(s.check(h).outside, ['src/b.js']);
});

test('test cases removed, commented out or skipped inside a file that stays hold the merge', () => {
  const js = n => Array.from({ length: n }, (_, i) => `test('case ${i}', () => { check(${i}); });\n`).join('');
  const s = setup('src/, test/, tests/');
  const base = s.commit({ 'test/keep.test.js': js(4), 'tests/test_x.py': 'def test_one():\n    pass\n\n\ndef test_two():\n    pass\n' });
  const check = h => scopeCheck(fs.readFileSync(s.board, 'utf8'), 'A', base, h, s.repo).fewer_tests;
  const back = () => s.g('reset', '-q', '--hard', base);
  const h = s.commit({ 'test/keep.test.js': js(3) });
  assert.deepStrictEqual(check(h), ['test/keep.test.js (4 -> 3)']);
  s.review(h, ok, 'A', base);
  const r = s.close(h);
  assert.strictEqual(r.out.verdict, 'OUT_OF_SCOPE'); assert.deepStrictEqual(r.out.fewer_tests, ['test/keep.test.js (4 -> 3)']);
  s.g('checkout', '-q', 'part-A'); back();
  assert.deepStrictEqual(check(s.commit({ 'test/keep.test.js': js(4).replace("test('case 1'", "test.skip('case 1'") })), ['test/keep.test.js (4 -> 3)']); back();
  assert.deepStrictEqual(check(s.commit({ 'test/keep.test.js': js(4).replace("test('case 1'", "// test('case 1'") })), ['test/keep.test.js (4 -> 3)']); back();
  assert.deepStrictEqual(check(s.commit({ 'tests/test_x.py': 'import pytest\n\n\n@pytest.mark.skip\ndef test_one():\n    pass\n\n\ndef test_two():\n    pass\n' })), ['tests/test_x.py (2 -> 1)']); back();
  assert.strictEqual(check(s.commit({ 'test/keep.test.js': js(2), 'test/moved.test.js': js(2) })), undefined, 'moved to another file'); back();
  assert.strictEqual(check(s.commit({ 'test/keep.test.js': js(5) })), undefined); back();
  assert.deepStrictEqual(check(s.commit({ 'test/keep.test.js': js(4).replace("test('case 1', ", "test('case 1', { skip: true }, ") })), ['test/keep.test.js (4 -> 3)']); back();
  assert.strictEqual(check(s.commit({ 'test/keep.test.js': `describe('g', () => { ${js(4).replace(/\n/g, ' ')}});\n` })), undefined, 'only reformatted'); back();
  assert.deepStrictEqual(check(s.commit({ 'test/keep.test.js': js(4).replace("test('case 1', ", "test('case 1', {\n  skip: true,\n}, ") })), ['test/keep.test.js (4 -> 3)']); back();
  assert.strictEqual(check(s.commit({ 'test/keep.test.js': js(4).replace('check(1)', "save('x', { skip: true })") })), undefined, 'an option of the code under test'); back();
  const old = s.commit({ 'test/keep.test.js': js(4) + "// describe('old', () => { test('old', () => {}); });\n" });
  assert.strictEqual(scopeCheck(fs.readFileSync(s.board, 'utf8'), 'A', old, s.commit({ 'test/keep.test.js': js(4) }), s.repo).fewer_tests, undefined, 'a comment removed'); back();
  s.g('mv', 'test/keep.test.js', 'test/kept.test.js');
  assert.deepStrictEqual(check(s.commit({ 'test/kept.test.js': js(3) })), ['test/keep.test.js (4 -> 0)'], 'renamed and one lost');
});

test('a fast-forward to main hides no lost test, and a side patch main already has is not the part\'s work', () => {
  const t = n => `test('${n}', () => {});\n`;
  let s = setup('test/');
  const base = s.commit({ 'test/x.test.js': t('one') + t('two') });
  s.g('checkout', '-q', 'main'); s.g('merge', '-q', '--ff-only', 'part-A'); s.commit({ 'test/x.test.js': t('one') + t('two') + t('three') });
  s.g('checkout', '-q', 'part-A'); s.g('merge', '-q', '--ff-only', 'main');
  const h = s.commit({ 'test/x.test.js': t('two') + t('three') });
  s.g('checkout', '-q', 'main');
  assert.deepStrictEqual(scopeCheck(fs.readFileSync(s.board, 'utf8'), 'A', base, h, s.repo).fewer_tests, ['test/x.test.js (3 -> 2)']);

  s = setup();
  s.g('checkout', '-qb', 'side'); const helper = s.commit({ 'src/b.js': 'helper\n' });
  s.g('checkout', '-q', 'part-A'); s.commit({ 'src/a.js': 'new\n' }); s.g('merge', '-q', '--no-edit', 'side');
  const tip = s.g('rev-parse', 'HEAD');
  s.g('checkout', '-q', 'main'); s.commit({ 'docs/x.md': 'x\n' }); s.g('cherry-pick', helper);
  assert.deepStrictEqual(s.check(tip), none);
});

test('a test gained by main in the meantime does not hide one the part removed', () => {
  const s = setup('test/'), t = n => `test('${n}', () => {});\n`, gap = '// gap\n'.repeat(8);
  const base = s.commit({ 'test/x.test.js': t('one') + gap + t('two') });
  s.g('checkout', '-q', 'main'); s.g('merge', '-q', '--ff-only', 'part-A'); s.commit({ 'test/x.test.js': t('one') + gap + t('two') + gap + t('three') });
  s.g('checkout', '-q', 'part-A'); s.g('merge', '-q', '--no-edit', '--no-ff', 'main');
  const h = s.commit({ 'test/x.test.js': gap + t('two') + gap + t('three') });
  assert.deepStrictEqual(scopeCheck(fs.readFileSync(s.board, 'utf8'), 'A', base, h, s.repo).fewer_tests, ['test/x.test.js (3 -> 2)']);
});

test('a board without a lane matrix or a surface is not asked about files, only about tests and caches', () => {
  for (const surface of [null, '']) {
    const s = setup(surface), h = s.commit({ 'src/b.js': 'x\n', 'test/keep.test.js': null });
    assert.deepStrictEqual(s.check(h), { ...none, deleted_tests: ['test/keep.test.js'] });
  }
});

test('files that came in by merging main into the branch are not the part\'s work', () => {
  const s = setup();
  s.commit({ 'src/a.js': 'new\n' });
  s.g('checkout', '-q', 'main'); s.commit({ 'src/b.js': 'someone else\n' });
  s.g('checkout', '-q', 'part-A'); s.g('merge', '-q', '--no-edit', 'main');
  assert.deepStrictEqual(s.check(s.g('rev-parse', 'HEAD')), none);
});

test('paths with spaces and non-ASCII letters are read as they are', () => {
  const s = setup('`src/şema dosyası.js`');
  assert.deepStrictEqual(s.check(s.commit({ 'src/şema dosyası.js': 'x', 'src/öteki.js': 'x' })).outside, ['src/öteki.js']);
});

test('the CLI exits 0 clean, 1 with findings, 2 on bad input; --dry-run reports the same refusal', () => {
  const s = setup(), h = s.commit({ 'src/b.js': 'x\n' });
  const run = (f, ...a) => spawnSync(process.execPath, [path.join(__dirname, '../skills/orkestra', f), ...a], { encoding: 'utf8' });
  let r = run('scope_check.js', s.board, 'A', s.base, h, '--repo', s.repo);
  assert.strictEqual(r.status, 1); assert.deepStrictEqual(JSON.parse(r.stdout).outside, ['src/b.js']);
  assert.strictEqual(run('scope_check.js', s.board, 'A', s.base, s.base, '--repo', s.repo).status, 0);
  assert.strictEqual(run('scope_check.js', s.board, 'A', 'nope', h, '--repo', s.repo).status, 2);
  r = run('review_package.js', s.dir, 'A', s.base, h, '--repo', s.repo);
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /^[^\n]*diff-A\.txt\n$/);              // stdout stays the path alone
  assert.match(r.stderr, /scope check: outside the write surface: src\/b\.js/);
  s.review(h); s.g('checkout', '-q', 'main');
  r = run('close_part.js', s.board, 'A', '--repo', s.repo, '--review', path.join(s.dir, 'review-A.json'), '--commit', h, '--dry-run');
  assert.strictEqual(JSON.parse(r.stdout).verdict, 'OUT_OF_SCOPE');
  r = run('close_part.js', s.board, 'A', '--repo', s.repo, '--review', path.join(s.dir, 'review-A.json'), '--commit', h, '--accept-scope', 'needed');
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
});
