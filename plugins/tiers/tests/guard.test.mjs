import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync, existsSync, cpSync, chmodSync, symlinkSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const GUARD = path.join(here, '..', 'hooks', 'guard.js');

const FULL_BRIEF = `## 목표 (Goal)
Add a --json flag to the CLI so bench results can be piped into jq without scraping.
## 맥락 (Context)
Entry point is scripts/bench.mjs:40 (parseArgs). Output today is printed by printTable at :120. The user rejected a separate subcommand.
## 범위 (Scope)
Touch scripts/bench.mjs and its test only. Do not change the table format. Flag naming is your call.
## 완료 기준 (Done when)
node --test tests/ passes and \`node scripts/bench.mjs --json | jq .runs\` prints an array.`;

function run(input, { cfg, env = {}, dir } = {}) {
  const d = dir || mkdtempSync(path.join(tmpdir(), 'tiers-guard-'));
  if (cfg) writeFileSync(path.join(d, 'delegate.json'), JSON.stringify(cfg));
  const res = spawnSync('node', [GUARD], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, TIERS_DATA_DIR: d, TIERS_DELEGATE: '', ...env },
  });
  let out = null;
  if (res.stdout.trim()) out = JSON.parse(res.stdout);
  return { out, dir: d, status: res.status, stderr: res.stderr };
}

const main = (tool_name, tool_input, extra = {}) => ({
  hook_event_name: 'PreToolUse', session_id: 'sess-1234-abcd', cwd: '/proj', tool_name, tool_input, ...extra,
});
const sub = (tool_name, tool_input) => main(tool_name, tool_input, { agent_id: 'a1', agent_type: 'tiers:worker' });
const ON = { enabled: true, model: 'opus' };
const OFF = { enabled: false, model: 'opus' };
const decision = (r) => r.out?.hookSpecificOutput?.permissionDecision ?? null;

test('delegate off: the hook is silent — edits pass and nothing is pinned', () => {
  const edit = run(main('Edit', { file_path: 'a.js', old_string: 'x'.repeat(500), new_string: 'y'.repeat(500) }), { cfg: OFF });
  assert.equal(edit.out, null);
  assert.equal(edit.status, 0);
  assert.equal(run(main('Write', { file_path: 'a.js', content: 'x' }), { cfg: OFF }).out, null);
  assert.equal(run(main('Bash', { command: 'echo hi > src/out.txt' }), { cfg: OFF }).out, null);
  for (const subagent_type of ['tiers:worker', 'Explore', 'general-purpose']) {
    assert.equal(run(main('Agent', { subagent_type, prompt: 'just do it' }), { cfg: OFF }).out, null, subagent_type);
  }
});

test('delegate on: main Edit above the small-edit limit is denied with a short handoff note', () => {
  const r = run(main('Edit', { file_path: 'a.js', old_string: 'x'.repeat(150), new_string: 'y'.repeat(150) }), { cfg: ON });
  assert.equal(decision(r), 'deny');
  const reason = r.out.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /tiers:worker/);
  assert.match(reason, /\/tiers:delegate off/);
  // short on purpose: the brief template belongs to the brief check, not to every denied edit
  assert.ok(reason.split('\n').length <= 2, `${reason.split('\n').length} lines: ${reason}`);
  assert.ok(reason.length <= 600, `${reason.length} chars: ${reason}`);
  assert.doesNotMatch(reason, /완료 기준|Escape hatches/);
});

test('delegate on: the denied-edit note offers prose in delegate.json as the other way out', () => {
  const r = run(main('Write', { file_path: 'plan.html', content: 'x' }), { cfg: ON });
  assert.equal(decision(r), 'deny');
  const reason = r.out.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /`prose`/);
  assert.match(reason, /delegate\.json/);
  assert.match(reason, /absolute path ending in \//);
  assert.ok(reason.split('\n').length <= 2, `${reason.split('\n').length} lines: ${reason}`);
});

test('delegate on: a small main Edit is allowed; replace_all is not', () => {
  const small = run(main('Edit', { file_path: 'a.js', old_string: 'foo', new_string: 'bar' }), { cfg: ON });
  assert.equal(small.out, null);
  const ra = run(main('Edit', { file_path: 'a.js', old_string: 'foo', new_string: 'bar', replace_all: true }), { cfg: ON });
  assert.equal(decision(ra), 'deny');
  const zero = run(main('Edit', { file_path: 'a.js', old_string: 'foo', new_string: 'bar' }), { cfg: { ...ON, small_edit_chars: 0 } });
  assert.equal(decision(zero), 'deny');
});

test('delegate on: main Write/MultiEdit/NotebookEdit denied, subagent edits pass', () => {
  for (const t of ['Write', 'MultiEdit', 'NotebookEdit']) {
    assert.equal(decision(run(main(t, { file_path: 'a.js', content: 'x' }), { cfg: ON })), 'deny', t);
  }
  assert.equal(run(sub('Write', { file_path: 'a.js', content: 'x' }), { cfg: ON }).out, null);
  assert.equal(run(sub('Edit', { file_path: 'a.js', old_string: 'x'.repeat(900), new_string: '' }), { cfg: ON }).out, null);
});

// non-prose targets on purpose: .md/.txt are the main session's to write (see the prose tests below),
// so a prose extension here would test the prose rule, not the write-op detection this test is about.
test('delegate on: Bash write patterns are denied unless every target is under tmp', () => {
  const denied = [
    "sed -i 's/a/b/' src/app.js",
    "sed -i 's/a/b/'", // the script is not a path, so this has no readable target at all
    'echo hi > src/out.log',
    'echo "hi" > src/x.log',
    'echo x >> notes.log',
    "echo '>' > src/gt.log",
    "cat <<'EOF' > src/new.js\nhello\nEOF",
    'cp /tmp/x.js src/x.js',
    'rm -rf dist',
    'git apply fix.patch',
    'python3 -c "open(\'src/a.py\',\'w\').write(1)"',
    'node -e "require(\'fs\').writeFileSync(\'a.json\', \'{}\')"',
    'printf x | tee src/a.log',
  ];
  for (const c of denied) assert.equal(decision(run(main('Bash', { command: c }), { cfg: ON })), 'deny', c);
  const allowed = [
    'cat src/app.js',
    'git status && git diff --stat',
    'npm test 2>&1 | tail -20',
    'grep -rn TODO src/ > /tmp/todos.txt',
    "cat <<'EOF' > /tmp/probe.json\n{}\nEOF",
    'cp src/a.js /tmp/a.js',
    'mkdir -p /tmp/work',
    'ls > /dev/null 2>&1',
    'node --test tests/',
  ];
  for (const c of allowed) assert.equal(run(main('Bash', { command: c }), { cfg: ON }).out, null, c);
});

test('delegate on: a > inside quotes or ${...} is not a redirect', () => {
  const allowed = [
    'echo "TIERS_DELEGATE=${TIERS_DELEGATE:-<unset>}"',
    "echo 'a > b'",
    'grep -n "=>" src/a.js',
    "awk '$1 > 3' data.txt",
    "printf '%s\\n' \"x>y\"",
    'echo "pipe | and ; and > all quoted"',
  ];
  for (const c of allowed) assert.equal(run(main('Bash', { command: c }), { cfg: ON }).out, null, c);
});

