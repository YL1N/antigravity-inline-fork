/**
 * macOS & cross-platform CDP controller for Antigravity Inline Fork.
 *
 * Uses CDP Runtime.addBinding so page UI actions call our local Sidecar process
 * directly without opening any HTTP listener, exposing CSRF tokens, or hitting
 * CSP/CORS restrictions.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
export const BRIDGE_BINDING_NAME = '__agyInlineForkBridge';

export function getJson(port, route, timeout = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    const req = http.get({ hostname: '127.0.0.1', port, path: route }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        done(null);
        return;
      }
      let body = '';
      res.on('error', () => done(null));
      res.on('data', (chunk) => {
        body += chunk;
        if (body.length > 2 * 1024 * 1024) {
          req.destroy();
          done(null);
        }
      });
      res.on('end', () => {
        try {
          done(JSON.parse(body));
        } catch {
          done(null);
        }
      });
    });
    req.on('error', () => done(null));
    const timer = setTimeout(() => {
      req.destroy();
      done(null);
    }, timeout);
    req.on('close', () => clearTimeout(timer));
  });
}

export async function inspectAntigravity(run = execFileAsync) {
  const ports = [];
  const addPort = (val) => {
    const p = Number(String(val || '').trim());
    if (Number.isInteger(p) && p > 0 && p <= 65535 && !ports.includes(p)) ports.push(p);
  };
  const readActivePortFile = (filePath) => {
    try {
      if (fs.existsSync(filePath)) {
        const firstLine = fs.readFileSync(filePath, 'utf8').split(/\r?\n/)[0].trim();
        addPort(firstLine);
      }
    } catch {}
  };

  const envPort = process.env.ANTIGRAVITY_CDP_PORT;
  if (envPort) addPort(envPort);

  if (process.platform === 'darwin') {
    let running = false;
    try {
      const { stdout } = await run('ps', ['-ax', '-o', 'args='], {
        timeout: 3000,
        maxBuffer: 4 * 1024 * 1024,
      });
      for (const line of stdout.split(/\r?\n/)) {
        if (!line.includes('Antigravity.app/Contents/MacOS/')) continue;
        running = true;
        const m = line.match(/--remote-debugging-port=(\d+)/);
        if (m) addPort(m[1]);
      }
    } catch {}
    if (!running) return { running: false, ports: [] };

    readActivePortFile(path.join(os.homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'));
    readActivePortFile(path.join(os.homedir(), 'Library', 'Application Support', 'Antigravity - Insiders', 'DevToolsActivePort'));
    return { running, ports };
  }

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    readActivePortFile(path.join(appData, 'Antigravity', 'DevToolsActivePort'));
    readActivePortFile(path.join(appData, 'Antigravity - Insiders', 'DevToolsActivePort'));
    try {
      const psCmd = `$apps=@(Get-Process -Name Antigravity -ErrorAction SilentlyContinue); $ids=@($apps | Select-Object -ExpandProperty Id); $ports=@(); if($ids.Count -gt 0){ $ports=@(Get-NetTCPConnection -ErrorAction SilentlyContinue | Where-Object { $ids -contains $_.OwningProcess -and $_.LocalAddress -eq '127.0.0.1' -and ($_.State -eq 'Listen' -or $_.RemotePort -eq 0) } | Select-Object -ExpandProperty LocalPort -Unique) }; @{running=($ids.Count -gt 0);ports=$ports} | ConvertTo-Json -Compress`;
      const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
        windowsHide: true,
        timeout: 6000,
        maxBuffer: 1024 * 1024,
      });
      const parsed = JSON.parse(String(stdout || '').replace(/^\uFEFF/, '').trim() || '{}');
      const winPorts = Array.isArray(parsed.ports) ? parsed.ports : parsed.ports ? [parsed.ports] : [];
      for (const p of winPorts) addPort(p);
      return { running: parsed.running === true, ports };
    } catch {
      return { running: ports.length > 0, ports };
    }
  }

  // Linux
  let running = false;
  try {
    const { stdout } = await run('ps', ['-eo', 'args='], {
      timeout: 3000,
      maxBuffer: 4 * 1024 * 1024,
    });
    for (const line of stdout.split(/\r?\n/)) {
      if (!/(?:^|\/)antigravity(?:\s|$)/i.test(line)) continue;
      running = true;
      const m = line.match(/--remote-debugging-port=(\d+)/);
      if (m) addPort(m[1]);
    }
  } catch {}
  readActivePortFile(path.join(os.homedir(), '.config', 'Antigravity', 'DevToolsActivePort'));
  readActivePortFile(path.join(os.homedir(), '.config', 'Antigravity - Insiders', 'DevToolsActivePort'));
  return { running: running || ports.length > 0, ports };
}

export function validDebuggerUrl(value, port) {
  try {
    const url = new URL(value);
    return url.protocol === 'ws:' && ['127.0.0.1', 'localhost'].includes(url.hostname) && Number(url.port) === port;
  } catch {
    return false;
  }
}

export function isMainAntigravityPage(target, port) {
  if (!target || target.type !== 'page') return false;
  const u = String(target.url || '');
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(u)) return false;
  return validDebuggerUrl(target.webSocketDebuggerUrl, port);
}

export class CdpBridgeController {
  constructor({
    script,
    onBridgeCall,
    inspect = inspectAntigravity,
    json = getJson,
    WebSocketImpl = globalThis.WebSocket,
    log = console.log,
  }) {
    this.script = script;
    this.onBridgeCall = onBridgeCall;
    this.inspect = inspect;
    this.json = json;
    this.WebSocketImpl = WebSocketImpl;
    this.log = log;
    this.connections = new Map();
    this.port = null;
    this.stopped = false;
    this.inFlight = false;
    this.lastError = '';
  }

  get attachedPages() {
    return [...this.connections.values()].filter((c) => c.attached).length;
  }

  async poll() {
    if (this.stopped || this.inFlight) return;
    this.inFlight = true;
    try {
      const host = await this.inspect();
      if (this.stopped) return;
      if (!host.running) {
        this.disconnect();
        return;
      }
      if (this.port && !host.ports.includes(this.port)) {
        this.disconnect();
      }
      if (!this.port) {
        for (const port of host.ports) {
          const version = await this.json(port, '/json/version');
          if (this.stopped) return;
          if (version && validDebuggerUrl(version.webSocketDebuggerUrl, port)) {
            this.port = port;
            this.log(`[inline-fork] Discovered CDP port: ${port}`);
            break;
          }
        }
      }
      if (!this.port) return;

      const pages = await this.json(this.port, '/json/list');
      if (this.stopped) return;
      if (!Array.isArray(pages)) {
        this.disconnect();
        return;
      }
      const targets = pages.filter((p) => isMainAntigravityPage(p, this.port));
      const ids = new Set(targets.map((p) => p.id));
      for (const [id, conn] of this.connections) {
        if (!ids.has(id)) {
          try { conn.ws.close(); } catch {}
          this.connections.delete(id);
        }
      }
      for (const page of targets) {
        if (!this.connections.has(page.id)) {
          this.connect(page);
        }
      }
      this.lastError = '';
    } catch (err) {
      if (this.lastError !== err.message) {
        this.log(`[inline-fork] CDP discovery error: ${err.message}`);
      }
      this.lastError = err.message;
    } finally {
      this.inFlight = false;
    }
  }

  connect(page) {
    const ws = new this.WebSocketImpl(page.webSocketDebuggerUrl);
    const conn = { ws, attached: false, seq: 100 };
    this.connections.set(page.id, conn);
    let forgotten = false;

    const forget = () => {
      if (forgotten) return;
      forgotten = true;
      clearTimeout(timer);
      if (this.connections.get(page.id) === conn) {
        this.connections.delete(page.id);
      }
    };

    const sendCdp = (method, params = {}, forcedId = null) => {
      if (ws.readyState !== 1) return;
      const id = forcedId ?? ++conn.seq;
      ws.send(JSON.stringify({ id, method, params }));
      return id;
    };

    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      forget();
    }, 7000);

    ws.onopen = () => {
      sendCdp(
        'Runtime.evaluate',
        {
          expression: `Boolean(document.querySelector('[data-testid="conversation-list-sidebar"], [data-testid="conversation-view"], .relative.flex-1.flex.min-w-0.h-full'))`,
          returnByValue: true,
        },
        1
      );
    };

    ws.onmessage = async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.id === 1) {
        if (msg.result?.result?.value !== true) {
          try { ws.close(); } catch {}
          forget();
          return;
        }
        sendCdp('Page.enable', {}, 2);
        sendCdp('Runtime.enable', {}, 3);
        sendCdp('Runtime.addBinding', { name: BRIDGE_BINDING_NAME }, 4);
        sendCdp('Page.addScriptToEvaluateOnNewDocument', { source: this.script }, 5);
        sendCdp('Runtime.evaluate', { expression: this.script }, 6);
        return;
      }

      if ([2, 3, 4, 5, 6].includes(msg.id) && (msg.error || msg.result?.exceptionDetails)) {
        this.log(`[inline-fork] CDP setup failed on step ${msg.id}: ${JSON.stringify(msg.error || msg.result?.exceptionDetails)}`);
        try { ws.close(); } catch {}
        forget();
        return;
      }

      if (msg.id === 6) {
        conn.attached = true;
        clearTimeout(timer);
        this.log(`[inline-fork] Attached to page: ${page.title || page.id}`);
        return;
      }

      if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === BRIDGE_BINDING_NAME) {
        let req;
        try {
          req = JSON.parse(String(msg.params.payload || '{}'));
        } catch {
          return;
        }
        const reqId = String(req?.reqId || '');
        if (!reqId) return;
        let result;
        try {
          result = await this.onBridgeCall(req.action, req.payload || {});
        } catch (err) {
          result = { ok: false, error: err?.message || 'Bridge call failed' };
        }
        sendCdp('Runtime.evaluate', {
          expression: `window.__agyInlineForkResolve && window.__agyInlineForkResolve(${JSON.stringify(reqId)}, ${JSON.stringify(result)})`,
        });
      }
    };

    ws.onclose = forget;
    ws.onerror = () => {
      try {
        if (ws.readyState === 0 || ws.readyState === 1) ws.close();
      } catch {}
      forget();
    };
  }

  disconnect() {
    for (const { ws } of this.connections.values()) {
      try { ws.close(); } catch {}
    }
    this.connections.clear();
    this.port = null;
  }

  stop() {
    this.stopped = true;
    this.disconnect();
  }
}
