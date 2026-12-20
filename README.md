# PDF Viewer (Dark Mode)

Open PDF files in VS Code and read them in dark mode.

![Dark mode with the outline sidebar open](docs/images/dark.png)

| Light | Sepia |
| --- | --- |
| ![The same page in light mode](docs/images/light.png) | ![The same page in sepia mode](docs/images/sepia.png) |

## Features

- **Dark mode.** Pages are inverted and their hues rotated back, so dark text turns light and colored figures keep their colors. By default the viewer follows your VS Code theme: dark pages with a dark theme, normal pages with a light theme.
- **Sepia mode.** A warm paper tone for long reading sessions.
- **Zoom.** Automatic, page width, page fit, or fixed percentages. You can also zoom with Ctrl + mouse wheel or a trackpad pinch.
- **Outline sidebar.** Jump to chapters and sections from the PDF's table of contents.
- **Links.** Internal links jump within the document. Web links open in your browser after VS Code asks you to confirm.
- **Text selection and find.** Select and copy text, and use Ctrl+F to search the pages near your position.
- **Auto-reload.** When the file changes on disk, for example after a LaTeX build, the viewer reloads it and keeps your place.
- **Remembers where you left off.** Close a PDF and open it again, switch tabs, or restart VS Code, and it opens at the same page, position and zoom.
- **Password-protected PDFs** are supported.

## Usage

Open any `.pdf` file. It opens in this viewer by default.

| Action | How |
| --- | --- |
| Toggle dark mode | Moon button, <kbd>D</kbd>, or <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>D</kbd> |
| Choose Auto / Dark / Light / Sepia | Drop-down at the right of the toolbar |
| Next / previous page | <kbd>N</kbd> / <kbd>P</kbd> (or <kbd>J</kbd> / <kbd>K</kbd>) |
| First / last page | <kbd>Home</kbd> / <kbd>End</kbd> |
| Zoom in / out | <kbd>+</kbd> / <kbd>-</kbd>, or <kbd>Ctrl</kbd> + mouse wheel |
| Automatic zoom | <kbd>0</kbd> |
| Go to page | Type a number in the page box and press <kbd>Enter</kbd> |
| Find text | <kbd>Ctrl</kbd>+<kbd>F</kbd> |

The Command Palette has the same actions under **PDF Viewer:**.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `pdfDarkViewer.theme` | `auto` | `auto`, `dark`, `light` or `sepia`. The toolbar buttons change this setting. |
| `pdfDarkViewer.darkIntensity` | `0.9` | How strongly dark mode inverts pages, from `0.5` to `1`. `1` gives pure black pages. |
| `pdfDarkViewer.defaultZoom` | `auto` | Zoom used when a PDF is first opened. |
| `pdfDarkViewer.autoReload` | `true` | Reload the PDF when the file changes on disk. |
| `pdfDarkViewer.rememberPosition` | `true` | Reopen each PDF where you left it (the last 200 PDFs are remembered). |

## Using it alongside another PDF extension

If another PDF extension is installed, VS Code may open PDFs with that one. To choose this viewer for one file, right-click the editor tab and pick **Reopen Editor With… → PDF Viewer (Dark Mode)**. To make it the default for every PDF, add this to your settings:

```json
"workbench.editorAssociations": {
  "*.pdf": "pdfDarkViewer.preview"
}
```

## Building from source

```bash
npm install          # also copies pdf.js into media/pdfjs
npx @vscode/vsce package
code --install-extension pdf-dark-viewer-0.1.2.vsix
```

To debug, open this folder in VS Code and press <kbd>F5</kbd>.

## Credits

PDF rendering by [pdf.js](https://mozilla.github.io/pdf.js/) (Apache-2.0). Its license ships in `media/pdfjs/LICENSE`.
