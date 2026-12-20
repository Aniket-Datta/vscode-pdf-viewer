// PDF viewer that runs inside the VS Code webview. Rendering is done by pdf.js.
import * as pdfjsLib from './pdfjs/pdf.min.mjs';

const vscode = acquireVsCodeApi();

const CSS_UNITS = 96 / 72; // PDF points to CSS pixels, so 100% zoom is real size
const PAGE_MARGIN = 12;
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6, 8];
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;
const MAX_AUTO_ZOOM = 1.25;
const RENDER_AHEAD = 2; // pages rendered beyond the visible ones
const KEEP_RENDERED = 8; // pages further than this from the view are freed
const MAX_CANVAS_PIXELS = 4096 * 4096;
const NAMED_ZOOMS = ['auto', 'page-width', 'page-fit'];
const THEMES = ['auto', 'dark', 'light', 'sepia'];

const $ = (id) => document.getElementById(id);
const els = {
  container: $('viewerContainer'),
  viewer: $('viewer'),
  message: $('message'),
  toast: $('toast'),
  pageInput: $('pageNumber'),
  pageCount: $('pageCount'),
  prev: $('prevPage'),
  next: $('nextPage'),
  zoomIn: $('zoomIn'),
  zoomOut: $('zoomOut'),
  zoomSelect: $('zoomSelect'),
  customZoom: $('customZoomOption'),
  darkToggle: $('darkToggle'),
  themeSelect: $('themeSelect'),
  sidebarToggle: $('sidebarToggle'),
  outline: $('outline'),
  pwDialog: $('passwordDialog'),
  pwForm: $('passwordForm'),
  pwInput: $('passwordInput'),
  pwPrompt: $('passwordPrompt'),
  pwCancel: $('passwordCancel'),
};
const assetUrls = document.body.dataset;
const saved = vscode.getState() || {};

let config = { theme: 'auto', darkIntensity: 0.9, defaultZoom: 'auto' };
let themeSetting = 'auto';
let pdfDoc = null;
/** @type {Array<{idx:number, div:HTMLDivElement, w:number, h:number, pdfPage:any, state:string, gen:number, task:any, text:any}>} */
let pages = [];
let zoom = 1;
let zoomMode = saved.zoomMode ?? null; // 'auto' | 'page-width' | 'page-fit' | number
let currentIdx = 0;
let loadSeq = 0;
let rafId = 0;
let holdRenderUntil = 0;
let holdTimer = 0;
let saveTimer = 0;
let toastTimer = 0;
let resizeTimer = 0;
let restoreOnLoad = saved.page ? { idx: saved.page - 1, frac: saved.frac ?? 0, y: 0 } : null;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---------------------------------------------------------------------------
// pdf.js worker. Webview resources are cross-origin for workers, so load the
// worker source ourselves and start it from a blob URL.

const workerReady = (async () => {
  pdfjsLib.GlobalWorkerOptions.workerSrc = assetUrls.worker;
  try {
    const res = await fetch(assetUrls.worker);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = new Blob([await res.text()], { type: 'text/javascript' });
    pdfjsLib.GlobalWorkerOptions.workerPort = new Worker(URL.createObjectURL(blob), { type: 'module' });
  } catch (err) {
    console.warn('[pdf-viewer] Worker unavailable, rendering on the main thread:', err);
  }
})();

// ---------------------------------------------------------------------------
// Messages from the extension

window.addEventListener('message', (event) => {
  const msg = event.data;
  switch (msg?.type) {
    case 'config':
      applyConfig(msg.config);
      break;
    case 'load':
      openDocument(msg.data, !!msg.reload, msg.position);
      break;
    case 'loadError':
      showMessage(`Couldn't read this file: ${msg.message}`, true);
      break;
    case 'command':
      runCommand(msg.name);
      break;
  }
});

function runCommand(name) {
  switch (name) {
    case 'toggleDark': toggleDark(); break;
    case 'zoomIn': zoomBy(1); break;
    case 'zoomOut': zoomBy(-1); break;
    case 'fitWidth': setZoom('page-width', centerAnchor()); break;
    case 'toggleOutline': setSidebar(!document.body.classList.contains('sidebar-open')); break;
  }
}

// ---------------------------------------------------------------------------
// Theme

