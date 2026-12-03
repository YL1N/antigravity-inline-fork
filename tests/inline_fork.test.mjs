import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildCloneContextPrompt,
  computeNextAutoTitleFromSet,
  extractCheckpointSummary,
  parseTranscriptLines,
  resolveForkTarget,
  resolveModelAtTurn,
} from '../lib/core.mjs';
import { isMainAntigravityPage, validDebuggerUrl } from '../lib/cdp.mjs';
import { createConversationWithModelFallback, forkWithRetry, handleForkAction } from '../index.mjs';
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

test('parseTranscriptLines extracts per-turn model, JSON-unwrapped touchedFiles, and checkpoints', () => {
  const lines = makeTranscript([
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Inspect app.js</USER_REQUEST>' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-2.5-pro',
      tool_calls: [
        { name: 'read_file', args: { Path: '"/workspace/src/app.js"' } },
        { name: 'invoke_subagent', args: { Role: '"Helper"' } },
      ],
      content: 'Checked app.js via helper.',
    },
    {
      step_index: 4,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      status: 'DONE',
      truncated_fields: ['content'],
      content: '# Resuming from a compaction\n<summary>\nKey progress up to step 4.\n</summary>\n# Artifacts\nignored',
    },
    { step_index: 5, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Refactor utils</USER_REQUEST>' },
    {
      step_index: 6,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'claude-sonnet-4',
      tool_calls: [{ name: 'edit_file', args: { Path: '"/workspace/src/utils.js"' } }],
      content: 'Refactored utils.js cleanly.',
    },
  ]);

  const parsed = parseTranscriptLines(lines, 7);
  assert.equal(parsed.hasSubagents, true);
  assert.equal(parsed.turns[0].model, 'gemini-2.5-pro');
  assert.deepEqual(parsed.turns[0].touchedFiles, ['/workspace/src/app.js']);
  assert.equal(parsed.turns[0].subagentCount, 1);
  assert.equal(parsed.turns[1].model, 'claude-sonnet-4');
  assert.deepEqual(parsed.turns[1].touchedFiles, ['/workspace/src/utils.js']);
  assert.equal(parsed.checkpoints.length, 1);
  assert.equal(parsed.checkpoints[0].stepIndex, 4);
  assert.equal(parsed.checkpoints[0].truncated, true);
  assert.equal(parsed.checkpoints[0].summary, 'Key progress up to step 4.');
  assert.equal(resolveModelAtTurn(parsed, 1), 'gemini-2.5-pro');
  assert.equal(resolveModelAtTurn(parsed, 2), 'claude-sonnet-4');
});

test('extractCheckpointSummary strips compaction boilerplate and trailing sections', () => {
  const raw = '# Resuming from a compaction\n\nPreamble\n<summary>\n### Overview\nWork summary here.\n</summary>\n\n# Running Background Tasks\n{"taskId": "1"}';
  assert.equal(extractCheckpointSummary(raw), '### Overview\nWork summary here.');
});

test('buildCloneContextPrompt strictly cuts at target turn without leaking future turns, files, or checkpoints', () => {
  const lines = makeTranscript([
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>第一步：检查 config.json</USER_REQUEST>' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'pro',
      tool_calls: [{ name: 'read_file', args: { Path: '"/repo/config.json"' } }],
      content: '已完成 config.json 检查。',
    },
    { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>第二步：调用子代理分析日志</USER_REQUEST>' },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'pro',
      tool_calls: [
        { name: 'invoke_subagent', args: { Role: '"Log Analyzer"' } },
        { name: 'read_file', args: { Path: '"/repo/error.log"' } },
      ],
      content: '子代理定位到空指针异常。',
    },
    { step_index: 7, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>第三步：FUTURE_USER_SECRET</USER_REQUEST>' },
    {
      step_index: 8,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'pro',
      tool_calls: [{ name: 'edit_file', args: { Path: '"/repo/FUTURE_FILE_SECRET.js"' } }],
      content: 'FUTURE_REPLY_SECRET',
    },
    {
      step_index: 9,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      status: 'DONE',
      content: '<summary>FUTURE_CHECKPOINT_SECRET</summary>',
    },
  ]);

  const parsed = parseTranscriptLines(lines, 10);
  const target = resolveForkTarget(parsed, { mode: 'after_ai', domStepIndex: 4 });
  assert.equal(target.ok, true);
  assert.equal(target.turnNumber, 2);

  const built = buildCloneContextPrompt({
    conversationId: '11111111-2222-3333-4444-555555555555',
    parentTitle: '排查日志问题',
    transcriptPath: '/tmp/transcript.jsonl',
    parsed,
    target,
    maxChars: 8000,
  });

  assert.equal(built.isRewind, true);
  assert.equal(built.isChinese, true);
  assert.equal(built.usedCheckpointStep, -1);
  assert.equal(built.prompt.includes('config.json'), true);
  assert.equal(built.prompt.includes('error.log'), true);
  assert.equal(built.prompt.includes('子代理定位到空指针异常'), true);
  assert.equal(built.prompt.includes('FUTURE_CHECKPOINT_SECRET'), false);
  assert.equal(built.prompt.includes('FUTURE_USER_SECRET'), false);
  assert.equal(built.prompt.includes('FUTURE_REPLY_SECRET'), false);
  assert.equal(built.prompt.includes('FUTURE_FILE_SECRET.js'), false);
  assert.equal(built.prompt.includes('不要调用任何工具'), true);
  assert.equal(built.prompt.length <= 8000, true);
});