test('delegate on: a heredoc body is data — it neither hides nor fakes a redirect', () => {
  const body = "don't; echo 'x' | tee a > b";
  // the stray quote in the body must not mask the real redirect on the line after EOF
  const hidden = `cat <<'EOF' > /tmp/a\n${body}\nEOF\necho hi > src/x.js`;
  assert.equal(decision(run(main('Bash', { command: hidden }), { cfg: ON })), 'deny');
  // ...and the body's own >, ; and | are not writes
  assert.equal(run(main('Bash', { command: `cat <<'EOF' > /tmp/a\na > b\nEOF` }), { cfg: ON }).out, null);
  assert.equal(run(main('Bash', { command: `cat <<'EOF' > /tmp/a\n${body}\nEOF` }), { cfg: ON }).out, null);
  assert.equal(run(main('Bash', { command: `cat <<-EOF > /tmp/a\n\t${body}\n\tEOF` }), { cfg: ON }).out, null);
  // same heredoc, real target: still denied
  assert.equal(decision(run(main('Bash', { command: `cat <<'EOF' > src/new.js\n${body}\nEOF` }), { cfg: ON })), 'deny');
  assert.equal(decision(run(main('Bash', { command: `cat <<EOF >> notes.log\n${body}\nEOF` }), { cfg: ON })), 'deny');
});

test('delegate on: subagent Bash writes are not touched', () => {
  assert.equal(run(sub('Bash', { command: "sed -i 's/a/b/' src/app.js" }), { cfg: ON }).out, null);
});

test('prose: the main session writes human-facing text itself, at any size and by any tool', () => {
  const long = 'a'.repeat(300);
  assert.equal(run(main('Edit', { file_path: 'README.md', old_string: long, new_string: 'b' }), { cfg: ON }).out, null);
  assert.equal(run(main('Write', { file_path: 'docs/notes.txt', content: long }), { cfg: ON }).out, null);
  assert.equal(run(main('Write', { file_path: 'README.MD', content: long }), { cfg: ON }).out, null); // case-insensitive
  assert.equal(run(main('Bash', { command: 'printf x >> CHANGELOG.md' }), { cfg: ON }).out, null);
  assert.equal(run(main('Bash', { command: "sed -i '' s/a/b/ README.md" }), { cfg: ON }).out, null);
  assert.equal(run(main('Bash', { command: "sed -i 's/a/b/' docs/guide.rst" }), { cfg: ON }).out, null);
  // code is still the worker's
  assert.equal(decision(run(main('Edit', { file_path: 'a.js', old_string: long, new_string: 'b' }), { cfg: ON })), 'deny');
  assert.equal(decision(run(main('Bash', { command: 'printf x >> src/a.js' }), { cfg: ON })), 'deny');
  assert.equal(decision(run(main('Bash', { command: 'cp README.md src/a.js' }), { cfg: ON })), 'deny'); // one non-prose target is enough
});

test('prose: the worker may not write it, and is told where to put the text instead', () => {
  const r = run(sub('Edit', { file_path: 'README.md', old_string: 'x', new_string: 'y' }), { cfg: ON });
  assert.equal(decision(r), 'deny');
  const reason = r.out.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /Docs for the session/);
  assert.ok(reason.split('\n').length <= 2, `${reason.split('\n').length} lines: ${reason}`);
  for (const t of ['Write', 'MultiEdit']) {
    assert.equal(decision(run(sub(t, { file_path: 'docs/handover.md', content: 'x' }), { cfg: ON })), 'deny', t);
  }
  assert.equal(decision(run(sub('Bash', { command: "sed -i '' s/a/b/ README.md" }), { cfg: ON })), 'deny');
  assert.equal(decision(run(sub('Bash', { command: 'echo x > notes.txt' }), { cfg: ON })), 'deny');
  assert.equal(decision(run(sub('Bash', { command: 'printf x | tee docs/a.rst' }), { cfg: ON })), 'deny');
  // code, tests, config and everyday Bash stay the worker's
  assert.equal(run(sub('Write', { file_path: 'src/a.js', content: 'x' }), { cfg: ON }).out, null);
  assert.equal(run(sub('Bash', { command: 'echo x > build.log' }), { cfg: ON }).out, null);
  assert.equal(run(sub('Bash', { command: 'node --test tests/ > /tmp/out' }), { cfg: ON }).out, null);
});

test('prose: a scratch note under tmp is not a document — the worker may write it', () => {
  const allowed = [
    main('Write', { file_path: '/tmp/notes.md', content: 'x' }),
    main('Write', { file_path: '/private/tmp/claude-501/scratchpad/plan.md', content: 'x' }),
    main('Edit', { file_path: '/var/folders/ab/cd/T/draft.txt', old_string: 'a', new_string: 'b' }),
    main('Bash', { command: 'echo x > /tmp/notes.md' }),
    main('Bash', { command: "sed -i '' s/a/b/ /tmp/notes.md" }),
  ];
  for (const i of allowed) assert.equal(run({ ...i, agent_id: 'a1', agent_type: 'tiers:worker' }, { cfg: ON }).out, null, JSON.stringify(i.tool_input));
  // ...but a document in the repo is still denied
  assert.equal(decision(run(sub('Write', { file_path: 'docs/notes.md', content: 'x' }), { cfg: ON })), 'deny');
  assert.equal(decision(run(sub('Bash', { command: 'cp /tmp/notes.md docs/notes.md' }), { cfg: ON })), 'deny');
});

test('prose: the worker side denies only when it is sure — an unknown target passes', () => {
  const pass = [
    'echo x > "$OUT"',            // target is a variable — not readable as prose, so not blocked
    "sed -i 's/a/b/' $FILE",
    'git apply fix.patch',        // unknown targets, none of them readable as prose
    'rm -rf dist',
    "python3 -c \"open('src/a.py','w').write(1)\"",
  ];
  for (const c of pass) assert.equal(run(sub('Bash', { command: c }), { cfg: ON }).out, null, c);
  // an unknown *directory* is still a known prose file
  assert.equal(decision(run(sub('Bash', { command: 'echo x > ${DOC}/a.md' }), { cfg: ON })), 'deny');
});

test('prose: only tiers:worker is held to it — other subagents and an unlabelled one pass', () => {
  for (const agent_type of ['general-purpose', 'tiers:scout', 'Explore']) {
    const r = run(main('Edit', { file_path: 'README.md', old_string: 'x'.repeat(300), new_string: 'y' }, { agent_id: 'a1', agent_type }), { cfg: ON });
    assert.equal(r.out, null, agent_type);
  }
  const unlabelled = run(main('Edit', { file_path: 'README.md', old_string: 'x'.repeat(300), new_string: 'y' }, { agent_id: 'a1' }), { cfg: ON });
  assert.equal(unlabelled.out, null);
});

test('prose: an empty list turns the rule off; a malformed one falls back to the defaults', () => {
  const edit = (cfg) => ({ mainR: run(main('Edit', { file_path: 'README.md', old_string: 'x'.repeat(300), new_string: 'y' }), { cfg }),
    subR: run(sub('Edit', { file_path: 'README.md', old_string: 'x', new_string: 'y' }), { cfg }) });
  const off = edit({ ...ON, prose: [] });
  assert.equal(decision(off.mainR), 'deny');   // back to "the main session doesn't implement"
  assert.equal(off.subR.out, null);
  for (const prose of ['md', ['md'], null, 42]) {
    const r = edit({ ...ON, prose });
    assert.equal(r.mainR.out, null, JSON.stringify(prose));
    assert.equal(decision(r.subR), 'deny', JSON.stringify(prose));
  }
  const custom = edit({ ...ON, prose: ['.MD'] }); // normalised to lower case
  assert.equal(custom.mainR.out, null);
  assert.equal(decision(custom.subR), 'deny');
  assert.equal(run(sub('Edit', { file_path: 'notes.txt', old_string: 'x', new_string: 'y' }), { cfg: { ...ON, prose: ['.md'] } }).out, null);
});