function applyConfig(c) {
  config = { ...config, ...c };
  themeSetting = THEMES.includes(config.theme) ? config.theme : 'auto';
  const intensity = clamp(Number(config.darkIntensity) || 0.9, 0.5, 1);
  const bg = Math.round(255 * (1 - intensity));
  document.body.style.setProperty('--dark-intensity', String(intensity));
  document.body.style.setProperty('--dark-page-bg', `rgb(${bg}, ${bg}, ${bg})`);
  applyTheme();
}

function vscodeIsLight() {
  const cl = document.body.classList;
  return cl.contains('vscode-light') || cl.contains('vscode-high-contrast-light');
}

function effectiveTheme() {
  if (themeSetting !== 'auto') return themeSetting;
  return vscodeIsLight() ? 'light' : 'dark';
}

function applyTheme() {
  const theme = effectiveTheme();
  document.body.dataset.pdfTheme = theme;
  els.themeSelect.value = themeSetting;
  els.themeSelect.title = themeSetting === 'auto' ? `Page colors: Auto (${theme}, follows VS Code)` : 'Page colors';
  const dark = theme === 'dark';
  els.darkToggle.setAttribute('aria-pressed', String(dark));
  els.darkToggle.title = dark ? 'Turn dark mode off (D)' : 'Turn dark mode on (D)';
}

function setThemeSetting(theme) {
  themeSetting = theme;
  applyTheme();
  vscode.postMessage({ type: 'setTheme', theme });
}

function toggleDark() {
  setThemeSetting(effectiveTheme() === 'dark' ? 'light' : 'dark');
}

// Follow VS Code theme changes while in "auto".
new MutationObserver(applyTheme).observe(document.body, { attributes: true, attributeFilter: ['class'] });

// ---------------------------------------------------------------------------
// Status messages

function showMessage(text, isError = false) {
  els.message.textContent = text;
  els.message.classList.toggle('error', isError);
  els.message.hidden = false;
}

function hideMessage() {
  els.message.hidden = true;
}

function showToast(text) {
  els.toast.textContent = text;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), 1800);
}

function askPassword(incorrect) {
  return new Promise((resolve) => {
    els.pwPrompt.textContent = incorrect
      ? 'Incorrect password. Try again:'
      : 'This PDF is password-protected. Enter the password:';
    els.pwInput.value = '';
    els.pwDialog.hidden = false;
    els.pwInput.focus();
    const finish = (value) => {
      els.pwDialog.hidden = true;
      els.pwForm.onsubmit = null;
      els.pwCancel.onclick = null;
      resolve(value);
    };
    els.pwForm.onsubmit = (e) => {
      e.preventDefault();
      finish(els.pwInput.value);
    };
    els.pwCancel.onclick = () => finish(null);
  });
}

// ---------------------------------------------------------------------------
// Loading

/**
 * @param {{page:number, frac:number, zoomMode?:string|number}} [lastPosition]
 *   Where this PDF was left the last time it was closed, if remembered.
 */
async function openDocument(data, isReload, lastPosition) {
  const seq = ++loadSeq;
  await workerReady;
  if (seq !== loadSeq) return;
  if (!isReload || !pdfDoc) showMessage('Loading PDF…');

  let passwordCancelled = false;
  const task = pdfjsLib.getDocument({
    data,
    cMapUrl: assetUrls.cmaps,
    cMapPacked: true,
    standardFontDataUrl: assetUrls.fonts,
    useWorkerFetch: false,
    isEvalSupported: false,
  });
  task.onPassword = (updatePassword, reason) => {
    askPassword(reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD).then((pw) => {
      if (pw === null) {
        passwordCancelled = true;
        task.destroy();
      } else {
        updatePassword(pw);
      }
    });
  };

  let doc;
  let firstPage;
  try {
    doc = await task.promise;
    firstPage = await doc.getPage(1);
  } catch (err) {
    doc?.destroy();
    if (seq !== loadSeq) return;
    if (passwordCancelled) {
      showMessage('This PDF is password-protected.', true);
    } else if (isReload && pdfDoc) {
      showToast('Reload failed, showing the previous version');
    } else {
      showMessage(`Couldn't open this PDF: ${err?.message ?? err}`, true);
    }
    return;
  }
  if (seq !== loadSeq) {
    doc.destroy();
    return;
  }

  // Keep your place on reload; otherwise restore this tab's own state, or
  // else where the PDF was left when it was last closed.
  let anchor = null;
  if (isReload && pdfDoc) {
    anchor = captureAnchor();
  } else if (restoreOnLoad) {
    anchor = restoreOnLoad;
  } else if (lastPosition?.page >= 1) {
    anchor = { idx: lastPosition.page - 1, frac: clamp(Number(lastPosition.frac) || 0, 0, 1), y: 0 };
    if (zoomMode === null) zoomMode = savedZoomMode(lastPosition.zoomMode);
  }
  restoreOnLoad = null;

  const oldDoc = pdfDoc;
  for (const p of pages) release(p);
  pdfDoc = doc;
  buildPages(doc, firstPage);
  oldDoc?.destroy();
  hideMessage();

  currentIdx = clamp(anchor?.idx ?? 0, 0, pages.length - 1);
  if (zoomMode === null) zoomMode = parseZoom(config.defaultZoom);
  setZoom(zoomMode, anchor);
  updatePageUi();

  if (isReload) showToast('Reloaded');
  else els.container.focus({ preventScroll: true });

  buildOutline(doc, seq);
  setTimeout(() => loadAllPageSizes(seq), 400);
}

