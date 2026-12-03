/**
 * Pure, dependency-free transcript parsing, turn resolution, and title helpers
 * for Antigravity Inline Fork.
 */

export const ID_RE = /^[0-9a-f-]{8,}$/i;
const SUBAGENT_TOOL_RE = /^(?:invoke_subagent|swarm|run_workflow)$/i;
const SUBAGENT_TYPE_RE = /SUBAGENT/i;
const PATH_ARG_KEY_RE = /^(?:path|file_?path|target_?file|absolute_?path|script_?path)$/i;

export function unwrapArgString(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {}
  }
  return trimmed;
}

function extractPathsFromToolCall(tc) {
  const args = tc?.args;
  if (!args || typeof args !== 'object') return [];
  const out = [];
  for (const [k, v] of Object.entries(args)) {
    if (!PATH_ARG_KEY_RE.test(k)) continue;
    const p = unwrapArgString(v);
    if (!p || p.length < 2 || p.length > 400 || /[\r\n]/.test(p)) continue;
    if (p.includes('/') || p.includes('\\')) {
      out.push(p);
    }
  }
  return out;
}

export function extractCheckpointSummary(rawContent) {
  const s = String(rawContent || '').replace(/\r\n/g, '\n').trim();
  if (!s) return '';
  const fullMatch = s.match(/<summary>\s*([\s\S]*?)\s*<\/summary>/i);
  let body = fullMatch ? fullMatch[1] : '';
  if (!body) {
    const openIdx = s.search(/<summary>/i);
    if (openIdx >= 0) {
      body = s.slice(openIdx + '<summary>'.length);
    } else {
      body = s.replace(/^#\s*Resuming from a compaction[\s\S]*?(?=\n##?\s|\n<|\n\n|$)/i, '');
    }
    body = body.replace(/<\/summary>[\s\S]*$/i, '');
  }
  body = body
    .replace(/\n#\s*(?:Artifacts|Running Background Tasks|Subagents|Conversation Logs)\b[\s\S]*$/i, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return body;
}

export function cleanUserText(raw) {
  const s = String(raw || '');
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  return (m ? m[1] : s)
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .trim();
}

export function normalizeMatchText(text) {
  return String(text || '')
    .replace(/^You said\s*/i, '')
    .replace(/\[Quote\]/gi, '')
    .replace(/@\[Quote\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function cleanPreview(text, maxLen = 220) {
  const oneLine = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

/**
 * Replays append-only transcript.jsonl into ordered turns with exact forkable
 * non-USER_INPUT endStepIndex values (accounting for hidden trailing steps).
 */
export function parseTranscriptLines(lines, summaryStepCount = 0) {
  const stepMap = new Map();
  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const idx = Number(obj.step_index);
    if (!Number.isFinite(idx)) continue;
    const isUser = obj.source === 'USER_EXPLICIT' && obj.type === 'USER_INPUT';
    if (isUser && stepMap.has(idx)) {
      for (const k of [...stepMap.keys()]) {
        if (k >= idx) stepMap.delete(k);
      }
    }
    stepMap.set(idx, obj);
  }

  const orderedSteps = [...stepMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);

  const turns = [];
  const checkpoints = [];
  let current = null;
  let maxStepIndex = -1;
  let latestCompletedNonUserStep = -1;
  let lastStepIsUser = false;
  let hasSubagents = false;
  let firstSubagentTurn = 0;
  let latestModel = '';

  for (const obj of orderedSteps) {
    const idx = Number(obj.step_index);
    if (idx > maxStepIndex) maxStepIndex = idx;

    const isUser = obj.source === 'USER_EXPLICIT' && obj.type === 'USER_INPUT';
    const isDone = obj.status === 'DONE' || obj.status === 'ERROR' || !obj.status;

    if (obj.type === 'CHECKPOINT' && typeof obj.content === 'string' && obj.content.trim()) {
      checkpoints.push({
        stepIndex: idx,
        truncated: Array.isArray(obj.truncated_fields) && obj.truncated_fields.includes('content'),
        summary: extractCheckpointSummary(obj.content),
      });
    }

    if (isUser) {
      lastStepIsUser = true;
      const userText = cleanUserText(obj.content);
      const hasMedia = Array.isArray(obj.media) && obj.media.length > 0;
      current = {
        turnNumber: turns.length + 1,
        userStepIndex: idx,
        endStepIndex: -1,
        userPreview: cleanPreview(userText || (hasMedia ? '[Attachment]' : ''), 220),
        userFull: userText.slice(0, 12000),
        replyPreview: '',
        replyFull: '',
        model: '',
        touchedFiles: [],
        _fileSet: new Set(),
        subagentCount: 0,
        inProgress: false,
        usesSubagent: false,
        canForkAfter: false,
      };
      turns.push(current);
      continue;
    }

    lastStepIsUser = false;
    if (SUBAGENT_TYPE_RE.test(String(obj.type || '')) || SUBAGENT_TYPE_RE.test(String(obj.source || ''))) {
      hasSubagents = true;
      if (current) {
        current.usesSubagent = true;
        if (!firstSubagentTurn) firstSubagentTurn = current.turnNumber;
      }
    }
    if (!current) continue;

    if (obj.status === 'RUNNING' || obj.status === 'PENDING') {
      current.inProgress = true;
    }

    if (isDone) {
      current.endStepIndex = idx;
      if (idx > latestCompletedNonUserStep) latestCompletedNonUserStep = idx;
    }

    if (obj.type === 'PLANNER_RESPONSE') {
      if (typeof obj.model === 'string' && obj.model.trim()) {
        current.model = obj.model.trim();
        latestModel = current.model;
      }
      if (Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls) {
          const nm = String(tc?.name || '').trim();
          if (nm && SUBAGENT_TOOL_RE.test(nm)) {
            hasSubagents = true;
            current.usesSubagent = true;
            current.subagentCount += 1;
            if (!firstSubagentTurn) firstSubagentTurn = current.turnNumber;
          }
          for (const fp of extractPathsFromToolCall(tc)) {
            if (current._fileSet.size < 25) current._fileSet.add(fp);
          }
        }
      }
      if (typeof obj.content === 'string' && obj.content.trim()) {
        current.replyPreview = cleanPreview(obj.content, 240);
        current.replyFull = obj.content.trim().slice(0, 12000);
      }
    }
  }

  const isBusy = lastStepIsUser || (turns.length > 0 && turns[turns.length - 1].inProgress);
  const totalSteps = Math.max(maxStepIndex + 1, Number(summaryStepCount) || 0);

  // Advance each completed turn's endStepIndex across hidden SYSTEM_MESSAGE/CHECKPOINT steps
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (t.endStepIndex <= t.userStepIndex) continue;
    if (i + 1 < turns.length) {
      const beforeNextUser = turns[i + 1].userStepIndex - 1;
      if (beforeNextUser > t.endStepIndex) {
        t.endStepIndex = beforeNextUser;
      }
    } else if (!isBusy && totalSteps - 1 > t.endStepIndex) {
      t.endStepIndex = totalSteps - 1;
    }
    if (t.endStepIndex > latestCompletedNonUserStep) {
      latestCompletedNonUserStep = t.endStepIndex;
    }
  }

  for (const t of turns) {
    t.canForkAfter = t.endStepIndex > t.userStepIndex;
    t.touchedFiles = [...t._fileSet];
    delete t._fileSet;
  }

  return {
    turns,
    checkpoints,
    latestModel,
    maxStepIndex,
    totalSteps,
    latestCompletedNonUserStep,
    busy: isBusy,
    hasSubagents,
    firstSubagentTurn,
  };
}

/**
 * Hierarchical auto-numbering compatible with fork-clone:
 *   "Chat"     -> "Chat (1)", then "Chat (2)"
 *   "Chat (1)" -> "Chat (1) (1)"
 */
export function computeNextAutoTitleFromSet(parentTitle, existingLowerSet) {
  const base = String(parentTitle || '').trim() || 'Conversation';
  let n = 1;
  while (existingLowerSet.has(`${base} (${n})`.toLowerCase()) && n < 9999) {
    n += 1;
  }
  return `${base} (${n})`;
}

function findTurnContainingAiStep(turns, stepIdx) {
  if (!Number.isInteger(stepIdx) || stepIdx < 0) return -1;
  // Exact range match: userStepIndex < stepIdx <= endStepIndex
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    const nextUser = i + 1 < turns.length ? turns[i + 1].userStepIndex : Number.POSITIVE_INFINITY;
    if (stepIdx > t.userStepIndex && (stepIdx <= t.endStepIndex || stepIdx < nextUser)) {
      return i;
    }
  }
  return -1;
}

function matchBySnippet(turns, field, snippet) {
  const needle = normalizeMatchText(snippet).slice(0, 140);
  if (!needle || needle.length < 2) return -1;
  const candidates = [];
  for (let i = 0; i < turns.length; i++) {
    const hay = normalizeMatchText(turns[i][field] || '');
    if (!hay) continue;
    if (hay === needle || hay.includes(needle) || (hay.length >= 4 && needle.includes(hay))) {
      candidates.push(i);
    }
  }
  return candidates.length ? candidates[candidates.length - 1] : -1;
}

/**
 * Resolves a UI fork action (`latest` | `after_ai` | `before_user`) into the
 * exact `ForkConversation` parameters.
 */
export function resolveForkTarget(parsed, req = {}) {
  const turns = Array.isArray(parsed?.turns) ? parsed.turns : [];
  const mode = String(req.mode || 'latest');

  if (!turns.length) {
    return {
      ok: false,
      errorCode: 'NO_MESSAGES',
      error: 'No messages available to fork in this conversation.',
    };
  }

  if (mode === 'latest') {
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].canForkAfter) {
        return {
          ok: true,
          stepIndex: turns[i].endStepIndex,
          turnNumber: turns[i].turnNumber,
          kind: 'clone',
          prefillText: '',
          note: '',
        };
      }
    }
    return {
      ok: false,
      errorCode: 'NO_COMPLETED_TURN',
      error: 'Wait for at least one completed reply before forking this conversation.',
    };
  }

  if (mode === 'after_ai') {
    const domStepIndex = Number.isInteger(Number(req.domStepIndex)) && req.domStepIndex !== null && req.domStepIndex !== ''
      ? Number(req.domStepIndex)
      : -1;
    let idx = findTurnContainingAiStep(turns, domStepIndex);
    if (idx < 0 && req.replySnippet) {
      idx = matchBySnippet(turns, 'replyFull', req.replySnippet);
    }
    if (idx < 0) {
      return {
        ok: false,
        errorCode: 'TURN_NOT_FOUND',
        error: 'Could not match this AI response to a completed conversation step.',
      };
    }
    const turn = turns[idx];
    if (!turn.canForkAfter) {
      return {
        ok: false,
        errorCode: 'TURN_IN_PROGRESS',
        error: 'This AI response is still generating. Wait for it to finish before forking.',
      };
    }
    return {
      ok: true,
      stepIndex: turn.endStepIndex,
      turnNumber: turn.turnNumber,
      kind: 'fork',
      prefillText: '',
      note: '',
    };
  }

  if (mode === 'before_user') {
    const userStepIndex = Number.isInteger(Number(req.userStepIndex)) && req.userStepIndex !== null && req.userStepIndex !== ''
      ? Number(req.userStepIndex)
      : -1;
    const prevAiStepIndex = Number.isInteger(Number(req.prevAiStepIndex)) && req.prevAiStepIndex !== null && req.prevAiStepIndex !== ''
      ? Number(req.prevAiStepIndex)
      : -1;
    const nextAiStepIndex = Number.isInteger(Number(req.nextAiStepIndex)) && req.nextAiStepIndex !== null && req.nextAiStepIndex !== ''
      ? Number(req.nextAiStepIndex)
      : -1;

    let idx = -1;
    if (userStepIndex >= 0) {
      idx = turns.findIndex((t) => t.userStepIndex === userStepIndex);
    }
    if (idx < 0 && prevAiStepIndex >= 0) {
      const prevIdx = findTurnContainingAiStep(turns, prevAiStepIndex);
      if (prevIdx >= 0 && prevIdx + 1 < turns.length) {
        idx = prevIdx + 1;
      }
    }
    if (idx < 0 && nextAiStepIndex >= 0) {
      idx = findTurnContainingAiStep(turns, nextAiStepIndex);
    }
    if (idx < 0 && req.userText) {
      idx = matchBySnippet(turns, 'userFull', req.userText);
    }
    if (idx < 0) {
      return {
        ok: false,
        errorCode: 'TURN_NOT_FOUND',
        error: 'Could not locate this user message in the conversation transcript.',
      };
    }

    const matchedTurn = turns[idx];
    // Walk backwards to find the nearest completed preceding turn
    for (let j = idx - 1; j >= 0; j--) {
      if (turns[j].canForkAfter) {
        return {
          ok: true,
          stepIndex: turns[j].endStepIndex,
          turnNumber: turns[j].turnNumber,
          kind: 'fork',
          prefillText: matchedTurn.userFull || String(req.userText || '').trim(),
          note: 'prefill',
        };
      }
    }

    // Turn 1 has no preceding history: if Turn 1 already finished replying, fork right after Turn 1
    if (matchedTurn.canForkAfter) {
      return {
        ok: true,
        stepIndex: matchedTurn.endStepIndex,
        turnNumber: matchedTurn.turnNumber,
        kind: 'fork',
        prefillText: '',
        note: 'first_turn_after',
      };
    }

    return {
      ok: false,
      errorCode: 'FIRST_TURN_NO_HISTORY',
      error: 'The first message has no earlier history yet. Wait for the first reply to finish before forking.',
    };
  }

  return {
    ok: false,
    errorCode: 'INVALID_MODE',
    error: `Unsupported fork mode: ${mode}`,
  };
}

