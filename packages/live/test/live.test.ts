/**
 * The whole path of a live edit against the real TurboWarp VM, without a window: tools (what the
 * MCP server offers) -> text -> blocks -> the app's live-core -> scratch-vm.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createHeadlessVM, loadProjectHeadless } from '../../../tools/vmrun/lib/harness.mjs';
import { LiveEditor, svgProblem } from '../../../apps/desktop/src-renderer-webpack/editor/gui/live/live-core.mjs';
import { createTools, describeError } from '../tools.ts';
import { planEdits, readScripts } from '../project-text.ts';

const require = createRequire(new URL('../../../tools/vmrun/package.json', import.meta.url));
const sb3 = require('scratch-vm/src/serialization/sb3');
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

/** Enough of scratch-storage to create costume assets. */
const storage = {
    scratchFetch: { setMetadata() {}, unsetMetadata() {}, RequestMetadata: {} },
    AssetType: { ImageVector: { runtimeFormat: 'svg' } },
    DataFormat: { SVG: 'svg' },
    createAsset: (type: any, dataFormat: string, data: Uint8Array) => ({ assetType: type, dataFormat, data, assetId: createHash('md5').update(data).digest('hex') }),
};

async function open(file: string) {
    const { vm } = createHeadlessVM();
    await loadProjectHeadless(vm, await readFile(`${ROOT}${file}`));
    vm.runtime.storage = storage;
    let edits = 0;
    const live = new LiveEditor({ vm, sb3, busyTimeout: 300, onJournal: (n: number) => { edits = n; } });
    const call = (method: string, params?: any) => live.call(method, JSON.parse(JSON.stringify(params ?? {})));
    const tools = new Map(createTools(call as any).map((t) => [t.name, t]));
    const use = async (name: string, args: any = {}) => (await tools.get(name)!.run(args)).map((c: any) => c.text ?? c.mimeType).join('\n');
    const target = (name: string) => vm.runtime.targets.find((t: any) => t.isOriginal && t.getName() === name);
    const scripts = async (sprite: string) => readScripts(await call('snapshot', { sprite }) as any);
    return { vm, live, call, use, target, scripts, edits: () => edits };
}

const TEMPLATE = 'packages/cli/template.sb3';
const HELLO = 'whenFlagClicked(() => {\n  goToXY(0, 0);\n  say("hello");\n});';

/** Add a script the way a person would leave it: present, and not in the agent's journal. */
async function withScript(code = HELLO) {
    const p = await open(TEMPLATE);
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code }] });
    (p.live as any)._setJournal([]);
    const [script] = await p.scripts('Sprite1');
    return { ...p, script };
}

/** What a person does when typing into a block's field. */
function humanTypes(p: any, opcode: string, value: string) {
    const { blocks } = p.target('Sprite1');
    const owner: any = Object.values(blocks._blocks).find((b: any) => b.opcode === opcode);
    const shadow = blocks.getBlock((Object.values(owner.inputs)[0] as any).block);
    blocks.changeBlock({ id: shadow.id, element: 'field', name: Object.keys(shadow.fields)[0], value });
}

test('reads a real project, and writing back what was read changes nothing', async () => {
    for (const file of ['formats/ts/examples/l4.sb3', 'eval/fixtures/platformer-853110869.sb3', 'eval/fixtures/scrolltutorial-378587848.sb3', 'eval/fixtures/lightcube-134430880.sb3']) {
        const p = await open(file);
        let total = 0;
        for (const t of p.vm.runtime.targets.filter((t: any) => t.isOriginal)) {
            const snapshot: any = await p.call('snapshot', { targetId: t.id });
            for (const s of readScripts(snapshot)) {
                total++;
                const plan = planEdits(snapshot, [{ script: s.id, rev: s.rev, code: s.code }]);
                assert.equal(plan.ops.length, 1);
                assert.equal(plan.variables.length, 0);
                for (const [id, b] of Object.entries(plan.ops[0].add!.blocks)) assert.deepEqual(b, snapshot.target.blocks[id], `${file} ${t.getName()} ${s.id}`);
            }
        }
        assert.ok(total > 0, file);
    }
});

