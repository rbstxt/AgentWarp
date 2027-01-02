// AgentWarp: histories of projects (history-store.js), for the editor windows.
//
// The project itself is the line "main". An alternative to it is another line, open in a window of its own.

const fs = require('fs');
const os = require('os');
const path = require('path');
const {Worker} = require('worker_threads');
const {app, dialog} = require('electron');
const {APP_NAME} = require('./brand');
const {getLocale} = require('./l10n');

const MAIN = 'main';
const STRINGS = {
  ja: {
    question: (title) => `この作品は「${title}」の続きですか？`,
    detail: (file, known) => `同じ作品の ID を持つ別のファイルです。\n開いたファイル: ${file}\n元のファイル: ${known}\n\n「続き」を選ぶと、戻ってきた版として同じ履歴に並びます。元のファイルは変わりません。`,
    buttons: ['続きとして開く', '別の作品にする', 'あとで決める']
  },
  en: {
    question: (title) => `Is this a continuation of “${title}”?`,
    detail: (file, known) => `It is another file with the id of the same project.\nThis file: ${file}\nThe one from before: ${known}\n\nAs a continuation it joins the same history. The other file does not change.`,
    buttons: ['It continues that project', 'It is another project', 'Decide later']
  }
};

let worker = null;
let next = 1;
const pending = new Map();
/** @returns {Promise<any>} */
const store = (method, params) => new Promise((resolve, reject) => {
  if (!worker) {
    worker = new Worker(path.join(__dirname, 'history-worker.js'), {workerData: {root: path.join(app.getPath('userData'), 'history')}});
    worker.unref();
    worker.on('message', ({n, result, error}) => {
      const call = pending.get(n);
      pending.delete(n);
      if (error === undefined) call.resolve(result);
      else call.reject(new Error(error));
    });
    worker.on('error', (error) => {
      console.error('AgentWarp: the history stopped:', error);
      worker = null;
      for (const call of pending.values()) call.reject(error);
      pending.clear();
    });
  }
  const n = next++;
  pending.set(n, {resolve, reject});
  worker.postMessage({n, method, params});
});

/** By editor window: which alternative it shows. */
const lines = new WeakMap();
const lineOf = (editor) => lines.get(editor) || {line: MAIN, name: null, id: null};

const real = (file) => {
  try {
    return fs.realpathSync.native(file).normalize('NFC');
  } catch (e) {
    return path.resolve(file).normalize('NFC');
  }
};

/** @type {{windows: object[], callWindow: Function}|null} live-server.js, which needs this file */
let live = null;
const windowOf = (id, line) => live.windows.find((w) => lineOf(w).line === line && lineOf(w).id === id) || null;

const openLine = async (id, line, name, inFront) => {
  const about = await store('about', {id});
  const EditorWindow = require('./windows/editor'); // Late, as it needs this file.
  return EditorWindow.openAlternative({id, line, name, title: `${about.title || 'Project'} — ${name}`}, inFront);
};

/** What is in the window of an alternative becomes its newest version. */
const checkpoint = async (id, line) => {
  const editor = windowOf(id, line);
  if (!editor) return;
  const reply = await live.callWindow(editor, 'checkpoint', {});
  if (reply.error) throw new Error(reply.error.message);
};

const alternative = async (id, line) => {
  const {lines: all} = await store('list', {id, depth: 1});
  const found = all.find((l) => l.line === line);
  if (!found) throw new Error('There is no such alternative.');
  return found;
};

const exported = async (id, version) => {
  const folder = path.join(os.tmpdir(), 'agentwarp-versions');
  fs.mkdirSync(folder, {recursive: true, mode: 0o700});
  const file = path.join(folder, `${id.slice(0, 8)}-${version.slice(0, 10)}.sb3`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, await store('sb3', {id, version}), {mode: 0o600});
  return file;
};