test('prose: a folder entry makes everything under it the main session\'s, whatever the extension', () => {
  const cfg = { ...ON, prose: ['.md', '/x/docs/'] };
  assert.equal(run(main('Write', { file_path: '/x/docs/a.html', content: 'x'.repeat(300) }), { cfg }).out, null);
  assert.equal(run(main('Bash', { command: 'cp foo /x/docs/a.html' }), { cfg }).out, null);
  assert.equal(run(main('Bash', { command: "sed '1d;$d' r > /x/docs/a.html" }), { cfg }).out, null);
  assert.equal(decision(run(main('Write', { file_path: '/x/other/a.html', content: 'x' }), { cfg })), 'deny');
  // ~ is expanded on both sides, so either spelling of the same folder matches
  const home = { ...ON, prose: ['.md', '~/docs/'] };
  assert.equal(run(main('Write', { file_path: path.join(homedir(), 'docs', 'a.html'), content: 'x' }), { cfg: home }).out, null);
  assert.equal(run(main('Write', { file_path: '~/docs/a.html', content: 'x' }), { cfg: home }).out, null);
  assert.equal(decision(run(main('Write', { file_path: path.join(homedir(), 'other', 'a.html'), content: 'x' }), { cfg: home })), 'deny');
});

test('prose: a folder entry is the main session\'s side only — the worker is still held to extensions', () => {
  const cfg = { ...ON, prose: ['.md', '/x/docs/'] };
  assert.equal(run(sub('Write', { file_path: '/x/docs/a.html', content: 'x' }), { cfg }).out, null);
  assert.equal(run(sub('Bash', { command: 'echo x > /x/docs/a.html' }), { cfg }).out, null);
  assert.equal(decision(run(sub('Write', { file_path: '/x/docs/a.md', content: 'x' }), { cfg })), 'deny');
});

test('prose: a folder entry that is not an absolute path ending in / falls back to the defaults', () => {
  for (const prose of [['.md', '/x/docs'], ['.md', 'docs/'], ['.md', '~docs']]) {
    const cfg = { ...ON, prose };
    const label = JSON.stringify(prose);
    // the defaults are back: .txt is prose again even though the list did not name it...
    assert.equal(run(main('Write', { file_path: 'notes.txt', content: 'x'.repeat(300) }), { cfg }).out, null, label);
    // ...and the folder buys nothing
    assert.equal(decision(run(main('Write', { file_path: '/x/docs/a.html', content: 'x' }), { cfg })), 'deny', label);
  }
});

test('prose: the switch still governs it — off means the worker writes prose too', () => {
  assert.equal(run(sub('Edit', { file_path: 'README.md', old_string: 'x', new_string: 'y' }), { cfg: OFF }).out, null);
  assert.equal(run(sub('Bash', { command: 'echo x > README.md' }), { cfg: OFF }).out, null);
  assert.equal(run(sub('Edit', { file_path: 'README.md', old_string: 'x', new_string: 'y' }), { cfg: ON, env: { TIERS_DELEGATE: 'off' } }).out, null);
});

test('pin all: Agent calls without model get the configured model; fork is untouched', () => {
  const r = run(main('Agent', { subagent_type: 'Explore', prompt: 'find callers' }), { cfg: { ...ON, model: 'sonnet' } });
  assert.equal(decision(r), 'allow');
  assert.equal(r.out.hookSpecificOutput.updatedInput.model, 'sonnet');
  assert.equal(r.out.hookSpecificOutput.updatedInput.prompt, 'find callers');
  const explicit = run(main('Agent', { subagent_type: 'Explore', prompt: 'x', model: 'haiku' }), { cfg: ON });
  assert.equal(explicit.out, null);
  const fork = run(main('Agent', { subagent_type: 'fork', prompt: 'x' }), { cfg: ON });
  assert.equal(fork.out, null);
  const w = run(main('Agent', { subagent_type: 'tiers:worker', prompt: FULL_BRIEF, model: 'fable' }), { cfg: ON });
  assert.equal(w.out.hookSpecificOutput.updatedInput.model, 'opus');
});

test('pin worker: only tiers:worker is pinned, and it is pinned even with an explicit model', () => {
  const cfg = { ...ON, pin: 'worker', model: 'opus' };
  assert.equal(run(main('Agent', { subagent_type: 'Explore', prompt: 'x' }), { cfg }).out, null);
  const w = run(main('Agent', { subagent_type: 'tiers:worker', prompt: FULL_BRIEF, model: 'fable' }), { cfg });
  assert.equal(w.out.hookSpecificOutput.updatedInput.model, 'opus');
});

test('unknown pin values (including the retired "off") fall back to all', () => {
  for (const pin of ['off', 'nonsense', null]) {
    const r = run(main('Agent', { subagent_type: 'Explore', prompt: 'x' }), { cfg: { ...ON, pin } });
    assert.equal(r.out?.hookSpecificOutput?.updatedInput?.model, 'opus', String(pin));
  }
});

test('delegate on: worker/general-purpose briefs without the four sections are denied, naming the missing ones', () => {
  const r = run(main('Agent', { subagent_type: 'tiers:worker', prompt: '## Goal\nadd a flag please, you know the one\n## Context\nsee repo' }), { cfg: ON });
  assert.equal(decision(r), 'deny');
  const reason = r.out.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /범위 \(Scope\)/);
  assert.match(reason, /완료 기준 \(Done when\)/);
  assert.doesNotMatch(reason, /목표 \(Goal\)\s*,/);
  const gp = run(main('Agent', { prompt: 'fix the bug' }), { cfg: ON });
  assert.equal(decision(gp), 'deny');
  const scout = run(main('Agent', { subagent_type: 'tiers:scout', prompt: 'where is X used?' }), { cfg: ON });
  assert.equal(decision(scout), 'allow'); // pinned, not brief-checked
});

test('delegate on: a complete brief passes, is pinned, and is logged to handoffs/', () => {
  const r = run(main('Agent', { subagent_type: 'tiers:worker', prompt: FULL_BRIEF }), { cfg: ON });
  assert.equal(decision(r), 'allow');
  assert.equal(r.out.hookSpecificOutput.updatedInput.model, 'opus');
  const files = readdirSync(path.join(r.dir, 'handoffs'));
  assert.equal(files.length, 1);
  const body = readFileSync(path.join(r.dir, 'handoffs', files[0]), 'utf8');
  assert.match(body, /agent_type: tiers:worker/);
  assert.match(body, /# Brief/);
  assert.match(body, /--json flag/);
});

test('delegate on: a brief past max_brief_chars is denied — the deliverable does not belong in it', () => {
  const big = `${FULL_BRIEF}\n${'z'.repeat(9000)}`;
  const r = run(main('Agent', { subagent_type: 'tiers:worker', prompt: big }), { cfg: ON });
  assert.equal(decision(r), 'deny');
  const reason = r.out.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, new RegExp(`is ${big.length} chars, limit 8000`));
  assert.match(reason, /`prose`/);
  assert.match(reason, /delegate\.json/);
  assert.match(reason, /max_brief_chars/);
  // 0 turns the size check off
  const off = run(main('Agent', { subagent_type: 'tiers:worker', prompt: big }), { cfg: { ...ON, max_brief_chars: 0 } });
  assert.equal(decision(off), 'allow');
  // the four-section check comes first: a huge brief missing sections is denied for the sections
  const thin = run(main('Agent', { subagent_type: 'tiers:worker', prompt: `## Goal\n${'z'.repeat(9000)}` }), { cfg: ON });
  assert.match(thin.out.hookSpecificOutput.permissionDecisionReason, /범위 \(Scope\)/);
  // and a subagent's own brief is not size-checked, same as it is not section-checked
  assert.equal(decision(run(sub('Agent', { subagent_type: 'tiers:worker', prompt: big }), { cfg: ON })), 'allow');
});

test('brief check accepts bold/colon labels and English headings; subagent callers are not checked', () => {
  const bold = `**Goal**: ship the --json flag for bench output so it can be piped to jq.
**Context**: parseArgs at scripts/bench.mjs:40, printTable at :120, user rejected a subcommand.
**Scope**: scripts/bench.mjs and tests only, keep the table format, naming is yours.
**Done when**: node --test tests/ passes and --json prints a JSON array.`;
  assert.equal(decision(run(main('Agent', { subagent_type: 'tiers:worker', prompt: bold }), { cfg: ON })), 'allow');
  const fromSub = run(sub('Agent', { subagent_type: 'tiers:worker', prompt: 'do it' }), { cfg: ON });
  assert.equal(decision(fromSub), 'allow');
});

