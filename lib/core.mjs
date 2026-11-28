/**
 * Pure, dependency-free transcript parsing, turn resolution, and title helpers
 * for Antigravity Inline Fork.
 */

export const ID_RE = /^[0-9a-f-]{8,}$/i;
const SUBAGENT_TOOL_RE = /^(?:invoke_subagent|swarm|run_workflow)$/i;
const SUBAGENT_TYPE_RE = /SUBAGENT/i;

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
  let current = null;
  let maxStepIndex = -1;
  let latestCompletedNonUserStep = -1;
  let lastStepIsUser = false;
  let hasSubagents = false;
  let firstSubagentTurn = 0;

  for (const obj of orderedSteps) {
    const idx = Number(obj.step_index);
    if (idx > maxStepIndex) maxStepIndex = idx;

    const isUser = obj.source === 'USER_EXPLICIT' && obj.type === 'USER_INPUT';
    const isDone = obj.status === 'DONE' || obj.status === 'ERROR' || !obj.status;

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
      if (Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls) {
          const nm = String(tc?.name || '').trim();
          if (nm && SUBAGENT_TOOL_RE.test(nm)) {
            hasSubagents = true;
            current.usesSubagent = true;
            if (!firstSubagentTurn) firstSubagentTurn = current.turnNumber;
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
  }

  return {
    turns,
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
