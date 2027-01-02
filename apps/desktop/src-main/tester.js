// AgentWarp: the hidden window where agents try out a copy of the project (src-renderer-webpack/editor/tester).
//
// There is one for each editor window, from the first test until there has been none for a while. It gets the
// project from the editor when that has changed, and only the images it does not have yet.

const path = require('path');
const crypto = require('crypto');
const {app, BrowserWindow, session} = require('electron');
const {handleProtocolsIn} = require('./protocols');

/** Loading a project with many costumes again takes longer than it is worth to save its memory at once. */
const IDLE = 5 * 60 * 1000;
const START_TIMEOUT = 20000;
/** Longer than any test may take, and shorter than the agent waits. */
const CALL_TIMEOUT = 35000;
const LOAD_TIMEOUT = 180000;
/** After this the agent is told to ask again, and loading goes on. */
const PATIENCE = 25000;
/** Not written to disk, and apart from what extensions store for the user's own project. */
const PARTITION = 'agentwarp-tests';

const failed = (message) => ({error: {code: 'no-tester', message}});

let partition = null;
const getSession = () => {
  if (partition) return partition;
  partition = session.fromPartition(PARTITION);
  handleProtocolsIn(partition);
  partition.setPermissionRequestHandler((contents, permission, callback) => callback(false));
  partition.setPermissionCheckHandler(() => false);
  partition.on('will-download', (event) => event.preventDefault());
  return partition;
};

class Tester {
  constructor () {
    this.window = null;
    this.ready = null;
    this.pending = new Map();
    this.idle = null;
    this.queue = Promise.resolve();
    this.loading = null;
    /** Whether a test has begun, so that it can be looked at. */
    this.tested = false;
    /** What was loaded last: the version the editor gave it, and the files it had. */
    this.version = null;
    this.files = new Set();
  }

  _open () {
    this.window = new BrowserWindow({
      show: false, width: 480, height: 360, skipTaskbar: true, focusable: false,
      webPreferences: {
        nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false, session: getSession(),
        preload: path.resolve(__dirname, '../src-preload/tester.js')
      }
    });
    const {webContents} = this.window;
    webContents.setWindowOpenHandler(() => ({action: 'deny'}));
    webContents.on('will-navigate', (event) => event.preventDefault());
    webContents.setAudioMuted(true);
    this.window.on('closed', () => this._gone());
    webContents.on('render-process-gone', () => this.close());
    const {ipc} = webContents.mainFrame;
    ipc.on('agentwarp-test-reply', (event, id, reply) => {
      const finish = this.pending.get(id);
      if (finish) finish(reply);
    });
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('it did not start in time')), START_TIMEOUT);
      this.window.once('closed', () => {
        clearTimeout(timer);
        reject(new Error('it was closed'));
      });
      ipc.once('agentwarp-test-failed', (event, message) => {
        clearTimeout(timer);
        reject(new Error(message));
      });
      ipc.once('agentwarp-test-ready', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.ready.catch(() => {});
    this.window.loadURL('tw-editor://./tester/tester.html').catch(() => {});
  }

  _gone () {
    clearTimeout(this.idle);
    this.window = null;
    this.ready = null;
    this.version = null;
    this.tested = false;
    this.files.clear();
    for (const finish of [...this.pending.values()]) finish(failed('The background test ended unexpectedly, perhaps because the project used too much memory. Start it again.'));
  }

  _send (method, params, timeout = CALL_TIMEOUT) {
    return new Promise((resolve) => {
      const id = crypto.randomUUID();
      const finish = (reply) => {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(reply);
      };
      const timer = setTimeout(() => {
        // A script that never yields holds up everything else there too.
        finish(failed('The project did not answer, so the background test was ended. Look for a loop without an end in a custom block that runs without screen refresh.'));
        this.close();
      }, timeout);
      this.pending.set(id, finish);
      this.window.webContents.send('agentwarp-test-call', {id, method, params});
    });
  }

  /** Start if needed, and take over what changed in the editor. */
  async _load (copy) {
    if (!this.window) this._open();
    try {
      await this.ready;
    } catch (error) {
      this.close();
      return failed(`The background test could not start: ${error.message}.`);
    }
    const reply = await copy({version: this.version, files: [...this.files]});
    if (reply.error) return reply;
    if (reply.result.same) return {};
    const {version, files, ...project} = reply.result;
    this.version = null;
    const loaded = await this._send('load', project, LOAD_TIMEOUT);
    if (loaded.error) return loaded;
    this.version = version;
    this.files = new Set(files);
    return {};
  }

  _refresh (copy) {
    if (!this.loading) this.loading = this._load(copy).finally(() => { this.loading = null; });
    return this.loading;
  }

  _rest () {
    clearTimeout(this.idle);
    if (this.window) this.idle = setTimeout(() => this.close(), IDLE);
  }

  /**
   * @param {string} method
   * @param {object} params
   * @param {boolean} fresh Whether to take over what changed in the editor first
   * @param {(known: {version: string|null, files: string[]}) => Promise<object>} copy Asks the editor for the project
   */
  call (method, params, fresh, copy) {
    const run = async () => {
      clearTimeout(this.idle);
      try {
        if (!fresh && !(this.window && this.tested)) return {error: {code: 'no-test', message: 'No background test is running. Begin one with play and start true.'}};
        if (fresh) {
          let timer;
          const late = new Promise((resolve) => { timer = setTimeout(() => resolve({error: {code: 'loading', message: 'The background copy of this big project is still being loaded, which happens once. Send the same call again.'}}), PATIENCE); });
          const loaded = await Promise.race([this._refresh(copy), late]);
          clearTimeout(timer);
          if (loaded.error) return loaded;
        }
        this.tested = true;
        const reply = await this._send(method, params);
        // A script that was added for the test must not stay for the next one.
        if (params.script) this.version = null;
        return reply;
      } finally {
        this._rest();
      }
    };
    // Several agents can work on one project.
    const result = this.queue.then(run);
    this.queue = result.catch(() => {});
    return result;
  }

  /** Load the project ahead of the first test, as the first time takes longest. */
  prepare (copy) {
    if (this.window || this.loading) return;
    this._refresh(copy).catch(() => {}).then(() => this._rest());
  }

  close () {
    if (this.window && !this.window.isDestroyed()) this.window.destroy();
  }
}

app.on('before-quit', () => {
  for (const window of BrowserWindow.getAllWindows()) if (window.webContents.session === partition) window.destroy();
});

module.exports = Tester;
