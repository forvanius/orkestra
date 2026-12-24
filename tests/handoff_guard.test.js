// node --test tests/handoff_guard.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { guard } = require('../hooks/handoff_guard.js');

const asst = (ctx, id) => JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: 10, cache_read_input_tokens: ctx - 10, cache_creation_input_tokens: 0 } } });
const skill = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'orkestra:orkestra' } }] } });
function setup(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ork-guard-'));
  const tp = path.join(dir, 't.jsonl');
  fs.writeFileSync(tp, lines.join('\n') + '\n');
  const add = l => fs.appendFileSync(tp, l.join('\n') + '\n');
  const run = () => guard({ session_id: 's1', transcript_path: tp }, path.join(dir, 'data'));
  return { add, run };
}

test('silent up to 400 K and in sessions that never used orkestra', () => {
  assert.strictEqual(setup([skill, asst(20_000), asst(400_000)]).run(), null);
  assert.strictEqual(setup([asst(20_000), asst(900_000)]).run(), null);       // big context, but no orkestra
});

test('past 400 K one hint that forces nothing, then silence up to 600 K', () => {
  const g = setup([skill, asst(50_000), asst(401_000)]);
  const msg = g.run();
  assert.match(msg, /~401 K\. This is a hint, not a limit \(that is 600 K\).*break between parts.*Otherwise carry on/);
  assert.doesNotMatch(msg, /Start no new part/);
  g.add([asst(390_000), asst(500_000)]);             // a small dip does not repeat it
  assert.strictEqual(g.run(), null);
  g.add([asst(600_000)]);
  assert.strictEqual(g.run(), null);
  g.add([asst(601_000)]);
  assert.match(g.run(), /context limit/);
  g.add([asst(60_000)]);
  assert.match(g.run(), /just compacted/);
  g.add([asst(410_000)]);
  assert.match(g.run(), /a hint, not a limit/);      // a new round after the compaction
});

test('past 600 K it names both ways on: a sub-session or a compaction', () => {
  const msg = setup([skill, asst(50_000), asst(601_000)]).run();
  assert.match(msg, /~601 K \(limit 600 K\)\. Start no new part/);
  assert.match(msg, /--handoff to pass.*sub-session.*no new worktree.*\/orkestra:orkestra continue from.*\/compact keep the board path/);
});

test('the total counts, wherever the session started', () => {
  assert.match(setup([skill, asst(400_000), asst(610_000)]).run(), /~610 K/);
});

test('warns once past the limit, then again only every 50 K', () => {
  const g = setup([skill, asst(50_000), asst(550_000)]);
  assert.match(g.run(), /a hint/);
  g.add([asst(605_000)]);
  assert.match(g.run(), /~605 K/);
  g.add([asst(640_000)]);
  assert.strictEqual(g.run(), null);                 // no nagging on every call
  g.add([asst(656_000)]);
  assert.match(g.run(), /~656 K/);
});

test('only a real skill load activates it (false positives found on real transcripts)', () => {
  const big = [asst(50_000), asst(700_000)];
  const toolResult = text => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: text }] } });
  for (const noise of [
    toolResult('reference/onboard.md'), toolResult('docs/dizi/ref/board.md'),
    toolResult('node ${CLAUDE_SKILL_DIR}/board_check.js'),
    toolResult('<command-name>/orkestra</command-name>'),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: 'C:/s/job/board.md' } }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'orkestra:measure' } }] } }),
  ]) assert.strictEqual(setup([noise, ...big]).run(), null, noise);
  for (const name of ['orkestra', 'orkestra:orkestra']) {
    const slash = JSON.stringify({ type: 'user', message: { content: `<command-message>x</command-message>\n<command-name>/${name}</command-name>` } });
    assert.match(setup([slash, ...big]).run(), /context limit/, name);
  }
});

test('after a compaction it says once to read the board again, and the limit starts over', () => {
  const g = setup([skill, asst(50_000), asst(620_000)]);
  assert.match(g.run(), /~620 K/);
  g.add([asst(40_000)]);
  assert.match(g.run(), /just compacted.*read the board again/);
  g.add([asst(60_000), asst(390_000)]);
  assert.strictEqual(g.run(), null);
  g.add([asst(605_000)]);
  assert.match(g.run(), /~605 K/);
  const plain = setup([asst(620_000), asst(40_000)]);
  assert.strictEqual(plain.run(), null);             // no orkestra, no advice
});

test('zero-usage lines and an ordinary dip are not a compaction; bad input never throws', () => {
  const g = setup([skill, asst(300_000)]);
  assert.strictEqual(g.run(), null);
  g.add([JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 0 } } }), asst(260_000)]);
  assert.strictEqual(g.run(), null);
  assert.strictEqual(guard({}, os.tmpdir()), null);
});

test('reads only new bytes across calls', () => {
  const g = setup([skill, asst(50_000)]);
  assert.strictEqual(g.run(), null);
  g.add([asst(610_000)]);
  assert.match(g.run(), /context limit/);
  assert.strictEqual(g.run(), null);
});