test('SubagentStop appends the worker report to the matching handoff by prompt hash, even after the switch is off', () => {
  const first = run(main('Agent', { subagent_type: 'tiers:worker', prompt: FULL_BRIEF }), { cfg: ON });
  writeFileSync(path.join(first.dir, 'delegate.json'), JSON.stringify(OFF)); // turned off while the worker ran
  const transcript = path.join(first.dir, 'agent-x.jsonl');
  writeFileSync(transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: FULL_BRIEF } }) + '\n');
  const stop = spawnSync('node', [GUARD], {
    input: JSON.stringify({ hook_event_name: 'SubagentStop', session_id: 'sess-1234-abcd', agent_id: 'a9', agent_type: 'tiers:worker',
      agent_transcript_path: transcript, last_assistant_message: '## Status: DONE\n## Changes\n- scripts/bench.mjs — added --json' }),
    encoding: 'utf8', env: { ...process.env, TIERS_DATA_DIR: first.dir, TIERS_DELEGATE: '' },
  });
  assert.equal(stop.status, 0);
  const files = readdirSync(path.join(first.dir, 'handoffs'));
  const body = readFileSync(path.join(first.dir, 'handoffs', files[0]), 'utf8');
  assert.match(body, /# Result \(/);
  assert.match(body, /Status: DONE/);
});

