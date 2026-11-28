import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeNextAutoTitleFromSet,
  parseTranscriptLines,
  resolveForkTarget,
} from '../lib/core.mjs';
import { isMainAntigravityPage, validDebuggerUrl } from '../lib/cdp.mjs';
import { forkWithRetry } from '../index.mjs';
import { buildInjectedScript } from '../lib/injected.mjs';
import { installPlugin, uninstallPlugin } from '../install.mjs';

function makeTranscript(entries) {
  return entries.map((e) => JSON.stringify(e));
}

const SAMPLE_LINES = makeTranscript([
  { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>First question</USER_REQUEST>' },
  { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'First answer from AI' },
  { step_index: 5, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Second question</USER_REQUEST>' },
  { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Tool call response' },
  { step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Second answer final' },
  { step_index: 12, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Third question still running</USER_REQUEST>' },
  { step_index: 13, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', content: '' },
]);

test('parseTranscriptLines advances hidden steps before next user message', () => {
  const parsed = parseTranscriptLines(SAMPLE_LINES, 14);
  assert.equal(parsed.turns.length, 3);
  assert.equal(parsed.turns[0].userStepIndex, 0);
  assert.equal(parsed.turns[0].endStepIndex, 4); // advanced across hidden steps 3..4 before user step 5
  assert.equal(parsed.turns[1].userStepIndex, 5);
  assert.equal(parsed.turns[1].endStepIndex, 11); // advanced across hidden steps 10..11 before user step 12
  assert.equal(parsed.turns[2].canForkAfter, false);
  assert.equal(parsed.latestCompletedNonUserStep, 11);
  assert.equal(parsed.busy, true);
});

test('resolveForkTarget latest picks latest completed turn even while newer turn runs', () => {
  const parsed = parseTranscriptLines(SAMPLE_LINES, 14);
  const res = resolveForkTarget(parsed, { mode: 'latest' });
  assert.equal(res.ok, true);
  assert.equal(res.stepIndex, 11);
  assert.equal(res.turnNumber, 2);
  assert.equal(res.kind, 'clone');
});

test('resolveForkTarget after_ai matches exact turn by domStepIndex', () => {
  const parsed = parseTranscriptLines(SAMPLE_LINES, 14);
  const t1 = resolveForkTarget(parsed, { mode: 'after_ai', domStepIndex: 2 });
  assert.equal(t1.ok, true);
  assert.equal(t1.stepIndex, 4);
  assert.equal(t1.turnNumber, 1);

  const t2 = resolveForkTarget(parsed, { mode: 'after_ai', domStepIndex: 9 });
  assert.equal(t2.ok, true);
  assert.equal(t2.stepIndex, 11);
  assert.equal(t2.turnNumber, 2);
});

test('resolveForkTarget after_ai falls back cleanly to replySnippet when domStepIndex missing', () => {
  const parsed = parseTranscriptLines(SAMPLE_LINES, 14);
  const res = resolveForkTarget(parsed, { mode: 'after_ai', domStepIndex: null, replySnippet: 'Second answer final' });
  assert.equal(res.ok, true);
  assert.equal(res.stepIndex, 11);
  assert.equal(res.turnNumber, 2);
});

test('resolveForkTarget before_user forks right before that user turn and returns prefillText', () => {
  const parsed = parseTranscriptLines(SAMPLE_LINES, 14);
  // By React fiber userStepIndex
  const r1 = resolveForkTarget(parsed, { mode: 'before_user', userStepIndex: 5 });
  assert.equal(r1.ok, true);
  assert.equal(r1.stepIndex, 4);
  assert.equal(r1.turnNumber, 1);
  assert.equal(r1.prefillText, 'Second question');
  assert.equal(r1.note, 'prefill');

  // By surrounding DOM prevAiStepIndex (zero fiber)
  const r2 = resolveForkTarget(parsed, { mode: 'before_user', userStepIndex: null, prevAiStepIndex: 9 });
  assert.equal(r2.ok, true);
  assert.equal(r2.stepIndex, 11);
  assert.equal(r2.turnNumber, 2);
  assert.equal(r2.prefillText, 'Third question still running');
});

test('resolveForkTarget before_user on Turn 1 forks after Turn 1 if completed, or errors if pending', () => {
  const parsed = parseTranscriptLines(SAMPLE_LINES, 14);
  const r1 = resolveForkTarget(parsed, { mode: 'before_user', userStepIndex: 0 });
  assert.equal(r1.ok, true);
  assert.equal(r1.stepIndex, 4);
  assert.equal(r1.note, 'first_turn_after');

  const onlyFirstRunning = parseTranscriptLines(
    makeTranscript([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Hi</USER_REQUEST>' },
    ]),
    1
  );
  const r2 = resolveForkTarget(onlyFirstRunning, { mode: 'before_user', userStepIndex: 0 });
  assert.equal(r2.ok, false);
  assert.equal(r2.errorCode, 'FIRST_TURN_NO_HISTORY');
});

test('forkWithRetry steps forward past hidden SYSTEM_MESSAGE/CHECKPOINT errors', async () => {
  const calls = [];
  const fakePost = async (method, body) => {
    calls.push({ method, idx: body.forkAtStepIndex });
    if (body.forkAtStepIndex === 10) {
      throw new Error('step 11 is CORTEX_STEP_TYPE_SYSTEM_MESSAGE');
    }
    return { newCascadeId: 'new-uuid-1234', forkedAtStepIndex: body.forkAtStepIndex };
  };
  const res = await forkWithRetry('src-uuid-1234', 10, fakePost);
  assert.equal(res.newCascadeId, 'new-uuid-1234');
  assert.deepEqual(calls, [
    { method: 'ForkConversation', idx: 10 },
    { method: 'ForkConversation', idx: 11 },
  ]);
});

test('computeNextAutoTitleFromSet increments cleanly without colliding', () => {
  const existing = new Set(['my chat (1)', 'my chat (2)']);
  assert.equal(computeNextAutoTitleFromSet('My Chat', existing), 'My Chat (3)');
});

test('injected script compiles cleanly with zero innerHTML usage', () => {
  const src = buildInjectedScript();
  assert.equal(src.includes('innerHTML'), false, 'Injected script must remain Trusted-Types safe (no innerHTML)');
  // Syntax check via Function constructor
  assert.doesNotThrow(() => new Function(src));
});

test('CDP target filter accepts only loopback Antigravity main pages', () => {
  assert.equal(validDebuggerUrl('ws://127.0.0.1:58321/devtools/page/ABC', 58321), true);
  assert.equal(validDebuggerUrl('ws://example.com:58321/devtools/page/ABC', 58321), false);
  assert.equal(
    isMainAntigravityPage(
      { type: 'page', url: 'https://127.0.0.1:53307/c/abc', webSocketDebuggerUrl: 'ws://127.0.0.1:58321/devtools/page/1' },
      58321
    ),
    true
  );
  assert.equal(
    isMainAntigravityPage(
      { type: 'page', url: 'data:text/html,<html></html>', webSocketDebuggerUrl: 'ws://127.0.0.1:58321/devtools/page/2' },
      58321
    ),
    false
  );
  assert.equal(
    isMainAntigravityPage(
      { type: 'iframe', url: 'https://127.0.0.1:53307/c/abc', webSocketDebuggerUrl: 'ws://127.0.0.1:58321/devtools/page/3' },
      58321
    ),
    false
  );
});

test('installPlugin and uninstallPlugin work cleanly in an isolated directory', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'inline-fork-test-'));
  const dest = join(tempRoot, 'antigravity-inline-fork');
  try {
    const installed = installPlugin({ pluginDir: dest, nodeBin: '/usr/local/bin/node' });
    assert.equal(existsSync(join(dest, 'plugin.json')), true);
    assert.equal(existsSync(join(dest, 'sidecars', 'inline-fork', 'sidecar.json')), true);
    assert.equal(existsSync(join(dest, 'sidecars', 'inline-fork', 'index.mjs')), true);
    assert.equal(existsSync(join(dest, 'sidecars', 'inline-fork', 'lib', 'injected.mjs')), true);

    const sidecarCfg = JSON.parse(readFileSync(join(dest, 'sidecars', 'inline-fork', 'sidecar.json'), 'utf8'));
    assert.equal(sidecarCfg.command, '/usr/local/bin/node');
    assert.deepEqual(sidecarCfg.args, ['index.mjs']);
    assert.equal(installed.pluginDir, dest);

    const removed = uninstallPlugin({ pluginDir: dest });
    assert.equal(removed.existed, true);
    assert.equal(existsSync(dest), false);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