function savedZoomMode(value) {
  if (NAMED_ZOOMS.includes(value)) return value;
  return typeof value === 'number' && value > 0 ? clamp(value, MIN_ZOOM, MAX_ZOOM) : null;
}

function parseZoom(value) {
  if (NAMED_ZOOMS.includes(value)) return value;
  const pct = parseFloat(value);
  return pct > 0 ? clamp(pct / 100, MIN_ZOOM, MAX_ZOOM) : 'auto';
}

function buildPages(doc, firstPage) {
  const vp = firstPage.getViewport({ scale: 1 });
  const frag = document.createDocumentFragment();
  pages = [];
  for (let i = 0; i < doc.numPages; i++) {
    const div = document.createElement('div');
    div.className = 'page';
    div.dataset.pageNumber = String(i + 1);
    frag.append(div);
    pages.push({
      idx: i,
      div,
      w: vp.width,
      h: vp.height,
      pdfPage: i === 0 ? firstPage : null,
      state: 'empty', // empty | rendering | rendered | stale | error
      gen: 0,
      task: null,
      text: null,
    });
  }
  els.viewer.replaceChildren(frag);
  els.pageCount.textContent = `/ ${doc.numPages}`;
}

// Pages start out sized like page 1. Fetch the real sizes in the background
// so mixed-size documents lay out correctly.
async function loadAllPageSizes(seq) {
  for (const p of pages) {
    if (seq !== loadSeq) return;
    if (!p.pdfPage) {
      try {
        p.pdfPage = await pdfDoc.getPage(p.idx + 1);
      } catch {
        continue;
      }
      if (seq !== loadSeq) return;
    }
    updatePageSize(p);
  }
}

function updatePageSize(p) {
  const vp = p.pdfPage.getViewport({ scale: 1 });
  if (Math.abs(vp.width - p.w) < 0.5 && Math.abs(vp.height - p.h) < 0.5) return;
  const anchor = captureAnchor();
  p.w = vp.width;
  p.h = vp.height;
  sizePage(p);
  restoreAnchor(anchor);
}

function sizePage(p) {
  const s = zoom * CSS_UNITS;
  p.div.style.width = `${Math.round(p.w * s)}px`;
  p.div.style.height = `${Math.round(p.h * s)}px`;
}

// ---------------------------------------------------------------------------
// Rendering

function scheduleUpdate() {
  if (!rafId) rafId = requestAnimationFrame(update);
}