test('SubagentStop twice on the same brief appends both reports to that one handoff, in order', () => {
  // The SendMessage flow: the worker stops, gets a follow-up, stops again. Its transcript still
  // opens with the original brief, so both reports belong to the handoff that brief created.
  const OTHER_BRIEF = FULL_BRIEF.replace('--json flag', '--csv flag');
  const first = run(main('Agent', { subagent_type: 'tiers:worker', prompt: FULL_BRIEF }), { cfg: ON });
  run(main('Agent', { subagent_type: 'tiers:worker', prompt: OTHER_BRIEF }), { cfg: ON, dir: first.dir });
  const transcript = path.join(first.dir, 'agent-x.jsonl');
  writeFileSync(transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: FULL_BRIEF } }) + '\n');
  const stop = (last_assistant_message) => spawnSync('node', [GUARD], {
    input: JSON.stringify({ hook_event_name: 'SubagentStop', session_id: 'sess-1234-abcd', agent_id: 'a9', agent_type: 'tiers:worker',
      agent_transcript_path: transcript, last_assistant_message }),
    encoding: 'utf8', env: { ...process.env, TIERS_DATA_DIR: first.dir, TIERS_DELEGATE: '' },
  });
  assert.equal(stop('## Status: BLOCKED\nwhich flag name?').status, 0);
  assert.equal(stop('## Status: DONE\n- scripts/bench.mjs — added --json').status, 0);

  const hdir = path.join(first.dir, 'handoffs');
  const files = readdirSync(hdir);
  assert.equal(files.length, 2);
  const bodies = files.map((f) => readFileSync(path.join(hdir, f), 'utf8'));
  const mine = bodies.find((b) => b.includes('--json flag'));
  const other = bodies.find((b) => b.includes('--csv flag'));
  assert.equal((mine.match(/# Result \(/g) || []).length, 2);
  assert.ok(mine.indexOf('Status: BLOCKED') < mine.indexOf('Status: DONE'));
  assert.match(mine, /# Result \([^)]*, round 2\)/);
  assert.ok(!other.includes('# Result'), 'the other brief\'s handoff stays untouched');
});

test('TIERS_DELEGATE env overrides the config in both directions, pinning included', () => {
  const offEnv = { TIERS_DELEGATE: 'off' };
  assert.equal(run(main('Write', { file_path: 'a.js', content: 'x' }), { cfg: ON, env: offEnv }).out, null);
  assert.equal(run(main('Agent', { subagent_type: 'Explore', prompt: 'x' }), { cfg: ON, env: offEnv }).out, null);
  const onEnv = { TIERS_DELEGATE: 'on' };
  assert.equal(decision(run(main('Write', { file_path: 'a.js', content: 'x' }), { cfg: OFF, env: onEnv })), 'deny');
  const pinned = run(main('Agent', { subagent_type: 'Explore', prompt: 'x' }), { cfg: OFF, env: onEnv });
  assert.equal(pinned.out.hookSpecificOutput.updatedInput.model, 'opus');
});

test('a pre-0.3.1 config with only `enforce` still turns the hook on', () => {
  const cfg = { enforce: true, model: 'opus' };
  assert.equal(decision(run(main('Write', { file_path: 'a.js', content: 'x' }), { cfg })), 'deny');
  const pinned = run(main('Agent', { subagent_type: 'Explore', prompt: 'x' }), { cfg });
  assert.equal(pinned.out.hookSpecificOutput.updatedInput.model, 'opus');
  const both = run(main('Write', { file_path: 'a.js', content: 'x' }), { cfg: { enforce: true, enabled: false } });
  assert.equal(both.out, null); // `enabled` wins when both are present
});

test('delegate on: delegate.json is always writable — and nothing else in the data dir', (t) => {
  // not under tmpdir(): /tmp and /var/folders are allowed by another rule, which would hide the bug
  const dir = mkdtempSync(path.join(homedir(), '.tiers-guard-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfgFile = path.join(dir, 'delegate.json');
  const short = `~${dir.slice(homedir().length)}/delegate.json`;
  const at = (input) => run(input, { dir, cfg: { ...ON, small_edit_chars: 0 } });
  // the config file, in every spelling the guard accepts
  assert.equal(at(main('Write', { file_path: cfgFile, content: '{"enabled":false}' })).out, null);
  assert.equal(at(main('Edit', { file_path: cfgFile, old_string: 'x'.repeat(900), new_string: 'y' })).out, null);
  assert.equal(at(main('NotebookEdit', { notebook_path: cfgFile })).out, null); // exercises notebook_path
  assert.equal(at(main('Bash', { command: `cat <<'EOF' > ${cfgFile}\n{"enabled":false}\nEOF` })).out, null);
  assert.equal(at(main('Bash', { command: `node -e "require('fs').writeFileSync('${cfgFile}', '{}')"` })).out, null);
  assert.equal(at(main('Bash', { command: `echo '{}' > ${short}` })).out, null);
  assert.equal(at(main('Bash', { command: 'echo \'{}\' > $CLAUDE_PLUGIN_DATA/delegate.json' })).out, null);
  assert.equal(at(main('Bash', { command: 'echo \'{}\' > ${CLAUDE_PLUGIN_DATA}/delegate.json' })).out, null);
  assert.equal(at(main('Bash', { command: `mkdir -p ${dir}` })).out, null); // mkdir is not a write op
  // everything else in the data dir is the hook's, not the session's — the prose rule does not
  // reach in here, even though a handoff record really is a .md file
  assert.equal(decision(at(main('Write', { file_path: path.join(dir, 'handoffs', 'a.md'), content: 'x' }))), 'deny');
  assert.equal(decision(at(main('Bash', { command: `rm -rf ${dir}` }))), 'deny');
  assert.equal(decision(at(main('Bash', { command: `rm ${dir}/handoffs/x.md` }))), 'deny');
  assert.equal(decision(at(main('Edit', { file_path: `${short.replace('/delegate.json', '')}/handoffs/x.md`, old_string: 'a', new_string: 'b' }))), 'deny');
  assert.equal(decision(at(main('Bash', { command: 'echo x > $CLAUDE_PLUGIN_DATA/handoffs/x.md' }))), 'deny');
  assert.equal(decision(at(main('Bash', { command: 'echo x > ${CLAUDE_PLUGIN_DATA}/notes.md' }))), 'deny');
  assert.equal(decision(at(main('Bash', { command: `echo x > ${dir}/guard-error.log` }))), 'deny');
  const sibling = path.join(path.dirname(dir), '.tiers-guard-sibling.json');
  assert.equal(decision(at(main('Write', { file_path: sibling, content: '{}' }))), 'deny');
  assert.equal(decision(at(main('Bash', { command: `echo x > ${sibling}` }))), 'deny');
});

test('missing or corrupt config falls back to defaults (delegate off, pin all); internal errors fail open', () => {
  const r = run(main('Write', { file_path: 'a.js', content: 'x' }));
  assert.equal(r.out, null);
  assert.equal(run(main('Agent', { subagent_type: 'Explore', prompt: 'x' })).out, null);
  const dir = mkdtempSync(path.join(tmpdir(), 'tiers-guard-'));
  writeFileSync(path.join(dir, 'delegate.json'), '{not json');
  const res = spawnSync('node', [GUARD], { input: 'also not json', encoding: 'utf8', env: { ...process.env, TIERS_DATA_DIR: dir } });
  assert.equal(res.status, 0);
  assert.equal(res.stdout, '');
  assert.ok(existsSync(path.join(dir, 'guard-error.log')));
});

// ---------- SessionStart: the role text ----------
const ROLE = path.join(here, '..', 'skills', 'delegate', 'references', 'role.md');
const start = (extra = {}) => ({ hook_event_name: 'SessionStart', session_id: 'sess-1234-abcd', cwd: '/proj', source: 'startup', ...extra });
const context = (r) => r.out?.hookSpecificOutput?.additionalContext ?? null;

test('SessionStart: delegate on injects references/role.md as additionalContext', () => {
  const r = run(start(), { cfg: ON });
  assert.equal(r.status, 0);
  assert.equal(r.out.hookSpecificOutput.hookEventName, 'SessionStart');
  const ctx = context(r);
  assert.match(ctx, /tiers:worker/);
  assert.match(ctx, /tiers:scout/);
  assert.equal(ctx, readFileSync(ROLE, 'utf8').trim()); // role.md is the only source, emitted as written
});

test('SessionStart: delegate off says nothing at all', () => {
  const r = run(start(), { cfg: OFF });
  assert.equal(r.out, null);
  assert.equal(r.status, 0);
});

test('SessionStart: a subagent gets nothing — it has its own start event and prompt', () => {
  const r = run(start({ agent_id: 'a1', agent_type: 'tiers:worker' }), { cfg: ON });
  assert.equal(r.out, null);
  assert.equal(r.status, 0);
});

test('SessionStart: the TIERS_DELEGATE env switch governs it too', () => {
  const r = run(start(), { cfg: ON, env: { TIERS_DELEGATE: 'off' } });
  assert.equal(r.out, null);
  assert.equal(r.status, 0);
});

const PLUGIN = path.join(here, '..');
const HOOKS = JSON.parse(readFileSync(path.join(PLUGIN, 'hooks', 'hooks.json'), 'utf8')).hooks;
const commandOf = (event) => HOOKS[event][0].hooks[0].command;

function both(event, input, { cfgText, env = {}, sh = 'sh', timeout } = {}) {
  const d = mkdtempSync(path.join(tmpdir(), 'tiers-guard-'));
  if (cfgText !== undefined) writeFileSync(path.join(d, 'delegate.json'), cfgText);
  const opts = {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN, TIERS_DATA_DIR: d, TIERS_DELEGATE: '', ...env },
    timeout,
  };
  const direct = spawnSync('node', [GUARD], opts);
  const shell = spawnSync(sh, ['-c', commandOf(event)], opts);
  rmSync(d, { recursive: true, force: true });
  return { direct, shell };
}

const CONFIG_TEXTS = [
  undefined, '', 'not json', 'null', '[]', '{}',
  '{"enabled":false}', '{"enabled": false}', '{\n  "model": "opus",\n  "enabled": false,\n  "log": true\n}\n',
  '{"enabled":true}', '{"enabled": true}', '{"enabled" : false}', '{"enabled":\tfalse}', '{"enabled":\nfalse}',
  '{"enabled":1}', '{"enabled":"yes"}', '{"enabled":null}', '{"enabled":0}', '{"enabled":""}',
  '{"enforce":true}', '{"enforce":false}', '{"enabled":false,"enforce":true}',
  '{"enabled":false,"enabled":true}', '{"enabled":true,"enabled":false}', '{"en\\u0061bled":true}',
  '{"enabled":false,"x":{"enabled":true}}', '{"x":{"enabled":true}}', '{"note":"enabled","enabled":true}',
  '{"enabled": false, "prose": [".md"], "note": "a \\\\ b"}', '{"enabled": falsey}', '{"Enabled":true,"enabled":false}',
  '{"enabled": false}\r\n', '{\r\n  "enabled": true\r\n}\r\n', '{\r\n  "enabled": false\r\n}\r\n', '{"enabled":\rfalse}', '{"enabled": false\r}', '\r{"enabled": true}',
];

test('hooks.json: the shell pre-check answers PreToolUse exactly as guard.js does, whatever delegate.json holds', () => {
  const write = main('Write', { file_path: '/proj/src/a.js', content: 'x'.repeat(400) });
  const others = [main('Bash', { command: 'ls -la' }), main('Agent', { subagent_type: 'general-purpose', prompt: 'do it' })];
  let denied = 0;
  for (const cfgText of CONFIG_TEXTS) {
    for (const input of [write, ...(['{"enabled":false}', '{"enabled":true}', undefined].includes(cfgText) ? others : [])]) {
      const { direct, shell } = both('PreToolUse', input, { cfgText });
      assert.equal(shell.stdout, direct.stdout, `stdout differs for ${JSON.stringify(cfgText)} / ${input.tool_name}`);
      assert.equal(shell.status, direct.status, `exit code differs for ${JSON.stringify(cfgText)} / ${input.tool_name}`);
      if (direct.stdout.includes('"deny"')) denied += 1;
    }
  }
  assert.ok(denied >= 5, `the table must reach the deny path often enough to mean something (got ${denied})`);
});

test('hooks.json: TIERS_DELEGATE and a missing data dir are left to guard.js to judge', () => {
  const input = main('Write', { file_path: '/proj/src/a.js', content: 'x'.repeat(400) });
  for (const value of ['on', '1', 'true', 'ON', ' on ', 'off', '0', 'false', 'maybe']) {
    const cfgText = ['off', '0', 'false'].includes(value) ? '{"enabled":true}' : '{"enabled":false}';
    const { direct, shell } = both('PreToolUse', input, { cfgText, env: { TIERS_DELEGATE: value } });
    assert.equal(shell.stdout, direct.stdout, `TIERS_DELEGATE=${value} with ${cfgText}`);
    assert.equal(shell.status, direct.status);
  }
  const home = mkdtempSync(path.join(tmpdir(), 'tiers-home-'));
  const env = { TIERS_DATA_DIR: '', CLAUDE_PLUGIN_DATA: '', HOME: home };
  const { direct, shell } = both('PreToolUse', input, { env });
  rmSync(home, { recursive: true, force: true });
  assert.equal(shell.stdout, direct.stdout);
  assert.equal(shell.status, direct.status);
});

test('hooks.json: SessionStart goes through the same pre-check and says what guard.js says', () => {
  const input = { hook_event_name: 'SessionStart', session_id: 's', cwd: '/proj', source: 'startup' };
  for (const cfgText of [undefined, '{"enabled":false}', '{"enabled": false}', '{"enabled":true}', '{"enforce":true}', '{"enabled":false,"enabled":true}']) {
    const { direct, shell } = both('SessionStart', input, { cfgText });
    assert.equal(shell.stdout, direct.stdout, `stdout differs for ${JSON.stringify(cfgText)}`);
    assert.equal(shell.status, direct.status);
  }
  const on = both('SessionStart', input, { cfgText: '{"enabled":true}' });
  assert.match(on.shell.stdout, /additionalContext/);
});

test('hooks.json: with delegate off the pre-check answers without node; with it on node is needed', () => {
  const input = main('Write', { file_path: '/proj/src/a.js', content: 'x'.repeat(400) });
  const d = mkdtempSync(path.join(tmpdir(), 'tiers-guard-'));
  const noNode = { input: JSON.stringify(input), encoding: 'utf8', env: { PATH: '/usr/bin:/bin', CLAUDE_PLUGIN_ROOT: PLUGIN, TIERS_DATA_DIR: d } };
  assert.equal(spawnSync('/bin/sh', ['-c', 'command -v node'], noNode).status, 1, 'this PATH must not reach node');
  const off = spawnSync('/bin/sh', ['-c', commandOf('PreToolUse')], noNode);
  assert.equal(off.status, 0, off.stderr);
  assert.equal(off.stdout, '');
  writeFileSync(path.join(d, 'delegate.json'), '{"enabled":true}');
  const on = spawnSync('/bin/sh', ['-c', commandOf('PreToolUse')], noNode);
  rmSync(d, { recursive: true, force: true });
  assert.equal(on.status, 2, 'on means guard.js must run, and here it cannot');
  assert.match(on.stderr, /node/);
});

test('hooks.json: SubagentStop never takes the pre-check — off still closes a handoff out', () => {
  const first = run(main('Agent', { subagent_type: 'tiers:worker', prompt: FULL_BRIEF }), { cfg: ON });
  writeFileSync(path.join(first.dir, 'delegate.json'), JSON.stringify(OFF));
  const stop = spawnSync('sh', ['-c', commandOf('SubagentStop')], {
    input: JSON.stringify({ hook_event_name: 'SubagentStop', session_id: 'sess-1234-abcd', agent_id: 'a1', agent_type: 'tiers:worker', last_assistant_message: 'DONE — shell path' }),
    encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN, TIERS_DATA_DIR: first.dir, TIERS_DELEGATE: '' },
  });
  assert.equal(stop.status, 0, stop.stderr);
  const dir = path.join(first.dir, 'handoffs');
  const body = readFileSync(path.join(dir, readdirSync(dir)[0]), 'utf8');
  assert.match(body, /DONE — shell path/);
});

test('hooks.json: a 1MB or 5MB Write gets the answer guard.js gives, on or off, within half the hook timeout', () => {
  const half = HOOKS.PreToolUse[0].hooks[0].timeout * 500;
  const shells = ['sh', '/bin/bash', '/bin/zsh', '/bin/dash'].filter((sh) => sh === 'sh' || existsSync(sh));
  for (const megabytes of [1, 5]) {
    const input = main('Write', { file_path: '/proj/src/a.js', content: 'abcdefg '.repeat(megabytes * 125000) });
    for (const sh of shells) {
      for (const cfgText of ['{"enabled":true}', '{"enabled":false}']) {
        const { direct, shell } = both('PreToolUse', input, { cfgText, sh, timeout: half });
        const label = `${sh} ${megabytes}MB ${cfgText}`;
        assert.equal(shell.status, 0, label);
        assert.equal(shell.stdout, direct.stdout, label);
        assert.equal(direct.stdout.includes('"deny"'), cfgText.includes('true'), label);
      }
    }
  }
});

test('a checkout with core.autocrlf=true still gets a guard.sh the shell can run', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'tiers-crlf-'));
  const source = path.join(root, 'source');
  cpSync(path.join(PLUGIN, 'hooks'), path.join(source, 'plugins', 'tiers', 'hooks'), { recursive: true });
  const attributes = path.join(PLUGIN, '..', '..', '.gitattributes');
  if (existsSync(attributes)) cpSync(attributes, path.join(source, '.gitattributes'));
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.safecrlf=false', ...args], { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  };
  git(source, '-c', 'core.autocrlf=false', 'init', '-q');
  git(source, '-c', 'core.autocrlf=false', 'add', '-A');
  git(source, '-c', 'core.autocrlf=false', 'commit', '-q', '-m', 'x');
  const checkout = path.join(root, 'checkout');
  git(root, 'clone', '-q', '-c', 'core.autocrlf=true', source, checkout);
  const plugin = path.join(checkout, 'plugins', 'tiers');
  const crlfInJs = readFileSync(path.join(plugin, 'hooks', 'guard.js'), 'utf8').includes('\r\n');
  const crInSh = readFileSync(path.join(plugin, 'hooks', 'guard.sh'), 'utf8').includes('\r');
  const r = spawnSync('sh', ['-c', commandOf('PreToolUse')], {
    input: JSON.stringify(main('Write', { file_path: '/proj/src/a.js', content: 'x'.repeat(400) })),
    encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_ROOT: plugin, TIERS_DATA_DIR: root, TIERS_DELEGATE: 'on' },
  });
  rmSync(root, { recursive: true, force: true });
  assert.ok(crlfInJs, 'autocrlf must really have rewritten line endings');
  assert.equal(crInSh, false, 'guard.sh must stay LF');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"deny"/);
});

