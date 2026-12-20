'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');
const { Uri, createVscodeMock, createPanel } = require('./vscode-mock');

const EXTENSION = path.join(__dirname, '..', 'extension.js');
const PDF_PATH = '/docs/book.pdf';
const PDF_BYTES = '%PDF-1.7 test';

let calls;
let extension;
let globalState;
const originalLoad = Module._load;

/** A Memento kept in memory; pass the same one to load() to simulate restarting VS Code. */
function createMemento() {
  const data = {};
  return {
    data,
    get: (key, fallback) => (key in data ? structuredClone(data[key]) : fallback),
    update: async (key, value) => {
      data[key] = structuredClone(value);
    },
  };
}

/** Loads a fresh copy of extension.js against a new mock and activates it. */
function load(options = {}, memento = createMemento()) {
  const mock = createVscodeMock({ files: { [PDF_PATH]: PDF_BYTES }, ...options });
  calls = mock.calls;
  globalState = memento;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? mock.vscode : originalLoad.call(this, request, ...rest);
  };
  delete require.cache[require.resolve(EXTENSION)];
  extension = require(EXTENSION);
  extension.activate({ extensionUri: Uri.file('/ext'), subscriptions: [], globalState });
}

/** Opens a PDF in a fake panel and returns the panel. */
async function open(panelOptions) {
  const provider = calls.providers[0].provider;
  const panel = createPanel(panelOptions);
  const document = await provider.openCustomDocument(Uri.file(PDF_PATH));
  await provider.resolveCustomEditor(document, panel);
  return panel;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => load());
afterEach(() => {
  Module._load = originalLoad;
});

test('registers a read-only custom editor for PDFs', () => {
  assert.equal(calls.providers.length, 1);
  const { viewType, options } = calls.providers[0];
  assert.equal(viewType, 'pdfDarkViewer.preview');
  assert.equal(options.webviewOptions.enableFindWidget, true);
  assert.equal(options.webviewOptions.retainContextWhenHidden, true);
  assert.equal(options.supportsMultipleEditorsPerDocument, true);
});

test('registers every command from package.json', () => {
  const manifest = require('../package.json');
  const declared = manifest.contributes.commands.map((c) => c.command).sort();
  assert.deepEqual(Object.keys(calls.commands).sort(), declared);
});

test('webview HTML has a strict CSP and a nonce on its only script', async () => {
  const panel = await open();
  const html = panel.webview.html;
  const nonce = /script-src 'nonce-([A-Za-z0-9]{32})'/.exec(html)?.[1];
  assert.ok(nonce, 'CSP names a 32-character nonce');
  assert.match(html, /default-src 'none'/);
  const scripts = html.match(/<script\b[^>]*>/g);
  assert.equal(scripts.length, 1);
  assert.ok(scripts[0].includes(`nonce="${nonce}"`));
  assert.deepEqual(panel.webview.options.localResourceRoots.map((u) => u.path), ['/ext/media']);
});

test('on ready, sends the settings and then the PDF bytes', async () => {
  load({ settings: { theme: 'sepia', darkIntensity: 0.8 } });
  const panel = await open();
  await panel.listeners.message({ type: 'ready' });
  assert.equal(panel.posted[0].type, 'config');
  assert.equal(panel.posted[0].config.theme, 'sepia');
  assert.equal(panel.posted[0].config.darkIntensity, 0.8);
  assert.equal(panel.posted[1].type, 'load');
  assert.ok(panel.posted[1].data instanceof Uint8Array);
  assert.equal(Buffer.from(panel.posted[1].data).toString(), PDF_BYTES);
  assert.equal(panel.posted[1].reload, false);
});

test('reports a file that cannot be read', async () => {
  load({ files: {} });
  const panel = await open();
  await panel.listeners.message({ type: 'ready' });
  const error = panel.posted.find((m) => m.type === 'loadError');
  assert.match(error.message, /File not found/);
});

test('saves a valid theme to user settings and ignores invalid ones', async () => {
  const panel = await open();
  await panel.listeners.message({ type: 'setTheme', theme: 'dark' });
  await panel.listeners.message({ type: 'setTheme', theme: 'neon' });
  assert.deepEqual(calls.updates, [{ key: 'theme', value: 'dark', target: 1 }]);
});

test('saves the theme to the workspace when the workspace already sets it', async () => {
  load({ workspaceSettings: { theme: 'light' } });
  const panel = await open();
  await panel.listeners.message({ type: 'setTheme', theme: 'sepia' });
  assert.deepEqual(calls.updates, [{ key: 'theme', value: 'sepia', target: 2 }]);
});

test('opens only web and email links', async () => {
  const panel = await open();
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'command:workbench.action.quit', 'no scheme']) {
    await panel.listeners.message({ type: 'openLink', url });
  }
  await panel.listeners.message({ type: 'openLink', url: 'https://example.com/a' });
  await panel.listeners.message({ type: 'openLink', url: 'mailto:someone@example.com' });
  assert.deepEqual(calls.opened, ['https://example.com/a', 'mailto:someone@example.com']);
});

