// Smoke test of the packaged app, on each OS: it starts, shows its editor, and the MCP server that
// ships with it (run by the app's own Node, as T3 Code would) can edit the open project.
//
//   node e2e/packaged.mjs <path to the app's executable> <path to its resources>
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parseScripts, startMcp} from './mcp-client.mjs';

const [executable, resources] = process.argv.slice(2).map((p) => path.resolve(p));
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'agentwarp-smoke-'));
const env = {AGENTWARP_USER_DATA: path.join(temporary, 'profile'), AGENTWARP_LIVE_FILE: path.join(temporary, 'live.json'), AGENTWARP_T3_ORIGIN: 'http://127.0.0.1:9'};

// The Linux machines of the CI have no GPU, and Chromium does not use its software one by itself.
const software = process.platform === 'linux' ? ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] : [];
const app = spawn(executable, software, {env: {...process.env, ...env}, stdio: 'inherit'});
let exited = false;
app.on('exit', () => { exited = true; });
const mcp = startMcp({
  command: executable,
  args: [path.join(resources, 'agentwarp', 'packages', 'live', 'mcp.ts')],
  env: {...env, ELECTRON_RUN_AS_NODE: '1'}
});
let failed = false;
try {
  await mcp.initialize();
  assert.equal((await mcp.request('tools/list')).tools.length, 26);
  const deadline = Date.now() + 120000;
  let state;
  for (;;) {
    state = await mcp.tool('get_state');
    if (state.ok && JSON.parse(state.text).targets.length > 1) break;
    assert.ok(!exited, 'the app quit');
    assert.ok(Date.now() < deadline, `no editor: ${state.text}`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  const sprite = JSON.parse(state.text).targets.find((t) => !t.isStage).name;
  const edit = await mcp.tool('edit_scripts', {sprite, edits: [{code: 'whenFlagClicked(() => {\n  say("packaged");\n});'}]});
  assert.ok(edit.ok, edit.text);
  const scripts = parseScripts((await mcp.tool('read_scripts', {sprite})).text);
  assert.ok(scripts.some((s) => s.code.includes('say("packaged")')));
  // The hidden window for tests, with its page and its files, is in the package too.
  const play = await mcp.tool('play', {start: true, watch: ['timer'], steps: [{wait: 500}, {screenshot: true}]});
  assert.ok(play.ok && !play.text.includes('STOPPED') && play.content.some((c) => c.type === 'image'), play.text);
  const picture = /screenshot at \d+ ms: (.+\.png)/.exec(play.text);
  assert.ok(picture && fs.statSync(picture[1]).size > 100, play.text);
  assert.ok((await mcp.tool('undo_edit')).ok);
  console.log('packaged app: ok');
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  mcp.stop();
  app.kill();
}
setTimeout(() => process.exit(failed ? 1 : 0), 2000);
