// The real editor, the real MCP server and the real T3 Code together (Linux with Xvfb, in CI).
//
//   T3_BIN=t3 node e2e/run.mjs        screenshots go to e2e/output
//
// T3 Code runs with a throwaway data directory; nobody's own T3 Code is touched.
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {_electron} from 'playwright-core';
import {connect} from '../../../packages/live/connection.ts';
import {parseScripts, startMcp} from './mcp-client.mjs';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
const output = path.join(root, 'e2e', 'output');
fs.rmSync(output, {recursive: true, force: true});
fs.mkdirSync(output, {recursive: true});
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'agentwarp-e2e-'));
const t3Home = path.join(temporary, 't3');
const workspace = path.join(temporary, 'demo');
fs.mkdirSync(workspace);
const T3_PORT = 41773;
const T3_ORIGIN = `http://127.0.0.1:${T3_PORT}`;
const T3 = process.env.T3_BIN || 't3';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (what, check, timeout = 30000) => {
  const deadline = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what} (last: ${last})`);
    await sleep(200);
  }
};

const results = [];
let failed = false;
const step = async (name, run) => {
  try {
    const note = await run();
    results.push(`ok   ${name}${note ? ` (${note})` : ''}`);
  } catch (error) {
    failed = true;
    results.push(`FAIL ${name}: ${error.stack}`);
    try {
      screenshot(`fail-${results.length}`);
    } catch (e) {
      // the report matters more
    }
  }
  console.log(results.at(-1));
};
/** The whole screen: page.screenshot() would leave out the native T3 view. */
const screenshot = (name) => execFileSync('import', ['-window', 'root', path.join(output, `${name}.png`)]);

const t3Env = {...process.env, T3CODE_HOME: t3Home};
const t3 = spawn(T3, ['serve', '--host', '127.0.0.1', '--port', String(T3_PORT), '--no-browser', workspace], {env: t3Env, stdio: ['ignore', fs.openSync(path.join(temporary, 't3.log'), 'w'), 'inherit']});
await until('T3 Code', async () => (await fetch(`${T3_ORIGIN}/api/auth/session`)).ok, 90000);
execFileSync(T3, ['project', 'add', workspace, '--title', 'demo'], {env: t3Env, stdio: 'inherit'});

const env = {
  ...t3Env,
  AGENTWARP_T3_ORIGIN: T3_ORIGIN,
  AGENTWARP_USER_DATA: path.join(temporary, 'profile'),
  AGENTWARP_LIVE_FILE: path.join(temporary, 'live.json'),
  LANG: 'en_US.UTF-8'
};
// CI has no GPU: draw with SwiftShader.
const electron = require('electron');
const app = await _electron.launch({executablePath: electron, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', 'src-main/entrypoint.js'], cwd: root, env});
const page = await app.firstWindow();
page.on('pageerror', (error) => console.error('page error:', error));
const mcp = startMcp({
  command: electron,
  args: [path.resolve(root, '../../packages/live/mcp.ts')],
  env: {AGENTWARP_LIVE_FILE: env.AGENTWARP_LIVE_FILE, ELECTRON_RUN_AS_NODE: '1'}
});

/** Run code in the T3 view, from the outside, like a person's clicks and typing would. */
const inT3 = (code) => app.evaluate(({webContents, session}, source) => {
  const view = webContents.getAllWebContents().find((c) => c.session === session.fromPartition('persist:t3'));
  return view.executeJavaScript(source, true);
}, code);
const typeInT3 = (text) => app.evaluate(({webContents, session}, value) => {
  const view = webContents.getAllWebContents().find((c) => c.session === session.fromPartition('persist:t3'));
  view.focus();
  return view.insertText(value);
}, text);
const t3Visible = () => app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/tester/')).contentView.children.some((v) => v.webContents && v.webContents !== BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/tester/')).webContents && v.getVisible()));
const state = async () => {
  const result = await mcp.tool('get_state');
  assert.ok(result.ok, result.text);
  return JSON.parse(result.text);
};
const tab = (name) => page.click(`[data-agentwarp-tab="${name}"]`);
const box = (selector) => page.evaluate((s) => {
  const {x, y, width, height} = document.querySelector(s).getBoundingClientRect();
  return {x, y, width, height};
}, selector);
const canvasText = () => page.evaluate(() => document.querySelector('.blocklyWorkspace .blocklyBlockCanvas').textContent.replace(/\u00a0/g, ' '));
const canvasPlace = () => page.evaluate(() => document.querySelector('.blocklyWorkspace .blocklyBlockCanvas').getAttribute('transform'));
const read = async (sprite) => parseScripts((await mcp.tool('read_scripts', {sprite})).text);

try {
  await app.evaluate(({BrowserWindow, dialog}) => {
    BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/tester/')).setBounds({x: 0, y: 0, width: 1440, height: 900});
    // Native dialogs cannot be clicked from here: answer with the first button.
    globalThis.dialogs = [];
    dialog.showMessageBox = async (window, options) => {
      globalThis.dialogs.push(options.message);
      return {response: 0, checkboxChecked: false};
    };
  });
  await page.waitForSelector('[data-agentwarp-tab="t3"]', {timeout: 60000});
  await page.waitForSelector('.blocklyWorkspace .blocklyBlockCanvas', {state: 'attached'});
  await mcp.initialize();
  await until('the editor', async () => (await state()).targets.length > 1, 60000);

  let sprite;
  await step('the tabs take the whole area under the stage; code area and stage keep their size', async () => {
    const CODE = '.injectionDiv';
    const STAGE = '[class*="stage-wrapper_stage-canvas-wrapper"]';
    await tab('sprites');
    await page.waitForSelector('[class*="sprite-selector_sprite-selector"]', {state: 'visible'});
    const before = [await box(CODE), await box(STAGE)];
    const pane = await box('[class*="gui_target-wrapper"]');
    // Software rendering reaches the screen late.
    await sleep(3000);
    screenshot('1-sprites');
    await tab('t3');
    await page.waitForSelector('[class*="sprite-selector_sprite-selector"]', {state: 'hidden'});
    assert.deepEqual([await box(CODE), await box(STAGE)], before);
    const host = await box('[data-agentwarp-host]');
    assert.ok(host.width >= pane.width * 0.9 && host.height > 200, JSON.stringify({host, pane}));
    await until('the T3 view', t3Visible);
    return `code area ${Math.round(before[0].width)}px, T3 ${Math.round(host.width)}x${Math.round(host.height)}`;
  });

  await step('pairs with the real T3 Code', async () => {
    await until('the connect button', () => inT3('!!document.querySelector("a.main")'));
    screenshot('2-connect');
    await inT3('document.querySelector("a.main").click()');
    await until('a signed-in T3 Code', () => inT3(`location.origin === ${JSON.stringify(T3_ORIGIN)} && !location.pathname.startsWith('/pair') && fetch('/api/auth/session').then(r => r.json()).then(s => s.authenticated)`), 60000);
    const saved = path.join(env.AGENTWARP_USER_DATA, 't3.json');
    await sleep(1000);
    if (fs.existsSync(saved)) assert.doesNotMatch(fs.readFileSync(saved, 'utf8'), /token|#/);
    return (await app.evaluate(() => globalThis.dialogs)).join(' / ');
  });

  await step('a draft in T3 survives switching to the sprites and back', async () => {
    const composer = '[contenteditable="true"], textarea';
    await sleep(3000);
    if (!await inT3(`!!document.querySelector(${JSON.stringify(composer)})`)) {
      screenshot('3-t3-home');
      console.log('T3 page:', await inT3('location.pathname + "\\n" + document.body.innerText.slice(0, 1500)'));
      await inT3(`[...document.querySelectorAll('button, a')].find((b) => /new thread|start.*thread/i.test(b.getAttribute('aria-label') || b.textContent))?.click()`);
    }
    await until('the composer', () => inT3(`!!document.querySelector(${JSON.stringify(composer)})`), 20000);
    await inT3(`document.querySelector(${JSON.stringify(composer)}).focus(); window.agentwarpStillHere = 1`);
    await typeInT3('ジャンプを高くして');
    const draft = () => inT3(`(() => { const e = document.querySelector(${JSON.stringify(composer)}); return e.value || e.textContent; })()`);
    await until('the draft', async () => (await draft()).includes('ジャンプを高くして'));
    screenshot('3-t3-draft');
    await tab('sprites');
    await until('the T3 view to hide', async () => !(await t3Visible()));
    await sleep(1000);
    await tab('t3');
    await until('the T3 view', t3Visible);
    assert.match(await draft(), /ジャンプを高くして/);
    assert.equal(await inT3('window.agentwarpStillHere'), 1, 'the page was not reloaded');
  });

  await step('the T3 view moves together with the window while it is resized', async () => {
    const gaps = await app.evaluate(async ({BrowserWindow}) => {
      const window = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/tester/'));
      const view = window.contentView.children.find((v) => v.webContents && v.webContents !== window.webContents && v.getVisible());
      const gap = () => {
        const [width, height] = window.getContentSize();
        const b = view.getBounds();
        return `right ${width - b.x - b.width}, bottom ${height - b.y - b.height}, width ${b.width}`;
      };
      const seen = [gap()];
      // Runs right after the app's own handler, long before the page can have measured anything.
      const record = () => seen.push(gap());
      window.on('resize', record);
      for (let i = 0; i < 40; i++) {
        window.setContentSize(1440 - ((i * 37) % 300), 900 - ((i * 23) % 150));
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      window.setContentSize(1440, 900);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      window.off('resize', record);
      seen.push(gap());
      return seen;
    });
    assert.ok(gaps.length > 10, `only ${gaps.length} resizes`);
    assert.deepEqual([...new Set(gaps)], [gaps[0]]);
    const host = await box('[data-agentwarp-host]');
    const bounds = await app.evaluate(({BrowserWindow}) => {
      const window = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/tester/'));
      return window.contentView.children.find((v) => v.webContents && v.webContents !== window.webContents && v.getVisible()).getBounds();
    });
    for (const key of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(host[key] - bounds[key]) <= 1, JSON.stringify({host, bounds}));
    return `${gaps.length} positions, ${gaps[0]}`;
  });

  await step('an agent edit shows up in the open editor, without moving anything', async () => {
    sprite = (await state()).targets.find((t) => !t.isStage).name;
    const add = await mcp.tool('edit_scripts', {sprite, summary: 'first', edits: [
      {code: 'whenFlagClicked(() => {\n  say("hello");\n});'},
      {code: 'whenFlagClicked(() => {\n  forever(() => {\n    turnRight(3);\n  });\n});'}
    ]});
    assert.ok(add.ok, add.text);
    await until('the blocks', async () => (await canvasText()).includes('hello'));
    const place = await canvasPlace();
    const [script] = (await read(sprite)).filter((s) => s.code.includes('hello'));
    const edit = await mcp.tool('edit_scripts', {sprite, summary: 'second', edits: [{script: script.id, rev: script.rev, code: script.code.replace('hello', 'from the agent')}]});
    assert.ok(edit.ok, edit.text);
    await until('the new text', async () => (await canvasText()).includes('from the agent'));
    assert.equal(await canvasPlace(), place, 'the workspace did not scroll');
    await sleep(1500);
    screenshot('4-agent-edit');
    // The undo button is showing now. It must not push the column wider, not even next to a small stage.
    const undo = '[data-agentwarp-undo]';
    const widths = async () => {
      const shown = (await box('.injectionDiv')).width;
      await page.evaluate((s) => { document.querySelector(s).style.display = 'none'; }, undo);
      const without = (await box('.injectionDiv')).width;
      await page.evaluate((s) => { document.querySelector(s).style.display = ''; }, undo);
      return [shown, without];
    };
    const large = await widths();
    assert.equal(large[0], large[1]);
    const stageSize = await page.getAttribute('button[title^="Switch to"][aria-pressed="true"]', 'title');
    await page.click('button[title="Switch to small stage"]');
    await until('the small stage', async () => (await widths())[1] > large[1]);
    const small = await widths();
    assert.equal(small[0], small[1]);
    await sleep(1500);
    screenshot('4-small-stage');
    await page.click(`button[title="${stageSize}"]`);
    await until('the large stage', async () => (await widths())[1] === large[1]);
  });

  await step('agents search all sprites, and hear about what an edit leaves unconnected', async () => {
    const add = await mcp.tool('edit_scripts', {sprite, edits: [{code: 'whenFlagClicked(() => {\n  broadcast("nobody listens");\n});'}]});
    assert.match(add.text, /check: message "nobody listens" is sent, but no script receives it \(.* script a\d+\)/);
    const found = await mcp.tool('search_project', {find: 'nobody listens'});
    assert.match(found.text, /^message "nobody listens"[^]*sent in .* script a\d+: broadcast\("nobody listens"\);/);
    assert.ok((await mcp.tool('undo_edit')).ok);
    assert.doesNotMatch((await mcp.tool('search_project', {find: 'nobody listens'})).text, /sent in/);
  });

  await step('a running project keeps running through an edit, with its timer', async () => {
    assert.ok((await mcp.tool('control', {action: 'start'})).ok);
    const running = await until('the project', async () => {
      const s = await state();
      return s.running && s.timer > 1 && s;
    });
    const [script] = (await read(sprite)).filter((s) => s.code.includes('from the agent'));
    const edit = await mcp.tool('edit_scripts', {sprite, edits: [{script: script.id, rev: script.rev, code: script.code.replace('from the agent', 'while running')}]});
    assert.ok(edit.ok, edit.text);
    const after = await state();
    assert.equal(after.running, true);
    assert.ok(after.timer >= running.timer, `${running.timer} -> ${after.timer}`);
    const picture = await mcp.tool('see_stage');
    const image = picture.content.find((c) => c.type === 'image');
    assert.ok(image, picture.text);
    fs.writeFileSync(path.join(output, 'stage.png'), Buffer.from(image.data, 'base64'));
    assert.ok((await mcp.tool('undo_edit')).ok);
    assert.ok((await mcp.tool('control', {action: 'stop'})).ok);
    return `engine ${running.engine}, timer ${running.timer} -> ${after.timer}`;
  });

  await step('what the user types wins, and the selection is reported', async () => {
    const [script] = (await read(sprite)).filter((s) => s.code.includes('from the agent'));
    const field = page.locator('.blocklyWorkspace .blocklyBlockCanvas .blocklyEditableText', {hasText: 'from'}).first();
    await field.click();
    await page.waitForSelector('.blocklyHtmlInput');
    const busy = mcp.tool('edit_scripts', {sprite, edits: [{script: script.id, rev: script.rev, code: script.code.replace('from the agent', 'too late')}]});
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type('by hand');
    await page.keyboard.press('Enter');
    const refused = await busy;
    assert.equal(refused.ok, false, refused.text);
    const now = await read(sprite);
    assert.ok(now.some((s) => s.code.includes('by hand')), JSON.stringify(now));
    assert.ok((await canvasText()).includes('by hand'));
    const {selected} = await state();
    assert.match(selected.script.code, /by hand/);
    return refused.text.split('\n')[0];
  });

  await step('typing in one script does not hold up changes to another, and stays open', async () => {
    const added = await mcp.tool('edit_scripts', {sprite, edits: [{code: 'whenKeyPressed("9", () => {\n  say("other script");\n});'}]});
    assert.ok(added.ok, added.text);
    const other = (await read(sprite)).find((s) => s.code.includes('other script'));
    const field = page.locator('.blocklyWorkspace .blocklyBlockCanvas .blocklyEditableText', {hasText: 'by hand'}).first();
    await field.click();
    await page.waitForSelector('.blocklyHtmlInput');
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type('by hand');
    const began = Date.now();
    const edit = await mcp.tool('edit_scripts', {sprite, edits: [{script: other.id, replace: [{old: '"other script"', new: '"changed meanwhile"'}]}]});
    assert.ok(edit.ok, edit.text);
    const took = Date.now() - began;
    assert.ok(await page.locator('.blocklyHtmlInput').isVisible(), 'the text box is still open');
    await page.keyboard.press('Enter');
    assert.ok((await canvasText()).includes('changed meanwhile'));
    assert.ok((await canvasText()).includes('by hand'));
    assert.ok((await mcp.tool('undo_edit')).ok);
    assert.ok((await mcp.tool('undo_edit')).ok);
    return `${took} ms`;
  });

  await step('a dragged block stays in the code area next to T3, and may leave it next to the sprites', async () => {
    const top = page.locator('.blocklyWorkspace .blocklyBlockCanvas > .blocklyDraggable', {hasText: 'by hand'}).first();
    const start = await top.boundingBox();
    const area = await box('.injectionDiv');
    const [x, y] = [start.x + 12, start.y + 28];
    const clip = () => page.evaluate(() => getComputedStyle(document.querySelector('[class*="gui_blocks-wrapper"] .injectionDiv')).clipPath);
    const drag = async (name) => {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(area.x + area.width - 40, y + 150, {steps: 10});
      const block = await page.evaluate(() => document.querySelector('.blocklyBlockDragSurface .blocklyDraggable').getBoundingClientRect().right);
      assert.ok(block > area.x + area.width, 'the block sticks out');
      await sleep(1500);
      screenshot(name);
      const seen = [await clip(), await t3Visible()];
      await page.mouse.move(x, y, {steps: 10});
      await page.mouse.up();
      return seen;
    };
    const [clipped, visible] = await drag('6-drag-t3');
    assert.match(clipped, /^inset\(-\d+px 0px\)$/);
    assert.equal(visible, true);
    await tab('sprites');
    await until('the T3 view to hide', async () => !(await t3Visible()));
    assert.deepEqual(await drag('6-drag-sprites'), ['none', false]);
    await tab('t3');
    await until('the T3 view', t3Visible);
    const end = await top.boundingBox();
    assert.ok(Math.abs(end.x - start.x) < 3 && Math.abs(end.y - start.y) < 3, JSON.stringify({start, end}));
  });

  await step('the undo button takes back agent edits and leaves the user\'s', async () => {
    const [script] = (await read(sprite)).filter((s) => s.code.includes('by hand'));
    assert.ok((await mcp.tool('edit_scripts', {sprite, edits: [{script: script.id, rev: script.rev, code: script.code.replace('by hand', 'agent again')}]})).ok);
    await until('the edit', async () => (await canvasText()).includes('agent again'));
    await page.click('[data-agentwarp-undo]');
    await until('the undo', async () => (await canvasText()).includes('by hand'));
    // The edit before that one is older than what the user typed: it has to be refused.
    assert.equal((await mcp.tool('undo_edit')).ok, false);
    assert.ok((await canvasText()).includes('by hand'));
  });

  await step('blocks the editor cannot draw never reach it, and a failed drawing is taken back', async () => {
    const drawn = () => page.evaluate(() => {
      const workspace = window.ScratchBlocks.getMainWorkspace();
      const blocks = workspace.getAllBlocks();
      const inDom = [...workspace.getCanvas().querySelectorAll('.blocklyDraggable')];
      return {
        blocks: blocks.length,
        // A block that was never rendered has no outline, only its labels on top of each other.
        halfDrawn: inDom.filter((g) => !(g.querySelector(':scope > .blocklyPath')?.getAttribute('d'))).length,
        // Blocks inside others that cannot be moved (shadows) do not count as draggable.
        strays: inDom.length - blocks.filter((b) => b.isMovable()).length
      };
    });
    const proc = 'mix ( first: %s second: %s when: %b ) 50% | third: %s last one: %s';
    const made = await mcp.tool('edit_scripts', {sprite, edits: [
      {code: `define(${JSON.stringify(proc)}, { warp: true }, (first, second, when, third, last) => {\n  setSizeTo(first);\n});`},
      {code: `whenKeyPressed("e", () => {\n  call(${JSON.stringify(proc)}, 1, 2, undefined, 4, 5);\n  hide();\n});`}
    ]});
    assert.ok(made.ok, made.text);
    await until('the custom block', async () => (await canvasText()).includes('last one:'));
    const before = await drawn();
    assert.deepEqual([before.halfDrawn, before.strays], [0, 0]);
    const caller = (await read(sprite)).find((s) => s.code.includes('call('));
    assert.match(caller.code, /"1", "2", undefined, "4", "5"\)/);
    await sleep(1500);
    screenshot('custom-block');

    const shifted = await mcp.tool('edit_scripts', {sprite, edits: [{script: caller.id, rev: caller.rev, code: caller.code.replace('undefined, ', '')}]});
    assert.equal(shifted.ok, false);
    assert.match(shifted.text, /passes 4 argument/);

    // Past the checks on the text: the editor itself has to refuse.
    const live = connect(env.AGENTWARP_LIVE_FILE).call;
    const snapshot = await live('snapshot', {sprite});
    const block = {next: null, parent: null, fields: {}, shadow: false, topLevel: true, x: 0, y: 0};
    const bad = {top: 'e2eBad', comments: {}, blocks: {e2eBad: {...block, opcode: 'control_wait_until', inputs: {CONDITION: [1, [10, '50']]}}}};
    await assert.rejects(live('apply', {targetId: snapshot.target.id, ops: [{remove: null, add: bad}]}), /cannot show these blocks.*expected Boolean/);
    assert.deepEqual(await drawn(), before);

    // And if drawing fails in spite of everything.
    await page.evaluate(() => {
      const {Xml} = window.ScratchBlocks;
      const original = Xml.domToBlock;
      Xml.domToBlock = (dom, workspace) => {
        if (!workspace.rendered) return original.call(Xml, dom, workspace);
        Xml.domToBlock = original;
        workspace.newBlock('looks_hide').initSvg();
        throw new Error('made to fail');
      };
    });
    const failed = await mcp.tool('edit_scripts', {sprite, edits: [{script: caller.id, rev: caller.rev, code: caller.code.replace('hide()', 'show()')}]});
    assert.equal(failed.ok, false);
    assert.match(failed.text, /taken back: made to fail/);
    assert.deepEqual(await drawn(), before);
    assert.equal((await read(sprite)).find((s) => s.id === caller.id).code, caller.code);
    const again = await mcp.tool('edit_scripts', {sprite, edits: [{script: caller.id, rev: caller.rev, code: caller.code.replace('hide()', 'show()')}]});
    assert.ok(again.ok, again.text);
    assert.deepEqual(await drawn(), before);
    assert.ok((await mcp.tool('undo_edit')).ok);
    assert.ok((await mcp.tool('undo_edit')).ok);
    return `${before.blocks} blocks, all drawn`;
  });

  await step('pulling a reporter out of an argument leaves a slot to type in', async () => {
    const live = connect(env.AGENTWARP_LIVE_FILE).call;
    const snapshot = await live('snapshot', {sprite});
    const block = {next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: false};
    // Without slots, as AgentWarp 0.4.0 wrote it.
    const call = {top: 'e2eCall', comments: {}, blocks: {
      e2eCall: {
        ...block, opcode: 'procedures_call', topLevel: true, x: 40, y: 900, inputs: {e2eArg: [2, 'e2eReporter']},
        mutation: {tagName: 'mutation', children: [], proccode: 'pull from %s', argumentids: '["e2eArg"]', warp: 'false'}
      },
      e2eReporter: {...block, opcode: 'operator_add', parent: 'e2eCall', inputs: {NUM1: [2, 'e2eAnswer'], NUM2: [1, [4, '2']]}},
      e2eAnswer: {...block, opcode: 'sensing_answer', parent: 'e2eReporter'}
    }};
    await live('apply', {targetId: snapshot.target.id, ops: [{remove: null, add: call}]});
    const slots = await page.evaluate(() => {
      const workspace = window.ScratchBlocks.getMainWorkspace();
      return ['e2eAnswer', 'e2eReporter'].map((id) => {
        const reporter = workspace.getBlockById(id);
        const {targetConnection} = reporter.outputConnection;
        reporter.unplug();
        const left = targetConnection.targetBlock();
        return left && left.isShadow() && left.inputList.some((input) => input.fieldRow.some((field) => field.isCurrentlyEditable && field.isCurrentlyEditable())) ? left.type : null;
      });
    });
    assert.deepEqual(slots, ['math_number', 'text']);
    await sleep(300);
    await page.evaluate(() => {
      const workspace = window.ScratchBlocks.getMainWorkspace();
      for (const id of ['e2eAnswer', 'e2eReporter', 'e2eCall']) workspace.getBlockById(id).dispose();
    });
    await sleep(300);
  });

  await step('an agent\'s SVG becomes the costume on the stage', async () => {
    const {targets} = await state();
    const {costume} = targets.find((t) => t.name === sprite);
    const current = await mcp.tool('read_costume', {sprite});
    const {rev} = JSON.parse(current.content[0].text);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120"><circle cx="60" cy="60" r="56" fill="#ff4d6a"/></svg>';
    const write = await mcp.tool('write_costume', {sprite, costume, rev, svg});
    assert.ok(write.ok, write.text);
    assert.match((await mcp.tool('read_costume', {sprite})).text, /ff4d6a/);
    await sleep(1500);
    screenshot('5-costume');
    assert.ok((await mcp.tool('undo_edit')).ok);
    assert.equal(JSON.parse((await mcp.tool('read_costume', {sprite})).content[0].text).rev, rev);
  });

  const json = (result) => {
    assert.ok(result.ok, result.text);
    return JSON.parse(result.text);
  };
  const timeline = (result) => {
    assert.ok(result.ok, result.text);
    assert.doesNotMatch(result.text, /STOPPED/);
    return result.text.split('\n').filter((l) => l.startsWith('{"ms"')).map((l) => JSON.parse(l));
  };

  await step('agents add sprites, images and sounds from files, and the user stays where they were', async () => {
    const image = path.join(temporary, 'button.png');
    execFileSync('convert', ['-size', '80x60', 'xc:#22aa55', image]);
    const sound = path.join(temporary, 'beep.wav');
    const samples = 2205;
    const wav = Buffer.alloc(44 + (samples * 2));
    wav.write('RIFF', 0);
    wav.writeUInt32LE(36 + (samples * 2), 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(22050, 24);
    wav.writeUInt32LE(44100, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(samples * 2, 40);
    for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(Math.sin(i / 8) * 8000), 44 + (i * 2));
    fs.writeFileSync(sound, wav);

    const place = await canvasPlace();
    const created = await mcp.tool('create_sprite', {name: 'Button', file: image, x: 120, y: -80});
    assert.ok(created.ok, created.text);
    const now = await state();
    assert.equal(now.editing, sprite);
    assert.ok(now.targets.some((t) => t.name === 'Button'));
    await until('the scripts of the first sprite', async () => (await canvasText()).includes('by hand'));
    assert.equal(await canvasPlace(), place, 'the workspace did not scroll');
    const added = await mcp.tool('edit_assets', {sprite: 'Button', kind: 'sound', add: [{file: sound}]});
    assert.match(added.text, /"beep" \(0\.1 s\)/);
    const costume = await mcp.tool('write_costume', {sprite: 'Button', costume: 'second', file: image});
    assert.match(costume.text, /80 x 60/);
    const broken = path.join(temporary, 'broken.wav');
    fs.writeFileSync(broken, 'RIFF0000WAVEnothing');
    const refused = await mcp.tool('edit_assets', {sprite: 'Button', kind: 'sound', add: [{file: broken}]});
    assert.equal(refused.ok, false, refused.text);
    return `${added.text} / ${costume.text}`;
  });

  await step('an image comes from another project, which is not opened, with its center', async () => {
    const project = path.resolve(root, '../../eval/fixtures/lightcube-134430880.sb3');
    const before = await state();
    const outline = await mcp.tool('read_scripts', {project, sprite: 'Dev Intro'});
    assert.ok(outline.ok, outline.text);
    const source = JSON.parse((await mcp.tool('read_costume', {project, sprite: 'Dev Intro', costume: 'nicopaint-1'})).text.split('\n}')[0] + '}');
    const copied = await mcp.tool('edit_assets', {sprite: 'Button', kind: 'costume', add: [{project, from: 'Dev Intro', copy: 'nicopaint-1', to: 'borrowed'}]});
    assert.ok(copied.ok, copied.text);
    const mine = JSON.parse((await mcp.tool('read_costume', {sprite: 'Button', costume: 'borrowed'})).text.split('\n}')[0] + '}');
    assert.deepEqual([mine.rotationCenterX, mine.rotationCenterY], [source.rotationCenterX, source.rotationCenterY]);
    assert.ok((await mcp.tool('undo_edit')).ok);
    assert.equal((await state()).title, before.title);
    return copied.text.split('\n').pop();
  });

  await step('many costumes and sounds at once: add a folder, rename with the blocks that use them, delete, undo', async () => {
    const folder = path.join(temporary, 'frames');
    fs.mkdirSync(folder);
    for (const [i, color] of ['#ff0000', '#00ff00', '#0000ff'].entries()) execFileSync('convert', ['-size', '40x40', `xc:${color}`, path.join(folder, `f${i + 9}.png`)]);
    fs.copyFileSync(path.join(temporary, 'beep.wav'), path.join(folder, 'tick.wav'));
    fs.writeFileSync(path.join(folder, 'dot.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30"><circle cx="15" cy="15" r="15" fill="#ffcc00"/></svg>');
    const assets = async () => {
      const t = (await state()).targets.find((x) => x.name === sprite);
      return {costumes: t.costumes, costume: t.costume, sounds: t.sounds};
    };
    const edit = async (args) => {
      const result = await mcp.tool('edit_assets', {sprite, ...args});
      assert.ok(result.ok, result.text);
      return result.text;
    };
    const before = await assets();
    await edit({kind: 'costume', add: [{file: folder}]});
    await edit({kind: 'sound', add: [{file: folder}]});
    const added = await assets();
    assert.deepEqual(added.costumes, [...before.costumes, 'dot', 'f9', 'f10', 'f11'], 'in counting order');
    assert.equal(added.costume, before.costume, 'the stage shows the same');
    assert.ok((await mcp.tool('edit_scripts', {sprite, edits: [{code: 'whenKeyPressed("m", () => {\n  switchCostumeTo("f10");\n  startSound("tick");\n});'}]})).ok);
    await until('the new blocks', async () => /f10[^]*tick/.test(await canvasText()));
    const place = await canvasPlace();

    const seen = async (costume) => {
      const result = await mcp.tool('play', {where: 'editor', start: true, watch: [`${sprite}.costume`], steps: [{key: 'm'}, {until: `${sprite}.costume = ${costume}`}]});
      assert.equal(timeline(result).at(-1)[`${sprite}.costume`], costume);
      assert.ok((await mcp.tool('control', {action: 'stop'})).ok);
    };
    await seen('f10');
    const renamed = await edit({kind: 'costume', rename: [{name: 'f*', to: 'frame {nn}'}]});
    await edit({kind: 'sound', rename: [{name: 'tick', to: 'tock'}]});
    await until('the new names in the workspace', async () => /frame 02[^]*tock/.test(await canvasText()));
    assert.doesNotMatch(await canvasText(), /f10|tick/);
    assert.equal(await canvasPlace(), place, 'the workspace did not scroll');
    // The menus grew with their names, and so did the blocks around them.
    const fits = await page.evaluate(() => [...document.querySelectorAll('.blocklyWorkspace .blocklyBlockCanvas .blocklyDropdownText')]
      .filter((t) => /frame.02|tock/.test(t.textContent))
      .map((t) => [t.getBoundingClientRect().width, t.closest('.blocklyDraggable').querySelector('.blocklyPath').getBoundingClientRect().width]));
    assert.equal(fits.length, 2, JSON.stringify(fits));
    for (const [text, block] of fits) assert.ok(text > 0 && text < block, JSON.stringify(fits));
    await seen('frame 02');
    await sleep(1500);
    screenshot('5-renamed');

    const refused = await mcp.tool('edit_assets', {sprite, kind: 'costume', delete: ['frame *']});
    assert.equal(refused.ok, false, refused.text);
    assert.match(refused.text, /"frame 02"/);
    await edit({kind: 'costume', delete: ['frame 01', 'frame 03', 'dot']});
    assert.deepEqual((await assets()).costumes, [...before.costumes, 'frame 02']);
    assert.equal((await assets()).costume, 'frame 02');
    await seen('frame 02');
    await edit({kind: 'sound', delete: ['tock'], used: 'delete'});

    // Sounds, costumes, names: back the way they came.
    for (let i = 0; i < 2; i++) assert.ok((await mcp.tool('undo_edit')).ok);
    assert.deepEqual((await assets()).costumes, [...before.costumes, 'dot', 'frame 01', 'frame 02', 'frame 03']);
    for (let i = 0; i < 2; i++) assert.ok((await mcp.tool('undo_edit')).ok);
    assert.deepEqual({...(await assets()), costume: ''}, {...added, costume: ''});
    await until('the old names', async () => /f10[^]*tick/.test(await canvasText()));
    await seen('f10');
    for (let i = 0; i < 3; i++) assert.ok((await mcp.tool('undo_edit')).ok);
    assert.deepEqual({...(await assets()), costume: ''}, {...before, costume: ''});
    return renamed.split('\n')[0];
  });

  await step('agents play the project: keys, clicks, a drag, conditions, screenshots', async () => {
    for (const name of ['clicks', 'jumps']) assert.ok((await mcp.tool('create_variable', {name})).ok);
    const scripts = await mcp.tool('edit_scripts', {sprite: 'Button', edits: [
      {code: 'whenFlagClicked(() => {\n  setVariableTo(vars.clicks, 0);\n  setVariableTo(vars.jumps, 0);\n  goToXY(120, -80);\n  forever(() => {\n    ifThen(keyPressed("right arrow"), () => {\n      changeX(2);\n    });\n  });\n});'},
      {code: 'whenThisSpriteClicked(() => {\n  changeVariableBy(vars.clicks, 1);\n  startSound("beep");\n});'},
      {code: 'whenKeyPressed("space", () => {\n  changeVariableBy(vars.jumps, 1);\n});'}
    ]});
    assert.ok(scripts.ok, scripts.text);
    const result = await mcp.tool('play', {where: 'editor', 
      start: true,
      watch: ['clicks', 'jumps', 'Button.x'],
      every: 50,
      steps: [{click: {sprite: 'Button'}}, {until: 'clicks >= 1'}, {key: 'space'}, {until: 'jumps = 1'}, {key: 'right', hold: 300}, {click: {x: -200, y: 150}}, {screenshot: true}]
    });
    const seen = timeline(result);
    const last = seen.at(-1);
    assert.equal(last.clicks, 1, 'the click beside the sprite does not count');
    assert.equal(last.jumps, 1);
    assert.ok(last['Button.x'] > 125, JSON.stringify(last));
    const picture = result.content.find((c) => c.type === 'image');
    fs.writeFileSync(path.join(output, 'play.png'), Buffer.from(picture.data, 'base64'));
    const {engine} = await state();
    assert.equal(engine, 'webassembly');
    // Not only the setting: the scripts that ran are WebAssembly, and this renderer draws them.
    const parts = await page.evaluate(() => {
      const {runtime, renderer, ttw} = window.vm;
      return {scripts: !!runtime.wasmStore, batches: !!renderer.spriteBatcher, touching: !!renderer._touchingQueries, ttw: !!ttw, sameCanvas: renderer.canvas.isConnected};
    });
    assert.deepEqual(parts, {scripts: true, batches: true, touching: true, ttw: false, sameCanvas: true});
    return `${seen.length} samples, x ${seen[0]['Button.x']} -> ${last['Button.x']}, ${engine}`;
  });

  await step('tests run in the background while the user plays, with the latest edits', async () => {
    assert.ok((await mcp.tool('control', {action: 'start'})).ok);
    const mine = async () => json(await mcp.tool('inspect', {names: ['clicks', 'Button.x', 'timer']})).values;
    await until('the timer', async () => (await mine()).timer > 1);
    const before = await mine();
    const windows = () => app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().map((w) => w.isVisible()));
    const result = await mcp.tool('play', {
      start: true, watch: ['clicks', 'Button.x', 'timer'],
      steps: [{click: {sprite: 'Button'}}, {until: 'clicks >= 1'}, {keyDown: 'right'}, {wait: 2000}, {keyUp: 'right'}, {screenshot: true}]
    });
    const last = timeline(result).at(-1);
    assert.equal(last.clicks, 1, result.text);
    // Two seconds at 30 FPS, and two pixels a frame, however busy the computer is.
    assert.ok(Math.abs(last['Button.x'] - 120 - 120) <= 6, `${last['Button.x']}`);
    fs.writeFileSync(path.join(output, 'play-background.png'), Buffer.from(result.content.find((c) => c.type === 'image').data, 'base64'));
    const after = await mine();
    assert.equal(after.clicks, before.clicks);
    assert.equal(after['Button.x'], before['Button.x']);
    assert.ok(after.timer > before.timer, 'the user\'s stage went on');
    assert.deepEqual((await windows()).filter(Boolean).length, 1, 'nothing opened');

    const change = await mcp.tool('edit_scripts', {sprite: 'Button', edits: [{code: 'whenKeyPressed("b", () => {\n  setVariableTo(vars.jumps, 77);\n});'}]});
    assert.ok(change.ok, change.text);
    const began = Date.now();
    assert.equal(timeline(await mcp.tool('play', {start: true, watch: ['jumps'], steps: [{key: 'b'}, {until: 'jumps = 77'}]})).at(-1).jumps, 77);
    const took = Date.now() - began;
    assert.equal(timeline(await mcp.tool('play', {watch: ['jumps'], steps: [{wait: 50}]})).at(-1).jumps, 77, 'it goes on where it was');
    const alone = await mcp.tool('play', {run: {sprite: 'Button', code: 'whenFlagClicked(() => {\n  changeVariableBy(vars.jumps, 1);\n});'}, set: {jumps: 9}, watch: ['jumps'], steps: [{wait: 100}]});
    assert.equal(timeline(alone).at(-1).jumps, 10);
    assert.equal(json(await mcp.tool('inspect', {where: 'test', names: ['jumps']})).values.jumps, 10);
    assert.ok((await mcp.tool('see_stage', {where: 'test'})).ok);
    assert.ok((await mcp.tool('undo_edit')).ok);
    assert.ok((await mcp.tool('control', {action: 'stop'})).ok);

    const taken = mcp.tool('play', {where: 'editor', start: true, steps: [{wait: 5000}]});
    await sleep(700);
    await page.locator('[class*="stop-all_stop-all"]').first().click();
    assert.match((await taken).text, /STOPPED: The user clicked stop/);
    return `edit to result ${took} ms; ${result.text.match(/"frameMs":\{[^}]*\}/)[0]}`;
  });

  await step('agents work in several projects side by side, whichever window is in front', async () => {
    const file = path.join(temporary, 'Second.sb3');
    fs.copyFileSync(path.resolve(root, '../../packages/cli/template.sb3'), file);
    const title = (await state()).title;
    const opened = await mcp.tool('projects', {action: 'open', project: file});
    assert.ok(opened.ok, opened.text);
    const second = Number(/open-(\d+)/.exec(opened.text)[1]);
    assert.match((await mcp.tool('projects')).text, /Second\.sb3/);
    assert.equal((await state()).title, title, 'opening does not change which project is worked on');
    await app.evaluate(({BrowserWindow}, id) => BrowserWindow.fromId(id).focus(), second);
    await sleep(500);
    assert.equal((await state()).title, title, 'nor does the window in front');

    const add = (project, text) => mcp.tool('edit_scripts', {...(project ? {project} : {}), sprite: project ? 'Sprite1' : 'Button', edits: [{code: `whenKeyPressed("z", () => {\n  say("${text}");\n});`}]});
    const both = await Promise.all([add(file, 'in the second'), add(null, 'in the first')]);
    for (const result of both) assert.ok(result.ok, result.text);
    const code = async (args) => (await mcp.tool('read_scripts', args)).text;
    assert.match(await code({project: file, sprite: 'Sprite1'}), /in the second/);
    assert.doesNotMatch(await code({sprite: 'Button'}), /in the second/);
    assert.match(await code({sprite: 'Button'}), /in the first/);
    const plays = await Promise.all([file, undefined].map((project) => mcp.tool('play', {...(project ? {project} : {}), start: true, watch: ['timer'], steps: [{wait: 300}]})));
    for (const result of plays) timeline(result);
    const list = (await mcp.tool('projects')).text;
    assert.equal(new Set(list.match(/id [a-z0-9]{20}/g)).size, 2, list);

    await app.evaluate(({BrowserWindow}, id) => BrowserWindow.fromId(id).destroy(), second);
    assert.equal((await add(file, 'too late')).ok, false);
    assert.ok((await mcp.tool('undo_edit')).ok);
    return list.split('\n')[1];
  });

  await step('a costume with a center of its own is in the same place on the stage, in the background and in the project', async () => {
    const svg = (color) => `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="100" viewBox="0 0 300 100"><path d="M0 0h300v100h-300z" fill="none"/><rect x="200" y="20" width="60" height="60" fill="${color}"/></svg>`;
    const use = async (name, args) => {
      const result = await mcp.tool(name, args);
      assert.ok(result.ok, result.text);
      return result;
    };
    const center = async () => {
      const {rev, rotationCenterX, rotationCenterY} = JSON.parse((await use('read_costume', {sprite: 'Button', costume: 'off center'})).text.split('\n}')[0] + '}');
      return {rev, at: [rotationCenterX, rotationCenterY]};
    };
    await use('write_costume', {sprite: 'Button', costume: 'off center', svg: svg('red'), centerX: 230, centerY: 50});
    const first = await center();
    assert.deepEqual(first.at, [230, 50]);
    await use('write_costume', {sprite: 'Button', costume: 'off center', rev: first.rev, svg: svg('green')});
    const second = await center();
    assert.deepEqual(second.at, [230, 50], 'unchanged if none is given');
    await use('write_costume', {sprite: 'Button', costume: 'off center', rev: second.rev, svg: svg('blue'), centerX: 20, centerY: 50});
    assert.deepEqual((await center()).at, [20, 50]);

    await use('edit_scripts', {sprite: 'Button', edits: [{code: 'whenKeyPressed("c", () => {\n  switchCostumeTo("off center");\n  goToXY(0, 0);\n});'}]});
    const places = [];
    for (const where of ['test', 'editor']) {
      const played = await use('play', {where, start: true, steps: [{key: 'c'}, {wait: 300}, {screenshot: true}]});
      const file = path.join(output, `center-${where}.png`);
      fs.writeFileSync(file, Buffer.from(played.content.find((c) => c.type === 'image').data, 'base64'));
      // The middle of everything blue, in stage pixels.
      const box = execFileSync('convert', [file, '-resize', '480x360!', '-fuzz', '25%', '-fill', 'black', '+opaque', '#0000ff', '-trim', '-format', '%X %Y %w %h', 'info:']).toString().trim().split(' ').map(Number);
      places.push(box[0] + box[2] / 2 - 240);
    }
    assert.ok(Math.abs(places[0] - places[1]) <= 2 && Math.abs(places[0] - 210) <= 3, `background ${places[0]}, stage ${places[1]}, expected 210`);
    assert.ok((await mcp.tool('control', {action: 'stop'})).ok);
    for (let i = 0; i < 4; i++) assert.ok((await mcp.tool('undo_edit')).ok);
    return `X ${places.join(' and ')}`;
  });

  await step('costumes that share an SVG look exactly like alone, and the stage keeps them', async () => {
    const result = await page.evaluate(async () => {
      const {renderer} = window.vm;
      const shapes = Array.from({length: 40}, (_, i) => [
        `<path d="M${i % 7}.3 5L70 ${10 + i}L20 ${60 - i}Z" fill="hsl(${i * 9} 80% 50%)" stroke="#123" stroke-width="2.5"/>`,
        `<defs><linearGradient id="g"><stop offset="0" stop-color="hsl(${i * 9} 90% 50%)"/><stop offset="1" stop-color="#fff"/></linearGradient></defs><circle id="c" cx="40" cy="40" r="${10 + i / 2}" fill="url(#g)"/>`,
        `<rect x="-20" y="-20" width="140" height="${30 + i}" fill="hsl(${i * 9} 80% 40%)" opacity="0.7"/>`,
        `<defs><circle id="c" r="9"/></defs><use xlink:href="#c" x="${20 + i}" y="30" fill="hsl(${i * 9} 80% 50%)"/>`
      ][i % 4]);
      const texts = shapes.map((shape) => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="80" height="80" viewBox="0 0 80 80">${shape}</svg>`);
      const skins = texts.map((text) => renderer._allSkins[renderer.createSVGSkin(text, [40, 40])]);
      while (skins.some((skin) => skin.isLoading())) await new Promise((resolve) => setTimeout(resolve, 10));
      const shared = new Set(skins.map((skin) => skin._svgImage._image)).size;
      const context = () => document.createElement('canvas').getContext('2d', {willReadFrequently: true});
      const [one, other] = [context(), context()];
      let different = 0;
      for (const [index, skin] of skins.entries()) {
        const image = new Image();
        image.src = `data:image/svg+xml;utf8,${encodeURIComponent(texts[index])}`;
        await image.decode();
        for (const scale of [0.5, 1, 4]) {
          const size = 80 * scale;
          skin._drawImage(one, scale, 0, 0, size, size);
          other.canvas.width = other.canvas.height = size;
          other.setTransform(scale, 0, 0, scale, 0, 0);
          other.drawImage(image, 0, 0);
          const [a, b] = [one, other].map((c) => c.getImageData(0, 0, size, size).data);
          if (!a.some((value) => value !== 0) || a.some((value, i) => value !== b[i])) different++;
        }
      }
      for (const skin of skins) renderer.destroySkin(skin._id);
      return {shared, different};
    });
    assert.ok(result.shared < 8, `${result.shared} images for 40 costumes`);
    assert.equal(result.different, 0);
  });

  await step('the scripts of a sprite come back as they were, and as they would be drawn anew', async () => {
    const result = await page.evaluate(async () => {
      const {vm, ScratchBlocks, agentwarpKept: kept} = window;
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const {fewest} = kept;
      kept.fewest = 1;
      const workspace = ScratchBlocks.getMainWorkspace();
      const home = vm.editingTarget;
      const sprites = vm.runtime.targets.filter((t) => t.isOriginal);
      const main = sprites.reduce((a, b) => (Object.keys(b.blocks._blocks).length > Object.keys(a.blocks._blocks).length ? b : a));
      const other = sprites.find((t) => t !== main);
      const look = () => JSON.stringify([
        [...workspace.getCanvas().children].map((g) => g.outerHTML.replace(/ ?blocklyCulled/g, '').replace(/ class=""| style=""/g, '')).sort(),
        ScratchBlocks.Xml.domToText(ScratchBlocks.Xml.workspaceToDom(workspace)),
        workspace.connectionDBList.map((db) => db && db.connections_.map((c) => [c.sourceBlock_.id, Math.round(c.x_), Math.round(c.y_)].join()).sort()),
        workspace.getAllVariables().map((v) => v.getId()).sort()
      ]);
      const go = async (target) => {
        vm.setEditingTarget(target.id);
        await wait(300);
      };
      const redraw = async () => {
        vm.emitWorkspaceUpdate();
        await wait(300);
      };
      const out = {};
      await go(main);
      await redraw();
      const fresh = look();
      await go(other);
      out.kept = kept.kept.has(main.id);
      await go(main);
      out.same = look() === fresh;
      out.canvases = document.querySelectorAll('.blocklySvg > .blocklyWorkspace > .blocklyBlockCanvas').length;
      // The user moves a script, goes away and comes back.
      const block = workspace.getTopBlocks(true)[0];
      const {id} = block;
      block.moveBy(40, 30);
      await wait(300);
      const moved = look();
      await go(other);
      await go(main);
      out.edited = look() === moved && moved !== fresh;
      workspace.getBlockById(id).moveBy(-40, -30);
      await wait(300);
      // Someone else changes the script meanwhile.
      await go(other);
      main.blocks._blocks[id].x += 100;
      main.blocks.resetCache();
      await go(main);
      out.changed = look() !== fresh && Math.round(workspace.getBlockById(id).getRelativeToSurfaceXY().x) === Math.round(main.blocks._blocks[id].x);
      main.blocks._blocks[id].x -= 100;
      main.blocks.resetCache();
      // Made ahead, without having been on the screen.
      await go(other);
      const stage = vm.runtime.getTargetForStage();
      stage.createVariable('unused message', 'unused message', 'broadcast_msg');
      kept.clear();
      kept.lastInput = -Infinity;
      kept._plan();
      for (let i = 0; i < 50 && !kept.kept.get(main.id)?.done; i++) await wait(100);
      out.ahead = !!kept.kept.get(main.id)?.done && !!stage.variables['unused message'];
      await go(main);
      out.aheadSame = look() === fresh;
      kept.fewest = fewest;
      await go(home);
      return out;
    });
    assert.deepEqual(result, {kept: true, same: true, canvases: 1, edited: true, changed: true, ahead: true, aheadSame: true});
  });

  await step('paused, the project stands still and can still be looked at', async () => {
    timeline(await mcp.tool('play', {where: 'editor', steps: [{keyDown: 'right'}, {wait: 100}, {pause: true}]}));
    const one = json(await mcp.tool('inspect', {names: ['Button.x', 'timer']}));
    assert.equal(one.paused, true);
    assert.deepEqual(one.keysDown, []);
    await sleep(500);
    const two = json(await mcp.tool('inspect', {names: ['Button.x', 'timer']}));
    assert.deepEqual(two.values, one.values);
    assert.ok((await mcp.tool('see_stage')).ok);
    assert.ok((await mcp.tool('control', {action: 'resume'})).ok);
    await until('the timer', async () => json(await mcp.tool('inspect', {names: ['timer']})).values.timer > one.values.timer);
  });

  await step('play works while the window is out of sight', async () => {
    await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/tester/')).hide());
    await sleep(500);
    const seen = timeline(await mcp.tool('play', {where: 'editor', start: true, watch: ['jumps'], steps: [{key: 'space'}, {until: 'jumps = 1'}, {screenshot: true}]}));
    await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/tester/')).show());
    assert.equal(seen.at(-1).jumps, 1);
    assert.ok((await mcp.tool('control', {action: 'stop'})).ok);
  });

  await step('scripts move and comments appear in the open editor, and undo takes it back', async () => {
    const [script] = (await read(sprite)).filter((s) => s.code.includes('by hand'));
    const drawn = () => page.evaluate(() => {
      const workspace = window.ScratchBlocks.getMainWorkspace();
      const at = (c) => { const {x, y} = c.getRelativeToSurfaceXY ? c.getRelativeToSurfaceXY() : c.getXY(); return [Math.round(x), Math.round(y)]; };
      return {
        scripts: Object.fromEntries(workspace.getTopBlocks(false).map((b) => [b.id, at(b)])),
        comments: workspace.getTopComments(false).map((c) => [c.getText(), ...at(c)]).sort()
      };
    });
    const before = await drawn();
    const place = await canvasPlace();
    const made = await mcp.tool('edit_comments', {sprite, edits: [{text: 'free note', x: 420, y: 30}, {text: 'on the block', script: script.id}]});
    assert.ok(made.ok, made.text);
    await until('both comments', async () => (await drawn()).comments.length === before.comments.length + 2);
    assert.ok((await drawn()).comments.some((c) => c.join() === 'free note,420,30'), JSON.stringify(await drawn()));
    const attached = (await drawn()).comments.find((c) => c[0] === 'on the block');
    const moved = await mcp.tool('arrange_scripts', {sprite, moves: [{script: script.id, x: 60, y: 260}]});
    assert.ok(moved.ok, moved.text);
    const after = await drawn();
    const [id, from] = Object.entries(before.scripts).find(([key, at]) => at.join() !== after.scripts[key].join());
    assert.deepEqual(after.scripts[id], [60, 260]);
    const follows = after.comments.find((c) => c[0] === 'on the block');
    assert.deepEqual([follows[1] - attached[1], follows[2] - attached[2]], [60 - from[0], 260 - from[1]], 'its comment came along');
    assert.equal(await canvasPlace(), place, 'the workspace did not scroll');
    await sleep(1500);
    screenshot('7-comments');

    // Nobody writes in a comment the user is typing in.
    const box = page.locator('textarea.scratchCommentTextarea').first();
    const text = await box.inputValue();
    await box.focus();
    const listing = (await mcp.tool('read_scripts', {sprite})).text;
    const [, comment, rev] = /comment (\S+) rev (\S+) .*\nfree note/.exec(listing);
    const typed = page.locator('textarea.scratchCommentTextarea').filter({hasText: /./});
    for (let i = 0; i < await typed.count(); i++) if (await typed.nth(i).inputValue() === 'free note') await typed.nth(i).focus();
    const focused = await page.evaluate(() => document.activeElement.value);
    if (focused === 'free note') assert.match((await mcp.tool('edit_comments', {sprite, edits: [{comment, rev, text: 'no'}]})).text, /typing in this comment/);
    await page.evaluate(() => document.activeElement.blur());
    const edit = await mcp.tool('edit_comments', {sprite, edits: [{comment, rev, text: 'changed', minimized: true}]});
    assert.ok(edit.ok, edit.text);
    for (let i = 0; i < 3; i++) assert.ok((await mcp.tool('undo_edit')).ok);
    assert.deepEqual(await drawn(), before);
    return `${focused === 'free note' ? 'typing checked' : `typing not checked: ${text}`}`;
  });

  await step('agents show, style and move monitors', async () => {
    assert.ok((await mcp.tool('create_variable', {name: 'things', list: true})).ok);
    const onStage = () => page.evaluate(() => {
      const overlay = document.querySelector('.monitor-overlay');
      const frame = overlay.getBoundingClientRect();
      const scale = frame.width / overlay.offsetWidth;
      return [...overlay.querySelectorAll('[data-id]')].map((e) => {
        const r = e.getBoundingClientRect();
        return {opcode: e.dataset.opcode, x: Math.round((r.x - frame.x) / scale), y: Math.round((r.y - frame.y) / scale), width: Math.round(r.width / scale), height: Math.round(r.height / scale), slider: !!e.querySelector('input[type="range"]'), text: e.textContent};
      });
    });
    const change = async (...changes) => {
      const result = await mcp.tool('monitors', {changes});
      assert.ok(result.ok, result.text);
      await sleep(300);
      seen.push(await onStage());
      return seen.at(-1);
    };
    const before = await onStage();
    const seen = [before];
    const first = await change({name: 'clicks', mode: 'slider', sliderMax: 20, x: 12, y: 14}, {name: 'things', x: 300, y: 40, width: 130, height: 160}, {name: 'Button.x', mode: 'large'});
    const [slider, list] = ['data_variable', 'data_listcontents'].map((opcode) => first.find((m) => m.opcode === opcode));
    assert.deepEqual([slider.x, slider.y, slider.slider], [12, 14, true], JSON.stringify(first));
    assert.deepEqual([list.x, list.y], [300, 40]);
    assert.ok(Math.abs(list.width - 130) <= 4 && Math.abs(list.height - 160) <= 4, JSON.stringify(list));
    assert.ok(first.some((m) => m.opcode === 'motion_xposition'));
    await sleep(1000);
    screenshot('8-monitors');
    const second = await change({name: 'clicks', x: 200, y: 300}, {name: 'things', width: 100, height: 100});
    assert.deepEqual(second.filter((m) => m.opcode === 'data_variable').map((m) => [m.x, m.y]), [[200, 300]]);
    const smaller = second.find((m) => m.opcode === 'data_listcontents');
    assert.ok(Math.abs(smaller.width - 100) <= 4 && smaller.x === 300 && smaller.y === 40, JSON.stringify(smaller));
    assert.equal((await change({name: 'Button.x', visible: false})).some((m) => m.opcode === 'motion_xposition'), false);
    // Hidden and shown again somewhere else.
    await change({name: 'clicks', visible: false});
    assert.deepEqual((await change({name: 'clicks', visible: true, x: 50, y: 60})).filter((m) => m.opcode === 'data_variable').map((m) => [m.x, m.y]), [[50, 60]]);
    const sorted = (list) => list.map((m) => JSON.stringify(m)).sort();
    while (seen.length > 1) {
      seen.pop();
      const undone = await mcp.tool('undo_edit');
      assert.ok(undone.ok, undone.text);
      await sleep(300);
      assert.deepEqual(sorted(await onStage()), sorted(seen.at(-1)), `${seen.length - 1} changes left`);
    }
  });

  await step('agents change the settings TurboWarp has, and take them back', async () => {
    const settings = async (args = {}) => {
      const result = await mcp.tool('settings', args);
      assert.ok(result.ok, result.text);
      return JSON.parse(result.text.slice(result.text.indexOf('{'))).settings;
    };
    const before = await settings();
    const changes = {framerate: 60, turbo: true, interpolation: true, highQualityPen: true, cloneLimit: 'infinite', removeFencing: true, removeLimits: true, warpTimer: true, stageWidth: 640, username: 'e2e_user'};
    const now = await settings({changes});
    assert.deepEqual(now, {...before, ...changes});
    await sleep(1500);
    screenshot('9-settings');
    assert.ok((await mcp.tool('undo_edit')).ok);
    assert.deepEqual(await settings(), before);
  });

  await step('the debugger: logs, a breakpoint, threads and single steps', async () => {
    const settings = (changes) => mcp.tool('settings', {changes});
    const on = await mcp.tool('debugger', {action: 'on'});
    assert.ok(on.ok, on.text);
    assert.doesNotMatch(on.text, /addon is off/);
    assert.ok((await settings({disableCompiler: true})).ok);
    const added = await mcp.tool('edit_scripts', {sprite, edits: [{code: 'whenKeyPressed("d", () => {\n  call("debugger: log %s", "one");\n  call("debugger: breakpoint");\n  call("debugger: warn %s", "two");\n  call("debugger: error %s", "three");\n});'}]});
    assert.ok(added.ok, added.text);
    await until('the debugger blocks', async () => (await canvasText()).includes('breakpoint'));
    await sleep(1000);
    screenshot('10-debugger-blocks');
    timeline(await mcp.tool('play', {where: 'editor', start: true, steps: [{key: 'd'}, {wait: 300}]}));
    assert.equal((await state()).paused, true, 'the breakpoint paused it');
    await sleep(1000);
    screenshot('10-debugger-window');
    const threads = await mcp.tool('debugger', {action: 'threads'});
    assert.match(threads.text, /"status":"paused"/);
    const logs = (await mcp.tool('debugger', {action: 'logs'})).text;
    assert.match(logs, /"text":"one"/);
    assert.doesNotMatch(logs, /"text":"two"/);
    const steps = [];
    for (let i = 0; i < 40 && !/"text":"two"/.test(steps.at(-1) ?? ''); i++) {
      const stepped = await mcp.tool('debugger', {action: 'step'});
      assert.ok(stepped.ok, stepped.text);
      steps.push(stepped.text);
    }
    assert.match(steps.at(-1), /"text":"two"/);
    assert.doesNotMatch(steps.at(-1), /"text":"three"/, 'one block at a time');
    assert.ok((await mcp.tool('control', {action: 'resume'})).ok);
    await until('the rest', async () => (await mcp.tool('debugger', {action: 'logs'})).text.includes('"text":"three"'));
    // The user's own debugger has them as well.
    assert.match(await page.evaluate(() => document.querySelector('.sa-debugger-tab-content')?.textContent ?? ''), /three/);
    assert.ok((await mcp.tool('control', {action: 'stop'})).ok);
    await page.evaluate(() => document.querySelector('.sa-debugger-interface [class*="close-button_close-button"]').click());
    assert.ok((await mcp.tool('undo_edit')).ok);
    assert.ok((await mcp.tool('undo_edit')).ok);
    return `${steps.length} steps to the next log`;
  });

  await step('T3 fills the window and goes back, with its page, its draft and the editor as they were', async () => {
    const sizes = async () => [await box('.injectionDiv'), await box('[class*="stage-wrapper_stage-canvas-wrapper"]')];
    const before = await sizes();
    const normal = await box('[data-agentwarp-host]');
    await page.click('[data-agentwarp-expand]');
    const viewBounds = () => app.evaluate(({BrowserWindow}) => {
      const window = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/tester/'));
      return window.contentView.children.find((v) => v.webContents && v.webContents !== window.webContents)?.getBounds();
    });
    await until('the large view', async () => (await viewBounds()).width > 1200);
    const [large, window] = [await box('[data-agentwarp-host]'), await page.evaluate(() => [innerWidth, innerHeight])];
    assert.ok(large.width * large.height > window[0] * window[1] * 0.85, JSON.stringify({large, window}));
    assert.equal(await t3Visible(), true);
    assert.deepEqual(await sizes(), before);
    await sleep(2000);
    screenshot('11-t3-large');
    // The menu bar still works: T3 makes room for its menus.
    await page.locator('[class*="menu-bar_menu-bar-item"]', {hasText: 'File'}).first().click();
    await until('T3 to make room for the menu', async () => !(await t3Visible()));
    await sleep(1000);
    screenshot('11-t3-large-menu');
    await page.keyboard.press('Escape');
    await page.mouse.click(700, 10);
    await until('T3 to come back', t3Visible);
    await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/tester/')).setContentSize(1300, 800));
    await until('the smaller view', async () => Math.abs((await viewBounds()).width - (large.width - (window[0] - 1300))) <= 1);
    await app.evaluate(({BrowserWindow}, [width, height]) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/tester/')).setContentSize(width, height), window);
    await until('the old size', async () => Math.abs((await viewBounds()).width - large.width) <= 1);
    await page.click('[data-agentwarp-expand]');
    await until('the normal view', async () => Math.abs((await viewBounds()).width - normal.width) <= 1);
    assert.deepEqual(await box('[data-agentwarp-host]'), normal);
    assert.deepEqual(await sizes(), before);
    assert.equal(await inT3('window.agentwarpStillHere'), 1, 'the page was not reloaded');
    assert.match(await inT3('document.body.innerText + [...document.querySelectorAll("textarea")].map((e) => e.value)'), /ジャンプを高くして/);
    // The sprites tab leaves the large view.
    await page.click('[data-agentwarp-expand]');
    await until('the large view', async () => (await viewBounds()).width > 1200);
    await tab('sprites');
    await page.waitForSelector('[class*="sprite-selector_sprite-selector"]', {state: 'visible'});
    assert.deepEqual(await sizes(), before);
    await tab('t3');
    await until('the T3 view', t3Visible);
    return `${Math.round(normal.width)}x${Math.round(normal.height)} -> ${Math.round(large.width)}x${Math.round(large.height)}`;
  });

  await step('the T3 Code tab next to Sounds puts T3 in place of the code area, next to the stage and the sprites', async () => {
    const viewBounds = () => app.evaluate(({BrowserWindow}) => {
      const window = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/tester/'));
      return window.contentView.children.find((v) => v.webContents && v.webContents !== window.webContents)?.getBounds();
    });
    const near = (a, b) => ['x', 'y', 'width', 'height'].every((key) => Math.abs(a[key] - b[key]) <= 1);
    const sizes = async () => [await box('.injectionDiv'), await box('[class*="stage-wrapper_stage-canvas-wrapper"]')];
    const [before, normal, place] = [await sizes(), await box('[data-agentwarp-host]'), await canvasPlace()];
    const code = before[0];
    const looks = () => page.evaluate(() => [...document.querySelectorAll('ul[class*="gui_tab-list"] > li')].map((e) => {
      const {color, backgroundColor, fontSize, borderRadius} = getComputedStyle(e);
      return {text: e.textContent, height: Math.round(e.getBoundingClientRect().height), color, backgroundColor, fontSize, borderRadius};
    }));
    const [codeTab, , sounds, t3Tab] = await looks();
    assert.equal(t3Tab.text, 'T3 Code');
    assert.deepEqual({...t3Tab, text: ''}, {...sounds, text: ''}, 'it looks like the other tabs');

    await page.click('[data-agentwarp-main-tab]');
    await until('T3 over the code area', async () => near(await viewBounds(), await box('[data-agentwarp-host]')) && (await viewBounds()).x < 20);
    const area = await viewBounds();
    assert.ok(Math.abs(area.y - code.y) <= 2 && Math.abs(area.width - code.width) <= 4 && Math.abs(area.height - code.height) <= 4, JSON.stringify({area, code}));
    assert.equal(await t3Visible(), true);
    assert.deepEqual(await sizes(), before, 'stage and code area keep their size');
    await page.waitForSelector('[class*="sprite-selector_sprite-selector"]', {state: 'visible'});
    await page.mouse.move(700, 10);
    await sleep(2000);
    const now = await looks();
    assert.deepEqual({...now[3], text: ''}, {...codeTab, text: ''}, 'chosen, it looks like the chosen code tab');
    assert.deepEqual({...now[0], text: ''}, {...sounds, text: ''}, 'the code tab is not chosen any more');
    screenshot('14-t3-code-tab');
    assert.equal(await inT3('window.agentwarpStillHere'), 1, 'the page was not reloaded');
    assert.match(await inT3('document.body.innerText + [...document.querySelectorAll("textarea")].map((e) => e.value)'), /ジャンプを高くして/);

    // Agents go on editing behind it, and the keyboard does not.
    const blocks = () => page.evaluate(() => window.ScratchBlocks.getMainWorkspace().getAllBlocks().length);
    const count = await blocks();
    await page.evaluate(() => window.ScratchBlocks.getMainWorkspace().getTopBlocks(true)[0].select());
    await page.keyboard.press('Delete');
    assert.equal(await blocks(), count);
    const made = await mcp.tool('edit_scripts', {sprite, edits: [{code: 'whenKeyPressed("j", () => {\n  say("behind T3");\n});'}]});
    assert.ok(made.ok, made.text);
    await until('the edit behind T3', async () => (await canvasText()).includes('behind T3'));
    assert.ok((await mcp.tool('undo_edit')).ok);

    assert.equal(await canvasPlace(), place, 'the workspace did not scroll behind T3');
    const tabs = page.locator('ul[class*="gui_tab-list"] > li');
    await tabs.nth(0).click();
    await until('the code, though its tab was chosen all along', async () => near(await viewBounds(), normal));
    assert.equal(await canvasPlace(), place, 'the workspace did not scroll');
    await page.click('[data-agentwarp-main-tab]');
    await until('T3 over the code area', async () => near(await viewBounds(), area));

    // It moves with the window. (Resizing the window may scroll the workspace, with or without T3.)
    const window = await page.evaluate(() => [innerWidth, innerHeight]);
    await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/tester/')).setContentSize(1300, 800));
    await until('the smaller view', async () => Math.abs((await viewBounds()).width - (area.width - (window[0] - 1300))) <= 1);
    await app.evaluate(({BrowserWindow}, [width, height]) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/tester/')).setContentSize(width, height), window);
    await until('the old size', async () => near(await viewBounds(), area));

    // The costumes tab, the code tab and the tab under the stage each take it away again.
    const resized = await canvasPlace();
    await tabs.nth(1).click();
    await until('T3 back under the stage', async () => near(await viewBounds(), normal));
    await page.click('[data-agentwarp-main-tab]');
    await until('T3 over the costumes', async () => near(await viewBounds(), area));
    await tabs.nth(0).click();
    await until('T3 back under the stage', async () => near(await viewBounds(), normal));
    await page.click('[data-agentwarp-main-tab]');
    await until('T3 over the code area', async () => near(await viewBounds(), area));
    const switched = await canvasPlace();
    await tab('t3');
    await until('T3 under the stage', async () => near(await viewBounds(), normal));
    assert.equal(await page.locator('[data-agentwarp-area]').count(), 0);
    assert.deepEqual(await sizes(), before);
    assert.equal(await canvasPlace(), switched, 'the workspace did not scroll');
    return `${area.width}x${area.height} at ${area.x},${area.y}; workspace ${place}, window resized ${resized}, costumes and back ${switched}`;
  });

  await step('T3 takes the place of the block palette, and its border can be dragged', async () => {
    const viewBounds = () => app.evaluate(({BrowserWindow}) => {
      const window = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/tester/'));
      return window.contentView.children.find((v) => v.webContents && v.webContents !== window.webContents)?.getBounds();
    });
    const near = (a, b, by = 1) => ['x', 'y', 'width', 'height'].every((key) => Math.abs(a[key] - b[key]) <= by);
    const atHost = async () => await t3Visible() && near(await viewBounds(), await box('[data-agentwarp-host]'));
    const STAGE = '[class*="stage-wrapper_stage-canvas-wrapper"]';
    const LEFT = '[data-agentwarp-left]';
    const before = {place: await canvasPlace(), stage: await box(STAGE), code: await box('.injectionDiv'), wrapper: await box('[class*="gui_blocks-wrapper"]')};
    /** Where the code starts on the screen: its scrollbar begins there. */
    const codeStart = () => page.evaluate(() => {
      const workspace = window.ScratchBlocks.getMainWorkspace();
      return document.querySelector('.injectionDiv').getBoundingClientRect().left + workspace.getMetrics().absoluteLeft;
    });
    const button = await box('[data-agentwarp-to-t3]');
    const extensions = await box('[class*="gui_extension-button-container"]');
    assert.ok(Math.abs(button.y + button.height - extensions.y) <= 1 && button.width >= 60, JSON.stringify({button, extensions}));
    await sleep(1000);
    screenshot('15-palette');

    await page.click('[data-agentwarp-to-t3]');
    await until('T3 in place of the palette', async () => (await viewBounds()).x < 5 && await atHost());
    await page.waitForSelector('[class*="sprite-selector_sprite-selector"]', {state: 'visible'});
    const panel = await box(LEFT);
    assert.equal(panel.width, 380);
    assert.ok(Math.abs(await codeStart() - (panel.x + panel.width)) <= 2, 'the code starts where T3 ends');
    assert.deepEqual(await box(STAGE), before.stage);
    assert.equal(await inT3('window.agentwarpStillHere'), 1, 'the page was not reloaded');
    assert.match(await inT3('document.body.innerText + [...document.querySelectorAll("textarea")].map((e) => e.value)'), /ジャンプを高くして/);
    // Nothing folds it away, wherever the pointer is.
    await page.mouse.move(900, 400);
    await sleep(1500);
    assert.ok(await atHost());
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.blocklyFlyout')).visibility), 'hidden');
    screenshot('15-t3-left');

    // The real pointer, which passes over the native view when T3 gets narrower.
    const pointer = (...args) => execFileSync('xdotool', args.map(String));
    const origin = await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/tester/')).getContentBounds());
    const widths = [];
    const drag = async (to) => {
      const divider = await box('[data-agentwarp-divider]');
      const [x, y] = [Math.round(origin.x + divider.x + 4), Math.round(origin.y + divider.y + 200)];
      const target = Math.round(origin.x + panel.x + to - 4);
      pointer('mousemove', x, y, 'mousedown', 1);
      for (let i = 1; i <= 10; i++) {
        pointer('mousemove', Math.round(x + ((target - x) * i / 10)), y + i);
        await sleep(40);
      }
      pointer('mouseup', 1);
      await until('T3 to follow the border', atHost);
      widths.push((await box(LEFT)).width);
      assert.ok(Math.abs(await codeStart() - (panel.x + widths.at(-1))) <= 2, 'the code follows');
    };
    await drag(560);
    assert.ok(Math.abs(widths[0] - 560) <= 3, String(widths));
    await sleep(1000);
    screenshot('15-t3-left-wide');
    await drag(300);
    assert.ok(Math.abs(widths[1] - 300) <= 3, String(widths));
    await sleep(1000);
    screenshot('15-t3-left-narrow');
    await drag(20);
    assert.equal(widths[2], 240, 'it stays readable');
    await drag(1400);
    assert.ok(widths[3] <= before.wrapper.width - 160 + 1, `some code is left: ${widths[3]} of ${before.wrapper.width}`);
    await page.locator('[data-agentwarp-divider]').dblclick();
    await until('the usual width', async () => (await box(LEFT)).width === 380);

    // It keeps its width when the window is resized.
    const window = await page.evaluate(() => [innerWidth, innerHeight]);
    await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/tester/')).setContentSize(1300, 800));
    await until('the lower view', async () => (await page.evaluate(() => innerHeight)) === 800 && await atHost());
    assert.equal((await box(LEFT)).width, 380);
    await app.evaluate(({BrowserWindow}, [width, height]) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('/tester/')).setContentSize(width, height), window);
    await until('the old size', async () => (await page.evaluate(() => innerHeight)) === window[1] && await atHost());

    // A block can be moved next to T3, and is deleted where the palette would delete it.
    const blocks = () => page.evaluate(() => window.ScratchBlocks.getMainWorkspace().getAllBlocks().length);
    const made = await mcp.tool('edit_scripts', {sprite, edits: [{code: 'whenKeyPressed("j", () => {\n  say("next to T3");\n});'}]});
    assert.ok(made.ok, made.text);
    const id = await until('the new script', () => page.evaluate(() => {
      const workspace = window.ScratchBlocks.getMainWorkspace();
      const block = workspace.getTopBlocks().find((b) => b.getSvgRoot().textContent.replace(/\u00a0/g, ' ').includes('next to T3'));
      if (block) workspace.centerOnBlock(block.id);
      return block && block.id;
    }));
    const grip = async () => {
      const rect = await page.evaluate((i) => {
        const {left, top} = window.ScratchBlocks.getMainWorkspace().getBlockById(i).getSvgRoot().getBoundingClientRect();
        return {left, top};
      }, id);
      return [rect.left + 10, rect.top + 30];
    };
    const count = await blocks();
    let [x, y] = await grip();
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 60, y + 40, {steps: 5});
    assert.equal(await t3Visible(), true);
    await page.mouse.up();
    assert.equal(await blocks(), count);
    [x, y] = await grip();
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(200, y, {steps: 10});
    await until('T3 to step aside', async () => !(await t3Visible()));
    await sleep(1000);
    screenshot('15-t3-left-delete');
    // The dragged block is in front of the panel: ask the page what is on top, with the block made clickable.
    assert.equal(await page.evaluate(() => {
      const surface = document.querySelector('.blocklyBlockDragSurface');
      const {left, top} = surface.querySelector('.blocklyDraggable').getBoundingClientRect();
      const style = document.createElement('style');
      style.textContent = '.blocklyBlockDragSurface, .blocklyBlockDragSurface * { pointer-events: all !important; }';
      document.head.append(style);
      const front = surface.contains(document.elementFromPoint(left + 10, top + 30));
      style.remove();
      return front;
    }), true, 'the dragged block is in front');
    await page.mouse.move(x, y, {steps: 10});
    await until('T3 to come back', t3Visible);
    await page.mouse.move(200, y, {steps: 10});
    await page.mouse.up();
    await until('the script to be deleted', async () => (await blocks()) < count);
    await until('T3 to come back', atHost);

    // The costumes have their own list there. T3 is back with the code.
    const tabs = page.locator('ul[class*="gui_tab-list"] > li');
    await tabs.nth(1).click();
    await until('the costumes without T3', async () => !(await t3Visible()));
    await tabs.nth(0).click();
    await until('T3 next to the code', atHost);
    assert.ok(Math.abs(await codeStart() - (panel.x + 380)) <= 2);
    // The T3 Code tab and large T3 lie over it and go back to it.
    await page.click('[data-agentwarp-main-tab]');
    await until('T3 over the code', async () => (await viewBounds()).width > 600);
    await tabs.nth(0).click();
    await until('T3 next to the code', async () => (await viewBounds()).width < 400 && await atHost());
    await page.click('[data-agentwarp-expand]');
    await until('large T3', async () => (await viewBounds()).width > 1200);
    await page.click('[data-agentwarp-expand]');
    await until('T3 next to the code', async () => (await viewBounds()).width < 400 && await atHost());

    // And back: with nothing moved in between, the code is where it was.
    await page.click('[data-agentwarp-to-blocks]');
    await until('T3 to hide', async () => !(await t3Visible()));
    assert.deepEqual(await box('.injectionDiv'), before.code);
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.blocklyFlyout')).visibility), 'visible');
    const start = await canvasPlace();
    await page.click('[data-agentwarp-to-t3]');
    await until('T3 in place of the palette', atHost);
    await page.click('[data-agentwarp-to-blocks]');
    await until('T3 to hide', async () => !(await t3Visible()));
    assert.equal(await canvasPlace(), start, 'the code did not scroll');
    // The tab below the stage takes T3 there.
    await page.click('[data-agentwarp-to-t3]');
    await until('T3 in place of the palette', atHost);
    await tab('t3');
    await until('T3 under the stage', async () => (await viewBounds()).x > 600 && await atHost());
    assert.equal(await page.locator(LEFT).count(), 0);
    assert.deepEqual([await box(STAGE), await box('.injectionDiv')], [before.stage, before.code]);
    return `widths ${widths.join(', ')}`;
  });

  // The palette that folds away by itself folds as before, and does not take T3 with it.
  await step('the auto-hiding palette folds, T3 in its place does not', async () => {
    const flyout = () => page.evaluate(() => document.querySelector('.blocklyFlyout').getBoundingClientRect().right);
    const open = await flyout();
    const setAddon = (enabled) => page.evaluate((value) => window.agentwarpSetAddon('hide-flyout', value), enabled);
    await setAddon(true);
    await page.mouse.move(900, 300);
    await until('the palette to fold', async () => (await flyout()) < open - 200);
    await page.click('[data-agentwarp-to-t3]');
    await until('T3 in place of the palette', async () => (await t3Visible()) && (await box('[data-agentwarp-left]')).width === 380);
    for (const x of [100, 900, 100, 900]) {
      await page.mouse.move(x, 300, {steps: 4});
      await sleep(500);
      assert.equal(await t3Visible(), true);
      assert.equal((await box('[data-agentwarp-host]')).width, 372);
    }
    await sleep(1000);
    screenshot('16-t3-left-folding');
    await page.click('[data-agentwarp-to-blocks]');
    await page.mouse.move(900, 300);
    await until('the palette to be folded', async () => (await flyout()) < open - 200);
    await page.mouse.move(30, 300, {steps: 4});
    await until('the palette to unfold', async () => (await flyout()) > open - 5);
    await sleep(1000);
    screenshot('16-palette-folding');
    await setAddon(false);
    await tab('t3');
    await until('the T3 view', t3Visible);
  });

  await step('extensions: from the gallery at once, an agent\'s own only with the user\'s permission; and new versions of it', async () => {
    const vague = await mcp.tool('add_extension', {extension: 'Numerical Encoding'});
    assert.match(vague.text, /Did you mean .*Numerical Encoding V2/);
    const gallery = await mcp.tool('add_extension', {extension: 'Numerical Encoding V2'});
    assert.ok(gallery.ok, gallery.text);
    const file = path.join(temporary, 'calc.js');
    const write = (text, factor) => fs.writeFileSync(file, `Scratch.extensions.register(new class {
      getInfo () { return {id: 'e2ecalc', name: 'E2E Calc', blocks: [{opcode: 'times', blockType: Scratch.BlockType.REPORTER, text: '${text} [N]', arguments: {N: {type: Scratch.ArgumentType.NUMBER, defaultValue: 5}}}]}; }
      times ({N}) { return N * ${factor}; }
    }());`);
    const load = async (allow) => {
      const asked = mcp.tool('add_extension', {file});
      const buttons = '[class*="security-manager-modal_buttons"]';
      await page.waitForSelector(buttons, {timeout: 15000});
      await until('T3 to make room for the question', async () => !(await t3Visible()));
      if (allow) screenshot('12-extension-question');
      await page.click(`[class*="security-manager-modal_${allow ? 'allow' : 'deny'}-button"]`);
      return asked;
    };
    write('scale', 2);
    const refused = await load(false);
    assert.equal(refused.ok, false);
    assert.match(refused.text, /did not allow/);
    const added = await load(true);
    assert.ok(added.ok, added.text);
    assert.match(added.text, /Added E2E Calc[\s\S]*block\("e2ecalc_times"/);
    const script = await mcp.tool('edit_scripts', {sprite, edits: [{code: 'whenFlagClicked(() => {\n  setVariableTo(vars.clicks, block("e2ecalc_times", { inputs: { "N": 21 } }));\n});'}]});
    assert.ok(script.ok, script.text);
    await until('the extension block', async () => (await canvasText()).includes('scale'));
    timeline(await mcp.tool('play', {where: 'editor', start: true, watch: ['clicks'], steps: [{until: 'clicks = 42', timeout: 8000}]}));
    write('multiply', 3);
    const updated = await load(true);
    assert.ok(updated.ok, updated.text);
    assert.match(updated.text, /Updated E2E Calc/);
    await until('the new text of the block', async () => (await canvasText()).includes('multiply'));
    timeline(await mcp.tool('play', {where: 'editor', start: true, watch: ['clicks'], steps: [{until: 'clicks = 63', timeout: 8000}]}));
    const categories = await page.evaluate(() => [...document.querySelectorAll('.scratchCategoryMenuItemLabel')].map((e) => e.textContent).filter((t) => t === 'E2E Calc').length);
    assert.equal(categories, 1);
    await sleep(1000);
    screenshot('13-extension');
    assert.ok((await mcp.tool('control', {action: 'stop'})).ok);
    return gallery.text.split('\n')[0];
  });

  await step('history: versions by themselves, saving to the file, and going back without losing anything', async () => {
    const use = async (args) => {
      const result = await mcp.tool('versions', args);
      assert.ok(result.ok, result.text);
      return result.text;
    };
    // The project has an extension of its own, so TurboWarp may ask about it whenever it loads.
    const allowing = setInterval(() => {
      page.click('[class*="security-manager-modal_allow-button"]', {timeout: 200}).catch(() => {});
    }, 500);
    const saved = path.join(temporary, 'saved.sb3');
    await app.evaluate(({dialog}, filePath) => {
      dialog.showSaveDialog = async () => ({canceled: false, filePath});
    }, saved);
    assert.match(await use({action: 'list'}), /before agent edits/, 'the first edit of an agent left a version');
    assert.match((await mcp.tool('versions', {action: 'save'})).text, /no file yet/);
    assert.match(await use({action: 'keep', name: 'works'}), /version \w+/);

    // A person: the dialog, the first save, and a version with a name.
    await page.click('[data-agentwarp-history]');
    await page.waitForSelector('dialog[data-agentwarp-versions] li img[src]');
    await until('T3 to step aside', async () => !(await t3Visible()));
    await page.click('[data-agentwarp-save]');
    await until('the file', async () => fs.existsSync(saved) && !(await state()).unsaved);
    assert.equal((await state()).file, 'saved.sb3');
    const entry = () => execFileSync('unzip', ['-p', saved, 'project.json']).toString();
    assert.match(entry(), /e2ecalc_times/);
    await page.fill('dialog[data-agentwarp-versions] input', 'by me');
    await page.keyboard.press('Enter');
    await until('the named version', async () => (await page.textContent('dialog[data-agentwarp-versions]')).includes('by me'));
    await sleep(1000);
    screenshot('14-history');
    await page.keyboard.press('Escape');
    await until('T3 to come back', t3Visible);

    // Something goes wrong, is noticed, and is taken back.
    const script = (await read(sprite)).find((s) => s.code.includes('e2ecalc_times'));
    const broken = await mcp.tool('edit_scripts', {sprite, edits: [{script: script.id, rev: script.rev, code: null}, {code: 'whenFlagClicked(() => {\n  say("went wrong");\n});'}]});
    assert.ok(broken.ok, broken.text);
    assert.equal((await state()).unsaved, true);
    const named = (await use({action: 'list'})).match(/version (\w+): .*"by me"/);
    assert.ok(named);
    assert.match(await use({action: 'list'}), /"works"/, 'from before the project had a file');
    const back = await use({action: 'restore', id: named[1]});
    const other = back.match(/before is version (\w+)/)[1];
    await until('the blocks of the version', async () => /multiply/.test(await canvasText()) && !/went wrong/.test(await canvasText()));
    const now = await state();
    assert.equal(now.file, 'saved.sb3', 'still the same file');
    assert.equal(now.unsaved, true);
    assert.equal(now.editing, sprite);
    timeline(await mcp.tool('play', {where: 'editor', start: true, watch: ['clicks'], steps: [{until: 'clicks = 63', timeout: 8000}]}));
    assert.ok((await mcp.tool('control', {action: 'stop'})).ok);

    // And back again, by hand this time.
    await page.click('[data-agentwarp-history]');
    await page.click(`dialog[data-agentwarp-versions] li[data-version^="${other}"] button`);
    await until('the state from before', async () => /went wrong/.test(await canvasText()) && !(await page.$('[class*="loader_background"]')));
    await until('T3 after the loading screen', t3Visible);
    // Nobody told the agent, so it has to look again before it does anything.
    const unaware = await mcp.tool('versions', {action: 'save'});
    assert.equal(unaware.ok, false, unaware.text);
    assert.match(unaware.text, /Read the state again/);
    assert.equal((await state()).unsaved, true);
    assert.doesNotMatch(entry(), /went wrong/, 'the file waits');
    assert.match(await use({action: 'save'}), /Saved to saved\.sb3/);
    assert.match(entry(), /went wrong/);
    assert.equal((await state()).unsaved, false);
    await sleep(1000);
    screenshot('15-restored');
    clearInterval(allowing);
    return (await use({action: 'list'})).split('\n').length + ' lines';
  });

  await step('alternatives: begun on request in a window of their own, taken over, put away', async () => {
    const file = path.join(temporary, 'Variants.sb3');
    fs.copyFileSync(path.resolve(root, '../../packages/cli/template.sb3'), file);
    const use = async (name, args) => {
      const result = await mcp.tool(name, {project: file, ...args});
      assert.ok(result.ok, result.text);
      return result.text;
    };
    await use('projects', {action: 'open'});
    const say = (project, text) => use('edit_scripts', {project, sprite: 'Sprite1', edits: [{code: `whenFlagClicked(() => {\n  say("${text}");\n});`}]});
    const said = async (project) => ((await use('read_scripts', {project, sprite: 'Sprite1'})).match(/say\("([^"]*)"\)/g) || []).join();
    await say(file, 'one');
    const begin = async (name) => {
      const [project] = (await use('alternatives', {action: 'begin', name})).match(/open-\d+/);
      await until('the alternative', async () => (await mcp.tool('read_scripts', {project, sprite: 'Sprite1'})).text.includes('say("one")'));
      return project;
    };
    const first = await begin('gravity');
    await say(first, 'falls');
    assert.equal(await said(file), 'say("one")', 'the project is left alone');
    assert.match(await use('alternatives', {action: 'adopt', name: 'gravity'}), /now as in "gravity"/);
    assert.equal(await said(file), 'say("one"),say("falls")');

    const second = await begin('colours');
    await say(second, 'blue');
    await say(file, 'meanwhile');
    assert.match(await use('alternatives', {action: 'adopt', name: 'colours'}), /Nothing was changed yet[^]*added: script/);
    assert.equal(await said(file), 'say("one"),say("falls"),say("meanwhile")');
    await use('alternatives', {action: 'away', name: 'colours'});
    await until('its window to close', async () => !(await mcp.tool('projects')).text.includes(`${second}:`));
    const list = await use('versions', {action: 'list'});
    assert.match(list, /"gravity"/);
    assert.doesNotMatch(list, /colours/);

    // For a person: the window lists them too.
    const window = Number(/(\d+)/.exec((await mcp.tool('projects')).text.split('\n').find((l) => l.includes('Variants.sb3')))[1]);
    const shown = await app.evaluate(async ({BrowserWindow}, id) => {
      const {webContents} = BrowserWindow.fromId(id);
      return webContents.executeJavaScript(`(async () => {
        document.querySelector('[data-agentwarp-history]').click();
        for (let i = 0; i < 50 && !document.querySelector('[data-line]'); i++) await new Promise((r) => setTimeout(r, 100));
        const text = document.querySelector('dialog[data-agentwarp-versions]').textContent;
        document.querySelector('dialog[data-agentwarp-versions]').close();
        return text;
      })()`);
    }, window);
    assert.match(shown, /gravity/);
    await app.evaluate(({BrowserWindow}, ids) => ids.forEach((id) => BrowserWindow.fromId(id).destroy()), [window, Number(first.slice(5))]);
    return list.split('\n')[1];
  });
} catch (error) {
  failed = true;
  console.error(error);
  screenshot('crash');
} finally {
  fs.writeFileSync(path.join(output, 'results.txt'), `${results.join('\n')}\n`);
  mcp.stop();
  // Closing asks whether to save; the test is over either way.
  await Promise.race([app.evaluate(({app: electronApp}) => electronApp.exit(0)).catch(() => {}), sleep(5000)]);
  t3.kill();
}
process.exit(failed ? 1 : 0);
