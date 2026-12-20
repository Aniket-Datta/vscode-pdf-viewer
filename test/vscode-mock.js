// A small stand-in for the `vscode` module, enough to run extension.js under Node.
'use strict';
const path = require('path');

class Uri {
  constructor(p, scheme = 'file', raw) {
    this.path = p;
    this.scheme = scheme;
    this.raw = raw;
  }
  static file(p) {
    return new Uri(p.replace(/\\/g, '/'));
  }
  static joinPath(base, ...segments) {
    return new Uri(path.posix.join(base.path, ...segments), base.scheme);
  }
  static parse(value, strict) {
    const match = /^([a-zA-Z][\w+.-]*):/.exec(value);
    if (!match && strict) throw new Error('URI has no scheme');
    return new Uri(value.slice(match ? match[0].length : 0), match ? match[1].toLowerCase() : '', value);
  }
  toString() {
    return `${this.scheme}://${this.path}`;
  }
}

const disposable = () => ({ dispose() {} });

/** Creates a fresh mock plus a record of everything the extension did with it. */
function createVscodeMock({ settings = {}, workspaceSettings = {}, files = {} } = {}) {
  const calls = { providers: [], commands: {}, updates: [], opened: [], watchers: [], configListeners: [] };
  const vscode = {
    Uri,
    RelativePattern: class {
      constructor(base, pattern) {
        this.base = base;
        this.pattern = pattern;
      }
    },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    window: {
      registerCustomEditorProvider(viewType, provider, options) {
        calls.providers.push({ viewType, provider, options });
        return disposable();
      },
    },
    commands: {
      registerCommand(id, callback) {
        calls.commands[id] = callback;
        return disposable();
      },
    },
    workspace: {
      getConfiguration() {
        return {
          get: (key, fallback) => (key in workspaceSettings ? workspaceSettings[key] : key in settings ? settings[key] : fallback),
          inspect: (key) => ({ workspaceValue: workspaceSettings[key] }),
          update: async (key, value, target) => {
            calls.updates.push({ key, value, target });
          },
        };
      },
      onDidChangeConfiguration(listener) {
        calls.configListeners.push(listener);
        return disposable();
      },
      createFileSystemWatcher(pattern) {
        const watcher = { pattern, change: null, create: null, disposed: false };
        calls.watchers.push(watcher);
        return {
          onDidChange: (cb) => ((watcher.change = cb), disposable()),
          onDidCreate: (cb) => ((watcher.create = cb), disposable()),
          dispose: () => {
            watcher.disposed = true;
          },
        };
      },
      fs: {
        readFile: async (uri) => {
          if (!(uri.path in files)) throw new Error(`File not found: ${uri.path}`);
          return Buffer.from(files[uri.path]);
        },
      },
    },
    env: {
      openExternal: async (uri) => {
        calls.opened.push(uri.raw);
        return true;
      },
    },
  };
  return { vscode, calls };
}

/** Creates a fake webview panel that records posted messages. */
function createPanel({ active = true } = {}) {
  const panel = {
    active,
    visible: true,
    posted: [],
    listeners: {},
    webview: {
      options: undefined,
      html: '',
      cspSource: 'https://webview.test',
      asWebviewUri: (uri) => ({ toString: () => `https://webview.test${uri.path}` }),
      postMessage: async (message) => {
        panel.posted.push(message);
        return true;
      },
      onDidReceiveMessage: (cb) => ((panel.listeners.message = cb), disposable()),
    },
    onDidChangeViewState: (cb) => ((panel.listeners.viewState = cb), disposable()),
    onDidDispose: (cb) => ((panel.listeners.dispose = cb), disposable()),
  };
  return panel;
}

module.exports = { Uri, createVscodeMock, createPanel };