const GUARD_SH = readFileSync(path.join(PLUGIN, 'hooks', 'guard.sh'));
const SHELLS = ['sh', '/bin/bash', '/bin/zsh', '/bin/dash'].filter((sh) => sh === 'sh' || existsSync(sh));
const WRITE = JSON.stringify(main('Write', { file_path: '/proj/src/a.js', content: 'x'.repeat(400) }));

function standIns() {
  const root = mkdtempSync(path.join(tmpdir(), 'tiers-broken-'));
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  mkdirSync(path.join(root, 'data'));
  writeFileSync(path.join(bin, 'node'), '#!/bin/sh\n[ -f "$1" ] || exit 1\nprintf \'RAN %s\\n\' "$1"\nexec /bin/cat\n', { mode: 0o755 });
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: root, TIERS_DATA_DIR: path.join(root, 'data') };
  let n = 0;
  const plugin = (guard, { js = true } = {}) => {
    const dir = path.join(root, `plugin-${(n += 1)}`);
    mkdirSync(path.join(dir, 'hooks'), { recursive: true });
    if (js) writeFileSync(path.join(dir, 'hooks', 'guard.js'), '');
    if (guard !== null) writeFileSync(path.join(dir, 'hooks', 'guard.sh'), guard);
    return dir;
  };
  const through = (dir, sh, before = '') => {
    const r = spawnSync(sh, ['-c', before + commandOf('PreToolUse')], { input: WRITE, encoding: 'utf8', env: { ...env, CLAUDE_PLUGIN_ROOT: dir } });
    if (r.status === 0 && r.stdout === `RAN ${dir}/hooks/guard.js\n${WRITE}`) return 'guard.js';
    return r.status === 0 && r.stdout ? 'other output' : r.status;
  };
  return { root, plugin, through };
}