test('an edit appears in the VM at once, keeps the script\'s place and leaves the rest running', async () => {
    const p = await withScript();
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code: 'whenFlagClicked(() => {\n  forever(() => {\n    changeX(1);\n  });\n});' }] });
    const order = [...p.target('Sprite1').blocks._scripts];
    p.vm.greenFlag();
    p.vm.runtime._step();
    p.vm.runtime._step();
    const clock = p.vm.runtime.ioDevices.clock._projectTimer.startTime;
    const loop = p.vm.runtime.threads.find((t: any) => t.topBlock === order[1]);
    assert.ok(loop);
    let loads = 0;
    p.vm.runtime.on('PROJECT_LOADED', () => loads++);

    const out = await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: p.script.id, rev: p.script.rev, code: p.script.code.replace('hello', 'こんにちは') }] });
    assert.match(out, /Applied as edit/);
    assert.match(await p.use('read_scripts', { sprite: 'Sprite1' }), /say\("こんにちは"\)/);
    assert.deepEqual(p.target('Sprite1').blocks._scripts, order);
    assert.equal(loads, 0);
    assert.equal(p.vm.runtime.ioDevices.clock._projectTimer.startTime, clock);
    assert.ok(p.vm.runtime.threads.includes(loop), 'the other script keeps running');
    const x = p.target('Sprite1').x;
    p.vm.runtime._step();
    assert.ok(p.target('Sprite1').x > x);
});

test('saved order of scripts survives an edit', async () => {
    const p = await withScript();
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code: 'whenFlagClicked(() => {\n  show();\n});' }] });
    const tops = () => {
        const { blocks } = sb3.serialize(p.vm.runtime).targets[1];
        return Object.keys(blocks).filter((id) => blocks[id].topLevel);
    };
    const before = tops();
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: p.script.id, rev: p.script.rev, code: p.script.code.replace('hello', 'x') }] });
    assert.deepEqual(tops(), before);
});

test('the user\'s edit wins over an agent edit based on the old version', async () => {
    const p = await withScript();
    await p.use('read_scripts', { sprite: 'Sprite1' });
    humanTypes(p, 'looks_say', 'by hand');
    const edit = { sprite: 'Sprite1', edits: [{ script: p.script.id, rev: p.script.rev, code: p.script.code.replace('hello', 'agent') }] };
    await assert.rejects(p.use('edit_scripts', edit), (e: any) => {
        assert.equal(e.code, 'conflict');
        assert.match(e.message, /by hand/, 'the current version comes with the refusal');
        return true;
    });
    assert.match((await p.scripts('Sprite1'))[0].code, /by hand/);
    assert.match(await p.use('get_changes', { sprite: 'Sprite1' }), /changed by user[\s\S]*hello[\s\S]*by hand/);
});

test('an edit made between planning and applying is caught by the editor itself', async () => {
    const p = await withScript();
    const snapshot: any = await p.call('snapshot', { sprite: 'Sprite1' });
    const plan = planEdits(snapshot, [
        { script: p.script.id, rev: p.script.rev, code: p.script.code.replace('hello', 'agent') },
        { code: 'whenFlagClicked(() => {\n  hide();\n});' },
    ]);
    humanTypes(p, 'looks_say', 'by hand');
    await assert.rejects(p.call('apply', { targetId: snapshot.target.id, ops: plan.ops }) as any, { code: 'conflict' });
    const now = await p.scripts('Sprite1');
    assert.equal(now.length, 1, 'all or nothing');
    assert.match(now[0].code, /by hand/);
});

test('undo takes back agent edits only, and never the user\'s work', async () => {
    const p = await withScript();
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: p.script.id, rev: p.script.rev, code: p.script.code.replace('hello', 'agent') }, { code: 'whenFlagClicked(() => {\n  hide();\n});' }] });
    assert.equal(p.edits(), 1);
    // Moving a script is not a conflict, and it stays where the user put it.
    const top = p.target('Sprite1').blocks.getBlock(p.script.top);
    top.x = 777;
    await p.use('undo_edit');
    let now = await p.scripts('Sprite1');
    assert.equal(now.length, 1);
    assert.equal(now[0].code, p.script.code);
    assert.equal(p.target('Sprite1').blocks.getBlock(p.script.top).x, 777);
    assert.equal(p.edits(), 0);

    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: now[0].id, rev: now[0].rev, code: now[0].code.replace('hello', 'agent') }] });
    humanTypes(p, 'looks_say', 'by hand');
    await assert.rejects(p.use('undo_edit'), { code: 'conflict' });
    now = await p.scripts('Sprite1');
    assert.match(now[0].code, /by hand/);
});

test('deleting a script and undoing it brings back the same blocks', async () => {
    const p = await withScript();
    const before = sb3.serialize(p.vm.runtime).targets[1].blocks;
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: p.script.id, rev: p.script.rev, code: null }] });
    assert.equal((await p.scripts('Sprite1')).length, 0);
    await p.use('undo_edit');
    assert.deepEqual(JSON.parse(JSON.stringify(sb3.serialize(p.vm.runtime).targets[1].blocks)), JSON.parse(JSON.stringify(before)));
});

