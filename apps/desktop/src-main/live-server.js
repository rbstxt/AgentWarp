// AgentWarp: lets agents on this computer read and edit the open project.
//
// The MCP server that T3 Code starts for its agents (packages/live/mcp.ts) is a separate process.
// It finds this app through ~/.config/agentwarp/live.json, which only this user can read and which
// has a new random token for every launch, and sends one JSON request per call to 127.0.0.1.
// Calls are passed to the editor page, which does the work (src-renderer-webpack/editor/gui/live).

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const {app} = require('electron');
const settings = require('./settings');
const Tester = require('./tester');

const MAX_BODY = 32 * 1024 * 1024;
const CALL_TIMEOUT = 30000;
const METHODS = new Set(['state', 'snapshot', 'costume', 'apply', 'writeCostume', 'createVariable', 'undo', 'control', 'stageImage', 'addBitmap', 'stageAsset', 'editAssets', 'createSprite', 'inspect', 'play',
  'arrange', 'monitors', 'setMonitors', 'settings', 'setSettings', 'extensions', 'loadExtension', 'debug', 'versions', 'keepVersion', 'restoreVersion', 'saveFile']);

/** What the background copy of a project can be asked for. */
const TEST_METHODS = new Set(['play', 'stageImage', 'inspect']);
/** After these, a test is likely to follow. */
const EDIT_METHODS = new Set(['apply', 'writeCostume', 'editAssets', 'createSprite']);
/** @type {WeakMap<object, Tester>} By editor window */
const testers = new WeakMap();

const discoveryFile = () => process.env.AGENTWARP_LIVE_FILE || path.join(os.homedir(), '.config', 'agentwarp', 'live.json');

const token = crypto.randomBytes(32).toString('hex');
/** These need the project to keep drawing, also while its window is behind the agent's. */
const LIVE_METHODS = new Set(['control', 'stageImage', 'play', 'setMonitors', 'setSettings', 'loadExtension', 'debug', 'keepVersion', 'restoreVersion', 'saveFile']);
/** Editor windows, most recently focused first. */
const windows = [];
const pending = new Map();
let server = null;

const callWindow = (editor, method, params) => new Promise((resolve) => {
  const id = crypto.randomUUID();
  const finish = (reply) => {
    clearTimeout(timer);
    pending.delete(id);
    resolve(reply);
  };
  const timer = setTimeout(() => finish({error: {code: 'timeout', message: 'The editor did not answer in time. Check the current state before trying again.'}}), CALL_TIMEOUT);
  pending.set(id, {editor, finish});
  editor.window.webContents.send('agentwarp-live-call', {id, method, params});
});

const testerOf = (editor) => {
  if (!testers.has(editor)) testers.set(editor, new Tester());
  return testers.get(editor);
};

const handle = async ({method, params = {}, window: windowId}) => {
  const isTest = method === 'test' && TEST_METHODS.has(params.method);
  if (!METHODS.has(method) && !isTest) return {error: {code: 'unknown-method', message: `unknown method ${method}`}};
  const editor = windowId ? windows.find((w) => w.window.id === windowId) : windows[0];
  if (!editor) {
    return {error: windowId ?
      {code: 'project-changed', message: 'The editor window you were working in was closed. Read the state again.'} :
      {code: 'no-window', message: 'No project is open in AgentWarp.'}};
  }
  if (LIVE_METHODS.has(method)) keepAwake(editor);
  const {session} = params;
  const copy = (known) => callWindow(editor, 'copy', {...known, session});
  if (isTest) return {...await testerOf(editor).call(params.method, params.params || {}, !!params.fresh, copy), window: editor.window.id};
  const reply = await callWindow(editor, method, params);
  if (EDIT_METHODS.has(method) && !reply.error) testerOf(editor).prepare(copy);
  return {...reply, window: editor.window.id};
};

/** Chromium stops the frames of covered windows. Keep them coming for a minute after the agent's last look. */
const awake = new Map();
const keepAwake = (editor) => {
  clearTimeout(awake.get(editor));
  editor.window.webContents.setBackgroundThrottling(false);
  awake.set(editor, setTimeout(() => {
    awake.delete(editor);
    if (!editor.window.isDestroyed()) editor.window.webContents.setBackgroundThrottling(settings.backgroundThrottling);
  }, 60000));
};

const isAuthorized = (request) => {
  const given = Buffer.from(String(request.headers.authorization || ''));
  const expected = Buffer.from(`Bearer ${token}`);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
};

const start = () => {
  server = http.createServer((request, response) => {
    const send = (status, body) => {
      response.writeHead(status, {'content-type': 'application/json'});
      response.end(JSON.stringify(body));
    };
    // Web pages always send an Origin on a POST. Agents never do.
    if (request.headers.origin || !isAuthorized(request)) return send(403, {error: {code: 'forbidden', message: 'forbidden'}});
    if (request.method !== 'POST' || request.url !== '/call') return send(404, {error: {code: 'not-found', message: 'not found'}});
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) request.destroy();
      else chunks.push(chunk);
    });
    request.on('end', () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch (e) {
        return send(400, {error: {code: 'bad-request', message: 'invalid JSON'}});
      }
      handle(body).then((reply) => send(200, reply), (error) => send(500, {error: {code: 'internal', message: String(error)}}));
    });
  });
  server.on('error', (error) => console.error('AgentWarp live server:', error));
  server.listen(0, '127.0.0.1', () => {
    const file = discoveryFile();
    try {
      fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
      // A new file, so that its permissions never depend on what was there before.
      const temporary = `${file}.${process.pid}`;
      fs.writeFileSync(temporary, JSON.stringify({port: server.address().port, token, pid: process.pid}), {mode: 0o600});
      fs.renameSync(temporary, file);
    } catch (error) {
      console.error('AgentWarp: agents will not find this app:', error);
    }
  });
};

app.on('will-quit', () => {
  if (!server) return;
  server.close();
  const file = discoveryFile();
  try {
    if (JSON.parse(fs.readFileSync(file, 'utf8')).pid === process.pid) fs.unlinkSync(file);
  } catch (e) {
    // already gone
  }
});

/** @param {import('./windows/editor')} editor */
const addWindow = (editor) => {
  if (!server) start();
  windows.unshift(editor);
  editor.ipc.on('agentwarp-live-reply', (event, id, reply) => {
    const call = pending.get(id);
    if (call && call.editor === editor) call.finish(reply);
  });
  editor.window.on('focus', () => {
    const index = windows.indexOf(editor);
    if (index > 0) windows.unshift(...windows.splice(index, 1));
  });
  editor.window.on('closed', () => {
    const index = windows.indexOf(editor);
    if (index !== -1) windows.splice(index, 1);
    if (testers.has(editor)) testers.get(editor).close();
    for (const call of [...pending.values()]) {
      if (call.editor === editor) call.finish({error: {code: 'project-changed', message: 'The editor window was closed.'}});
    }
  });
};

module.exports = {addWindow};