/** What the editor page may ask for. Files and lines are filled in here, not by the page. */
const METHODS = {
  files: (editor, {id}) => store('files', {id}),
  commit: (editor, {id, json, names, assets, info, title, picture, merge}) =>
    store('commit', {id, json, names, assets, info, title, picture, merge, line: lineOf(editor).line, file: info.saved ? editor.getFilePath() : null}),
  markSaved: (editor, {id, version}) => store('markSaved', {id, version, file: editor.getFilePath()}),
  list: async (editor, {id}) => {
    const {line, name} = lineOf(editor);
    const {versions, lines: all} = await store('list', {id, line});
    return {versions, alternative: name, alternatives: all.filter((l) => !l.away).map((l) => ({...l, open: !!windowOf(id, l.line), here: l.line === line}))};
  },
  resolve: (editor, {id, version}) => store('resolve', {id, version}),
  read: (editor, {id, version}) => store('read', {id, version}),
  picture: (editor, {id, version}) => store('picture', {id, version}),
  same: (editor, {id, a, b}) => store('same', {id, a, b}),
  export: (editor, {id, version}) => exported(id, version),

  fork: async (editor, {id, version, name, inFront}) => {
    const {line} = await store('fork', {id, version, name});
    const opened = await openLine(id, line, name, inFront);
    return {line, window: opened.window.id};
  },
  show: async (editor, {id, line}) => {
    const shown = windowOf(id, line);
    if (shown) shown.window.show();
    else await openLine(id, line, (await alternative(id, line)).name, true);
  },
  /** Both sides of an alternative, with what is in its window right now. */
  sides: async (editor, {id, line}) => {
    await checkpoint(id, line);
    const {base, tip, name} = await alternative(id, line);
    return {base, tip, name};
  },
  adopted: (editor, {id, line}) => store('setLine', {id, line, adopted: true}),
  away: async (editor, {id, line}) => {
    await checkpoint(id, line);
    await store('setLine', {id, line, away: true});
    const shown = windowOf(id, line);
    // Closed without questions: all of it is in the history.
    if (shown) setTimeout(() => shown.window.destroy());
  },

  /** A project with an id was opened. Is it the one that we know, or a copy that became something else? */
  opened: async (editor, {id}) => {
    const file = editor.getFilePath();
    const about = lineOf(editor).line === MAIN && file ? await store('about', {id}) : null;
    if (!about || about.files.some((f) => real(f) === real(file))) return null;
    const known = about.files.filter((f) => fs.existsSync(f));
    if (!known.length) {
      // Moved or renamed.
      await store('addFile', {id, file});
      return null;
    }
    const strings = String(getLocale()).startsWith('ja') ? STRINGS.ja : STRINGS.en;
    const {response} = await dialog.showMessageBox(editor.window, {
      type: 'question', title: APP_NAME, message: strings.question(about.title || path.basename(known[0])), detail: strings.detail(file, known[0]),
      buttons: strings.buttons, defaultId: 0, cancelId: 2, noLink: true
    });
    if (response === 0) {
      await store('addFile', {id, file});
      return 'continues';
    }
    return response === 1 ? 'another' : null;
  }
};

/**
 * @param {import('./windows/editor')} editor
 * @param {{id: string, line: string, name: string}|null} shown The alternative in this window, if it is one
 */
const addWindow = (editor, shown) => {
  if (shown) lines.set(editor, shown);
  editor.ipc.handle('agentwarp-history', async (event, method, params) => {
    if (!Object.prototype.hasOwnProperty.call(METHODS, method)) throw new Error(`unknown method ${method}`);
    return METHODS[method](editor, params || {});
  });
};

module.exports = {
  addWindow,
  lineOf,
  setLive: (server) => { live = server; },
  /** @returns {Promise<Buffer>} An .sb3 with the newest version of a line */
  readLine: async ({id, line}) => store('sb3', {id, version: (await alternative(id, line)).tip})
};