test('reloads once, after the writes settle, when the PDF changes on disk', async () => {
  const panel = await open();
  const watcher = calls.watchers[0];
  assert.equal(watcher.pattern.pattern, '*');
  watcher.change(Uri.file('/docs/other.pdf'));
  watcher.change(Uri.file(PDF_PATH));
  watcher.change(Uri.file(PDF_PATH));
  await sleep(450);
  const reloads = panel.posted.filter((m) => m.type === 'load');
  assert.equal(reloads.length, 1);
  assert.equal(reloads[0].reload, true);
});

test('does not reload when auto-reload is turned off', async () => {
  load({ settings: { autoReload: false } });
  const panel = await open();
  calls.watchers[0].change(Uri.file(PDF_PATH));
  await sleep(450);
  assert.equal(panel.posted.length, 0);
});

test('commands go to the active viewer only', async () => {
  const first = await open({ active: true });
  const second = await open({ active: false });
  calls.commands['pdfDarkViewer.zoomIn']();
  assert.deepEqual(first.posted, [{ type: 'command', name: 'zoomIn' }]);
  assert.deepEqual(second.posted, []);

  second.active = true;
  second.listeners.viewState();
  calls.commands['pdfDarkViewer.toggleDarkMode']();
  assert.deepEqual(second.posted, [{ type: 'command', name: 'toggleDark' }]);
});

test('settings changes are sent to every open viewer', async () => {
  const first = await open();
  const second = await open({ active: false });
  calls.configListeners[0]({ affectsConfiguration: (section) => section === 'pdfDarkViewer' });
  calls.configListeners[0]({ affectsConfiguration: () => false });
  assert.equal(first.posted.filter((m) => m.type === 'config').length, 1);
  assert.equal(second.posted.filter((m) => m.type === 'config').length, 1);
});

test('reopens a PDF where it was left, even after a restart', async () => {
  const first = await open();
  await first.listeners.message({ type: 'savePosition', position: { page: 42, frac: 0.25, zoomMode: 1.5 } });
  first.listeners.dispose();

  load({}, globalState); // Same storage, fresh extension: like restarting VS Code.
  const reopened = await open();
  await reopened.listeners.message({ type: 'ready' });
  const loadMsg = reopened.posted.find((m) => m.type === 'load');
  assert.deepEqual(loadMsg.position, { page: 42, frac: 0.25, zoomMode: 1.5 });
});

test('a new PDF opens with no remembered position, and reloads never move you', async () => {
  const panel = await open();
  await panel.listeners.message({ type: 'ready' });
  assert.equal(panel.posted.find((m) => m.type === 'load').position, undefined);

  await panel.listeners.message({ type: 'savePosition', position: { page: 3, frac: 0 } });
  calls.watchers[0].change(Uri.file(PDF_PATH));
  await sleep(450);
  const reload = panel.posted.filter((m) => m.type === 'load').at(-1);
  assert.equal(reload.reload, true);
  assert.equal(reload.position, undefined);
});

test('ignores malformed positions and cleans up odd values', async () => {
  const panel = await open();
  for (const position of [null, { page: 0 }, { page: 'x' }, { page: 2.5 }]) {
    await panel.listeners.message({ type: 'savePosition', position });
  }
  assert.deepEqual(globalState.data, {});

  await panel.listeners.message({ type: 'savePosition', position: { page: 5, frac: 7, zoomMode: 'huge' } });
  const saved = Object.values(globalState.data['pdfDarkViewer.positions']);
  assert.deepEqual(saved, [{ page: 5, frac: 0, zoomMode: undefined }]);
});

test('remembers at most 200 PDFs, dropping the least recently used', async () => {
  const panel = await open();
  await panel.listeners.message({ type: 'savePosition', position: { page: 9, frac: 0 } });
  const store = globalState.data['pdfDarkViewer.positions'];
  for (let i = 0; i < 250; i++) store[`file:///other/${i}.pdf`] = { page: 1, frac: 0 };
  await panel.listeners.message({ type: 'savePosition', position: { page: 10, frac: 0 } });

  const keys = Object.keys(globalState.data['pdfDarkViewer.positions']);
  assert.equal(keys.length, 200);
  assert.equal(keys.at(-1), Uri.file(PDF_PATH).toString());
  assert.ok(!keys.includes('file:///other/0.pdf'));
});

test('does not remember positions when the setting is off', async () => {
  load({ settings: { rememberPosition: false } });
  const panel = await open();
  await panel.listeners.message({ type: 'savePosition', position: { page: 7, frac: 0 } });
  assert.deepEqual(globalState.data, {});
});

test('closing the viewer stops watching the file', async () => {
  const panel = await open();
  panel.listeners.dispose();
  assert.equal(calls.watchers[0].disposed, true);
  calls.commands['pdfDarkViewer.zoomIn']();
  assert.deepEqual(panel.posted, []);
});
