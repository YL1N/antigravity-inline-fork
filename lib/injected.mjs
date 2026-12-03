/**
 * Builds the Trusted-Types-safe renderer injection script for Antigravity Desktop.
 *
 * Injects Claude-Desktop-style Fork actions directly into native Antigravity UI:
 *  1. Left sidebar conversation `⋮` (and right-click) menu -> "派生分支会话" / "Fork Conversation"
 *  2. Every AI reply action toolbar -> `⑂` "Fork from here" right beside Copy / Good / Bad
 *  3. Every User message hover action bar -> `⑂` "Fork from here" right beside Copy / Undo
 */

export function buildInjectedScript({ bindingName = '__agyInlineForkBridge', version = '1.0.0' } = {}) {
  return `(() => {
  'use strict';

  const BINDING = ${JSON.stringify(bindingName)};
  const VERSION = ${JSON.stringify(version)};
  const STYLE_ID = 'agy-inline-fork-style';
  const TOAST_ID = 'agy-inline-fork-toast';
  const SVG_NS = 'http://www.w3.org/2000/svg';

  // Cleanly tear down any previous injection instance
  if (typeof window.__agyInlineForkDispose === 'function') {
    try { window.__agyInlineForkDispose(); } catch {}
  }

  let disposed = false;
  let busy = false;
  let reqSeq = 0;
  const pending = new Map();
  let lastSidebarTarget = null;
  let toastTimer = null;
  let scanScheduled = false;

  // ---------- Bridge RPC ----------
  window.__agyInlineForkResolve = (reqId, result) => {
    const entry = pending.get(reqId);
    if (!entry) return;
    pending.delete(reqId);
    clearTimeout(entry.timer);
    entry.resolve(result);
  };

  function callBridge(action, payload, timeoutMs = 35000) {
    return new Promise((resolve) => {
      const fn = window[BINDING];
      if (typeof fn !== 'function') {
        resolve({ ok: false, error: 'Inline Fork bridge unavailable' });
        return;
      }
      const reqId = 'if_' + (++reqSeq) + '_' + Date.now();
      const timer = setTimeout(() => {
        pending.delete(reqId);
        resolve({ ok: false, error: 'Fork request timed out' });
      }, timeoutMs);
      pending.set(reqId, { resolve, timer });
      try {
        fn(JSON.stringify({ reqId, action, payload }));
      } catch (err) {
        pending.delete(reqId);
        clearTimeout(timer);
        resolve({ ok: false, error: err && err.message ? err.message : 'Bridge invocation failed' });
      }
    });
  }

  // ---------- Language / i18n Detection ----------
  function isChineseUI() {
    if (window.__AGY_I18N_CONFIG__ && /^zh/i.test(String(window.__AGY_I18N_CONFIG__.lang || window.__AGY_I18N_CONFIG__.locale || ''))) {
      return true;
    }
    if (document.querySelector('button[aria-label="复制"], button[aria-label="优质回答"], button[aria-label="更多选项"]')) {
      return true;
    }
    const navText = document.querySelector('[data-testid="sidebar-navigation-items"]')?.textContent || '';
    if (/新会话|新建|自动化|全部/.test(navText)) return true;
    return /^zh/i.test(document.documentElement.lang || '');
  }

  function L() {
    if (isChineseUI()) {
      return {
        menuLabel: '派生分支会话',
        aiTooltip: '从此回复处派生 (Fork from here)',
        userTooltip: '从此消息处派生 (Fork from here)',
        forking: '正在派生分支会话…',
        forked: (t) => '已派生：' + t,
        forkedPrefill: (t) => '已派生并填入输入：' + t,
        forkedFirstAfter: (t) => '首轮已从回复后派生：' + t,
        cloned: (t, n) => '原会话含子代理，已从第 ' + n + ' 轮复制上下文到：' + t,
        clonedPrefill: (t, n) => '原会话含子代理，已从第 ' + n + ' 轮复制上下文并填入输入：' + t,
        clonedFirstAfter: (t) => '原会话含子代理，已从首轮回复后复制上下文到：' + t,
        open: '打开',
        subagentErr: '官方引擎暂不支持派生调用过子代理（Subagent）的会话，上下文复制回退也失败',
        noCompletedErr: '当前会话尚未有已完成的回复，暂无法派生',
        firstTurnErr: '首条消息前无历史上下文，请等待首轮回复完成后派生',
        inProgressErr: '该条回复仍在生成中，请稍候完成后再派生',
        genericErr: (m) => '派生失败：' + m,
      };
    }
    return {
      menuLabel: 'Fork Conversation',
      aiTooltip: 'Fork from here',
      userTooltip: 'Fork from here',
      forking: 'Forking conversation…',
      forked: (t) => 'Forked: ' + t,
      forkedPrefill: (t) => 'Forked & prefilled: ' + t,
      forkedFirstAfter: (t) => 'Forked after Turn 1: ' + t,
      cloned: (t, n) => 'Subagent chat — cloned context (Turn ' + n + ') to: ' + t,
      clonedPrefill: (t, n) => 'Subagent chat — cloned context (Turn ' + n + ') & prefilled: ' + t,
      clonedFirstAfter: (t) => 'Subagent chat — cloned context after Turn 1 to: ' + t,
      open: 'Open',
      subagentErr: "Native fork doesn't support subagent chats and context-clone fallback failed.",
      noCompletedErr: 'Wait for at least one completed reply before forking.',
      firstTurnErr: 'No history before the first message yet. Wait for the first reply to complete.',
      inProgressErr: 'This response is still generating.',
      genericErr: (m) => 'Fork failed: ' + m,
    };
  }

  // ---------- Styles (Native Theme Variables) ----------
  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '/* Antigravity Inline Fork v' + VERSION + ' */',
      '[data-agy-fork-btn] { position: relative; }',
      '[data-agy-fork-btn][data-busy="1"] { opacity: 0.55; pointer-events: none; }',
      '[data-agy-fork-btn][data-busy="1"] svg { animation: agy-if-spin 0.9s linear infinite; }',
      '@keyframes agy-if-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }',
      '[data-agy-fork-tip]::after {',
      '  content: attr(data-agy-fork-tip);',
      '  position: absolute;',
      '  left: 0;',
      '  bottom: calc(100% + 6px);',
      '  transform: translateY(2px);',
      '  padding: 4px 8px;',
      '  border-radius: 6px;',
      '  font-size: 11.5px;',
      '  line-height: 1.3;',
      '  font-weight: 500;',
      '  white-space: nowrap;',
      '  pointer-events: none;',
      '  opacity: 0;',
      '  transition: opacity 110ms ease, transform 110ms ease;',
      '  background: var(--foreground, #1f1e1d);',
      '  color: var(--background, #fcfcfb);',
      '  box-shadow: 0 3px 10px rgba(0, 0, 0, 0.18);',
      '  z-index: 9999;',
      '}',
      '[data-agy-fork-btn="user"][data-agy-fork-tip]::after {',
      '  left: auto;',
      '  right: 0;',
      '}',
      '[data-agy-fork-tip]:hover::after, [data-agy-fork-tip]:focus-visible::after {',
      '  opacity: 1;',
      '  transform: translateY(0);',
      '}',
      '#' + TOAST_ID + ' {',
      '  position: fixed;',
      '  right: 20px;',
      '  bottom: 20px;',
      '  z-index: 99999;',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 10px;',
      '  max-width: 460px;',
      '  padding: 9px 13px;',
      '  border-radius: 10px;',
      '  font-size: 13px;',
      '  line-height: 1.4;',
      '  background: var(--background, #fcfcfb);',
      '  color: var(--foreground, #1f1e1d);',
      '  border: 1px solid var(--border, rgba(0,0,0,0.16));',
      '  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.14);',
      '  opacity: 0;',
      '  transform: translateY(6px);',
      '  transition: opacity 150ms ease, transform 150ms ease;',
      '  pointer-events: none;',
      '}',
      '#' + TOAST_ID + '[data-open="1"] {',
      '  opacity: 1;',
      '  transform: translateY(0);',
      '  pointer-events: auto;',
      '}',
      '#' + TOAST_ID + '[data-kind="error"] {',
      '  border-color: rgba(217, 68, 68, 0.45);',
      '}',
      '#' + TOAST_ID + ' .agy-if-toast-open {',
      '  flex-shrink: 0;',
      '  padding: 2px 8px;',
      '  border-radius: 6px;',
      '  font-size: 12px;',
      '  font-weight: 500;',
      '  cursor: pointer;',
      '  border: 1px solid var(--border, rgba(0,0,0,0.2));',
      '  background: transparent;',
      '  color: inherit;',
      '}',
      '#' + TOAST_ID + ' .agy-if-toast-open:hover {',
      '  background: var(--secondary, rgba(0,0,0,0.06));',
      '}',
    ].join('\\n');
    (document.head || document.documentElement).appendChild(style);
  }

  // ---------- Safe SVG Builder (DOM API only) ----------
  function createForkSvg(size = 16, extraClass = '') {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('xmlns', SVG_NS);
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.9');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (extraClass) svg.setAttribute('class', extraClass);

    const nodes = [
      ['circle', { cx: '12', cy: '18', r: '3' }],
      ['circle', { cx: '6', cy: '6', r: '3' }],
      ['circle', { cx: '18', cy: '6', r: '3' }],
      ['path', { d: 'M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9' }],
      ['path', { d: 'M12 12v3' }],
    ];
    for (const [tag, attrs] of nodes) {
      const el = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      svg.appendChild(el);
    }
    return svg;
  }

  // ---------- Non-Intrusive Toast ----------
  function showToast(kind, text, openConvId = '', projectId = '', durationMs = 3600) {
    let el = document.getElementById(TOAST_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = TOAST_ID;
      el.setAttribute('data-agy-inline-fork', '1');
      el.setAttribute('role', 'status');
      document.body.appendChild(el);
    }
    while (el.firstChild) el.removeChild(el.firstChild);

    const icon = createForkSvg(15);
    icon.style.flexShrink = '0';
    icon.style.opacity = '0.85';
    el.appendChild(icon);

    const span = document.createElement('span');
    span.textContent = text;
    el.appendChild(span);

    if (openConvId) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'agy-if-toast-open';
      btn.textContent = L().open;
      btn.addEventListener('click', () => {
        navigateToConversation(openConvId, projectId);
      });
      el.appendChild(btn);
    }

    el.setAttribute('data-kind', kind);
    el.setAttribute('data-open', '1');

    if (toastTimer) clearTimeout(toastTimer);
    if (durationMs > 0) {
      toastTimer = setTimeout(() => {
        if (el) el.setAttribute('data-open', '0');
      }, durationMs);
    }
  }

  // ---------- Conversation Navigation & Composer Prefill ----------
  function currentConversationId() {
    const m = location.pathname.match(/^\\/c\\/([0-9a-f-]{8,})/i);
    return m ? m[1] : '';
  }

  function findSidebarLink(convId) {
    return (
      document.querySelector('[data-testid="conversation-row-sidebar"][data-cascade-id="' + convId + '"] a[href^="/c/"]') ||
      document.querySelector('a[href="/c/' + convId + '"]')
    );
  }

  async function navigateToConversation(convId, projectId = '') {
    if (!convId) return;
    // Wait briefly for Antigravity's sidebar stream to insert the new conversation row
    for (let i = 0; i < 18; i++) {
      const link = findSidebarLink(convId);
      if (link) {
        link.click();
        return;
      }
      await new Promise((r) => setTimeout(r, 110));
    }
    // Fallback: SPA URL navigation preserving project query
    const url = new URL(location.href);
    url.pathname = '/c/' + convId;
    if (projectId) url.searchParams.set('project', projectId);
    const targetUrl = url.pathname + url.search;
    try {
      window.history.pushState({}, '', targetUrl);
      window.dispatchEvent(new PopStateEvent('popstate'));
      await new Promise((r) => setTimeout(r, 350));
      if (!location.pathname.includes(convId)) {
        window.location.assign(url.toString());
      }
    } catch {
      window.location.assign(url.toString());
    }
  }

  async function prefillComposerWhenReady(targetConvId, text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    for (let i = 0; i < 50; i++) {
      if (disposed) return;
      if (location.pathname.includes(targetConvId)) {
        const box = document.querySelector('[data-testid="agent-input-box"]');
        const editable = box && box.querySelector('[contenteditable="true"], textarea');
        if (editable) {
          await new Promise((r) => setTimeout(r, 180));
          try {
            editable.focus();
            if (editable.tagName === 'TEXTAREA') {
              const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
              if (setter) setter.call(editable, clean);
              else editable.value = clean;
              editable.dispatchEvent(new Event('input', { bubbles: true }));
              return;
            }
            // Lexical contenteditable: synthetic paste updates internal EditorState cleanly
            const dt = new DataTransfer();
            dt.setData('text/plain', clean);
            const pasteEvt = new ClipboardEvent('paste', {
              bubbles: true,
              cancelable: true,
              clipboardData: dt,
            });
            editable.dispatchEvent(pasteEvt);
            await new Promise((r) => setTimeout(r, 80));
            if (!(editable.textContent || '').trim()) {
              document.execCommand('insertText', false, clean);
            }
          } catch {}
          return;
        }
      }
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  // ---------- Unified Fork Executor ----------
  async function runFork(payload, triggerBtn = null) {
    if (busy) return;
    const convId = payload.conversationId || currentConversationId();
    if (!convId) return;

    const str = L();
    busy = true;
    if (triggerBtn) triggerBtn.setAttribute('data-busy', '1');
    showToast('loading', str.forking, '', '', 0);

    try {
      const res = await callBridge('fork', { ...payload, conversationId: convId });
      if (!res || !res.ok) {
        let msg = res?.error || 'Unknown error';
        if (res?.errorCode === 'SUBAGENT_UNSUPPORTED') msg = str.subagentErr;
        else if (res?.errorCode === 'NO_COMPLETED_TURN' || res?.errorCode === 'NO_MESSAGES') msg = str.noCompletedErr;
        else if (res?.errorCode === 'FIRST_TURN_NO_HISTORY') msg = str.firstTurnErr;
        else if (res?.errorCode === 'TURN_IN_PROGRESS') msg = str.inProgressErr;
        else msg = str.genericErr(msg);
        showToast('error', msg, '', '', 6000);
        return;
      }

      const title = res.title || 'Fork';
      const isCloneFallback = res.fallbackMode === 'context_clone';
      const turnNum = Number(res.turnNumber) || 1;
      const successText = isCloneFallback
        ? res.note === 'prefill' && res.prefillText
          ? str.clonedPrefill(title, turnNum)
          : res.note === 'first_turn_after'
            ? str.clonedFirstAfter(title)
            : str.cloned(title, turnNum)
        : res.note === 'prefill' && res.prefillText
          ? str.forkedPrefill(title)
          : res.note === 'first_turn_after'
            ? str.forkedFirstAfter(title)
            : str.forked(title);

      showToast('success', successText, res.newCascadeId, res.newProjectId || '', isCloneFallback ? 5500 : 4000);
      await navigateToConversation(res.newCascadeId, res.newProjectId || '');
      if (res.prefillText) {
        prefillComposerWhenReady(res.newCascadeId, res.prefillText);
      }
    } finally {
      busy = false;
      if (triggerBtn && triggerBtn.isConnected) {
        triggerBtn.removeAttribute('data-busy');
      }
    }
  }

  // ---------- DOM Helpers for Exact Step & Pane Resolution ----------
  function findSurroundingSteps(anchorEl) {
    const scope =
      anchorEl.closest('[data-testid="autoscroll-viewport"]') ||
      anchorEl.closest('[data-testid="conversation-view"]') ||
      document.querySelector('[data-testid="autoscroll-viewport"]') ||
      document.body;
    const stepEls = scope.querySelectorAll('[data-step-index]');
    let prevStep = null;
    let nextStep = null;
    for (const el of stepEls) {
      const raw = el.getAttribute('data-step-index');
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0) continue;
      const pos = el.compareDocumentPosition(anchorEl);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
        prevStep = n;
      } else if (pos & Node.DOCUMENT_POSITION_PRECEDING) {
        if (nextStep === null) nextStep = n;
      }
    }
    return { prevStep, nextStep };
  }

  function readFiberProps(el, keys) {
    const out = {};
    if (!el) return out;
    const fk = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    if (!fk) return out;
    let f = el[fk];
    for (let d = 0; d < 20 && f; d++) {
      const p = f.memoizedProps;
      if (p && typeof p === 'object') {
        for (const k of keys) {
          if (out[k] === undefined && p[k] !== undefined) {
            out[k] = p[k];
          }
        }
      }
      f = f.return;
    }
    return out;
  }

  function readUserStepFromFiber(el) {
    const props = readFiberProps(el, ['userStepIndex']);
    return typeof props.userStepIndex === 'number' && Number.isInteger(props.userStepIndex)
      ? props.userStepIndex
      : null;
  }

  function readCascadeIdFromElement(el) {
    const props = readFiberProps(el, ['cascadeId']);
    if (typeof props.cascadeId === 'string' && /^[0-9a-f-]{8,}$/i.test(props.cascadeId)) {
      return props.cascadeId;
    }
    return currentConversationId();
  }

  // ---------- 1. Inject AI Reply Toolbar Button ----------
  function injectAiToolbars() {
    const str = L();
    const toolbars = document.querySelectorAll('[data-testid="cascade-system-message-toolbar"]');
    for (const tb of toolbars) {
      if (tb.querySelector('[data-agy-fork-btn="ai"]')) continue;
      // Locate the native icon button row (Copy / Good / Bad)
      const siblingBtn = tb.querySelector('button.agy-button-icon, button[aria-label]');
      if (!siblingBtn || !siblingBtn.parentElement) continue;
      const row = siblingBtn.parentElement;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = siblingBtn.className;
      btn.setAttribute('data-agy-inline-fork', '1');
      btn.setAttribute('data-agy-fork-btn', 'ai');
      btn.setAttribute('data-agy-fork-tip', str.aiTooltip);
      btn.setAttribute('aria-label', str.aiTooltip);
      btn.appendChild(createForkSvg(15, 'h-4 w-4'));

      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const conversationId = readCascadeIdFromElement(tb);
        const { prevStep } = findSurroundingSteps(tb);
        // Grab preceding agent-response text inside the same pane as fallback
        let replySnippet = '';
        const scope = tb.closest('[data-testid="autoscroll-viewport"]') || tb.closest('[data-testid="conversation-view"]') || document;
        const resps = scope.querySelectorAll('[data-testid="agent-response"]');
        let prevResp = null;
        for (const r of resps) {
          if (r.compareDocumentPosition(tb) & Node.DOCUMENT_POSITION_FOLLOWING) prevResp = r;
        }
        if (prevResp) {
          replySnippet = (prevResp.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 260);
        }
        runFork({ conversationId, mode: 'after_ai', domStepIndex: prevStep, replySnippet }, btn);
      });

      row.appendChild(btn);
    }
  }

  // ---------- 2. Inject User Message Hover Button ----------
  function injectUserActionBars() {
    const str = L();
    const bars = document.querySelectorAll('[data-testid="user-message-actions"]');
    for (const bar of bars) {
      if (bar.querySelector('[data-agy-fork-btn="user"]')) continue;
      const siblingBtn = bar.querySelector('button[data-testid="revert-button"], button');
      if (!siblingBtn || !siblingBtn.parentElement) continue;
      const row = siblingBtn.parentElement;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.tabIndex = 0;
      btn.className = siblingBtn.className;
      btn.setAttribute('data-no-scroll-jump', 'true');
      btn.setAttribute('data-agy-inline-fork', '1');
      btn.setAttribute('data-agy-fork-btn', 'user');
      btn.setAttribute('data-agy-fork-tip', str.userTooltip);
      btn.setAttribute('aria-label', str.userTooltip);
      btn.appendChild(createForkSvg(15, 'w-4 h-4'));

      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const userMsg = bar.closest('[data-testid="user-message"]') || bar.closest('[data-testid="user-input-step"]') || bar;
        const revertBtn = bar.querySelector('[data-testid="revert-button"]');
        const conversationId = readCascadeIdFromElement(revertBtn || bar);
        const userStepIndex = readUserStepFromFiber(revertBtn || bar);
        const { prevStep, nextStep } = findSurroundingSteps(userMsg);
        const contentEl = userMsg.querySelector('[data-testid="user-message-content"]');
        const userText = (contentEl ? contentEl.innerText : '').trim();
        runFork(
          {
            conversationId,
            mode: 'before_user',
            userStepIndex,
            prevAiStepIndex: prevStep,
            nextAiStepIndex: nextStep,
            userText,
          },
          btn
        );
      });

      row.appendChild(btn);
    }
  }

  // ---------- 3. Inject Left Sidebar Conversation Menu Item ----------
  function captureSidebarTarget(ev) {
    const target = ev.target instanceof Element ? ev.target : null;
    if (!target) return;
    const row = target.closest('[data-testid="conversation-row-sidebar"]');
    if (!row) return;
    let cascadeId = row.getAttribute('data-cascade-id') || '';
    const link = row.querySelector('a[href^="/c/"]');
    if (!cascadeId && link) {
      const m = (link.getAttribute('href') || '').match(/^\\/c\\/([0-9a-f-]{8,})/i);
      if (m) cascadeId = m[1];
    }
    if (!cascadeId) return;
    const title = (link && link.getAttribute('aria-label')) || (row.textContent || '').trim().slice(0, 120);
    lastSidebarTarget = { cascadeId, title, ts: Date.now() };
  }

  function resolveActiveSidebarTarget() {
    // Prefer an explicitly open kebab button in the sidebar if Radix marks it
    const openKebab = document.querySelector(
      '[data-testid="conversation-row-sidebar"] [data-testid="conversation-kebab"][aria-expanded="true"], [data-testid="conversation-row-sidebar"] [data-testid="conversation-kebab"][data-state="open"]'
    );
    if (openKebab) {
      const row = openKebab.closest('[data-testid="conversation-row-sidebar"]');
      const cascadeId = row && row.getAttribute('data-cascade-id');
      if (cascadeId) {
        const link = row.querySelector('a[href^="/c/"]');
        return { cascadeId, title: (link && link.getAttribute('aria-label')) || '' };
      }
    }
    if (lastSidebarTarget && Date.now() - lastSidebarTarget.ts < 8000) {
      return lastSidebarTarget;
    }
    return null;
  }

  function closeOpenMenu(menu) {
    try {
      menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    } catch {}
  }

  function injectSidebarMenu() {
    const menus = document.querySelectorAll('[role="menu"]');
    if (!menus.length) return;
    const targetInfo = resolveActiveSidebarTarget();
    if (!targetInfo) return;

    const str = L();
    for (const menu of menus) {
      if (menu.querySelector('[data-agy-fork-menu-item="1"]')) continue;

      const items = [...menu.querySelectorAll('[role="menuitem"]')];
      if (items.length < 3) continue;
      const texts = items.map((i) => (i.textContent || '').trim());
      const hasRenameOrPin = texts.some((t) => /^(重命名|Rename|置顶|取消置顶|Pin|Unpin)/i.test(t));
      const hasArchiveOrDelete = texts.some((t) => /^(归档|Archive|删除|Delete)/i.test(t));
      if (!hasRenameOrPin || !hasArchiveOrDelete) continue;

      // Pick a clean non-destructive template menuitem (e.g. Rename) for 100% native styling
      const templateItem =
        items.find((i) => /^(重命名|Rename|标记为未读|Mark as unread)/i.test((i.textContent || '').trim())) ||
        items[0];
      const templateSvg = templateItem.querySelector('svg');

      const item = document.createElement('div');
      item.setAttribute('role', 'menuitem');
      item.setAttribute('tabindex', '-1');
      item.setAttribute('data-orientation', templateItem.getAttribute('data-orientation') || 'vertical');
      item.setAttribute('data-radix-collection-item', '');
      item.setAttribute('data-agy-inline-fork', '1');
      item.setAttribute('data-agy-fork-menu-item', '1');
      item.className = templateItem.className;

      const iconSize = templateSvg ? Number(templateSvg.getAttribute('width')) || 16 : 16;
      const iconClass = templateSvg ? String(templateSvg.getAttribute('class') || '') : 'h-4 w-4 shrink-0';
      item.appendChild(createForkSvg(iconSize, iconClass));

      const labelSpan = document.createElement('span');
      labelSpan.textContent = str.menuLabel;
      item.appendChild(labelSpan);

      item.addEventListener('pointerenter', () => {
        item.setAttribute('data-highlighted', '');
      });
      item.addEventListener('pointerleave', () => {
        item.removeAttribute('data-highlighted');
      });

      const activate = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        closeOpenMenu(menu);
        runFork({
          mode: 'latest',
          conversationId: targetInfo.cascadeId,
          title: targetInfo.title,
        });
      };

      item.addEventListener('click', activate);
      item.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') activate(ev);
      });

      // Insert cleanly in the middle action group (right after Split / before separator above Archive)
      const splitItem = items.find((i) => /^(分屏|Split|复制|Copy)/i.test((i.textContent || '').trim()));
      const archiveItem = items.find((i) => /^(归档|Archive|删除|Delete)/i.test((i.textContent || '').trim()));
      let inserted = false;
      if (archiveItem) {
        const archParent = archiveItem.parentElement;
        const prev = archiveItem.previousElementSibling;
        if (prev && prev.getAttribute('role') === 'separator' && archParent) {
          archParent.insertBefore(item, prev);
          inserted = true;
        } else if (archParent && archParent !== menu && archParent.previousElementSibling?.getAttribute('role') === 'separator') {
          const midGroup = splitItem ? splitItem.parentElement : null;
          if (midGroup && midGroup !== archParent) {
            midGroup.appendChild(item);
            inserted = true;
          } else {
            menu.insertBefore(item, archParent.previousElementSibling);
            inserted = true;
          }
        } else if (archParent) {
          archParent.insertBefore(item, archiveItem);
          inserted = true;
        }
      }
      if (!inserted) {
        (templateItem.parentElement || menu).appendChild(item);
      }
    }
  }

  // ---------- Orchestration & MutationObserver ----------
  function scanAll() {
    scanScheduled = false;
    if (disposed) return;
    ensureStyles();
    injectAiToolbars();
    injectUserActionBars();
    injectSidebarMenu();
  }

  function scheduleScan() {
    if (disposed || scanScheduled) return;
    scanScheduled = true;
    requestAnimationFrame(scanAll);
  }

  const observer = new MutationObserver(() => {
    scheduleScan();
  });

  document.addEventListener('pointerdown', captureSidebarTarget, true);
  document.addEventListener('contextmenu', captureSidebarTarget, true);
  document.addEventListener('click', captureSidebarTarget, true);

  observer.observe(document.documentElement || document.body, {
    childList: true,
    subtree: true,
  });

  // Periodic safety sweep for virtualized scroll updates
  const sweepTimer = setInterval(() => {
    if (!disposed) scanAll();
  }, 1500);

  scanAll();

  window.__AGY_INLINE_FORK__ = {
    version: VERSION,
    active: true,
    scan: scanAll,
  };

  window.__agyInlineForkDispose = () => {
    disposed = true;
    clearInterval(sweepTimer);
    if (toastTimer) clearTimeout(toastTimer);
    observer.disconnect();
    document.removeEventListener('pointerdown', captureSidebarTarget, true);
    document.removeEventListener('contextmenu', captureSidebarTarget, true);
    document.removeEventListener('click', captureSidebarTarget, true);
    for (const el of document.querySelectorAll('[data-agy-inline-fork="1"]')) {
      el.remove();
    }
    const st = document.getElementById(STYLE_ID);
    if (st) st.remove();
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: 'Disposed' });
    }
    pending.clear();
  };
})();`;
}