test('custom blocks, new variables and new messages', async () => {
    const p = await withScript();
    await assert.rejects(p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code: 'whenFlagClicked(() => {\n  setVariableTo(vars.score, 1);\n});' }] }), /line 2[\s\S]*score/);
    await p.use('create_variable', { name: 'score' });
    await p.use('edit_scripts', {
        sprite: 'Sprite1',
        edits: [
            { code: 'define("jump %n", { warp: true }, (height = 10) => {\n  changeY(height);\n  changeVariableBy(vars.score, 1);\n});' },
            { code: 'whenFlagClicked(() => {\n  call("jump %n", 5);\n  broadcast("landed");\n});' },
        ],
    });
    const y = p.target('Sprite1').y;
    p.vm.greenFlag();
    p.vm.runtime._step();
    assert.equal(p.target('Sprite1').y, y === 0 ? 5 : p.target('Sprite1').y);
    const stage = p.vm.runtime.getTargetForStage();
    const values = Object.values<any>(stage.variables);
    assert.equal(values.find((v) => v.name === 'score').value, 1);
    assert.ok(values.some((v) => v.name === 'landed' && v.type === 'broadcast_msg'));
});

test('bad code is refused with its line and changes nothing', async () => {
    const p = await withScript();
    const rev = p.script.rev;
    for (const code of ['whenFlagClicked(() => {\n  noSuchBlock(1);\n});', 'whenFlagClicked(() => {\n  switchCostumeTo("nope");\n});', 'whenFlagClicked(() => {']) {
        await assert.rejects(p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: p.script.id, rev, code }] }), (e) => /line \d/.test(describeError(e)));
    }
    assert.equal((await p.scripts('Sprite1'))[0].rev, rev);
    assert.equal(p.edits(), 0);
});

test('costumes: replace, conflict, add, undo', async () => {
    const p = await open(TEMPLATE);
    const svg = (color: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="${color}"/></svg>`;
    // Assets are not loaded in a headless VM.
    p.target('Sprite1').getCostumes().forEach((c: any) => { c.dataFormat = 'svg'; c.asset = storage.createAsset(null, 'svg', new TextEncoder().encode(svg('black'))); c.assetId = c.asset.assetId; });
    const current = p.target('Sprite1').currentCostume;
    const { name, assetId } = p.target('Sprite1').getCostumes()[0];
    await assert.rejects(p.use('write_costume', { sprite: 'Sprite1', costume: name, svg: svg('red') }), { code: 'conflict' });
    await p.use('write_costume', { sprite: 'Sprite1', costume: name, rev: assetId, svg: svg('red') });
    assert.match(await p.use('read_costume', { sprite: 'Sprite1', costume: name }), /fill="red"/);
    await assert.rejects(p.use('write_costume', { sprite: 'Sprite1', costume: name, rev: assetId, svg: svg('blue') }), { code: 'conflict' });
    const count = p.target('Sprite1').getCostumes().length;
    await p.use('write_costume', { sprite: 'Sprite1', costume: 'fresh', svg: svg('green') });
    assert.equal(p.target('Sprite1').getCostumes().length, count + 1);
    assert.equal(p.target('Sprite1').currentCostume, current, 'the stage keeps showing the same costume');
    await p.use('undo_edit');
    await p.use('undo_edit');
    assert.equal(p.target('Sprite1').getCostumes().length, count);
    assert.equal(p.target('Sprite1').getCostumes()[0].assetId, assetId);
});

test('SVGs that run code or load files are refused', () => {
    assert.equal(svgProblem('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><defs><linearGradient id="a"/></defs><rect fill="url(#a)"/><use xlink:href="#b"/><image href="data:image/png;base64,AA=="/></svg>'), null);
    for (const bad of ['<p/>', '<svg><script>1</script></svg>', '<svg onload="x()"/>', '<svg><image href="https://example.com/a.png"/></svg>', '<svg><rect fill="url(https://example.com/a)"/></svg>', '<svg><foreignObject/></svg>']) {
        assert.ok(svgProblem(bad), bad);
    }
});

test('edits wait for the user\'s hands, and stay with the project they were meant for', async () => {
    const p = await withScript();
    const live: any = p.live;
    let dragging = true;
    live.getBlockly = () => ({ Events: { disable() {}, enable() {} } });
    live.getWorkspace = () => ({ isDragging: () => dragging });
    const edit = () => p.use('create_variable', { name: 'later' });
    await assert.rejects(edit(), { code: 'busy' });
    setTimeout(() => { dragging = false; }, 100);
    live.getWorkspace = () => ({ isDragging: () => dragging, createVariable() {} });
    await edit();
    const { session }: any = await p.call('state');
    p.vm.runtime.emit('PROJECT_LOADED');
    await assert.rejects(p.call('undo', { session }) as any, { code: 'project-changed' });
});