test('buildCloneContextPrompt enforces strict maxChars budget while preserving closing handoff instructions', () => {
  const bigLines = [];
  for (let i = 0; i < 12; i++) {
    bigLines.push({
      step_index: i * 2,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      content: `<USER_REQUEST>Question ${i + 1}: ${'x'.repeat(1200)}</USER_REQUEST>`,
    });
    bigLines.push({
      step_index: i * 2 + 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: `Answer ${i + 1}: ${'y'.repeat(1200)}`,
    });
  }
  const parsed = parseTranscriptLines(makeTranscript(bigLines), 24);
  const target = resolveForkTarget(parsed, { mode: 'latest' });
  const built = buildCloneContextPrompt({
    conversationId: '11111111-2222-3333-4444-555555555555',
    parentTitle: 'Long Session',
    parsed,
    target,
    maxChars: 3200,
  });

  assert.equal(built.prompt.length <= 3200, true);
  assert.equal(built.prompt.includes('## Handoff Instructions'), true);
  assert.equal(built.prompt.includes('Answer 12'), true);
  assert.equal(built.condensedTurnCount > 0, true);
});

test('createConversationWithModelFallback retries with pro and omitted model on model rejection', async () => {
  const seenModels = [];
  const fakeCs = async (_method, body) => {
    seenModels.push(body.model ?? '(omitted)');
    if (body.model === 'retired-model-x') {
      throw new Error('invalid model: retired-model-x');
    }
    return { conversation: { id: '22222222-3333-4444-5555-666666666666' } };
  };
  const res = await createConversationWithModelFallback(
    { title: 'Branch (1)', prompt: [{ text: 'hello' }] },
    'retired-model-x',
    fakeCs
  );
  assert.equal(res.conversation.id, '22222222-3333-4444-5555-666666666666');
  assert.deepEqual(seenModels, ['retired-model-x', 'pro']);
});

