'use strict';
const vscode = require('vscode');

const VIEW_TYPE = 'pdfDarkViewer.preview';
const CONFIG_SECTION = 'pdfDarkViewer';
const RELOAD_DEBOUNCE_MS = 300;
const POSITIONS_KEY = 'pdfDarkViewer.positions';
const MAX_SAVED_POSITIONS = 200;
const NAMED_ZOOMS = ['auto', 'page-width', 'page-fit'];

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  const provider = new PdfEditorProvider(context.extensionUri, new PositionStore(context.globalState));

  const forwardCommand = (name) => () => provider.sendToActive({ type: 'command', name });

  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, provider, {
      webviewOptions: { retainContextWhenHidden: true, enableFindWidget: true },
      supportsMultipleEditorsPerDocument: true,
    }),
    vscode.commands.registerCommand('pdfDarkViewer.toggleDarkMode', forwardCommand('toggleDark')),
    vscode.commands.registerCommand('pdfDarkViewer.zoomIn', forwardCommand('zoomIn')),
    vscode.commands.registerCommand('pdfDarkViewer.zoomOut', forwardCommand('zoomOut')),
    vscode.commands.registerCommand('pdfDarkViewer.fitWidth', forwardCommand('fitWidth')),
    vscode.commands.registerCommand('pdfDarkViewer.toggleOutline', forwardCommand('toggleOutline')),
    vscode.commands.registerCommand('pdfDarkViewer.reload', () => provider.reloadActive()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(CONFIG_SECTION)) provider.broadcastConfig();
    }),
  );
}

function deactivate() {}

function readConfig() {
  const c = vscode.workspace.getConfiguration(CONFIG_SECTION);
  return {
    theme: c.get('theme', 'auto'),
    darkIntensity: c.get('darkIntensity', 0.9),
    defaultZoom: c.get('defaultZoom', 'auto'),
    autoReload: c.get('autoReload', true),
    rememberPosition: c.get('rememberPosition', true),
  };
}

/** Remembers where each PDF was left (page, place on the page, zoom), across closes and restarts. */
class PositionStore {
  /** @param {vscode.Memento} memento */
  constructor(memento) {
    this.memento = memento;
  }

  get(uri) {
    return this.memento.get(POSITIONS_KEY, {})[uri.toString()];
  }

  async set(uri, position) {
    const all = { ...this.memento.get(POSITIONS_KEY, {}) };
    delete all[uri.toString()];
    all[uri.toString()] = position; // Re-insert so the most recent entry is last.
    const keys = Object.keys(all);
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_SAVED_POSITIONS))) delete all[key];
    await this.memento.update(POSITIONS_KEY, all);
  }
}

/** Accepts only a well-formed position from the webview. */
function cleanPosition(p) {
  if (!p || !Number.isInteger(p.page) || p.page < 1) return undefined;
  const frac = typeof p.frac === 'number' && p.frac >= 0 && p.frac <= 1 ? p.frac : 0;
  const zoomMode =
    NAMED_ZOOMS.includes(p.zoomMode) || (typeof p.zoomMode === 'number' && p.zoomMode > 0 && p.zoomMode <= 10)
      ? p.zoomMode
      : undefined;
  return { page: p.page, frac, zoomMode };
}

/** Writes a setting where it will take effect: the workspace if it is set there, otherwise the user settings. */
async function updateSetting(key, value) {
  const c = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const info = c.inspect(key);
  const target =
    info && info.workspaceValue !== undefined
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
  await c.update(key, value, target);
}

/** @implements {vscode.CustomReadonlyEditorProvider} */
class PdfEditorProvider {
  /**
   * @param {vscode.Uri} extensionUri
   * @param {PositionStore} positions
   */
  constructor(extensionUri, positions) {
    this.extensionUri = extensionUri;
    this.positions = positions;
    /** @type {Set<PdfPreview>} */
    this.previews = new Set();
    /** @type {PdfPreview | undefined} */
    this.active = undefined;
  }

  openCustomDocument(uri) {
    return { uri, dispose() {} };
  }