/** Index of the first page whose bottom edge (plus gap) is below y. */
function pageIndexAt(y) {
  let lo = 0;
  let hi = pages.length - 1;
  let ans = pages.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const d = pages[mid].div;
    if (d.offsetTop + d.offsetHeight + PAGE_MARGIN > y) {
      ans = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

function update() {
  rafId = 0;
  if (!pages.length || !pdfDoc) return;
  const c = els.container;
  const top = c.scrollTop;
  const bottom = top + c.clientHeight;

  const first = pageIndexAt(top);
  let last = first;
  let best = first;
  let bestVisible = -Infinity;
  for (let i = first; i < pages.length; i++) {
    const d = pages[i].div;
    const t = d.offsetTop;
    if (t >= bottom && i > first) break;
    last = i;
    const visible = Math.min(t + d.offsetHeight, bottom) - Math.max(t, top);
    if (visible > bestVisible + 0.5) {
      bestVisible = visible;
      best = i;
    }
  }
  if (best !== currentIdx) {
    currentIdx = best;
    updatePageUi();
  }
  saveStateSoon();

  // While zooming with the wheel, wait until it settles before re-rendering.
  const now = performance.now();
  if (now < holdRenderUntil) {
    clearTimeout(holdTimer);
    holdTimer = setTimeout(scheduleUpdate, holdRenderUntil - now + 10);
    return;
  }

  for (let i = first; i <= last; i++) renderPage(pages[i]);
  for (let k = 1; k <= RENDER_AHEAD; k++) {
    renderPage(pages[last + k]);
    renderPage(pages[first - k]);
  }
  const keepFrom = first - KEEP_RENDERED;
  const keepTo = last + KEEP_RENDERED;
  for (const p of pages) {
    if (p.state !== 'empty' && (p.idx < keepFrom || p.idx > keepTo)) release(p);
  }
}

async function renderPage(p) {
  if (!p || !pdfDoc || p.state === 'rendering' || p.state === 'rendered') return;
  const gen = ++p.gen;
  p.state = 'rendering';
  try {
    if (!p.pdfPage) p.pdfPage = await pdfDoc.getPage(p.idx + 1);
    if (gen !== p.gen) return;
    updatePageSize(p);

    const page = p.pdfPage;
    const viewport = page.getViewport({ scale: zoom * CSS_UNITS });
    let ratio = window.devicePixelRatio || 1;
    const area = viewport.width * viewport.height;
    if (area * ratio * ratio > MAX_CANVAS_PIXELS) ratio = Math.sqrt(MAX_CANVAS_PIXELS / area);

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
    canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
    p.task = page.render({
      canvasContext: canvas.getContext('2d', { alpha: false }),
      viewport,
      transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
      annotationMode: pdfjsLib.AnnotationMode.ENABLE,
    });
    await p.task.promise;
    p.task = null;
    if (gen !== p.gen) {
      freeCanvas(canvas);
      return;
    }

    const textDiv = document.createElement('div');
    textDiv.className = 'textLayer';
    const linkDiv = document.createElement('div');
    linkDiv.className = 'linkLayer';
    freeCanvas(p.div.querySelector('canvas'));
    p.div.replaceChildren(canvas, textDiv, linkDiv);
    p.state = 'rendered';

    buildLinks(page, linkDiv);
    p.text = new pdfjsLib.TextLayer({
      textContentSource: page.streamTextContent({ includeMarkedContent: true, disableNormalization: true }),
      container: textDiv,
      viewport,
    });
    await p.text.render();
  } catch (err) {
    if (gen !== p.gen || err?.name === 'RenderingCancelledException' || err?.name === 'AbortException') return;
    console.error(`[pdf-viewer] Failed to render page ${p.idx + 1}:`, err);
    p.state = 'error';
  }
}

/** Mark a page for re-rendering at the new zoom, keeping the old image until then. */
function invalidate(p) {
  if (p.state === 'empty') return;
  p.gen++;
  p.task?.cancel();
  p.task = null;
  p.text?.cancel();
  p.text = null;
  p.state = p.div.querySelector('canvas') ? 'stale' : 'empty';
}

/** Free a page's canvas and layers. */
function release(p) {
  p.gen++;
  p.task?.cancel();
  p.task = null;
  p.text?.cancel();
  p.text = null;
  freeCanvas(p.div.querySelector('canvas'));
  p.div.replaceChildren();
  p.state = 'empty';
}

function freeCanvas(canvas) {
  if (canvas) {
    canvas.width = 0;
    canvas.height = 0;
  }
}

// ---------------------------------------------------------------------------
// Scroll position anchors, so zooming and reloading keep your place

function captureAnchor(y = 0, x = null) {
  if (!pages.length) return null;
  const c = els.container;
  const target = c.scrollTop + y;
  const idx = pageIndexAt(target);
  const d = pages[idx].div;
  const anchor = { idx, frac: (target - d.offsetTop) / Math.max(1, d.offsetHeight), y };
  if (x !== null) {
    anchor.x = x;
    anchor.xFrac = (c.scrollLeft + x) / Math.max(1, c.scrollWidth);
  }
  return anchor;
}

function centerAnchor() {
  const c = els.container;
  return captureAnchor(c.clientHeight / 2, c.clientWidth / 2);
}

function restoreAnchor(anchor) {
  if (!anchor || !pages.length) return;
  const p = pages[clamp(anchor.idx, 0, pages.length - 1)];
  const c = els.container;
  c.scrollTop = p.div.offsetTop + anchor.frac * p.div.offsetHeight - anchor.y;
  if (anchor.xFrac !== undefined) c.scrollLeft = anchor.xFrac * c.scrollWidth - anchor.x;
}

function saveStateSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveState, 250);
}

