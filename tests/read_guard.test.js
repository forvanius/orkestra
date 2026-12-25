// node --test tests/read_guard.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');
const { guard, shellLines, MARK, MAX_LINES, PASS_MINUTES } = require('../hooks/read_guard.js');
const { guard: handoff } = require('../hooks/handoff_guard.js');

const SKILL = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'orkestra:orkestra' } }] } });
const SLASH = JSON.stringify({ type: 'user', message: { content: '<command-name>/orkestra:orkestra</command-name>' } });
const OTHER = JSON.stringify({ type: 'user', message: { content: 'fix the orkestra script' } });
const body = n => 'x\n'.repeat(n);

// A project whose folder name has a space, with a long source file and a short one.
function setup(transcript = [SKILL]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ork read guard-'));
  const repo = path.join(dir, 'my project'), data = path.join(dir, 'data'), tp = path.join(dir, 't.jsonl');
  const put = (f, text) => { const p = path.join(repo, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  put('src/long.js', body(300)); put('src/short.js', body(MAX_LINES)); put('src/edge.js', body(MAX_LINES + 1)); put('shot.png', 'png');
  fs.writeFileSync(tp, transcript.join('\n') + '\n');
  const call = (tool, input, extra = {}, now) => guard({ session_id: 's1', transcript_path: tp, cwd: repo, tool_name: tool, tool_input: input, ...extra }, data, now);
  return { dir, repo, data, tp, put, call,
    read: (f, o = {}, extra, now) => call('Read', { file_path: path.join(repo, f), ...o }, extra, now),
    bash: (command, extra, now) => call('Bash', { command }, extra, now), ps: (command, extra) => call('PowerShell', { command }, extra) };
}

test('an image is stopped and the message says who should look instead', () => {
  const g = setup();
  for (const f of ['shot.png', 'a.JPG', 'b.jpeg', 'c.webp', 'd.gif', 'e.bmp', '.orkestra/job/capture.png']) {
    const msg = g.read(f);
    assert.ok(msg && msg.startsWith(MARK), f);
    assert.match(msg, /Send it to the user.*visual-check.*verifier/);
  }
});

test('long source through Read is stopped; the line limit is exact', () => {
  const g = setup();
  assert.match(g.read('src/long.js'), /300 lines of source.*long\.js.*grep.*worker or the researcher/);
  assert.match(g.read('src/edge.js'), new RegExp(`${MAX_LINES + 1} lines`));
  assert.strictEqual(g.read('src/short.js'), null);
  assert.match(g.read('src/long.js', { offset: 101, limit: 150 }), /150 lines/);
  assert.strictEqual(g.read('src/long.js', { offset: 101, limit: MAX_LINES }), null);
  assert.strictEqual(g.read('src/long.js', { offset: 250 }), null);            // 51 lines are left
});

test('long source through the shell is stopped', () => {
  const g = setup();
  for (const [cmd, n] of [
    ['cat src/long.js', 300], ['cat -n src/long.js src/short.js', 380], ['cat src/short.js; cat src/short.js', 160],
    ["sed -n '1,200p' src/long.js", 200], ['sed -n 10,120p src/long.js', 111], ["sed -n '200,$p' src/long.js", 101], ["sed -ne '1,50p;100,160p' src/long.js", 111],
    ['head -200 src/long.js', 200], ['head -n 150 src/long.js', 150], ['head --lines=90 src/long.js', 90], ['tail -n +100 src/long.js', 201], ['tail -120 src/long.js', 120],
    ["awk 'NR>=10 && NR<=200' src/long.js", 191], ["awk 'NR==1,NR==90 {print NR\": \"$0}' src/long.js", 90],
    ['cd src && cat long.js', 300], ['cat < src/long.js', 300], ['cat src/long.js 2>/dev/null | head -100', 100], ['cat src/long.js 2>&1', 300], ['cat src/long.js | cut -c1-900', 300],
    ['ls; git status && cat "src/long.js"', 300], ["sed -n 'p' src/long.js", 300], ["sed -n '1,150p' -- src/long.js", 150], ['head -n 100 -- src/long.js', 100],
    ["sed -n '1,200p;120q' src/long.js", 120], ["awk 'FNR<=50' src/long.js src/short.js", 100], ["sed -n '1,100p' src/short.js src/long.js", 100],
    ['cat src/long.js || cat src/short.js; cat src/short.js', 380], ['cat src/long.js |\n  head -100', 100],
  ]) assert.match(g.bash(cmd) || 'passed', new RegExp(` ${n} lines of source`), cmd);
  for (const [cmd, n] of [
    ['Get-Content src/long.js', 300], ['gc -Path "src/long.js" -TotalCount 100', 100], ['Get-Content src/long.js -Tail 90 -Encoding utf8', 90],
    ['Get-Content -Raw src/long.js', 300], ['Get-Content src/long.js | Select-Object -First 120', 120], ['Get-Content src/long.js | Select-Object -Skip 100', 200],
    ['Set-Location src; cat long.js', 300], ['gc src/short.js,src/short.js', 160],
  ]) assert.match(g.ps(cmd) || 'passed', new RegExp(` ${n} lines of source`), cmd);
});

test('free: narrow ranges, filtered output, and commands that do not print the file', () => {
  const g = setup();
  for (const cmd of [
    'cat src/short.js', "sed -n '100,150p' src/long.js", 'head src/long.js', 'tail -n 40 src/long.js', "awk 'NR>=10 && NR<=60' src/long.js",
    'cat src/long.js | grep foo', 'cat src/long.js | wc -l', 'cat src/long.js | head -20', 'cat src/long.js | cut -c1-40', "cat src/long.js | sed -n '5,20p'", 'grep -n foo src/long.js',
    'cat src/long.js > copy.js', 'sed -i s/a/b/ src/long.js', "sed -n '/foo/,/bar/p' src/long.js", 'echo "cat src/long.js"', "git commit -m 'cat src/long.js'",
    'cat missing.js', 'cat $FILE', 'cat src/*.js', 'for f in src/long.js; do cat $f; done', 'x=$(cat src/long.js)', "cat > new.js <<'EOF'\ncat src/long.js\nEOF",
    'cat src/long.js |\n  grep foo', 'head -80 src/long.js || head -80 src/short.js', 'head -80 src/long.js ||\n head -80 src/short.js', 'cat src/short.js < src/long.js',
    "sed -n '1,200p;40q' src/long.js", "sed -n '1,50p' src/long.js src/short.js", "awk 'NR<=50' src/long.js src/short.js", 'for f in a b; do\ncat src/long.js\ndone', 'if true\nthen\ncat src/long.js\nfi',
    'cd "$DIR" && cat src/long.js', '# cat src/long.js', 'cat "src/long.js', 'node src/long.js', '',
  ]) assert.strictEqual(g.bash(cmd), null, cmd);
  for (const cmd of ['Get-Content src/long.js -TotalCount 40', 'Get-Content src/long.js | Select-String foo', '(Get-Content src/long.js).Count', '(gc src/long.js)[10..20]', 'Get-Content src/long.js |\n Select-String foo', 'gc src/long.js | Select-Object -First 30'])
    assert.strictEqual(g.ps(cmd), null, cmd);
  assert.strictEqual(g.bash('cat src/long.js', { tool_input: { command: 'cat src/long.js', run_in_background: true } }), null);
});

test('free: board, job folder, AGENTS/CLAUDE.md and files that are not source code', () => {
  const g = setup();
  for (const f of ['board.md', '.orkestra/job/board.md', '.orkestra/job/A-report.txt', '.orkestra/job/review-A.json', '.orkestra/job/brief-A.txt', '.orkestra/job/probe.js',
    'AGENTS.md', 'CLAUDE.md', 'docs/guide.md', 'data.json', 'LICENSE']) {
    g.put(f, body(500));
    assert.strictEqual(g.read(f), null, f);
    assert.strictEqual(g.bash(`cat "${f}"`), null, f);
  }
  assert.strictEqual(g.call('Edit', { file_path: path.join(g.repo, 'src/long.js') }), null);
  assert.strictEqual(g.call('Grep', { pattern: 'x', path: g.repo }), null);
});

test('subagents are never touched, whatever the session loaded', () => {
  const g = setup(), sub = { agent_id: 'agent-1', agent_type: 'orkestra:worker' };
  assert.strictEqual(g.read('shot.png', {}, sub), null);
  assert.strictEqual(g.read('src/long.js', {}, sub), null);
  assert.strictEqual(g.bash('cat src/long.js', sub), null);
  assert.ok(g.read('shot.png', {}, { agent_type: 'my-agent' }));               // `claude --agent`: still the main thread
});

test('sessions without orkestra are not touched; every way of loading it counts', () => {
  const g = setup([OTHER]);
  assert.strictEqual(g.read('shot.png'), null);
  assert.strictEqual(g.bash('cat src/long.js'), null);
  fs.appendFileSync(g.tp, SKILL + '\n');                                       // loaded later in the session
  assert.ok(g.read('shot.png'));
  assert.ok(setup([SLASH]).read('shot.png'));
});

test('it takes the session state from handoff_guard and never writes it', () => {
  const g = setup([SKILL, OTHER]), file = path.join(g.data, 'handoff', 's1.json');
  assert.ok(g.read('a.png'));
  assert.ok(!fs.existsSync(file));                                             // caught up on its own
  handoff({ session_id: 's1', transcript_path: g.tp }, g.data);
  const before = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(g.tp, '');                                                  // only the state still knows
  assert.ok(g.read('b.png'));
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
});

test('the same call again passes once, then is stopped again', () => {
  const g = setup(), t = 1_000_000_000_000, min = 60_000;
  assert.match(g.read('shot.png', {}, {}, t), /say why in one sentence and repeat exactly this call within 10 minutes/);
  assert.strictEqual(g.read('shot.png', {}, {}, t + min), null);
  assert.ok(g.read('shot.png', {}, {}, t + 2 * min));
  assert.ok(g.read('shot.png', {}, {}, t + (3 + PASS_MINUTES) * min));         // too late: a new block, not a pass
  assert.strictEqual(g.read('shot.png', {}, {}, t + (4 + PASS_MINUTES) * min), null);

  assert.ok(g.bash('cat src/long.js', {}, t));
  assert.ok(g.bash('cat -n src/long.js', {}, t));                              // another call is not a repeat
  assert.ok(g.read('src/long.js', {}, {}, t));
  assert.strictEqual(g.call('Bash', { command: 'cat src/long.js', description: 'reworded' }, {}, t), null);
  assert.strictEqual(g.read('src/long.js', {}, {}, t), null);
  assert.ok(g.read('src/long.js', {}, { session_id: 's2' }, t));               // another session has its own
});

test('several calls stopped at once each pass on their repeat', () => {
  const g = setup();
  for (const f of ['a.png', 'b.png', 'c.png']) assert.ok(g.read(f));
  for (const f of ['c.png', 'a.png', 'b.png']) assert.strictEqual(g.read(f), null, f);
});

test('one note is one pass: a twin that finds it taken is stopped, a locked file never locks out', t => {
  const g = setup(), real = fs.unlinkSync, fail = code => () => { throw Object.assign(new Error(code), { code }); };
  assert.ok(g.read('shot.png'));
  t.mock.method(fs, 'unlinkSync', p => { real(p); fail('ENOENT')(); });
  assert.ok(g.read('shot.png'));
  t.mock.method(fs, 'unlinkSync', fail('EBUSY'));
  assert.strictEqual(g.read('shot.png'), null);
});

test('no block it could not note: then a repeat could never pass', () => {
  const g = setup();
  fs.writeFileSync(g.data, 'a file where the folder should be');
  assert.strictEqual(g.read('shot.png'), null);
});

test('Windows paths: backslashes, a drive letter, Git Bash style', { skip: process.platform !== 'win32' }, () => {
  const g = setup(), p = path.join(g.repo, 'src', 'long.js');
  assert.ok(p.includes('\\') && p.includes(' '));
  assert.ok(g.call('Read', { file_path: p }));
  assert.ok(g.call('Read', { file_path: p.replace(/\\/g, '/') }));
  assert.ok(g.ps(`Get-Content "${p}"`));
  assert.ok(g.ps('gc src\\long.js -Tail 90'));
  assert.ok(g.ps(`Get-Content -LiteralPath '${p}' -TotalCount 100`));
  assert.ok(g.bash(`cat "${p}"`));
  assert.ok(g.bash(`cat '/${p[0].toLowerCase()}${p.slice(2).replace(/\\/g, '/')}'`));
});

test('a path with a space, quoted or escaped', () => {
  const g = setup(), dir = g.dir.replace(/\\/g, '/');
  assert.ok(g.bash(`cat "${dir}/my project/src/long.js"`));
  assert.ok(g.bash(`cat ${(dir + '/my project/src/long.js').replace(/ /g, '\\ ')}`));
  assert.ok(g.bash(`cd '${dir}/my project' && cat src/long.js`));
  assert.ok(g.bash('cat "my project/src/long.js"', { cwd: g.dir }));
});

test('broken input never blocks and never throws', () => {
  const g = setup();
  for (const input of [null, undefined, {}, { session_id: 's1' }, { session_id: 's1', tool_name: 'Read' }, { session_id: 's1', tool_name: 'Read', tool_input: { file_path: 5 } },
    { session_id: 's1', tool_name: 'Read', tool_input: { file_path: 'x.png' } }, { session_id: 's1', tool_name: 'Bash', tool_input: { command: null } }])
    assert.strictEqual(guard(input, g.data), null);
  assert.strictEqual(g.read('shot.png', {}, { transcript_path: path.join(g.dir, 'none.jsonl') }), null);
  assert.strictEqual(g.read('src'), null);
  assert.strictEqual(g.read('src/missing.js'), null);
  fs.writeFileSync(g.tp, 'not json orkestra\n{"half": \n' + SKILL + '\n');
  assert.ok(g.read('shot.png'));
  for (const cmd of ["'", '"', '\\', '|', '>', '<', '&&', '`', '$', 'cat', 'head -n', 'sed -n', 'awk', '\0'])
    for (const ps of [true, false]) assert.strictEqual(shellLines(cmd, g.repo, ps).lines, 0, cmd);
});

test('as a hook process: a deny decision in JSON, silence otherwise, exit 0 always', () => {
  const g = setup(), hook = path.join(__dirname, '..', 'hooks', 'read_guard.js');
  const run = stdin => spawnSync(process.execPath, [hook], { input: stdin, encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_DATA: g.data } });
  const input = { session_id: 's1', transcript_path: g.tp, cwd: g.repo, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(g.repo, 'shot.png') } };
  const denied = run(JSON.stringify(input)), out = JSON.parse(denied.stdout).hookSpecificOutput;
  assert.strictEqual(denied.status, 0);
  assert.strictEqual(out.hookEventName, 'PreToolUse');
  assert.strictEqual(out.permissionDecision, 'deny');
  assert.ok(out.permissionDecisionReason.startsWith(MARK));
  for (const stdin of [JSON.stringify(input), JSON.stringify({ ...input, agent_id: 'a' }), '{broken', '']) {
    const r = run(stdin);
    assert.deepStrictEqual([r.status, r.stdout, r.stderr], [0, '', ''], stdin.slice(0, 40));
  }
});

test('the plugin runs it before Read, Bash and PowerShell, and keeps handoff_guard', () => {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks', 'hooks.json'), 'utf8'));
  assert.strictEqual(hooks.PreToolUse[0].matcher, 'Read|Bash|PowerShell');
  assert.match(hooks.PreToolUse[0].hooks[0].command, /\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/read_guard\.js/);
  assert.match(hooks.PostToolUse[0].hooks[0].command, /handoff_guard\.js/);
});
