/**
 * Antigravity Inline Fork — Native Sidecar Entry Point
 *
 * Bridges injected Claude-Desktop-style UI buttons (sidebar `⋮` menu, AI reply
 * toolbar, user message hover bar) to Antigravity's official LanguageServer
 * `ForkConversation` + `UpdateConversationAnnotations` RPCs, and shares parent/child
 * lineage records with `fork-clone`.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  ID_RE,
  buildCloneContextPrompt,
  computeNextAutoTitleFromSet,
  parseTranscriptLines,
  resolveForkTarget,
  resolveModelAtTurn,
} from './lib/core.mjs';
import { BRIDGE_BINDING_NAME, CdpBridgeController } from './lib/cdp.mjs';
import { buildInjectedScript } from './lib/injected.mjs';

const VERSION = '1.1.0';

export function findAppDataDir() {
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        const appData = dirname(d);
        if (existsSync(join(appData, 'brain'))) return appData;
      }
    }
  }
  const fallback = join(homedir(), '.gemini', 'antigravity');
  return existsSync(fallback) ? fallback : '';
}

function getSharedLineagePath(appData) {
  return join(appData || join(homedir(), '.gemini', 'antigravity'), 'sidecar_data', 'fork-clone', 'fork_panel', 'lineage.json');
}

function readLineage(appData) {
  const p = getSharedLineagePath(appData);
  if (!existsSync(p)) return { edges: [] };
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return { edges: Array.isArray(parsed?.edges) ? parsed.edges : [] };
  } catch {
    return { edges: [] };
  }
}

function appendLineageEdge(appData, edge) {
  const p = getSharedLineagePath(appData);
  const current = readLineage(appData);
  const nextEdges = [edge, ...current.edges];
  if (nextEdges.length > 500) nextEdges.length = 500;
  try {
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.tmp`;
    writeFileSync(tmp, JSON.stringify({ edges: nextEdges }, null, 2), 'utf8');
    renameSync(tmp, p);
  } catch (err) {
    console.error('[inline-fork] Failed to persist lineage:', err?.message || err);
  }
}

function readSummaryMeta(appData, convId) {
  const dbPath = join(appData, 'conversation_summaries.db');
  if (!existsSync(dbPath)) return null;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    return (
      db
        .prepare('SELECT title, step_count, project_id FROM conversation_summaries WHERE conversation_id = ?')
        .get(convId) || null
    );
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

function computeNextAutoTitle(appData, parentTitle, projectId) {
  const existing = new Set();
  if (appData) {
    const dbPath = join(appData, 'conversation_summaries.db');
    if (existsSync(dbPath)) {
      let db = null;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const rows = projectId
          ? db.prepare('SELECT title FROM conversation_summaries WHERE project_id = ?').all(projectId)
          : db.prepare('SELECT title FROM conversation_summaries').all();
        for (const r of rows) {
          if (r?.title) existing.add(String(r.title).trim().toLowerCase());
        }
      } catch {} finally {
        try { db?.close(); } catch {}
      }
    }
  }
  for (const e of readLineage(appData).edges) {
    if (projectId && e?.projectId && e.projectId !== projectId) continue;
    if (e?.childTitle) existing.add(String(e.childTitle).trim().toLowerCase());
  }
  return computeNextAutoTitleFromSet(parentTitle, existing);
}

function rpcPost(servicePath, csrfHeader, method, body, timeoutMs = 30000) {
  const addr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr || !csrf) {
    return Promise.reject(new Error('Language server credentials unavailable'));
  }
  const base = new URL(addr.startsWith('http') ? addr : `http://${addr}`);
  const payload = JSON.stringify(body);
  const transport = base.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        hostname: base.hostname,
        port: base.port,
        path: `${servicePath}/${method}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          [csrfHeader]: csrf,
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
        rejectUnauthorized: false,
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = text ? JSON.parse(text) : {}; } catch {}
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(parsed?.message || text || `HTTP ${res.statusCode}`));
            return;
          }
          resolve(parsed ?? {});
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`${method}: timeout`)));
    req.on('error', reject);
    req.end(payload);
  });
}

export function lsPost(method, body, timeoutMs = 30000) {
  return rpcPost('/exa.language_server_pb.LanguageServerService', 'x-codeium-csrf-token', method, body, timeoutMs);
}

export function csPost(method, body, timeoutMs = 30000) {
  return rpcPost('/product.v1.ConversationService', 'x-antigravity-csrf-token', method, body, timeoutMs);
}

function readFullCheckpointContent(logPath, targetStepIndex) {
  if (!Number.isInteger(targetStepIndex) || targetStepIndex < 0) return '';
  const fullLogPath = join(dirname(logPath), 'transcript_full.jsonl');
  if (!existsSync(fullLogPath)) return '';
  try {
    const raw = readFileSync(fullLogPath, 'utf8');
    const stepNeedle = String(targetStepIndex);
    for (const line of raw.split(/\r?\n/)) {
      if (!line || line[0] !== '{') continue;
      if (!line.includes('"CHECKPOINT"') || !line.includes(stepNeedle)) continue;
      try {
        const obj = JSON.parse(line);
        if (Number(obj.step_index) === targetStepIndex && obj.type === 'CHECKPOINT' && typeof obj.content === 'string') {
          return obj.content;
        }
      } catch {}
    }
  } catch {}
  return '';
}

export async function createConversationWithModelFallback(baseBody, inheritedModel, csPostFn = csPost) {
  const candidates = [];
  if (inheritedModel) candidates.push(inheritedModel);
  if (inheritedModel && inheritedModel !== 'pro') candidates.push('pro');
  candidates.push('');

  let lastErr = null;
  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i];
    const body = model ? { ...baseBody, model } : { ...baseBody };
    try {
      return await csPostFn('CreateConversation', body, 25000);
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || '');
      const mayBeModelErr = /model|invalid|unknown|unsupported|400/i.test(msg);
      if (!model || !mayBeModelErr || i === candidates.length - 1) {
        throw err;
      }
    }
  }
  throw lastErr || new Error('CreateConversation failed');
}

export async function cloneContextFallback({
  convId,
  appData,
  logPath,
  parsed,
  target,
  parentTitle,
  parentProjectId,
  csPostFn = csPost,
  skipLineage = false,
}) {
  let effectiveProjectId = parentProjectId || '';
  let effectiveParentTitle = parentTitle || 'Conversation';

  if (!effectiveProjectId || effectiveParentTitle === 'Conversation') {
    try {
      const conv = await csPostFn('GetConversation', { conversationId: convId }, 8000);
      const metaPid = String(conv?.metadata?.projectId || '').trim();
      const annTitle = String(conv?.annotations?.title || conv?.state?.summary || '').trim();
      if (!effectiveProjectId && metaPid) effectiveProjectId = metaPid;
      if (effectiveParentTitle === 'Conversation' && annTitle) effectiveParentTitle = annTitle;
    } catch {}
  }

  const targetTitle = computeNextAutoTitle(appData, effectiveParentTitle, effectiveProjectId);
  const inheritedModel = resolveModelAtTurn(parsed, target.turnNumber);

  // If the latest eligible compaction checkpoint was truncated in compact transcript.jsonl,
  // hydrate its full <summary> from sibling transcript_full.jsonl.
  let checkpointOverride = '';
  const eligibleCps = (parsed?.checkpoints || []).filter(
    (cp) => !Number.isFinite(target.stepIndex) || cp.stepIndex <= target.stepIndex
  );
  const latestCp = eligibleCps.length ? eligibleCps[eligibleCps.length - 1] : null;
  if (latestCp?.truncated) {
    checkpointOverride = readFullCheckpointContent(logPath, latestCp.stepIndex);
  }

  const clone = buildCloneContextPrompt({
    conversationId: convId,
    parentTitle: effectiveParentTitle,
    transcriptPath: logPath,
    parsed,
    target,
    checkpointOverride,
  });

  const baseBody = {
    title: targetTitle,
    prompt: [{ text: clone.prompt }],
    ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
  };

  const cres = await createConversationWithModelFallback(baseBody, inheritedModel, csPostFn);
  const newCascadeId = String(cres?.conversation?.id || cres?.id || '').trim();
  if (!newCascadeId) {
    throw new Error('CreateConversation returned no conversation id');
  }
  const newProjectId = String(cres?.conversation?.metadata?.projectId || effectiveProjectId || '').trim();

  if (!skipLineage) {
    appendLineageEdge(appData, {
      parentId: convId,
      parentTitle: effectiveParentTitle,
      childId: newCascadeId,
      childTitle: targetTitle,
      projectId: newProjectId,
      turnNumber: target.turnNumber,
      stepIndex: target.stepIndex,
      kind: 'context_clone',
      createdAt: new Date().toISOString(),
    });
  }

  return {
    ok: true,
    newCascadeId,
    newProjectId,
    forkedAtStepIndex: target.stepIndex,
    turnNumber: target.turnNumber,
    title: targetTitle,
    prefillText: target.prefillText || '',
    note: target.note || '',
    fallbackMode: 'context_clone',
    usedCheckpoint: clone.usedCheckpointStep >= 0,
  };
}

export async function forkWithRetry(convId, initialStepIndex, postFn = lsPost) {
  let attemptIdx = initialStepIndex;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await postFn('ForkConversation', {
        sourceCascadeId: convId,
        forkAtStepIndex: attemptIdx,
        targetForkWorkspace: 1, // FORK_TARGET_CURRENT_WORKSPACE
      });
    } catch (err) {
      const msg = String(err?.message || '');
      const m = msg.match(/step\s+(\d+)\s+is\s+CORTEX_STEP_TYPE_(?:SYSTEM_MESSAGE|CHECKPOINT|EPHEMERAL)/i);
      if (m && attempt < 3) {
        const nextIdx = Number(m[1]);
        if (nextIdx > attemptIdx) {
          attemptIdx = nextIdx;
          continue;
        }
      }
      throw err;
    }
  }
  throw new Error('ForkConversation exhausted retries');
}

export async function handleForkAction(payload, deps = {}) {
  const convId = String(payload?.conversationId || '').trim();
  if (!convId || !ID_RE.test(convId)) {
    return { ok: false, errorCode: 'INVALID_ID', error: 'Invalid conversationId' };
  }

  const appData = deps.appData ?? findAppDataDir();
  if (!appData) {
    return { ok: false, errorCode: 'NO_APPDATA', error: 'Antigravity data directory not found' };
  }

  const logPath = join(appData, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(logPath)) {
    return { ok: false, errorCode: 'NO_MESSAGES', error: 'Transcript not found for this conversation' };
  }

  const meta = (deps.readSummaryMeta || readSummaryMeta)(appData, convId);
  const summaryStepCount = Number(meta?.step_count) || 0;
  const parentTitle = (meta?.title || payload?.title || '').trim() || 'Conversation';
  const parentProjectId = meta?.project_id || '';

  const raw = readFileSync(logPath, 'utf8');
  const parsed = parseTranscriptLines(raw.split(/\r?\n/), summaryStepCount);
  const target = resolveForkTarget(parsed, payload);
  if (!target.ok) {
    return target;
  }

  const postFn = deps.lsPost || lsPost;
  let effectiveTarget = target;
  try {
    let fres;
    try {
      fres = await forkWithRetry(convId, effectiveTarget.stepIndex, postFn);
    } catch (firstErr) {
      const firstMsg = String(firstErr?.message || '');
      // If `mode === 'latest'` raced with an actively running final turn not yet flushed as RUNNING in transcript.jsonl,
      // gracefully step back to the previous completed turn and retry.
      if (
        String(payload?.mode || 'latest') === 'latest' &&
        /end of a turn/i.test(firstMsg) &&
        parsed.turns.length >= 2 &&
        effectiveTarget.turnNumber === parsed.turns[parsed.turns.length - 1].turnNumber
      ) {
        const prevTurn = [...parsed.turns.slice(0, -1)].reverse().find((t) => t.canForkAfter);
        if (prevTurn) {
          effectiveTarget = {
            ...effectiveTarget,
            stepIndex: prevTurn.endStepIndex,
            turnNumber: prevTurn.turnNumber,
          };
          fres = await forkWithRetry(convId, effectiveTarget.stepIndex, postFn);
        } else {
          throw firstErr;
        }
      } else {
        throw firstErr;
      }
    }
    const newCascadeId = String(fres?.newCascadeId || '').trim();
    if (!newCascadeId) {
      throw new Error('ForkConversation returned no newCascadeId');
    }

    const targetProjectId = fres?.newProjectId || parentProjectId;
    const targetTitle = computeNextAutoTitle(appData, parentTitle, targetProjectId);
    let finalTitle = targetTitle;
    try {
      await postFn(
        'UpdateConversationAnnotations',
        {
          cascadeId: newCascadeId,
          annotations: { title: targetTitle },
          mergeAnnotations: true,
        },
        10000
      );
    } catch (err) {
      finalTitle = parentTitle;
      console.error('[inline-fork] UpdateConversationAnnotations failed:', err?.message || err);
    }

    if (effectiveTarget.kind !== 'clone' && !deps.skipLineage) {
      appendLineageEdge(appData, {
        parentId: convId,
        parentTitle,
        childId: newCascadeId,
        childTitle: finalTitle || parentTitle,
        projectId: targetProjectId,
        turnNumber: effectiveTarget.turnNumber,
        stepIndex: fres?.forkedAtStepIndex ?? effectiveTarget.stepIndex,
        kind: effectiveTarget.kind,
        createdAt: new Date().toISOString(),
      });
    }

    return {
      ok: true,
      newCascadeId,
      newProjectId: targetProjectId,
      forkedAtStepIndex: fres?.forkedAtStepIndex ?? effectiveTarget.stepIndex,
      turnNumber: effectiveTarget.turnNumber,
      title: finalTitle || parentTitle,
      prefillText: effectiveTarget.prefillText || '',
      note: effectiveTarget.note || '',
    };
  } catch (err) {
    const errMsg = err?.message || 'ForkConversation failed';
    const isSubagent = /subagent/i.test(errMsg);
    if (isSubagent && !deps.disableCloneFallback) {
      console.warn('[inline-fork] Native ForkConversation rejected subagent chat; falling back to context clone.');
      try {
        return await cloneContextFallback({
          convId,
          appData,
          logPath,
          parsed,
          target: effectiveTarget,
          parentTitle,
          parentProjectId,
          csPostFn: deps.csPost || csPost,
          skipLineage: Boolean(deps.skipLineage),
        });
      } catch (fallbackErr) {
        const fbMsg = fallbackErr?.message || 'Context clone fallback failed';
        console.error('[inline-fork] Context clone fallback failed:', fbMsg);
        return {
          ok: false,
          error: `${errMsg} (context clone fallback failed: ${fbMsg})`,
          errorCode: 'SUBAGENT_UNSUPPORTED',
        };
      }
    }
    console.error('[inline-fork] Fork failed:', errMsg);
    return {
      ok: false,
      error: errMsg,
      ...(isSubagent ? { errorCode: 'SUBAGENT_UNSUPPORTED' } : {}),
    };
  }
}

export function startDaemon() {
  const hasLsCreds = Boolean(
    (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim() &&
    (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim()
  );
  console.log(`[inline-fork] Starting v${VERSION} (lsCredentials=${hasLsCreds})`);

  const script = buildInjectedScript({ bindingName: BRIDGE_BINDING_NAME, version: VERSION });
  const cdp = new CdpBridgeController({
    script,
    onBridgeCall: async (action, payload) => {
      if (action === 'ping') {
        return { ok: true, version: VERSION, lsCredentials: hasLsCreds };
      }
      if (action === 'fork') {
        return handleForkAction(payload);
      }
      return { ok: false, error: `Unknown action: ${action}` };
    },
  });

  cdp.poll();
  const interval = setInterval(() => cdp.poll(), 3000);

  const shutdown = () => {
    clearInterval(interval);
    cdp.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return { cdp, shutdown };
}

// Run when invoked directly as the Sidecar entrypoint
const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  startDaemon();
}