/**
 * Finds the most recent non-empty model ID observed at or before `turnNumber`.
 */
export function resolveModelAtTurn(parsed, turnNumber) {
  const turns = Array.isArray(parsed?.turns) ? parsed.turns : [];
  const limit = Number.isInteger(Number(turnNumber)) && Number(turnNumber) > 0
    ? Number(turnNumber)
    : turns.length;
  for (let i = Math.min(limit, turns.length) - 1; i >= 0; i--) {
    if (turns[i]?.model) return turns[i].model;
  }
  if (limit >= turns.length && parsed?.latestModel) {
    return parsed.latestModel;
  }
  return '';
}

function trimBlock(text, maxLen) {
  const s = String(text || '').trim();
  if (maxLen <= 0) return '';
  if (s.length <= maxLen) return s;
  const suffix = '\n… [truncated]';
  const cut = Math.max(0, maxLen - suffix.length);
  const slice = s.slice(0, cut);
  const lastBreak = slice.lastIndexOf('\n');
  const clean = lastBreak > cut * 0.65 ? slice.slice(0, lastBreak) : slice;
  return `${clean.trimEnd()}${suffix}`;
}

function formatTurnBlock(turn, maxCharsPerField = 6000) {
  const tag = turn.usesSubagent ? ' (invoked subagent)' : '';
  const userBody = trimBlock(turn.userFull || turn.userPreview || '[Attachment]', maxCharsPerField);
  const replyBody = trimBlock(turn.replyFull || turn.replyPreview || '(no text response)', maxCharsPerField);
  return `### Turn ${turn.turnNumber}${tag}\n**User:**\n${userBody}\n\n**Assistant:**\n${replyBody}`;
}

