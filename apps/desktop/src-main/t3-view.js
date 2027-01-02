// AgentWarp: the real T3 Code, shown in the area under the stage.
//
// This is T3 Code's own web app, served by the T3 Code already running on this computer and shown
// in a native view. Threads, models, attachments and tasks are T3's; AgentWarp adds nothing to that
// page, runs no script in it and gives it no preload. T3 forbids being framed (X-Frame-Options:
// DENY), which is why this is a WebContentsView and not an <iframe>; that header stays respected.
//
// Signing in uses T3's one-time pairing. The session cookie it results in stays in this view's own
// storage partition, which projects and their extensions cannot read. No token is saved or logged.

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const {app, clipboard, dialog, Menu, session, WebContentsView} = require('electron');
const {APP_NAME} = require('./brand');
const {getLocale} = require('./l10n');
const {writeFileAtomic} = require('./atomic-write-stream');
const openExternal = require('./open-external');
const getShellPath = require('./shell-path');
const {getMcpConfig} = require('./mcp-config');
const {paneBounds} = require('./pane-bounds');
const {parseOrigin, isLoopback, discoverOrigin, parsePairingLink, restorablePath} = require('./t3-address');

const PARTITION = 'persist:t3';
const STATE_FILE = path.join(app.getPath('userData'), 't3.json');
const RETRY_DELAY = 3000;
/** Links on our own status page. Never requested: .invalid does not exist, and the click is intercepted. */
const ACTION_PREFIX = 'https://agentwarp.invalid/';

const STRINGS = {
  ja: {
    waiting: 'T3 Code に接続しています…',
    offline: 'T3 Code が見つかりません',
    offlineDetail: 'T3 Code を起動すると、自動でつながります。',
    pairTitle: 'T3 Code とつなぐ',
    pairDetail: '初回だけ、このアプリを T3 Code に登録します。会話もモデルも、いつもの T3 と同じものです。',
    pairButton: '接続する',
    pairManual: 'ペアリングコードを入力する',
    confirmPair: 'このパソコンの T3 Code に AgentWarp を登録しますか？',
    confirmPairDetail: 'AgentWarp の中の T3 画面から、会話やエージェントの操作ができるようになります。登録は T3 Code の設定からいつでも取り消せます。',
    connect: '接続',
    cancel: 'キャンセル',
    noCli: '自動では登録できませんでした。T3 Code の設定でペアリングコードを作り、次の画面に入力してください。',
    confirmLink: (host) => `${host} の T3 Code につなぎますか？`,
    menuReload: '再読み込み',
    menuPair: 'T3 Code に接続し直す…',
    menuLink: 'コピーしたペアリングリンクで接続',
    menuLocal: 'このパソコンの T3 Code に戻す',
    menuMcp: 'T3 用の MCP 設定をコピー',
    menuBrowser: 'ブラウザーで開く',
    badLink: 'クリップボードに T3 Code のペアリングリンク（https://…/pair#token=…）がありません。',
    mcpCopied: 'MCP 設定をコピーしました。T3 Code の設定で MCP サーバーとして追加すると、エージェントが今開いている作品を読んで編集できます。'
  },
  en: {
    waiting: 'Connecting to T3 Code…',
    offline: 'T3 Code is not running',
    offlineDetail: 'Start T3 Code and it will connect by itself.',
    pairTitle: 'Connect T3 Code',
    pairDetail: 'Once, add this app to T3 Code. You get the same threads and models as in T3 itself.',
    pairButton: 'Connect',
    pairManual: 'Enter a pairing code',
    confirmPair: 'Add AgentWarp to the T3 Code on this computer?',
    confirmPairDetail: 'The T3 view inside AgentWarp will be able to use your threads and agents. You can revoke this in T3 Code’s settings at any time.',
    connect: 'Connect',
    cancel: 'Cancel',
    noCli: 'This could not be done automatically. Create a pairing code in T3 Code’s settings and enter it on the next page.',
    confirmLink: (host) => `Connect to the T3 Code at ${host}?`,
    menuReload: 'Reload',
    menuPair: 'Connect to T3 Code again…',
    menuLink: 'Connect with the copied pairing link',
    menuLocal: 'Back to the T3 Code on this computer',
    menuMcp: 'Copy MCP settings for T3',
    menuBrowser: 'Open in browser',
    badLink: 'The clipboard has no T3 Code pairing link (https://…/pair#token=…).',
    mcpCopied: 'Copied. Add it as an MCP server in T3 Code’s settings, and agents can read and edit the project you have open.'
  }
};
const strings = () => (getLocale().startsWith('ja') ? STRINGS.ja : STRINGS.en);

