'use strict';
const vscode = require('vscode');

const VIEW_TYPE = 'pdfDarkViewer.preview';

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  const provider = new PdfEditorProvider(context.extensionUri);

  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, provider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: true,
    }),
  );
}

function deactivate() {}

/** @implements {vscode.CustomReadonlyEditorProvider} */
class PdfEditorProvider {
  /** @param {vscode.Uri} extensionUri */
  constructor(extensionUri) {
    this.extensionUri = extensionUri;
  }

  openCustomDocument(uri) {
    return { uri, dispose() {} };
  }

  resolveCustomEditor(document, panel) {
    const preview = new PdfPreview(this.extensionUri, document.uri, panel);
    panel.onDidDispose(() => preview.dispose());
  }
}

class PdfPreview {
  /**
   * @param {vscode.Uri} extensionUri
   * @param {vscode.Uri} uri
   * @param {vscode.WebviewPanel} panel
   */
  constructor(extensionUri, uri, panel) {
    this.uri = uri;
    this.panel = panel;
    /** @type {vscode.Disposable[]} */
    this.disposables = [];

    const mediaUri = vscode.Uri.joinPath(extensionUri, 'media');
    panel.webview.options = { enableScripts: true, localResourceRoots: [mediaUri] };
    panel.webview.html = getHtml(panel.webview, mediaUri);

    this.disposables.push(panel.webview.onDidReceiveMessage((m) => this.onMessage(m)));
  }

  async onMessage(message) {
    switch (message?.type) {
      case 'ready':
        await this.sendFile();
        break;
    }
  }

  async sendFile() {
    try {
      const bytes = await vscode.workspace.fs.readFile(this.uri);
      // Copy into a fresh buffer: Node may hand back a view into a larger shared pool.
      this.post({ type: 'load', data: new Uint8Array(bytes) });
    } catch (err) {
      this.post({ type: 'loadError', message: err?.message ?? String(err) });
    }
  }

  post(message) {
    this.panel.webview.postMessage(message);
  }

  dispose() {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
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
  up: icon('<path d="M6 15l6-6 6 6"/>'),
  down: icon('<path d="M6 9l6 6 6-6"/>'),
  minus: icon('<path d="M5 12h14"/>'),
  plus: icon('<path d="M12 5v14M5 12h14"/>'),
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
      <button id="prevPage" class="icon" title="Previous page" aria-label="Previous page">${ICONS.up}</button>
      <button id="nextPage" class="icon" title="Next page" aria-label="Next page">${ICONS.down}</button>
      <input id="pageNumber" type="text" inputmode="numeric" value="1" aria-label="Page number" autocomplete="off" spellcheck="false">
      <span id="pageCount">/ –</span>
    </div>
    <span class="spacer"></span>
    <div class="group">
      <button id="zoomOut" class="icon" title="Zoom out" aria-label="Zoom out">${ICONS.minus}</button>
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
      <button id="zoomIn" class="icon" title="Zoom in" aria-label="Zoom in">${ICONS.plus}</button>
    </div>
    <span class="spacer"></span>
  </header>
  <div id="main">
    <div id="viewerContainer" tabindex="0"><div id="viewer"></div></div>
    <div id="message" role="status">Loading PDF…</div>
  </div>
  <script type="module" nonce="${nonce}" src="${asset('viewer.js')}"></script>
</body>
</html>`;
}

module.exports = { activate, deactivate, getHtml };
