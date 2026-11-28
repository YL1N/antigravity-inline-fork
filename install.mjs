#!/usr/bin/env node
/**
 * Cross-platform installer/uninstaller for Antigravity Inline Fork.
 *
 * Installs a self-contained copy into ~/.gemini/config/plugins/antigravity-inline-fork
 * using the absolute Node.js binary path (`process.execPath`) so GUI-launched
 * Sidecars work reliably on macOS, Windows, and Linux without modifying app.asar.
 *
 * Usage:
 *   node install.mjs                     # install / upgrade
 *   node install.mjs --uninstall         # remove installed plugin
 *   node install.mjs --plugin-dir <dir>  # override destination directory (for testing)
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_NAME = 'antigravity-inline-fork';
const SIDECAR_ID = 'inline-fork';

function parseNodeVersion(ver = process.versions.node) {
  const [major = 0, minor = 0] = String(ver).split('.').map(Number);
  return { major, minor };
}

export function assertSupportedNode(ver = process.versions.node) {
  const { major, minor } = parseNodeVersion(ver);
  if (major < 22 || (major === 22 && minor < 5)) {
    throw new Error(`Node.js >= 22.5.0 is required (for built-in node:sqlite & WebSocket). Found v${ver}.`);
  }
}

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    uninstall: false,
    dryRun: false,
    pluginDir: join(homedir(), '.gemini', 'config', 'plugins', PLUGIN_NAME),
    nodeBin: process.execPath,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--uninstall' || a === 'uninstall') {
      opts.uninstall = true;
    } else if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--plugin-dir' && argv[i + 1]) {
      opts.pluginDir = resolve(argv[++i]);
    } else if (a === '--node' && argv[i + 1]) {
      opts.nodeBin = resolve(argv[++i]);
    } else if (a === '-h' || a === '--help') {
      opts.help = true;
    }
  }
  return opts;
}

export function installPlugin(opts = {}) {
  assertSupportedNode();
  const pkg = JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf8'));
  const pluginDir = resolve(opts.pluginDir || join(homedir(), '.gemini', 'config', 'plugins', PLUGIN_NAME));
  const sidecarDir = join(pluginDir, 'sidecars', SIDECAR_ID);
  const sidecarLibDir = join(sidecarDir, 'lib');
  const nodeBin = opts.nodeBin || process.execPath;

  const pluginJson = {
    name: PLUGIN_NAME,
    displayName: 'Inline Fork',
    version: pkg.version,
    description:
      'Adds Claude-Desktop-style Fork buttons directly to the left sidebar conversation menu and under every AI reply and user message in Antigravity Desktop.',
    author: { name: 'YL1N' },
    homepage: pkg.homepage,
    repository: pkg.repository?.url || '',
  };

  const sidecarJson = {
    display_name: 'Inline Fork',
    description:
      'Injects native-styled Fork Conversation menu item and per-message Fork from here hover buttons via read-only CDP + official ForkConversation RPC.',
    command: nodeBin,
    args: ['index.mjs'],
    restart_policy: 'always',
  };

  const filesToCopy = [
    ['package.json', join(sidecarDir, 'package.json')],
    ['index.mjs', join(sidecarDir, 'index.mjs')],
    ['lib/core.mjs', join(sidecarLibDir, 'core.mjs')],
    ['lib/cdp.mjs', join(sidecarLibDir, 'cdp.mjs')],
    ['lib/injected.mjs', join(sidecarLibDir, 'injected.mjs')],
  ];

  if (!opts.dryRun) {
    mkdirSync(sidecarLibDir, { recursive: true });
    for (const [srcRel, destAbs] of filesToCopy) {
      copyFileSync(join(__dirname, srcRel), destAbs);
    }
    writeFileSync(join(pluginDir, 'plugin.json'), `${JSON.stringify(pluginJson, null, 2)}\n`, 'utf8');
    writeFileSync(join(sidecarDir, 'sidecar.json'), `${JSON.stringify(sidecarJson, null, 2)}\n`, 'utf8');
  }

  return {
    pluginDir,
    sidecarDir,
    nodeBin,
    version: pkg.version,
    files: filesToCopy.map(([, d]) => d),
  };
}

export function uninstallPlugin(opts = {}) {
  const pluginDir = resolve(opts.pluginDir || join(homedir(), '.gemini', 'config', 'plugins', PLUGIN_NAME));
  const existed = existsSync(pluginDir);
  if (existed && !opts.dryRun) {
    rmSync(pluginDir, { recursive: true, force: true });
  }
  return { pluginDir, existed };
}

function main() {
  const opts = parseArgs();
  if (opts.help) {
    console.log(`Antigravity Inline Fork installer
Usage:
  node install.mjs [--plugin-dir <dir>] [--node <path>] [--dry-run]
  node install.mjs --uninstall [--plugin-dir <dir>]`);
    return;
  }

  if (opts.uninstall) {
    const res = uninstallPlugin(opts);
    if (res.existed) {
      console.log(`Removed ${PLUGIN_NAME} from ${res.pluginDir}`);
    } else {
      console.log(`Nothing to remove at ${res.pluginDir}`);
    }
    return;
  }

  const res = installPlugin(opts);
  console.log(`Installed ${PLUGIN_NAME} v${res.version}`);
  console.log(`  Plugin dir : ${res.pluginDir}`);
  console.log(`  Node binary: ${res.nodeBin}`);
  console.log('');
  console.log('Antigravity automatically discovers and starts the Sidecar (or restart Antigravity once if needed).');
  console.log('Note: Antigravity Desktop must be launched with CDP enabled (e.g. --remote-debugging-port=0).');
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(`[antigravity-inline-fork] ${err?.message || err}`);
    process.exit(1);
  }
}