const readState = () => {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {};
  } catch (e) {
    return {};
  }
};
const state = readState();
let saveTimer = null;
const saveState = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    writeFileAtomic(STATE_FILE, JSON.stringify(state)).catch((error) => console.error('Could not save t3.json', error));
  }, 500);
};

/** A saved address is one the user chose; otherwise follow the T3 Code on this computer. */
const currentOrigin = () => (
  parseOrigin(process.env.AGENTWARP_T3_ORIGIN) || parseOrigin(state.origin) || discoverOrigin()
);

let preparedSession = null;
const getSession = () => {
  if (preparedSession) return preparedSession;
  preparedSession = session.fromPartition(PARTITION);
  const ALLOWED = new Set(['clipboard-sanitized-write', 'notifications', 'fullscreen']);
  const isT3 = (url) => parseOrigin(url) === currentOrigin();
  preparedSession.setPermissionCheckHandler((webContents, permission, origin) => ALLOWED.has(permission) && isT3(origin));
  preparedSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    callback(ALLOWED.has(permission) && isT3(details.requestingUrl));
  });
  return preparedSession;
};

const escapeHTML = (text) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

const statusPage = ({title, detail, actions = []}) => `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<meta charset="utf-8"><meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>T3 Code</title>
<style>
body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:16px;box-sizing:border-box;text-align:center;font:13px/1.6 system-ui,sans-serif;background:light-dark(#fff,#161616);color:light-dark(#222,#ddd)}
h1{font-size:15px;margin:0}p{margin:0;max-width:34em;opacity:.8}
a{color:inherit;border:1px solid;border-radius:7px;padding:5px 14px;text-decoration:none}
a.main{background:#4c97ff;border-color:#4c97ff;color:#fff;font-weight:bold}
</style><h1>${escapeHTML(title)}</h1>${detail ? `<p>${escapeHTML(detail)}</p>` : ''}
${actions.map(({id, label, main}) => `<a ${main ? 'class="main"' : ''} href="${ACTION_PREFIX}${id}">${escapeHTML(label)}</a>`).join('')}`)}`;

/** @type {Map<Electron.WebContents, T3View>} */
const views = new Map();

class T3View {
  /** @param {import('./windows/editor')} editor */
  constructor (editor) {
    this.window = editor.window;
    this.view = null;
    this.layout = {visible: false};
    this.retryTimer = null;
    this.connecting = 0;

    editor.ipc.on('agentwarp-t3-layout', (event, layout) => this.setLayout(layout));
    editor.ipc.on('agentwarp-t3-menu', () => this.showMenu());
    // In step with the window, without waiting for the page to measure itself again.
    this.window.on('resize', () => this.place());
    this.window.on('closed', () => this.destroy());
  }

  /** The view for some web contents (see index.js, which decides what may navigate). */
  static getByWebContents (webContents) {
    return views.get(webContents) || null;
  }

  /** @returns {Electron.WebContents} */
  get contents () {
    return this.view.webContents;
  }

  /** Where the page under the stage wants the view. Hiding never unloads it. */
  setLayout (layout) {
    if (this.window.isDestroyed() || !layout) return;
    const {x, y, width, height, viewportWidth, viewportHeight} = layout;
    const numbers = [x, y, width, height, viewportWidth, viewportHeight];
    if (!layout.visible || !numbers.every((n) => Number.isFinite(n))) {
      this.layout = {visible: false};
      if (this.view && this.view.getVisible()) {
        const hadFocus = this.contents.isFocused();
        this.view.setVisible(false);
        if (hadFocus) this.window.webContents.focus();
      }
      return;
    }
    this.layout = {visible: true, x, y, width, height, viewportWidth, viewportHeight, wide: layout.wide === true, leading: layout.leading === true};
    if (!this.view) this.create();
    this.place();
    this.view.setVisible(true);
  }

  place () {
    if (!this.view || !this.layout.visible || this.window.isDestroyed()) return;
    const zoom = this.window.webContents.getZoomFactor();
    this.view.setBounds(paneBounds(this.layout, zoom, ...this.window.getContentSize()));
  }

  create () {
    getSession();
    this.view = new WebContentsView({
      webPreferences: {
        partition: PARTITION,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true
      }
    });
    views.set(this.contents, this);
    this.view.setVisible(false);
    if (this.view.setBorderRadius) this.view.setBorderRadius(8);
    this.window.contentView.addChildView(this.view);

    const remember = (address) => {
      const pathname = restorablePath(address, currentOrigin());
      if (pathname === null || pathname === state.path) return;
      state.path = pathname;
      saveState();
    };
    this.contents.on('did-navigate', (event, address) => remember(address));
    this.contents.on('did-navigate-in-page', (event, address, isMainFrame) => {
      if (isMainFrame) remember(address);
    });
    this.contents.on('did-fail-load', (event, code, description, address, isMainFrame) => {
      // -3: replaced by another navigation
      if (isMainFrame && code !== -3) this.offline();
    });
    this.contents.on('render-process-gone', () => {
      if (!this.window.isDestroyed()) this.retrySoon();
    });
    this.connect();
  }

  destroy () {
    clearTimeout(this.retryTimer);
    this.connecting++;
    if (!this.view) return;
    const {contents} = this;
    this.view = null;
    if (!contents) return;
    views.delete(contents);
    // A WebContentsView is not closed together with its window.
    if (!contents.isDestroyed()) contents.close();
  }

  showStatus (page) {
    if (this.view) this.contents.loadURL(statusPage(page)).catch(() => {});
  }

  offline () {
    const s = strings();
    this.showStatus({title: s.offline, detail: s.offlineDetail});
    this.retrySoon();
  }

  retrySoon () {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(true), RETRY_DELAY);
  }

  async fetchJSON (pathname) {
    const response = await getSession().fetch(`${currentOrigin()}${pathname}`, {
      credentials: 'include',
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  /** Show T3 Code, or what is needed to get there. */
  async connect (quiet = false) {
    clearTimeout(this.retryTimer);
    const attempt = ++this.connecting;
    const s = strings();
    if (!quiet) this.showStatus({title: s.waiting});
    let auth;
    try {
      auth = await this.fetchJSON('/api/auth/session');
    } catch (e) {
      if (attempt !== this.connecting || !this.view) return;
      if (quiet) this.retrySoon();
      else this.offline();
      return;
    }
    if (attempt !== this.connecting || !this.view) return;
    if (!auth.authenticated) {
      this.showStatus({
        title: s.pairTitle,
        detail: s.pairDetail,
        actions: [
          ...(isLoopback(currentOrigin()) ? [{id: 'pair', label: s.pairButton, main: true}] : []),
          {id: 'manual', label: s.pairManual}
        ]
      });
      return;
    }
    const origin = currentOrigin();
    this.contents.loadURL(origin + (restorablePath(origin + (state.path || '/'), origin) || '/')).catch(() => {});
  }

  openPairingPage () {
    this.contents.loadURL(`${currentOrigin()}/pair`).catch(() => {});
  }

  /** Ask T3's own CLI for a one-time code, and hand it straight to T3's pairing page. */
  async pair () {
    const s = strings();
    const {response} = await dialog.showMessageBox(this.window, {
      type: 'question',
      title: APP_NAME,
      message: s.confirmPair,
      detail: s.confirmPairDetail,
      buttons: [s.connect, s.cancel],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    });
    if (response !== 0 || !this.view) return;
    try {
      const link = await this.createPairingLink();
      if (this.view) this.contents.loadURL(link).catch(() => {});
    } catch (error) {
      // The message only: output of the CLI could contain the code.
      console.error('Could not create a T3 pairing code:', error.message);
      if (!this.view) return;
      await dialog.showMessageBox(this.window, {type: 'info', title: APP_NAME, message: s.noCli, noLink: true});
      if (this.view) this.openPairingPage();
    }
  }

  async createPairingLink () {
    const origin = currentOrigin();
    if (!isLoopback(origin)) throw new Error('not on this computer');
    const PATH = await getShellPath();
    const run = (args) => new Promise((resolve, reject) => {
      childProcess.execFile('t3', args, {
        env: {...process.env, PATH},
        encoding: 'utf8',
        timeout: 30000,
        windowsHide: true,
        // npm installs a .cmd on Windows. Every argument here is fixed or a parsed origin.
        shell: process.platform === 'win32'
      }, (error, stdout) => {
        if (error) reject(new Error(`t3 ${args[0]} failed (${error.code})`));
        else resolve(stdout);
      });
    });
    // The CLI writes to T3's database itself, so it has to be the same version as the server.
    const [{serverVersion}, version] = await Promise.all([
      this.fetchJSON('/.well-known/t3/environment'),
      run(['--version'])
    ]);
    if (!serverVersion || version.trim().replace(/^t3\s+v?/, '') !== serverVersion) {
      throw new Error('the t3 command and the running T3 Code are different versions');
    }
    const output = JSON.parse(await run(['auth', 'pairing', 'create', '--ttl', '5m', '--label', 'AgentWarp', '--base-url', origin, '--json']));
    const link = parsePairingLink(output.pairUrl);
    if (!link || link.origin !== origin) throw new Error('unexpected output from t3');
    return link.url;
  }

  async pairFromClipboard () {
    const s = strings();
    const link = parsePairingLink(clipboard.readText());
    if (!link) {
      dialog.showMessageBox(this.window, {type: 'info', title: APP_NAME, message: s.badLink, noLink: true});
      return;
    }
    const {response} = await dialog.showMessageBox(this.window, {
      type: 'question',
      title: APP_NAME,
      message: s.confirmLink(new URL(link.origin).host),
      buttons: [s.connect, s.cancel],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    });
    if (response !== 0 || !this.view) return;
    state.origin = link.origin === discoverOrigin() ? undefined : link.origin;
    state.path = undefined;
    saveState();
    this.contents.loadURL(link.url).catch(() => {});
  }

  showMenu () {
    if (!this.view) this.create();
    const s = strings();
    Menu.buildFromTemplate([
      {label: s.menuReload, click: () => this.connect()},
      {label: s.menuPair, click: () => this.pair(), visible: isLoopback(currentOrigin())},
      {label: s.menuLink, click: () => this.pairFromClipboard()},
      {
        label: s.menuLocal,
        visible: !!state.origin,
        click: () => {
          delete state.origin;
          delete state.path;
          saveState();
          this.connect();
        }
      },
      {type: 'separator'},
      {
        label: s.menuMcp,
        click: () => {
          clipboard.writeText(getMcpConfig());
          dialog.showMessageBox(this.window, {type: 'info', title: APP_NAME, message: s.mcpCopied, noLink: true});
        }
      },
      {label: s.menuBrowser, click: () => openExternal(currentOrigin() + (state.path || '/'))}
    ]).popup({window: this.window});
  }

  // ---- Called from index.js for every navigation in this view ----

  handleWillNavigate (event, url) {
    if (url.startsWith(ACTION_PREFIX)) {
      event.preventDefault();
      // Only our own status page has these links; T3 or anything it links to cannot use them.
      if (!this.contents.getURL().startsWith('data:text/html')) return;
      const action = url.slice(ACTION_PREFIX.length);
      if (action === 'pair') this.pair();
      if (action === 'manual') this.openPairingPage();
      return;
    }
    if (parseOrigin(url) === currentOrigin()) return;
    event.preventDefault();
    openExternal(url);
  }

  handleWindowOpen (details) {
    openExternal(details.url);
    return {action: 'deny'};
  }
}

module.exports = T3View;
