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
  computeNextAutoTitleFromSet,
  parseTranscriptLines,
  resolveForkTarget,
} from './lib/core.mjs';
import { BRIDGE_BINDING_NAME, CdpBridgeController } from './lib/cdp.mjs';
import { buildInjectedScript } from './lib/injected.mjs';

const VERSION = '1.0.1';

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

export function lsPost(method, body, timeoutMs = 30000) {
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
        path: `/exa.language_server_pb.LanguageServerService/${method}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': csrf,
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
  try {
    const fres = await forkWithRetry(convId, target.stepIndex, postFn);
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

    if (target.kind !== 'clone' && !deps.skipLineage) {
      appendLineageEdge(appData, {
        parentId: convId,
        parentTitle,
        childId: newCascadeId,
        childTitle: finalTitle || parentTitle,
        projectId: targetProjectId,
        turnNumber: target.turnNumber,
        stepIndex: fres?.forkedAtStepIndex ?? target.stepIndex,
        kind: target.kind,
        createdAt: new Date().toISOString(),
      });
    }

    return {
      ok: true,
      newCascadeId,
      newProjectId: targetProjectId,
      forkedAtStepIndex: fres?.forkedAtStepIndex ?? target.stepIndex,
      turnNumber: target.turnNumber,
      title: finalTitle || parentTitle,
      prefillText: target.prefillText || '',
      note: target.note || '',
    };
  } catch (err) {
    const errMsg = err?.message || 'ForkConversation failed';
    const isSubagent = /subagent/i.test(errMsg);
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