test('hooks.json: a data dir spelled so that node and the shell would open different files is left to guard.js', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'tiers-spell-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const on = path.join(root, 'on');
  const off = path.join(root, 'off');
  for (const [dir, enabled] of [[on, true], [off, false], [path.join(root, 'x\ufffd'), true], [path.join(root, 'o\nn'), true], [path.join(root, 'a..b'), true], [path.join(root, ' on'), true]]) {
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'delegate.json'), JSON.stringify({ enabled }));
  }
  mkdirSync(path.join(off, 'sub'));
  symlinkSync(path.join(off, 'sub'), path.join(on, 'link'));
  const set = 'export "$SPELL_AS=$(printf "$SPELL")"; exec "$@"';
  const answer = (spelling, { as = 'TIERS_DATA_DIR', cwd = root } = {}) => {
    const opts = {
      input: WRITE, encoding: 'utf8', cwd,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN, TIERS_DATA_DIR: '', CLAUDE_PLUGIN_DATA: '', TIERS_DELEGATE: '', HOME: off, SPELL: spelling, SPELL_AS: as },
    };
    const direct = spawnSync('/bin/sh', ['-c', set, 'sh', 'node', GUARD], opts);
    const shell = spawnSync('/bin/sh', ['-c', set, 'sh', '/bin/sh', '-c', commandOf('PreToolUse')], opts);
    return { direct, shell, denied: direct.stdout.includes('"deny"') };
  };
  const denies = [
    `${on}/nosuch/..`, `${on}/link/..`, `${on}/link/../../on`, `${off}/sub/../../on/link/..`, `${root}/nosuch/../on`, `${off}/../on`, `${on}/../on/.`,
    `${root}/x\\377`, `${root}/x\\377/`, `${root}/x\\376`, `${on}/link/../sub/..`, `${root}/o\\nn`, `${root}/a..b`, `${root}/ on`, `${on}/`, `${on}//`, `${on}/.`, `${root}//on`, 'on', './on', 'on/nosuch/..', 'on/link/..', '../on',
    `${on}${'/'.repeat(975)}`, `${on}${'/.'.repeat(490)}`, `${root}${'/'.repeat(2000)}on`, `${on}${'/'.repeat(900)}`, `${on}${'/'.repeat(4000)}`, `${on}${'/'.repeat(Math.max(1, 500 - on.length))}`,
  ];
  const quiet = [`${off}`, `${on} `, `${root}/nosuch`, 'off', `${off}/sub/..`];
  for (const as of ['TIERS_DATA_DIR', 'CLAUDE_PLUGIN_DATA']) {
    for (const spelling of [...denies, ...quiet]) {
      const { direct, shell, denied } = answer(spelling, { as, cwd: spelling === '../on' ? off : root });
      assert.equal(denied, denies.includes(spelling), `${as}=${spelling}: guard.js itself must ${denies.includes(spelling) ? 'deny' : 'stay quiet'}`);
      assert.equal(shell.stdout, direct.stdout, `${as}=${spelling}`);
      assert.equal(shell.status, direct.status, `${as}=${spelling}`);
    }
  }
});

test('hooks.json: a guard.sh that is missing, empty, cut short, CRLF or ends without deciding leaves the call to guard.js', (t) => {
  const { root, plugin, through } = standIns();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const text = GUARD_SH.toString('latin1');
  const bytes = (latin1) => Buffer.from(latin1, 'latin1');
  const whole = {
    CRLF: bytes(text.replace(/\n/g, '\r\n')), CR: bytes(text.replace(/\n/g, '\r')), 'empty file': '', BOM: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), GUARD_SH]),
    'CRLF in the first half': bytes(text.slice(0, text.length >> 1).replace(/\n/g, '\r\n') + text.slice(text.length >> 1)), missing: null,
  };
  const folder = plugin(null);
  mkdirSync(path.join(folder, 'hooks', 'guard.sh'));
  const unreadable = plugin(GUARD_SH);
  chmodSync(path.join(unreadable, 'hooks', 'guard.sh'), 0);
  const dirs = { ...Object.fromEntries(Object.entries(whole).map(([name, guard]) => [name, plugin(guard)])), folder, ...(process.getuid() ? { unreadable } : {}) };
  const ends = [...text].flatMap((ch, i) => (ch === '\n' ? [i + 1] : []));
  const odd = ['return 0', 'return 1', 'return 126', 'return 127', '(exit 3)', 'false', 'nosuchcmd_zz', 'if then', 'f() {', 'exit 0', 'exit 1', 'exit 2', 'exit 126', 'exit 127'];
  assert.equal(through(plugin(GUARD_SH), 'sh'), 0, 'an intact guard.sh with delegate off answers by itself');
  for (const sh of SHELLS) {
    const near = ['sh', '/bin/dash'].includes(sh) ? [-1, 0, 1] : [0];
    const cuts = new Set([0, ...ends.flatMap((end) => near.map((k) => end + k))]);
    if (near.length > 1) for (let cut = GUARD_SH.length - 40; cut < GUARD_SH.length; cut += 1) cuts.add(cut);
    for (const cut of cuts) {
      if (cut >= GUARD_SH.length - 1) continue;
      assert.equal(through(plugin(GUARD_SH.subarray(0, cut)), sh), 'guard.js', `${sh}: guard.sh cut at ${cut} bytes`);
    }
    for (const [name, dir] of Object.entries(dirs)) {
      for (const before of ['', 'set -eu; ']) assert.equal(through(dir, sh, before), 'guard.js', `${sh} ${before}: ${name} guard.sh`);
    }
    for (const end of odd) assert.equal(through(plugin(`${end}\n`), sh), 'guard.js', `${sh}: a pre-check ending in '${end}'`);
    for (const code of [0, 2]) assert.equal(through(plugin(`trap - EXIT\nexit ${code}\n`), sh), code, `${sh}: a pre-check that clears the EXIT trap and exits ${code}`);
  }
  const quiet = spawnSync('sh', ['-c', commandOf('PreToolUse')], { input: WRITE, encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_ROOT: dirs.missing, TIERS_DATA_DIR: path.join(root, 'data'), TIERS_DELEGATE: '' } });
  assert.deepEqual([quiet.status, quiet.stdout, quiet.stderr], [0, '', ''], 'a missing guard.sh adds no words of the shell\'s own');
  chmodSync(path.join(unreadable, 'hooks', 'guard.sh'), 0o644);
});