function saveState() {
  const anchor = captureAnchor();
  const page = (anchor?.idx ?? 0) + 1;
  const frac = clamp(anchor?.frac ?? 0, 0, 1);
  vscode.setState({
    page,
    frac,
    zoomMode,
    sidebar: document.body.classList.contains('sidebar-open'),
  });
  // Only report a position once a document is showing, so an early save
  // can't overwrite the remembered place with page 1.
  if (pdfDoc && pages.length) {
    vscode.postMessage({ type: 'savePosition', position: { page, frac, zoomMode } });
  }
}

// ---------------------------------------------------------------------------
// Zoom

function resolveZoom(mode) {
  if (typeof mode === 'number') return mode;
  const ref = pages[clamp(currentIdx, 0, pages.length - 1)];
  const c = els.container;
  const viewerStyle = getComputedStyle(els.viewer);
  const padX = parseFloat(viewerStyle.paddingLeft) + parseFloat(viewerStyle.paddingRight);
  const widthZoom = (c.clientWidth - padX) / (ref.w * CSS_UNITS);
  const heightZoom = (c.clientHeight - 2 * PAGE_MARGIN) / (ref.h * CSS_UNITS);
  switch (mode) {
    case 'page-width':
      return widthZoom;
    case 'page-fit':
      return Math.min(widthZoom, heightZoom);
    default: {
      const landscape = ref.w > ref.h;
      return Math.min(MAX_AUTO_ZOOM, landscape ? Math.min(widthZoom, heightZoom) : widthZoom);
    }
  }
}

/** anchor: undefined keeps the top of the view in place; null scrolls to the start. */
function setZoom(mode, anchor) {
  if (anchor === undefined) anchor = captureAnchor();
  zoomMode = mode;
  if (!pages.length) {
    updateZoomUi();
    return;
  }
  const next = clamp(resolveZoom(mode), MIN_ZOOM, MAX_ZOOM);
  const changed = Math.abs(next - zoom) > 1e-4;
  zoom = next;
  els.viewer.style.setProperty('--scale-factor', String(zoom * CSS_UNITS));
  for (const p of pages) {
    sizePage(p);
    if (changed) invalidate(p);
  }
  if (anchor) restoreAnchor(anchor);
  else els.container.scrollTop = 0;
  updateZoomUi();
  saveStateSoon();
  scheduleUpdate();
}

function zoomBy(direction, anchor = centerAnchor()) {
  const next =
    direction > 0
      ? ZOOM_STEPS.find((z) => z > zoom * 1.001) ?? MAX_ZOOM
      : [...ZOOM_STEPS].reverse().find((z) => z < zoom / 1.001) ?? MIN_ZOOM;
  setZoom(next, anchor);
}

function updateZoomUi() {
  const sel = els.zoomSelect;
  const pct = `${Math.round(zoom * 100)}%`;
  sel.title = `Zoom: ${pct}`;
  let value = zoomMode === null ? 'auto' : typeof zoomMode === 'string' ? zoomMode : null;
  if (value === null) {
    const match = [...sel.options].find((o) => o !== els.customZoom && Number(o.value) === zoomMode);
    value = match ? match.value : 'custom';
  }
  els.customZoom.textContent = pct;
  els.customZoom.hidden = value !== 'custom';
  sel.value = value;
  els.zoomOut.disabled = zoom <= MIN_ZOOM + 1e-3;
  els.zoomIn.disabled = zoom >= MAX_ZOOM - 1e-3;
}

// ---------------------------------------------------------------------------
// Navigation

function updatePageUi() {
  if (document.activeElement !== els.pageInput) els.pageInput.value = String(currentIdx + 1);
  els.prev.disabled = currentIdx <= 0;
  els.next.disabled = currentIdx >= pages.length - 1;
}