  resolveCustomEditor(document, panel) {
    const preview = new PdfPreview(this.extensionUri, document.uri, panel, this.positions);
    this.previews.add(preview);
    if (panel.active) this.active = preview;

    panel.onDidChangeViewState(() => {
      if (panel.active) this.active = preview;
    });
    panel.onDidDispose(() => {
      this.previews.delete(preview);
      if (this.active === preview) this.active = undefined;
      preview.dispose();
    });
  }

  sendToActive(message) {
    this.active?.post(message);
  }

  reloadActive() {
    this.active?.sendFile(true);
  }

  broadcastConfig() {
    const config = readConfig();
    for (const preview of this.previews) preview.post({ type: 'config', config });
  }
}

class PdfPreview {
  /**
   * @param {vscode.Uri} extensionUri
   * @param {vscode.Uri} uri
   * @param {vscode.WebviewPanel} panel
   * @param {PositionStore} positions
   */
  constructor(extensionUri, uri, panel, positions) {
    this.uri = uri;
    this.panel = panel;
    this.positions = positions;
    /** @type {vscode.Disposable[]} */
    this.disposables = [];
    this.reloadTimer = undefined;

    const mediaUri = vscode.Uri.joinPath(extensionUri, 'media');
    panel.webview.options = { enableScripts: true, localResourceRoots: [mediaUri] };
    panel.webview.html = getHtml(panel.webview, mediaUri);

    this.disposables.push(panel.webview.onDidReceiveMessage((m) => this.onMessage(m)));
    this.watchFile();
  }

  watchFile() {
    const folder = vscode.Uri.joinPath(this.uri, '..');
    // Watch the folder and filter by URI, so file names containing glob characters still work.
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '*'));
    const onChange = (changed) => {
      if (changed.toString() !== this.uri.toString() || !readConfig().autoReload) return;
      clearTimeout(this.reloadTimer);
      // Tools such as LaTeX write PDFs in several steps; wait for the writes to settle.
      this.reloadTimer = setTimeout(() => this.sendFile(true), RELOAD_DEBOUNCE_MS);
    };
    this.disposables.push(watcher, watcher.onDidChange(onChange), watcher.onDidCreate(onChange));
  }

  async onMessage(message) {
    switch (message?.type) {
      case 'ready':
        this.post({ type: 'config', config: readConfig() });
        await this.sendFile(false);
        break;
      case 'setTheme':
        if (['auto', 'dark', 'light', 'sepia'].includes(message.theme)) {
          await updateSetting('theme', message.theme);
        }
        break;
      case 'openLink':
        await openLink(message.url);
        break;
      case 'savePosition': {
        const position = cleanPosition(message.position);
        if (position && readConfig().rememberPosition) await this.positions.set(this.uri, position);
        break;
      }
    }
  }

  async sendFile(isReload) {
    try {
      const bytes = await vscode.workspace.fs.readFile(this.uri);
      // Copy into a fresh buffer: Node may hand back a view into a larger shared pool.
      const message = { type: 'load', data: new Uint8Array(bytes), reload: isReload };
      // On first open, tell the viewer where this PDF was left last time.
      if (!isReload && readConfig().rememberPosition) message.position = this.positions.get(this.uri);
      this.post(message);
    } catch (err) {
      if (!isReload) this.post({ type: 'loadError', message: err?.message ?? String(err) });
    }
  }

  post(message) {
    this.panel.webview.postMessage(message);
  }

  dispose() {
    clearTimeout(this.reloadTimer);
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}

async function openLink(url) {
  if (typeof url !== 'string') return;
  let uri;
  try {
    uri = vscode.Uri.parse(url, true);
  } catch {
    return;
  }
  if (['http', 'https', 'mailto'].includes(uri.scheme)) {
    await vscode.env.openExternal(uri);
  }
}

function makeNonce() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
  return out;
}