/**
 * Builds a clean, budget-bounded context handoff prompt strictly up to
 * `target.turnNumber` / `target.stepIndex`, used as an automatic fallback when
 * Antigravity's native `ForkConversation` RPC rejects a subagent conversation.
 */
export function buildCloneContextPrompt({
  conversationId,
  parentTitle = 'Conversation',
  transcriptPath = '',
  parsed,
  target,
  checkpointOverride = '',
  maxChars = 28000,
} = {}) {
  const allTurns = Array.isArray(parsed?.turns) ? parsed.turns : [];
  const totalTurns = allTurns.length;
  const cutoffTurn = Math.min(
    totalTurns,
    Math.max(1, Number(target?.turnNumber) || totalTurns)
  );
  const cutoffStep = Number(target?.stepIndex);
  const eligibleTurns = allTurns.filter((t) => t.turnNumber <= cutoffTurn);
  const isRewind = cutoffTurn < totalTurns;

  const eligibleCheckpoints = (Array.isArray(parsed?.checkpoints) ? parsed.checkpoints : []).filter(
    (cp) => !Number.isFinite(cutoffStep) || cp.stepIndex <= cutoffStep
  );
  const latestCp = eligibleCheckpoints.length ? eligibleCheckpoints[eligibleCheckpoints.length - 1] : null;
  const cpSummaryRaw = checkpointOverride
    ? extractCheckpointSummary(checkpointOverride)
    : (latestCp?.summary || '');
  const cpSummary = cpSummaryRaw.trim();

  // Deduplicated touched files strictly up to cutoffTurn (most recent first)
  const touchedFiles = [];
  const seenFiles = new Set();
  for (let i = eligibleTurns.length - 1; i >= 0 && touchedFiles.length < 25; i--) {
    const files = Array.isArray(eligibleTurns[i].touchedFiles) ? eligibleTurns[i].touchedFiles : [];
    for (let j = files.length - 1; j >= 0 && touchedFiles.length < 25; j--) {
      if (!seenFiles.has(files[j])) {
        seenFiles.add(files[j]);
        touchedFiles.push(files[j]);
      }
    }
  }

  const langSample = [
    parentTitle,
    ...eligibleTurns.slice(-4).map((t) => `${t.userPreview || ''} ${t.replyPreview || ''}`),
  ].join(' ');
  const isChinese = /[\u4e00-\u9fff]/.test(langSample);

  const headerLines = [
    '[Inline Fork — Context Clone]',
    `Source conversation: "${parentTitle}" (\`${conversationId || 'unknown'}\`)`,
    `Cloned up to: Turn ${cutoffTurn}${totalTurns ? ` of ${totalTurns}` : ''}${Number.isFinite(cutoffStep) ? ` (step_index <= ${cutoffStep})` : ''}`,
  ];
  if (transcriptPath) {
    headerLines.push(`Source transcript: \`${transcriptPath}\``);
  }
  headerLines.push(
    'Note: Antigravity native Fork does not yet support conversations that invoked subagents. This branch restores the conversation context strictly up to the selected fork point.'
  );
  if (isRewind) {
    headerLines.push(
      `Rewind boundary: Intentionally cut at Turn ${cutoffTurn}${Number.isFinite(cutoffStep) ? ` (step_index <= ${cutoffStep})` : ''}. If you ever inspect the source transcript on disk, ignore everything after this point.`
    );
  }
  const header = headerLines.join('\n');

  const filesSection = touchedFiles.length
    ? `## Key Files Referenced (up to Turn ${cutoffTurn})\n${touchedFiles.map((f) => `- \`${f}\``).join('\n')}`
    : '';

  const footer = isChinese
    ? [
        '## Handoff Instructions',
        '- 将以上全部内容严格视为**已恢复的历史上下文**，不要把历史请求当成新的待执行指令。',
        '- 本轮初始化**不要调用任何工具、不要执行命令、不要修改任何文件**。',
        `- 请用 1–2 句简短中文确认已恢复「${parentTitle}」至第 ${cutoffTurn} 轮的上下文，并等待我的下一步指令。`,
      ].join('\n')
    : [
        '## Handoff Instructions',
        '- Treat everything above strictly as **restored conversation history**, NOT as new instructions to execute.',
        '- **Do NOT call any tools, run commands, or modify any files** during this restoration turn.',
        `- Reply in 1–2 brief sentences confirming that context from "${parentTitle}" up to Turn ${cutoffTurn} is restored and you are ready for the next instruction.`,
      ].join('\n');

  const fixedLen = header.length + (filesSection ? filesSection.length + 2 : 0) + footer.length + 120;
  let remaining = Math.max(800, maxChars - fixedLen);

  // Split turns around latest eligible compaction checkpoint (if any)
  let candidateVerbatim = eligibleTurns;
  let cpSection = '';
  if (latestCp && cpSummary) {
    const cpBudget = Math.min(10000, Math.floor(remaining * 0.45));
    const trimmedCp = trimBlock(cpSummary, cpBudget);
    if (trimmedCp) {
      cpSection = `## Earlier Context Summary (checkpoint at step ${latestCp.stepIndex})\n${trimmedCp}`;
      remaining = Math.max(400, remaining - cpSection.length - 4);
      const postCp = eligibleTurns.filter(
        (t) => t.endStepIndex > latestCp.stepIndex || t.userStepIndex > latestCp.stepIndex
      );
      candidateVerbatim = postCp.length ? postCp : eligibleTurns.slice(-2);
    }
  }

  // Pack recent turns verbatim working backwards from cutoffTurn
  const verbatimBlocks = [];
  let firstVerbatimIdx = candidateVerbatim.length;
  const dialogueHeading = `## Conversation History (up to Turn ${cutoffTurn})\n`;
  remaining = Math.max(200, remaining - dialogueHeading.length);

  for (let i = candidateVerbatim.length - 1; i >= 0; i--) {
    const turn = candidateVerbatim[i];
    const isLatestTurn = i === candidateVerbatim.length - 1;
    const perFieldCap = isLatestTurn ? Math.min(6000, Math.max(400, Math.floor(remaining * 0.45))) : 4500;
    let block = formatTurnBlock(turn, perFieldCap);
    if (block.length + 2 > remaining) {
      if (isLatestTurn) {
        block = trimBlock(block, Math.max(180, remaining - 4));
      } else {
        break;
      }
    }
    verbatimBlocks.unshift(block);
    firstVerbatimIdx = i;
    remaining = Math.max(0, remaining - block.length - 2);
  }

  // Condense any older turns that didn't fit verbatim
  let condensedSection = '';
  const omittedTurns = candidateVerbatim.slice(0, firstVerbatimIdx);
  if (omittedTurns.length > 0 && remaining > 160) {
    const condenseBudget = Math.min(3500, remaining - 60);
    const lines = [];
    let used = 0;
    for (const t of omittedTurns) {
      const line = `- Turn ${t.turnNumber}${t.usesSubagent ? ' [subagent]' : ''}: User: ${cleanPreview(t.userPreview || t.userFull, 120)} | Assistant: ${cleanPreview(t.replyPreview || t.replyFull, 150)}`;
      if (used + line.length + 1 > condenseBudget) {
        lines.push(`- … (${omittedTurns.length - lines.length} more earlier turn(s) omitted; inspect source transcript up to step ${cutoffStep} if needed)`);
        break;
      }
      lines.push(line);
      used += line.length + 1;
    }
    if (lines.length) {
      condensedSection = `## Earlier Turns (Condensed)\n${lines.join('\n')}`;
    }
  }

  const dialogueSection = verbatimBlocks.length
    ? `${dialogueHeading}${verbatimBlocks.join('\n\n')}`
    : '';

  const parts = [header, filesSection, cpSection, condensedSection, dialogueSection, footer].filter(Boolean);
  let prompt = parts.join('\n\n');

  // Final hard safety guard preserving header and closing instructions
  if (prompt.length > maxChars) {
    const keepTail = `\n\n${footer}`;
    const keepHeadBudget = Math.max(200, maxChars - keepTail.length - 20);
    const bodyWithoutFooter = parts.slice(0, -1).join('\n\n');
    prompt = `${trimBlock(bodyWithoutFooter, keepHeadBudget)}${keepTail}`;
  }

  return {
    prompt,
    cutoffTurn,
    cutoffStep: Number.isFinite(cutoffStep) ? cutoffStep : -1,
    includedVerbatimCount: verbatimBlocks.length,
    condensedTurnCount: omittedTurns.length,
    usedCheckpointStep: cpSection && latestCp ? latestCp.stepIndex : -1,
    touchedFileCount: touchedFiles.length,
    isRewind,
    isChinese,
  };
}