function goToPage(idx) {
  if (!pages.length) return;
  idx = clamp(idx, 0, pages.length - 1);
  els.container.scrollTop = pages[idx].div.offsetTop - PAGE_MARGIN / 2;
  currentIdx = idx;
  updatePageUi();
}

/** Scroll to a PDF destination: a name, or an explicit [pageRef, {name}, ...args] array. */
async function goToDest(dest) {
  if (!pdfDoc) return;
  try {
    const explicit = typeof dest === 'string' ? await pdfDoc.getDestination(dest) : dest;
    if (!Array.isArray(explicit)) return;
    const ref = explicit[0];
    let idx = -1;
    if (ref && typeof ref === 'object') idx = await pdfDoc.getPageIndex(ref);
    else if (Number.isInteger(ref)) idx = ref;
    if (idx < 0 || idx >= pages.length) return;

    const p = pages[idx];
    const kind = explicit[1]?.name;
    let x = 0;
    let y = null;
    if (kind === 'XYZ') [x, y] = [explicit[2] ?? 0, explicit[3]];
    else if (kind === 'FitH' || kind === 'FitBH') y = explicit[2];
    else if (kind === 'FitR') [x, y] = [explicit[2], explicit[5]];

    if (y === null || y === undefined) {
      goToPage(idx);
      return;
    }
    if (!p.pdfPage) p.pdfPage = await pdfDoc.getPage(idx + 1);
    updatePageSize(p);
    const vp = p.pdfPage.getViewport({ scale: 1 });
    const [, vy] = vp.convertToViewportPoint(x ?? 0, y);
    els.container.scrollTop = p.div.offsetTop + clamp(vy / vp.height, 0, 1) * p.div.offsetHeight - PAGE_MARGIN;
  } catch (err) {
    console.warn('[pdf-viewer] Could not follow link:', err);
  }
}

async function buildLinks(page, layer) {
  let annotations;
  try {
    annotations = await page.getAnnotations({ intent: 'display' });
  } catch {
    return;
  }
  const vp = page.getViewport({ scale: 1 });
  for (const a of annotations) {
    if (a.subtype !== 'Link') continue;
    const target = a.url ? { url: a.url } : a.dest ? { dest: a.dest } : a.action ? { action: a.action } : null;
    if (!target) continue;
    const [x1, y1, x2, y2] = vp.convertToViewportRectangle(a.rect);
    const link = document.createElement('a');
    link.style.left = `${(Math.min(x1, x2) / vp.width) * 100}%`;
    link.style.top = `${(Math.min(y1, y2) / vp.height) * 100}%`;
    link.style.width = `${(Math.abs(x2 - x1) / vp.width) * 100}%`;
    link.style.height = `${(Math.abs(y2 - y1) / vp.height) * 100}%`;
    link.href = a.url || '#';
    if (a.url) link.title = a.url;
    link.addEventListener('click', (e) => {
      e.preventDefault();
      followLink(target);
    });
    layer.append(link);
  }
}

function followLink(target) {
  if (target.url) {
    vscode.postMessage({ type: 'openLink', url: target.url });
  } else if (target.dest) {
    goToDest(target.dest);
  } else {
    switch (target.action) {
      case 'NextPage': goToPage(currentIdx + 1); break;
      case 'PrevPage': goToPage(currentIdx - 1); break;
      case 'FirstPage': goToPage(0); break;
      case 'LastPage': goToPage(pages.length - 1); break;
    }
  }
}

// ---------------------------------------------------------------------------
// Outline sidebar

async function buildOutline(doc, seq) {
  let outline = null;
  try {
    outline = await doc.getOutline();
  } catch {
    // Treat a broken outline as no outline.
  }
  if (seq !== loadSeq) return;
  els.outline.replaceChildren();
  if (!outline?.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = 'This document has no outline.';
    els.outline.append(empty);
    return;
  }
  els.outline.append(outlineList(outline, 0));
}