const icon = (paths) =>
  `<svg viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;

const ICONS = {
  sidebar: icon('<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M9.5 4.5v15"/>'),
  up: icon('<path d="M6 15l6-6 6 6"/>'),
  down: icon('<path d="M6 9l6 6 6-6"/>'),
  minus: icon('<path d="M5 12h14"/>'),
  plus: icon('<path d="M12 5v14M5 12h14"/>'),
  moon: icon('<path d="M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10z"/>'),
};

/**
 * @param {vscode.Webview} webview
 * @param {vscode.Uri} mediaUri
 */
function getHtml(webview, mediaUri) {
  const nonce = makeNonce();
  const asset = (...segments) => webview.asWebviewUri(vscode.Uri.joinPath(mediaUri, ...segments)).toString();
  const src = webview.cspSource;
  const csp = [
    "default-src 'none'",
    `img-src ${src} blob: data:`,
    `style-src ${src} 'unsafe-inline'`,
    `font-src ${src} blob: data:`,
    `script-src 'nonce-${nonce}' ${src}`,
    `connect-src ${src}`,
    'worker-src blob:',
  ].join('; ');

  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${asset('viewer.css')}">
  <title>PDF Viewer</title>
</head>
<body
  data-worker="${asset('pdfjs', 'pdf.worker.min.mjs')}"
  data-cmaps="${asset('pdfjs', 'cmaps')}/"
  data-fonts="${asset('pdfjs', 'standard_fonts')}/">
  <header id="toolbar" role="toolbar" aria-label="PDF toolbar">
    <div class="group">
      <button id="sidebarToggle" class="icon" title="Outline" aria-label="Toggle outline" aria-pressed="false">${ICONS.sidebar}</button>
      <span class="sep"></span>
      <button id="prevPage" class="icon" title="Previous page (P)" aria-label="Previous page">${ICONS.up}</button>
      <button id="nextPage" class="icon" title="Next page (N)" aria-label="Next page">${ICONS.down}</button>
      <input id="pageNumber" type="text" inputmode="numeric" value="1" aria-label="Page number" autocomplete="off" spellcheck="false">
      <span id="pageCount">/ –</span>
    </div>
    <span class="spacer"></span>
    <div class="group">
      <button id="zoomOut" class="icon" title="Zoom out (-)" aria-label="Zoom out">${ICONS.minus}</button>
      <select id="zoomSelect" aria-label="Zoom">
        <option value="auto">Automatic</option>
        <option value="page-width">Page width</option>
        <option value="page-fit">Page fit</option>
        <option value="0.5">50%</option>
        <option value="0.75">75%</option>
        <option value="1">100%</option>
        <option value="1.25">125%</option>
        <option value="1.5">150%</option>
        <option value="2">200%</option>
        <option value="3">300%</option>
        <option value="4">400%</option>
        <option id="customZoomOption" value="custom" hidden disabled></option>
      </select>
      <button id="zoomIn" class="icon" title="Zoom in (+)" aria-label="Zoom in">${ICONS.plus}</button>
    </div>
    <span class="spacer"></span>
    <div class="group">
      <button id="darkToggle" class="icon" title="Dark mode (D)" aria-label="Dark mode" aria-pressed="false">${ICONS.moon}</button>
      <select id="themeSelect" aria-label="Page colors" title="Page colors">
        <option value="auto">Auto</option>
        <option value="dark">Dark</option>
        <option value="light">Light</option>
        <option value="sepia">Sepia</option>
      </select>
    </div>
  </header>
  <div id="main">
    <nav id="sidebar" aria-label="Document outline"><div id="outline"></div></nav>
    <div id="viewerContainer" tabindex="0"><div id="viewer"></div></div>
    <div id="message" role="status">Loading PDF…</div>
    <div id="toast" role="status" aria-live="polite"></div>
  </div>
  <div id="passwordDialog" hidden>
    <form id="passwordForm">
      <p id="passwordPrompt"></p>
      <input id="passwordInput" type="password" autocomplete="off" aria-label="Password">
      <div class="actions">
        <button type="button" id="passwordCancel" class="secondary">Cancel</button>
        <button type="submit">Open</button>
      </div>
    </form>
  </div>
  <script type="module" nonce="${nonce}" src="${asset('viewer.js')}"></script>
</body>
</html>`;
}

module.exports = { activate, deactivate, getHtml };