test('hooks.json: a pre-check that dies on the way still leaves the call to guard.js', (t) => {
  const { root, plugin, through } = standIns();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const text = GUARD_SH.toString('utf8');
  const start = text.match(/\n_tiers_main\(\) \{ :\n/);
  assert.ok(start, 'guard.sh must have the place where the pre-check starts');
  const at = start.index + start[0].length;
  for (const dies of [': $((1/0))', 'return 5', 'exit 0', 'exit 1']) {
    const dir = plugin(`${text.slice(0, at)}${dies}\n${text.slice(at)}`);
    for (const sh of SHELLS) assert.equal(through(dir, sh), 'guard.js', `${sh}: '${dies}' at the start`);
  }
});

test('hooks.json: a guard.sh with a CR at the end of any one line, or of any two, or in place of any one line break, still leaves a call it would deny to guard.js', async (t) => {
  const { root, plugin } = standIns();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'data', 'delegate.json'), '{"enabled":true}');
  writeFileSync(path.join(root, 'input'), WRITE);
  mkdirSync(path.join(root, 'folder', 'delegate.json'), { recursive: true });
  writeFileSync(path.join(root, 'bin', 'node'), '#!/bin/sh\n[ -f "$1" ] || exit 1\nprintf \'RAN %s LC_ALL=%s\\n\' "$1" "${LC_ALL-unset}"\nexec /bin/cat\n', { mode: 0o755 });
  const lines = GUARD_SH.toString('latin1').split('\n').slice(0, -1);
  const withCr = (at) => Buffer.from(lines.map((line, i) => `${line}${at.includes(i) ? '\r' : ''}\n`).join(''), 'latin1');
  const names = new Map();
  const singles = [];
  for (let i = 0; i < lines.length; i += 1) {
    singles.push(path.basename(plugin(withCr([i]))));
    names.set(singles[i], `line ${i + 1}`);
    for (let j = i + 1; j < lines.length; j += 1) names.set(path.basename(plugin(withCr([i, j]))), `lines ${i + 1} and ${j + 1}`);
  }
  const joined = lines.map((_, at) => {
    const dir = path.basename(plugin(Buffer.from(lines.map((line, i) => `${line}${i === at ? '\r' : '\n'}`).join(''), 'latin1')));
    names.set(dir, `line ${at + 1} ending in a CR and no LF`);
    return dir;
  });
  assert.equal(names.size, lines.length * (lines.length + 1) / 2 + lines.length);
  const driver = `body=$(cat "$ROOT/input")
for d in "$ROOT"/plugin-*; do
  how=guard.js
  held=x
  case " $JOINED " in *" \${d##*/} "*) held=2 ;; esac
  for k in file env folder; do
    out=$(case $k in (env) TIERS_DATA_DIR=$ROOT/none; TIERS_DELEGATE=on; export TIERS_DELEGATE ;; (folder) TIERS_DATA_DIR=$ROOT/folder ;; esac
      CLAUDE_PLUGIN_ROOT=$d LC_ALL=ko_KR.UTF-8 "$TRY_SH" -c "$LINE" < "$ROOT/input" 2>/dev/null)
    rc=$?
    [ "$rc" = 0 ] && [ "$out" = "RAN $d/hooks/guard.js LC_ALL=ko_KR.UTF-8
$body" ] || [ "$rc" = "$held" ] || case $held$rc$out in ("20RAN $d/hooks/guard.js LC_ALL="*"
$body") ;; (*) how=$how/$k:$rc ;; esac
  done
  case " $SINGLES " in
    *" \${d##*/} "*)
      out=$(unset LC_ALL; CLAUDE_PLUGIN_ROOT=$d "$TRY_SH" -c "$LINE" < "$ROOT/input" 2>/dev/null)
      rc=$?
      [ "$rc" = 0 ] && [ "$out" = "RAN $d/hooks/guard.js LC_ALL=unset
$body" ] || how=$how/unset:$rc ;;
  esac
  echo "\${d##*/} $how"
done`;
  const env = { PATH: `${path.join(root, 'bin')}:/usr/bin:/bin`, HOME: root, TIERS_DATA_DIR: path.join(root, 'data'), ROOT: root, LINE: commandOf('PreToolUse'), SINGLES: singles.join(' '), JOINED: joined.join(' ') };
  const runs = await Promise.all(SHELLS.map((sh) => new Promise((resolve, reject) => {
    execFile('/bin/sh', ['-c', driver], { env: { ...env, TRY_SH: sh === 'sh' ? '/bin/sh' : sh }, maxBuffer: 1 << 24 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  })));
  SHELLS.forEach((sh, k) => {
    const got = runs[k].trim().split('\n').map((row) => row.split(' '));
    assert.equal(got.length, names.size, `${sh}: every variant must have run`);
    const leaks = got.filter(([, how]) => how !== 'guard.js').map(([name, how]) => `${names.get(name)} → ${how}`);
    assert.deepEqual(leaks, [], `${sh}: a CR made the pre-check answer for guard.js`);
  });
});

function hardStandIns(t) {
  const { root, plugin } = standIns();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'data', 'delegate.json'), '{"enabled":true}');
  writeFileSync(path.join(root, 'bin', 'node'), '#!/bin/sh\nunset -f printf\nprintf \'RAN %s\\n\' "$1"\nexec /bin/cat\n', { mode: 0o755 });
  const dir = plugin(GUARD_SH);
  const env = { PATH: `${path.join(root, 'bin')}:/usr/bin:/bin`, HOME: root, TIERS_DATA_DIR: path.join(root, 'data'), CLAUDE_PLUGIN_ROOT: dir };
  const run = ({ more = {}, before = '' } = {}) => spawnSync('/bin/sh', ['-c', before + commandOf('PreToolUse')], { input: WRITE, encoding: 'utf8', env: { ...env, ...more }, timeout: 20000 });
  const kept = (r) => r.status === 2 || (r.status === 0 && r.stdout === `RAN ${dir}/hooks/guard.js\n${WRITE}`);
  const old = (before) => spawnSync('/bin/sh', ['-c', `${before}node "${dir}/hooks/guard.js"`], { input: WRITE, encoding: 'utf8', env, timeout: 20000 });
  return { root, run, kept, old };
}

test('hooks.json: a shell function put in the environment does not turn a call guard.js would deny into a quiet pass', (t) => {
  const { run, kept } = hardStandIns(t);
  for (const name of ['read', 'printf', 'cat', 'command', 'test', '[', 'echo', 'true', 'builtin', 'node', 'trap', 'exit', 'exec', 'return', 'unset', ':', '.', 'set', 'eval', 'source', 'shopt']) {
    for (const body of ['() { return 0; }', '() { return 1; }']) {
      const r = run({ more: { [`BASH_FUNC_${name}%%`]: body } });
      assert.ok(kept(r), `${name} ${body}: status ${r.status === null ? r.signal : r.status}`);
    }
  }
});

test('hooks.json: with no room for another process, or very few open files, a call guard.js would deny is blocked', (t) => {
  const { run, kept, old } = hardStandIns(t);
  for (const limit of ['ulimit -u 1', 'ulimit -n 4', 'ulimit -n 5', 'ulimit -n 6', 'ulimit -n 7', 'ulimit -n 8', 'ulimit -n 9', 'ulimit -n 10', 'ulimit -n 11', 'ulimit -n 16', 'ulimit -f 0']) {
    const r = run({ before: `${limit} || exit 2; ` });
    const was = old(`${limit} || exit 2; `);
    assert.ok(kept(r) || (r.status === was.status && r.stdout === was.stdout), `${limit}: status ${r.status === null ? r.signal : r.status}, the plain node line gave ${was.status}`);
  }
});

test('hooks.json: when guard.js ends by a signal or with 126 and above, or node cannot start, the call is blocked; any other exit code is passed on', (t) => {
  const { root, run } = hardStandIns(t);
  const ends = [['exit 0', 0], ['exit 1', 1], ['exit 3', 3], ['exit 125', 125], ['exit 126', 2], ['exit 127', 2], ['exit 128', 2], ['exit 200', 2],
    ['kill -TERM $$', 2], ['kill -KILL $$', 2], ['kill -XFSZ $$', 2], ['kill -PIPE $$', 2], ['kill -HUP $$', 2]];
  ends.forEach(([end, want], k) => {
    const bin = path.join(root, `ends-${k}`);
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'node'), `#!/bin/sh\n/bin/cat >/dev/null\necho RAN\n${end}\n`, { mode: 0o755 });
    const r = run({ more: { PATH: `${bin}:/usr/bin:/bin` } });
    assert.deepEqual([r.status, r.stdout], [want, 'RAN\n'], `guard.js ends with '${end}'`);
  });
  const none = path.join(root, 'no-node');
  mkdirSync(none);
  const dull = path.join(root, 'dull-node');
  mkdirSync(dull);
  writeFileSync(path.join(dull, 'node'), '#!/bin/sh\nexit 0\n', { mode: 0o644 });
  for (const bin of [none, dull]) assert.equal(run({ more: { PATH: bin } }).status, 2, path.basename(bin));
});

test('hooks.json: when guard.js is missing or unreadable the pre-check decides nothing — node fails as it did before', (t) => {
  const { root, plugin } = standIns();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missing = plugin(GUARD_SH, { js: false });
  const unreadable = plugin(GUARD_SH);
  chmodSync(path.join(unreadable, 'hooks', 'guard.js'), 0);
  for (const dir of process.getuid() ? [missing, unreadable] : [missing]) {
    const opts = { input: WRITE, encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_ROOT: dir, TIERS_DATA_DIR: path.join(root, 'data'), TIERS_DELEGATE: '' } };
    const direct = spawnSync('node', [path.join(dir, 'hooks', 'guard.js')], opts);
    const line = spawnSync('sh', ['-c', commandOf('PreToolUse')], opts);
    assert.notEqual(direct.status, 0);
    assert.equal(line.status, direct.status, line.stderr);
    assert.equal(line.stdout, direct.stdout);
  }
  chmodSync(path.join(unreadable, 'hooks', 'guard.js'), 0o644);
});