function outlineList(items, depth) {
  const ul = document.createElement('ul');
  for (const item of items) {
    const li = document.createElement('li');
    const row = document.createElement('div');
    row.className = 'outline-row';

    const hasChildren = item.items?.length > 0;
    const twisty = document.createElement('button');
    twisty.className = 'twisty';
    twisty.tabIndex = -1;
    if (hasChildren) {
      twisty.setAttribute('aria-label', 'Expand or collapse');
      twisty.addEventListener('click', () => li.classList.toggle('collapsed'));
      if (depth >= 1) li.classList.add('collapsed');
    } else {
      twisty.classList.add('leaf');
      twisty.disabled = true;
    }

    const link = document.createElement('a');
    link.href = '#';
    link.textContent = item.title || '(untitled)';
    link.title = item.title || '';
    if (item.bold) link.style.fontWeight = '600';
    if (item.italic) link.style.fontStyle = 'italic';
    link.addEventListener('click', (e) => {
      e.preventDefault();
      if (item.dest) goToDest(item.dest);
      else if (item.url) vscode.postMessage({ type: 'openLink', url: item.url });
    });

    row.append(twisty, link);
    li.append(row);
    if (hasChildren) li.append(outlineList(item.items, depth + 1));
    ul.append(li);
  }
  return ul;
}

function setSidebar(open) {
  document.body.classList.toggle('sidebar-open', open);
  els.sidebarToggle.setAttribute('aria-pressed', String(open));
  saveStateSoon();
}

// ---------------------------------------------------------------------------
// UI wiring

els.container.addEventListener('scroll', scheduleUpdate, { passive: true });

new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (typeof zoomMode === 'string') setZoom(zoomMode);
    else scheduleUpdate();
  }, 80);
}).observe(els.container);

els.container.addEventListener(
  'wheel',
  (e) => {
    if (!(e.ctrlKey || e.metaKey) || !pages.length) return;
    e.preventDefault();
    const rect = els.container.getBoundingClientRect();
    const anchor = captureAnchor(e.clientY - rect.top, e.clientX - rect.left);
    const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    holdRenderUntil = performance.now() + 180;
    setZoom(clamp(zoom * Math.exp(-delta * 0.002), MIN_ZOOM, MAX_ZOOM), anchor);
  },
  { passive: false },
);

els.prev.addEventListener('click', () => goToPage(currentIdx - 1));
els.next.addEventListener('click', () => goToPage(currentIdx + 1));
els.zoomIn.addEventListener('click', () => zoomBy(1));
els.zoomOut.addEventListener('click', () => zoomBy(-1));
els.darkToggle.addEventListener('click', toggleDark);
els.themeSelect.addEventListener('change', () => setThemeSetting(els.themeSelect.value));
els.sidebarToggle.addEventListener('click', () => setSidebar(!document.body.classList.contains('sidebar-open')));

els.zoomSelect.addEventListener('change', () => {
  const value = els.zoomSelect.value;
  if (value === 'custom') return;
  if (value === 'page-fit') setZoom(value, { idx: currentIdx, frac: 0, y: PAGE_MARGIN / 2 });
  else setZoom(NAMED_ZOOMS.includes(value) ? value : Number(value), centerAnchor());
});

els.pageInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const n = parseInt(els.pageInput.value, 10);
    // Hand focus back to the pages so keyboard navigation and the page label work right away.
    els.container.focus({ preventScroll: true });
    if (Number.isFinite(n)) goToPage(n - 1);
    else updatePageUi();
  } else if (e.key === 'Escape') {
    els.pageInput.value = String(currentIdx + 1);
    els.container.focus({ preventScroll: true });
  }
});
els.pageInput.addEventListener('focus', () => els.pageInput.select());
els.pageInput.addEventListener('blur', () => {
  els.pageInput.value = String(currentIdx + 1);
});

document.addEventListener('keydown', (e) => {
  if (!els.pwDialog.hidden || e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target;
  if (t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement) return;
  let handled = true;
  switch (e.key) {
    case '+':
    case '=': zoomBy(1); break;
    case '-':
    case '_': zoomBy(-1); break;
    case '0': setZoom('auto', centerAnchor()); break;
    case 'd':
    case 'D': toggleDark(); break;
    case 'n':
    case 'j': goToPage(currentIdx + 1); break;
    case 'p':
    case 'k': goToPage(currentIdx - 1); break;
    case 'Home': goToPage(0); break;
    case 'End': goToPage(pages.length - 1); break;
    default: handled = false;
  }
  if (handled) e.preventDefault();
});

// ---------------------------------------------------------------------------
// Start

setSidebar(!!saved.sidebar);
applyTheme();
updateZoomUi();
vscode.postMessage({ type: 'ready' });
