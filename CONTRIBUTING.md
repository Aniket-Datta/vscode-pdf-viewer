# Contributing

Thanks for helping improve PDF Viewer (Dark Mode).

## Setup

You need [Node.js](https://nodejs.org/) 20 or later and VS Code 1.85 or later.

```bash
git clone https://github.com/Aniket-Datta/vscode-pdf-viewer.git
cd vscode-pdf-viewer
npm install    # also copies pdf.js into media/pdfjs
```

## Running the extension

Open the folder in VS Code and press <kbd>F5</kbd>. A second VS Code window opens with the extension loaded. Open any PDF there; `test/fixtures/sample.pdf` has an outline, links, a table, code and colored figures to try every feature on.

After changing `media/viewer.js` or `media/viewer.css`, close and reopen the PDF tab. After changing `extension.js`, restart the debug session.

To see webview errors, run **Developer: Open Webview Developer Tools** from the Command Palette in the debug window.

## Tests

```bash
npm test
```

The tests in `test/extension.test.js` run `extension.js` against a mock of the VS Code API (`test/vscode-mock.js`), so they need neither VS Code nor a browser. GitHub Actions runs them on every push and pull request.

## Project layout

| Path | What it is |
| --- | --- |
| `extension.js` | Extension host side: registers the custom editor and commands, reads the PDF, watches it for changes, saves settings and opens web links. |
| `media/viewer.js` | Webview side: renders pages with pdf.js, and handles zoom, themes, the outline, links, text selection and keyboard shortcuts. |
| `media/viewer.css` | Viewer styles, including the dark and sepia page filters. |
| `scripts/copy-pdfjs.js` | Copies pdf.js from `node_modules` into `media/pdfjs` so the package does not ship `node_modules`. |
| `test/` | Unit tests, the VS Code mock and the sample PDF with its HTML source. |

## Packaging

```bash
npm run package
code --install-extension pdf-dark-viewer-<version>.vsix
```

## Pull requests

- Keep each pull request to one change, and describe what it fixes or adds.
- Run `npm test` before pushing.
- For changes to the viewer, check the sample PDF in dark, light and sepia mode.
