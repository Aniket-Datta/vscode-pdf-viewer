// Copies the parts of pdf.js the webview needs from node_modules into media/pdfjs,
// so the packaged extension does not have to ship node_modules.
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const src = path.join(root, 'node_modules', 'pdfjs-dist');
const dest = path.join(root, 'media', 'pdfjs');

if (!fs.existsSync(src)) {
  console.error('pdfjs-dist is not installed. Run "npm install" first.');
  process.exit(1);
}

fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(dest, { recursive: true });

for (const file of ['build/pdf.min.mjs', 'build/pdf.worker.min.mjs', 'LICENSE']) {
  fs.copyFileSync(path.join(src, file), path.join(dest, path.basename(file)));
}
for (const dir of ['cmaps', 'standard_fonts']) {
  fs.cpSync(path.join(src, dir), path.join(dest, dir), { recursive: true });
}

console.log('Copied pdf.js into media/pdfjs');