test('handleForkAction automatically falls back to context clone on subagent error, hydrates full checkpoint, and preserves prefillText', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'inline-fork-fallback-'));
  const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const logsDir = join(tempRoot, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });

  const compactLines = makeTranscript([
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Turn 1 question</USER_REQUEST>' },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: 'gemini-2.5-pro',
      tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Researcher"' } }],
      content: 'Turn 1 answer',
    },
    {
      step_index: 2,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      status: 'DONE',
      truncated_fields: ['content'],
      content: '# Resuming from a compaction\n<summary>\nTRUNCATED_PARTIAL',
    },
    { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Turn 2 follow-up to edit</USER_REQUEST>' },
    { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-2.5-pro', content: 'Turn 2 answer' },
  ]);
  writeFileSync(join(logsDir, 'transcript.jsonl'), `${compactLines.join('\n')}\n`, 'utf8');

  const fullLines = makeTranscript([
    {
      step_index: 2,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      status: 'DONE',
      content: '# Resuming from a compaction\n<summary>\nFULL_HYDRATED_CHECKPOINT_CONTEXT\n</summary>',
    },
  ]);
  writeFileSync(join(logsDir, 'transcript_full.jsonl'), `${fullLines.join('\n')}\n`, 'utf8');

  const csCalls = [];
  try {
    const res = await handleForkAction(
      { conversationId: convId, mode: 'before_user', userStepIndex: 3 },
      {
        appData: tempRoot,
        readSummaryMeta: () => ({ title: 'Subagent Chat', step_count: 5, project_id: 'proj-123' }),
        lsPost: async (method) => {
          assert.equal(method, 'ForkConversation');
          throw new Error('cannot fork conversation containing subagent invocations');
        },
        csPost: async (method, body) => {
          csCalls.push({ method, body });
          return {
            conversation: {
              id: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff',
              metadata: { projectId: body.projectId },
            },
          };
        },
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.fallbackMode, 'context_clone');
    assert.equal(res.newCascadeId, 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff');
    assert.equal(res.newProjectId, 'proj-123');
    assert.equal(res.turnNumber, 1);
    assert.equal(res.title, 'Subagent Chat (1)');
    assert.equal(res.prefillText, 'Turn 2 follow-up to edit');
    assert.equal(res.note, 'prefill');
    assert.equal(res.usedCheckpoint, true);

    assert.equal(csCalls.length, 1);
    assert.equal(csCalls[0].method, 'CreateConversation');
    assert.equal(csCalls[0].body.projectId, 'proj-123');
    assert.equal(csCalls[0].body.model, 'gemini-2.5-pro');
    assert.equal(csCalls[0].body.title, 'Subagent Chat (1)');
    const sentPrompt = csCalls[0].body.prompt[0].text;
    assert.equal(sentPrompt.includes('FULL_HYDRATED_CHECKPOINT_CONTEXT'), true);
    assert.equal(sentPrompt.includes('Turn 2 answer'), false);

    // Verify lineage edge persisted cleanly
    const lineagePath = join(tempRoot, 'sidecar_data', 'fork-clone', 'fork_panel', 'lineage.json');
    assert.equal(existsSync(lineagePath), true);
    const lineage = JSON.parse(readFileSync(lineagePath, 'utf8'));
    assert.equal(lineage.edges[0].kind, 'context_clone');
    assert.equal(lineage.edges[0].childId, 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('handleForkAction returns SUBAGENT_UNSUPPORTED when both native Fork and context clone fail', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'inline-fork-fail-'));
  const convId = 'aaaaaaaa-bbbb-cccc-dddd-111111111111';
  const logsDir = join(tempRoot, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    `${makeTranscript([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Hi</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Hello' },
    ]).join('\n')}\n`,
    'utf8'
  );

  try {
    const res = await handleForkAction(
      { conversationId: convId, mode: 'latest' },
      {
        appData: tempRoot,
        readSummaryMeta: () => ({ title: 'Subagent Chat', step_count: 2, project_id: '' }),
        lsPost: async () => {
          throw new Error('subagent fork unsupported');
        },
        csPost: async () => {
          throw new Error('CreateConversation offline');
        },
      }
    );
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'SUBAGENT_UNSUPPORTED');
    assert.match(res.error, /context clone fallback failed/i);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('handleForkAction mode=latest steps back to previous completed turn when final turn is actively running in-flight', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'inline-fork-inflight-'));
  const convId = 'aaaaaaaa-bbbb-cccc-dddd-222222222222';
  const logsDir = join(tempRoot, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    `${makeTranscript([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Turn 1</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'pro', content: 'Answer 1' },
      { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Turn 2</USER_REQUEST>' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'pro', content: 'Interim step' },
    ]).join('\n')}\n`,
    'utf8'
  );

  const attemptedSteps = [];
  try {
    const res = await handleForkAction(
      { conversationId: convId, mode: 'latest' },
      {
        appData: tempRoot,
        readSummaryMeta: () => ({ title: 'Running Chat', step_count: 4, project_id: 'proj-9' }),
        lsPost: async (_method, body) => {
          attemptedSteps.push(body.forkAtStepIndex);
          if (body.forkAtStepIndex === 3) {
            throw new Error('a fork must be taken at the end of a turn, but step 4 is CORTEX_STEP_TYPE_GENERIC');
          }
          throw new Error('cannot fork conversation containing subagent invocations');
        },
        csPost: async (_method, body) => ({
          conversation: { id: 'cccccccc-dddd-eeee-ffff-000000000000', metadata: { projectId: body.projectId } },
        }),
      }
    );
    assert.equal(res.ok, true);
    assert.equal(res.fallbackMode, 'context_clone');
    assert.equal(res.turnNumber, 1);
    assert.deepEqual(attemptedSteps, [3, 1]);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
