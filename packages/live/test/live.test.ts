/**
 * The whole path of a live edit against the real TurboWarp VM, without a window: tools (what the
 * MCP server offers) -> text -> blocks -> the app's live-core -> scratch-vm.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createHeadlessVM, loadProjectHeadless } from '../../../tools/vmrun/lib/harness.mjs';
import { LiveEditor, svgProblem } from '../../../apps/desktop/src-renderer-webpack/editor/gui/live/live-core.mjs';
import { createTools, describeError } from '../tools.ts';
import { planEdits, readScripts } from '../project-text.ts';
import catalog from '../../core/catalog/blocks.json' with { type: 'json' };
import { openProjectFile } from '../sb3-file.ts';
import { loadSb3File, saveSb3File } from '../../core/sb3.ts';

const require = createRequire(new URL('../../../tools/vmrun/package.json', import.meta.url));
const sb3 = require('scratch-vm/src/serialization/sb3');
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

/** Enough of scratch-storage to create costume assets. */
const storage = {
    scratchFetch: { setMetadata() {}, unsetMetadata() {}, RequestMetadata: {} },
    AssetType: { ImageVector: { runtimeFormat: 'svg' }, ImageBitmap: { runtimeFormat: 'png' }, Sound: { runtimeFormat: 'wav' } },
    DataFormat: { SVG: 'svg' },
    stored: new Map<string, any>(),
    createAsset(type: any, dataFormat: string, data: Uint8Array) {
        const asset = { assetType: type, dataFormat, data, assetId: createHash('md5').update(data).digest('hex'), decodeText: () => new TextDecoder().decode(data) };
        return asset;
    },
    // As in the app: an asset can only be loaded once it has been stored.
    builtinHelper: {
        _store(assetType: any, dataFormat: string, data: Uint8Array, assetId: string) {
            storage.stored.set(assetId, { assetType, dataFormat, data, assetId, decodeText: () => new TextDecoder().decode(data) });
        },
    },
    load(_type: any, id: string) { return Promise.resolve(this.stored.get(id) ?? null); },
};

async function open(file: string, options: any = {}) {
    const { vm, clock } = createHeadlessVM();
    await loadProjectHeadless(vm, await readFile(`${ROOT}${file}`));
    vm.runtime.storage = storage;
    let edits = 0;
    const live = new LiveEditor({ vm, sb3, blockSpecs: catalog.blocks, busyTimeout: 300, ...options, onJournal: (n: number) => { edits = n; } });
    const call = (method: string, params?: any) => live.call(method, JSON.parse(JSON.stringify(params ?? {})));
    const tools = new Map(createTools(call as any).map((t) => [t.name, t]));
    const use = async (name: string, args: any = {}) => (await tools.get(name)!.run(args)).map((c: any) => c.text ?? c.mimeType).join('\n');
    const target = (name: string) => vm.runtime.targets.find((t: any) => t.isOriginal && t.getName() === name);
    const scripts = async (sprite: string) => readScripts(await call('snapshot', { sprite }) as any);
    return { vm, clock, live, call, use, target, scripts, edits: () => edits };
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

test('parts of a script are replaced, next to what the user changes in it', async () => {
    const p = await withScript('whenFlagClicked(() => {\n  goToXY(0, 0);\n  say("hello");\n  changeX(1);\n});');
    await p.use('read_scripts', { sprite: 'Sprite1' });
    humanTypes(p, 'motion_changexby', '7');
    const out = await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: p.script.id, replace: [{ old: 'say("hello");', new: 'say("bye");\n  show();' }] }] });
    assert.match(out, /The user also changed script .*\n {4}say\("hello"\);\n- {3}changeX\(1\);\n\+ {3}changeX\("7"\);/);
    assert.match(out, /- {3}say\("hello"\);\n\+ {3}say\("bye"\);\n\+ {3}show\(\);/);
    const [now] = await p.scripts('Sprite1');
    assert.match(now.code, /say\("bye"\);\n {2}show\(\);\n {2}changeX\("7"\);/);
    await p.use('undo_edit');
    assert.match((await p.scripts('Sprite1'))[0].code, /say\("hello"\);\n {2}changeX\("7"\);/, 'undo keeps what the user did');
});

test('where the user changed the same lines, the agent gets both sides and nothing is applied', async () => {
    const p = await withScript();
    await p.use('read_scripts', { sprite: 'Sprite1' });
    humanTypes(p, 'looks_say', 'by hand');
    const edit = (e: any) => p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: p.script.id, ...e }] });
    const bothSides = (e: any) => e.code === 'conflict' && /- {3}say\("hello"\);\n\+ {3}say\("by hand"\);/.test(e.message);
    await assert.rejects(edit({ replace: [{ old: 'say("hello");', new: 'say("agent");' }] }), bothSides);
    await assert.rejects(edit({ rev: p.script.rev, code: p.script.code.replace('hello', 'agent') }), bothSides);
    assert.match((await p.scripts('Sprite1'))[0].code, /by hand/);
    await edit({ replace: [{ old: 'say("by hand");', new: 'say("by hand, and agent");' }] });
    assert.match((await p.scripts('Sprite1'))[0].code, /by hand, and agent/);
});

test('a replacement has to fit in one place', async () => {
    const p = await withScript('whenFlagClicked(() => {\n  show();\n  hide();\n  show();\n});');
    const edit = (e: any) => p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: p.script.id, ...e }] });
    await assert.rejects(edit({ replace: [{ old: 'show();', new: 'hide();' }] }), /2 times/);
    await assert.rejects(edit({ replace: [{ old: 'nowhere();', new: 'hide();' }] }), /not in script/);
    await assert.rejects(edit({ replace: [{ old: 'hide();', new: 'hide();' }], code: 'x' }), /either replace or code/);
    await assert.rejects(edit({}), /either replace or code/);
    await edit({ replace: [{ old: 'show();\n  hide();', new: 'hide();' }, { old: 'hide();\n  show();', new: 'say("$&");' }] });
    assert.match((await p.scripts('Sprite1'))[0].code, /\{\n {2}say\("\$&"\);\n\}/);
});

test('a change the user makes while an edit is on its way is kept', async () => {
    const p = await withScript('whenFlagClicked(() => {\n  say("hello");\n  changeX(1);\n});');
    let once = true;
    const tools = createTools(((method: string, params: any) => {
        if (method === 'apply' && once) {
            once = false;
            humanTypes(p, 'motion_changexby', '7');
        }
        return p.call(method, params);
    }) as any);
    await tools.find((t) => t.name === 'edit_scripts')!.run({ sprite: 'Sprite1', edits: [{ script: p.script.id, replace: [{ old: 'hello', new: 'bye' }] }] });
    assert.match((await p.scripts('Sprite1'))[0].code, /say\("bye"\);\n {2}changeX\("7"\);/);
});

test('typing in one script, or working in another sprite, does not hold up an edit', async () => {
    const p = await withScript();
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code: 'whenFlagClicked(() => {\n  show();\n});' }] });
    const [first, second] = await p.scripts('Sprite1');
    const live: any = p.live;
    const workspace = { isDragging: () => false };
    live.getWorkspace = () => workspace;
    live.getBlockly = () => ({ WidgetDiv: { isVisible: () => true, owner_: { sourceBlock_: { workspace, getRootBlock: () => ({ id: first.top }) } } } });
    live._patchWorkspace = () => null;
    const edit = (s: any, code: string) => p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: s.id, replace: [{ old: s.code.split('\n').at(-2), new: code }] }] });
    await edit(second, '  hide();');
    await assert.rejects(edit(first, '  hide();'), { code: 'busy' });
    p.vm.setEditingTarget(p.target('Stage').id);
    await edit(first, '  hide();');
});

test('a project in a file is read without opening it', async () => {
    const p = await withScript();
    const project = `${ROOT}eval/fixtures/platformer-853110869.sb3`;
    const other = await open('eval/fixtures/platformer-853110869.sb3');
    const names = other.vm.runtime.targets.filter((t: any) => t.isOriginal).map((t: any) => t.getName());
    const state = await p.use('get_state', { project });
    for (const name of names.slice(1)) assert.ok(state.includes(`sprite ${JSON.stringify(name)}: `), name);
    // The VM gives a variable on its own a new id when it loads a project.
    const bare = (t: string) => t.replace(/ rev [0-9a-z]+/g, '').replace(/\ba\d{6}\b/g, 'a');
    for (const sprite of names) assert.equal(bare(await p.use('read_scripts', { project, sprite })), bare(await other.use('read_scripts', { sprite })), sprite);
    const found = await p.use('search_project', { project, find: 'x' });
    assert.equal(bare(found), bare(await other.use('search_project', { find: 'x' })));
    assert.match(await p.use('read_costume', { project, sprite: names[1] }), /rotationCenterX/);
    // The open project is still what edits go to.
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: p.script.id, replace: [{ old: 'hello', new: 'bye' }] }] });
    await assert.rejects(p.use('read_scripts', { project, sprite: 'Nobody' }), { code: 'no-target' });
    await assert.rejects(p.use('get_state', { project: 'nowhere.sb3' }), { code: 'bad-file' });
    await assert.rejects(p.use('get_state', { project: '/nowhere/x.sb3' }), { code: 'bad-file' });
    await writeFile(join(tmpdir(), 'aw-broken.sb3'), 'not a project');
    await assert.rejects(p.use('get_state', { project: join(tmpdir(), 'aw-broken.sb3') }), /not a zip/);
});

test('two projects are compared script by script', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aw-compare-'));
    try {
        const p = await withScript();
        const save = async (name: string) => {
            const json = sb3.serialize(p.vm.runtime);
            await saveSb3File(join(dir, name), JSON.stringify(json), new Map());
            return join(dir, name);
        };
        const before = await save('before.sb3');
        assert.match(await p.use('compare_projects', { project: before }), /^No differences/);
        await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: p.script.id, replace: [{ old: 'hello', new: 'bye' }] }, { code: 'whenFlagClicked(() => {\n  show();\n});' }] });
        await p.use('create_variable', { name: 'score' });
        const live = await p.use('compare_projects', { project: before });
        assert.match(live, /- {3}say\("hello"\);\n\+ {3}say\("bye"\);/);
        assert.match(live, /added: script a\d+ \(2 blocks\) whenFlagClicked/);
        assert.match(live, /added: variable score/);
        const noIds = (t: string) => t.replace(/a\d{6}( -> a\d{6})?/g, 'a');
        assert.equal(noIds(await p.use('compare_projects', { project: before, with: await save('after.sb3') })), noIds(live));
    } finally {
        await rm(dir, { recursive: true });
    }
});

test('costumes come from another project with their centers', async () => {
    const p = await open(TEMPLATE);
    const project = `${ROOT}eval/fixtures/scrolltutorial-378587848.sb3`;
    const source = await openProjectFile(project);
    const from = source.project.targets.find((t: any) => t.costumes.some((c: any) => c.dataFormat === 'svg'));
    const costume = from.costumes.find((c: any) => c.dataFormat === 'svg');
    await p.use('edit_assets', { sprite: 'Sprite1', kind: 'costume', add: [{ project, from: from.name, copy: costume.name, to: 'borrowed' }] });
    const added = p.target('Sprite1').getCostumes().find((c: any) => c.name === 'borrowed');
    assert.deepEqual([added.rotationCenterX, added.rotationCenterY], [costume.rotationCenterX, costume.rotationCenterY]);
    assert.equal(added.assetId, costume.assetId);
});

test('the state of a project with very many costumes stays short', async () => {
    const p = await open(TEMPLATE);
    const costumes = p.target('Sprite1').getCostumes();
    for (let i = 0; i < 3000; i++) costumes.push({ ...costumes[0], name: `frame ${i}` });
    const out = await p.use('get_state');
    assert.ok(out.length < 6000, `${out.length}`);
    const sprite = JSON.parse(out).targets.find((t: any) => t.name === 'Sprite1');
    assert.equal(sprite.costumes.length, 61);
    assert.match(sprite.costumes[60], /\d+ more/);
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

/** Run the project in real time, as the app does. */
function running(p: any) {
    const timer = setInterval(() => { p.clock.now += 33; p.vm.runtime._step(); }, 5);
    return () => clearInterval(timer);
}

const timeline = (out: string) => out.split('\n').filter((l) => l.startsWith('{"ms"')).map((l) => JSON.parse(l));

test('play: keys, clicks, conditions and values over time', async () => {
    const p = await open(TEMPLATE);
    await p.use('create_variable', { name: 'score' });
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [
        { code: 'whenFlagClicked(() => {\n  goToXY(0, 0);\n  setVariableTo(vars.score, 0);\n  forever(() => {\n    ifThen(keyPressed("right arrow"), () => {\n      changeX(5);\n    });\n    ifThen(mouseDown(), () => {\n      goToXY(mouseX(), mouseY());\n    });\n  });\n});' },
        { code: 'whenKeyPressed("space", () => {\n  changeVariableBy(vars.score, 1);\n});' },
    ] }).catch((e: any) => { throw new Error(describeError(e)); });
    const stop = running(p);
    try {
        const out = await p.use('play', { where: 'editor', start: true, watch: ['score', 'Sprite1.x', 'Sprite1.y'], every: 20, steps: [
            { key: 'space' }, { until: 'score >= 1' }, { key: 'right', hold: 100 }, { wait: 60 }, { click: { x: -100, y: 50 } },
        ] });
        assert.doesNotMatch(out, /STOPPED/);
        const t = timeline(out);
        assert.equal(t[0].did, 'green flag');
        assert.equal(t.find((e) => e.did?.includes('until')).score, 1);
        assert.ok(t.find((e) => e.did?.includes('right'))['Sprite1.x'] >= 10);
        assert.ok(t.some((e) => !e.did), 'samples in between');
        assert.ok(Math.abs(t.at(-1)['Sprite1.x'] + 100) < 1 && Math.abs(t.at(-1)['Sprite1.y'] - 50) < 1, JSON.stringify(t.at(-1)));
        assert.equal(p.vm.runtime.ioDevices.mouse.getIsDown(), false);

        const failed = await p.use('play', { where: 'editor', steps: [{ keyDown: 'right' }, { until: 'score > 99', timeout: 100 }, { key: 'space' }] });
        assert.match(failed, /STOPPED: "score > 99"/);
        assert.deepEqual(p.vm.runtime.ioDevices.keyboard._keysPressed, [], 'nothing stays pressed');
        const state = JSON.parse(await p.use('inspect'));
        assert.equal(state.values.score, 1, 'the steps after the failed one did not run');
        assert.equal(state.running, true);
    } finally {
        stop();
    }
});

test('play checks every step before it touches anything', async () => {
    const p = await withScript();
    for (const [args, message] of [
        [{ steps: [{ key: 'space' }, { jump: 1 }] }, /Step 2 needs/],
        [{ steps: [{ key: 'hyper' }] }, /no key called/],
        [{ steps: [{ until: 'nothing > 1' }] }, /Nothing is called "nothing"/],
        [{ steps: [], watch: ['Sprite1.speed'] }, /Nothing is called/],
    ] as const) await assert.rejects(p.use('play', { where: 'editor', ...args }), message);
    assert.equal(p.vm.runtime.ioDevices.keyboard.getLastKeyPressed(), '');
});

test('play answers a question, and stops when there is none', async () => {
    const p = await open(TEMPLATE);
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code: 'whenFlagClicked(() => {\n  askAndWait("name?");\n  say(answer());\n});' }] }).catch((e: any) => { throw new Error(describeError(e)); });
    const stop = running(p);
    try {
        const out = await p.use('play', { where: 'editor', start: true, steps: [{ wait: 50 }, { answer: 'cat' }, { wait: 50 }, { answer: 'again' }] });
        assert.match(out, /STOPPED: The project is not asking/);
        assert.equal(p.vm.runtime.getOpcodeFunction('sensing_answer')(), 'cat');
    } finally {
        stop();
    }
});

test('sounds, sprites and files: add, refuse, undo', async () => {
    const p = await withScript();
    const dir = await mkdtemp(join(tmpdir(), 'aw-live-'));
    try {
        const wav = Buffer.alloc(44 + 200);
        wav.write('RIFF', 0); wav.write('WAVEfmt ', 8); wav.write('data', 36);
        await writeFile(join(dir, 'jump.wav'), wav);
        await writeFile(join(dir, 'notes.txt'), 'private');
        await writeFile(join(dir, 'star.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
        const sounds = () => p.target('Sprite1').getSounds().map((s: any) => s.name);
        const had = sounds();
        await p.use('edit_assets', { kind: 'sound', sprite: 'Sprite1', add: [{ file: join(dir, 'jump.wav') }] });
        assert.deepEqual(sounds(), [...had, 'jump']);
        await assert.rejects(p.use('edit_assets', { kind: 'sound', sprite: 'Sprite1', add: [{ file: join(dir, 'jump.wav') }] }), { code: 'exists' });
        await assert.rejects(p.use('edit_assets', { kind: 'sound', sprite: 'Sprite1', add: [{ file: join(dir, 'notes.txt') }] }), { code: 'bad-file' });
        await assert.rejects(p.use('write_costume', { sprite: 'Sprite1', file: join(dir, 'notes.txt') }), { code: 'bad-file' });
        await assert.rejects(p.use('write_costume', { sprite: 'Sprite1', file: 'star.svg' }), { code: 'bad-file' });
        // Not the one the user happens to have selected.
        await assert.rejects(p.use('write_costume', { file: join(dir, 'star.svg') }), { code: 'no-target' });
        await assert.rejects(p.use('edit_assets', { kind: 'sound', delete: ['*'] }), { code: 'no-target' });
        await p.use('undo_edit');
        assert.deepEqual(sounds(), had);

        await p.use('write_costume', { sprite: 'Sprite1', file: join(dir, 'star.svg') });
        assert.ok(p.target('Sprite1').getCostumes().some((c: any) => c.name === 'star'));

        const editing = p.vm.editingTarget;
        await p.use('create_sprite', { name: 'Star', file: join(dir, 'star.svg'), x: 30 });
        assert.equal(p.target('Star').x, 30);
        assert.equal(p.vm.editingTarget, editing, 'the user stays where they were');
        await assert.rejects(p.use('create_sprite', { name: 'Star', svg: '<svg/>' }), { code: 'exists' });
        await p.use('edit_scripts', { sprite: 'Star', edits: [{ code: 'whenFlagClicked(() => {\n  hide();\n});' }] });
        (p.live as any)._setJournal((p.live as any).journal.slice(0, -1)); // as if the user had added that script
        await assert.rejects(p.use('undo_edit'), { code: 'conflict' });
        assert.ok(p.target('Star'));
    } finally {
        await rm(dir, { recursive: true });
    }
});

/** A sprite with costumes walk1, walk2, walk10, old and two sounds, and scripts that use some of them. */
async function withAssets() {
    const p = await open(TEMPLATE);
    const dir = await mkdtemp(join(tmpdir(), 'aw-assets-'));
    const svg = (n: number) => `<svg xmlns="http://www.w3.org/2000/svg" width="${n}" height="${n}"/>`;
    for (const n of [1, 2, 10]) await writeFile(join(dir, `walk${n}.svg`), svg(n));
    await writeFile(join(dir, 'readme.txt'), 'not an image');
    await writeFile(join(dir, '.hidden.svg'), svg(3));
    for (const [i, name] of ['kick', 'snare'].entries()) {
        const wav = Buffer.alloc(44 + 200, i);
        wav.write('RIFF', 0); wav.write('WAVEfmt ', 8); wav.write('data', 36);
        await writeFile(join(dir, `${name}.wav`), wav);
    }
    await p.use('edit_assets', { kind: 'costume', sprite: 'Sprite1', delete: ['*'], used: 'delete', add: [{ file: dir }] });
    await p.use('edit_assets', { kind: 'sound', sprite: 'Sprite1', delete: p.target('Sprite1').getSounds().length ? ['*'] : undefined, used: 'delete', add: [{ file: dir }] });
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code: 'whenFlagClicked(() => {\n  switchCostumeTo("walk2");\n  startSound("kick");\n  say("walk2");\n});' }] });
    (p.live as any)._setJournal([]);
    const names = (kind: 'costume' | 'sound' = 'costume', sprite = 'Sprite1') => (kind === 'sound' ? p.target(sprite).getSounds() : p.target(sprite).getCostumes()).map((c: any) => c.name);
    const code = async () => (await p.scripts('Sprite1'))[0].code;
    return { ...p, dir, svg, names, code, [Symbol.asyncDispose]: () => rm(dir, { recursive: true }) };
}

test('assets: a folder comes in counting order, without other files', async () => {
    await using p = await withAssets();
    assert.deepEqual(p.names(), ['walk1', 'walk2', 'walk10']);
    assert.deepEqual(p.names('sound'), ['kick', 'snare']);
});

test('assets: renaming many renames in the blocks, and undo brings all of it back', async () => {
    await using p = await withAssets();
    const before = JSON.stringify(sb3.serialize(p.vm.runtime));
    await p.use('read_scripts', { sprite: 'Sprite1' });
    p.target('Sprite1').setCostume(1);
    const out = await p.use('edit_assets', { kind: 'costume', sprite: 'Sprite1', rename: [{ name: 'walk*', to: 'run {nn} (*)' }] });
    assert.deepEqual(p.names(), ['run 01 (1)', 'run 02 (2)', 'run 03 (10)']);
    assert.match(await p.code(), /switchCostumeTo\("run 02 \(2\)"\)/);
    assert.match(await p.code(), /say\("walk2"\)/, 'text is not a name');
    assert.match(out, /same as an old name and was not changed: Sprite1 script \w+: "walk2"/);
    assert.match(out, /Scripts with the new names: Sprite1 \(1\)/);
    assert.equal(p.target('Sprite1').getCurrentCostume().name, 'run 02 (2)');
    assert.match(await p.use('get_changes', { sprite: 'Sprite1' }), /Nothing changed/);
    await p.use('undo_edit');
    p.target('Sprite1').setCostume(0);
    assert.equal(JSON.stringify(sb3.serialize(p.vm.runtime)), before);

    await p.use('edit_assets', { kind: 'sound', sprite: 'Sprite1', rename: [{ name: 'kick', to: 'snare' }, { name: 'snare', to: 'kick' }] });
    assert.deepEqual(p.names('sound'), ['snare', 'kick']);
    assert.match(await p.code(), /startSound\("snare"\)/);
    await p.use('undo_edit');
    assert.match(await p.code(), /startSound\("kick"\)/);
});

test('assets: undoing a rename leaves blocks alone that already had that name', async () => {
    await using p = await withAssets();
    await p.use('edit_assets', { kind: 'costume', sprite: 'Sprite1', delete: ['walk2'], used: 'delete' });
    await p.use('edit_assets', { kind: 'costume', sprite: 'Sprite1', rename: [{ name: 'walk10', to: 'walk2' }] });
    await p.use('undo_edit');
    assert.deepEqual(p.names(), ['walk1', 'walk10']);
    assert.match(await p.code(), /switchCostumeTo\("walk2"\)/);
    await p.use('undo_edit');
    assert.deepEqual(p.names(), ['walk1', 'walk2', 'walk10'], 'back in its place');
});

test('assets: what scripts use is not deleted by accident', async () => {
    await using p = await withAssets();
    const all = { kind: 'costume', sprite: 'Sprite1', delete: ['*'] };
    await assert.rejects(p.use('edit_assets', all), (e: any) => e.code === 'in-use' && /"walk2"/.test(e.message));
    await assert.rejects(p.use('edit_assets', { ...all, used: 'delete' }), { code: 'last-costume' });
    assert.equal(p.names().length, 3);
    p.target('Sprite1').setCostume(2);
    assert.match(await p.use('edit_assets', { ...all, used: 'keep' }), /kept: "walk2", "walk10"/);
    assert.deepEqual(p.names(), ['walk2', 'walk10']);
    assert.equal(p.target('Sprite1').getCurrentCostume().name, 'walk10', 'the stage shows the same');
    await p.use('undo_edit');
    assert.equal(p.target('Sprite1').getCurrentCostume().name, 'walk10');

    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code: 'whenFlagClicked(() => {\n  nextCostume();\n});' }] });
    await assert.rejects(p.use('edit_assets', { ...all, used: 'keep' }), { code: 'unclear' });
    assert.match(await p.use('edit_assets', { ...all, delete: ['walk1'] }), /as the next one, so check them: Sprite1 script/);
});

test('assets: a new file under an old name takes its place', async () => {
    await using p = await withAssets();
    await writeFile(join(p.dir, 'new.svg'), p.svg(50));
    p.target('Sprite1').setCostume(1);
    const old = p.target('Sprite1').getCostumes()[1].assetId;
    await p.use('edit_assets', { kind: 'costume', sprite: 'Sprite1', delete: ['walk2'], add: [{ file: join(p.dir, 'new.svg'), to: 'walk2' }] });
    assert.deepEqual(p.names(), ['walk1', 'walk2', 'walk10']);
    assert.notEqual(p.target('Sprite1').getCostumes()[1].assetId, old);
    assert.equal(p.target('Sprite1').currentCostume, 1);
    await p.use('undo_edit');
    assert.deepEqual(p.names(), ['walk1', 'walk2', 'walk10']);
    assert.equal(p.target('Sprite1').getCostumes()[1].assetId, old);
    assert.equal(p.target('Sprite1').currentCostume, 1);
});

test('assets: one bad file or name, and nothing changes', async () => {
    await using p = await withAssets();
    await writeFile(join(p.dir, 'zz.svg'), 'nothing');
    const before = JSON.stringify(sb3.serialize(p.vm.runtime));
    const use = (args: any) => p.use('edit_assets', { kind: 'costume', sprite: 'Sprite1', ...args });
    await assert.rejects(use({ add: [{ file: p.dir, to: 'new *' }] }), (e: any) => e.code === 'bad-file' && /Nothing was changed.*zz\.svg/.test(e.message));
    await assert.rejects(use({ rename: [{ name: '*', to: 'same' }] }), { code: 'exists' });
    await assert.rejects(use({ rename: [{ name: 'walk1', to: 'walk2' }] }), { code: 'exists' });
    await assert.rejects(use({ rename: [{ name: 'nope*', to: 'x' }] }), { code: 'no-asset' });
    await assert.rejects(use({ rename: [{ name: 'walk1', to: 'x' }], delete: ['walk1'] }), { code: 'bad-name' });
    await assert.rejects(use({ add: [{ file: 'walk1.svg' }] }), { code: 'bad-file' });
    await assert.rejects(use({}), { code: 'nothing-to-do' });
    assert.equal(JSON.stringify(sb3.serialize(p.vm.runtime)), before);
    assert.equal(p.edits(), 0);
});

test('assets: copies between sprites, backdrops in every sprite, and the user\'s changes win over undo', async () => {
    await using p = await withAssets();
    await p.use('create_sprite', { name: 'Cat', svg: p.svg(7) });
    await p.use('edit_assets', { kind: 'costume', sprite: 'Cat', add: [{ copy: 'walk*', from: 'Sprite1', to: 'cat *' }] });
    assert.deepEqual(p.names('costume', 'Cat'), ['Cat', 'cat walk1', 'cat walk2', 'cat walk10']);
    assert.notEqual(p.target('Cat').getCostumes()[1], p.target('Sprite1').getCostumes()[0]);
    p.target('Cat').renameCostume(1, 'mine');
    await assert.rejects(p.use('undo_edit'), { code: 'conflict' });
    assert.equal(p.names('costume', 'Cat').length, 4);

    const [backdrop] = p.names('costume', 'Stage');
    await p.use('edit_scripts', { sprite: 'Cat', edits: [{ code: `whenFlagClicked(() => {\n  switchBackdropTo(${JSON.stringify(backdrop)});\n});` }] });
    await assert.rejects(p.use('edit_assets', { kind: 'costume', sprite: 'Stage', delete: [backdrop], add: [{ copy: backdrop, to: 'b' }] }), { code: 'in-use' });
    await p.use('edit_assets', { kind: 'costume', sprite: 'Stage', rename: [{ name: backdrop, to: 'night' }] });
    assert.match((await p.scripts('Cat'))[0].code, /switchBackdropTo\("night"\)/);
});

test('versions: one from before an edit, never for reading, and never in the way of an edit', async () => {
    const did: string[] = [];
    const versions = {
        status: () => ({ file: 'a.sb3', unsaved: true }),
        list: async () => ({ others: 0, versions: [{ id: 'c3c3c3c3c3c3c3c3', created: 0, kind: 'named', name: 'works', saved: true, current: true }, { id: 'b2b2b2b2b2b2b2b2', created: 0, kind: 'edit', name: '' }], alternative: null, alternatives: [{ line: 'alt-1', name: 'with gravity', open: true }] }),
        keep: async (name: string, by: string) => { did.push(`keep ${name} ${by}`); return 'd4d4d4d4d4d4d4d4'; },
        restore: async (id: string, by: string) => { did.push(`restore ${id} ${by}`); return { kept: 'e5e5e5e5e5e5e5e5' }; },
        begin: async (name: string) => { did.push(`begin ${name}`); return { window: 8 }; },
        adopt: async (name: string, by: string) => { did.push(`adopt ${name} ${by}`); return name === 'plain' ? { adopted: true, name, kept: 'f6f6f6f6f6f6' } : { adopted: false, name, before: `${ROOT}packages/cli/template.sb3`, after: `${ROOT}formats/ts/examples/l1.sb3` }; },
        finish: async (name: string) => { did.push(`finish ${name}`); return { name }; },
        putAway: async (name: string) => { did.push(`away ${name}`); return { name }; },
        save: async () => { did.push('save'); return { file: 'a.sb3', unsaved: false, bytes: 2e6 }; },
        beforeEdit: async () => { did.push('before'); },
        afterEdit: () => { did.push('after'); },
    };
    const p = await open(TEMPLATE, { versions });
    assert.match(await p.use('get_state'), /"file": "a\.sb3",\s*"unsaved": true/);
    await p.use('read_scripts', { sprite: 'Sprite1' });
    assert.deepEqual(did, []);
    await p.use('create_variable', { name: 'score' });
    await assert.rejects(p.use('create_variable', { name: 'score' }), { code: 'exists' });
    assert.deepEqual(did.splice(0), ['before', 'after', 'before', 'after']);
    assert.match(await p.use('versions', { action: 'list' }), /^File: a\.sb3, with unsaved changes\nversion c3c3c3c3c3: .*"works", saved to the file \(same as now\)\nversion b2b2b2b2b2: .*before agent edits\nalternative "with gravity", open$/);
    assert.match(await p.use('versions', { action: 'save' }), /Saved to a\.sb3 \(2\.0 MB\)\.$/);
    await assert.rejects(p.use('versions', { action: 'keep' }), { code: 'bad-name' });
    await assert.rejects(p.use('versions', { action: 'restore' }), { code: 'no-version' });
    await p.use('versions', { action: 'keep', name: ' half ' });
    assert.match(await p.use('versions', { action: 'restore', id: 'b2b2b2b2b2' }), /back at version b2b2b2b2b2[^]*version e5e5e5e5e5/);
    assert.deepEqual(did.splice(0), ['save', 'keep half agent', 'restore b2b2b2b2b2 agent']);

    assert.match(await p.use('alternatives', { action: 'begin', name: ' with gravity ' }), /is open-8/);
    assert.match(await p.use('alternatives', { action: 'adopt', name: 'plain' }), /now as in "plain"/);
    const both = await p.use('alternatives', { action: 'adopt', name: 'with gravity' });
    assert.match(both, /Nothing was changed yet[^]*template\.sb3[^]*added: script/);
    await p.use('alternatives', { action: 'finish', name: 'with gravity' });
    await p.use('alternatives', { action: 'away', name: 'with gravity' });
    await assert.rejects(p.use('alternatives', { action: 'begin', name: ' ' }), { code: 'bad-name' });
    assert.deepEqual(did, ['begin with gravity', 'adopt plain agent', 'adopt with gravity agent', 'finish with gravity', 'away with gravity']);
});

// A custom block as people make them: a lone % in a label, two arguments called the same, an
// empty boolean slot in front of filled ones.
const MIX = 'mix ( first: %s 50% | when: %b ) %s last one: %s';
const MIX_CODE = [
    `define(${JSON.stringify(MIX)}, { warp: true }, (first, when, x, x_2 /* "x" */) => {\n  say(first);\n});`,
    `whenFlagClicked(() => {\n  call(${JSON.stringify(MIX)}, 1, undefined, 3, 4);\n  say("after");\n});`,
];

async function withMix() {
    const p = await open(TEMPLATE);
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: MIX_CODE.map((code) => ({ code })) });
    const scripts = await p.scripts('Sprite1');
    const definition = scripts.find((s) => s.code.includes('define('))!;
    const caller = scripts.find((s) => !s.code.includes('define('))!;
    /** What each argument of the call holds, in the order of the definition. */
    const passed = () => {
        const blocks: any[] = Object.values(p.target('Sprite1').blocks._blocks);
        const call = blocks.find((b) => b.opcode === 'procedures_call');
        const ids = JSON.parse(blocks.find((b) => b.opcode === 'procedures_prototype').mutation.argumentids);
        assert.equal(new Set(ids).size, ids.length);
        return ids.map((id: string) => {
            const input = call.inputs[id];
            return input ? p.target('Sprite1').blocks.getBlock(input.block).fields.TEXT?.value ?? p.target('Sprite1').blocks.getBlock(input.block).fields.NUM.value : null;
        }).map((v: any) => (v === null ? null : String(v)));
    };
    return { ...p, definition, caller, passed };
}

test('an empty argument keeps its place, so the ones after it do not move', async () => {
    const p = await withMix();
    assert.deepEqual(p.passed(), ['1', null, '3', '4']);
    assert.match(p.caller.code, /, "1", undefined, "3", "4"\)/);
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: p.caller.id, rev: p.caller.rev, code: p.caller.code.replace('after', 'later') }] });
    assert.deepEqual(p.passed(), ['1', null, '3', '4']);
});

test('a call that leaves an argument out, or fills a boolean slot with a number, is refused', async () => {
    const p = await withMix();
    const before = JSON.stringify(p.target('Sprite1').blocks._blocks);
    const refused = async (from: string, to: string, message: RegExp) => {
        const code = p.caller.code.replace(from, to);
        assert.notEqual(code, p.caller.code);
        await assert.rejects(p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: p.caller.id, rev: p.caller.rev, code }] }), (e) => {
            assert.match(describeError(e), /line \d/);
            assert.match(describeError(e), message);
            return true;
        });
        assert.equal(JSON.stringify(p.target('Sprite1').blocks._blocks), before);
    };
    await refused('"1", undefined, "3", "4"', '1, 3, 4', /passes 3 argument\(s\) but the block takes 4: first, when \(boolean\), x, x#2.*undefined/);
    await refused('"1", undefined, "3", "4"', '1, undefined, 3, 4, 5', /passes 5/);
    await refused('"1", undefined, "3", "4"', '1, 3, 4, undefined', /argument 2 .* takes only a boolean block/);
    await refused('undefined', 'add(1, 2)', /takes only a boolean block/);
    await refused('say("after");', 'ifThen(1, () => {\n    say("x");\n  });', /takes only a boolean block/);
    // What the editor does accept there.
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: p.caller.id, rev: p.caller.rev, code: p.caller.code.replace('undefined', 'equals(1, 1)') }] });
});

test('calls elsewhere follow an edited definition, or the edit says which scripts it would break', async () => {
    const p = await withMix();
    const edit = (code: string) => p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: p.definition.id, rev: p.definition.rev, code }] });
    await assert.rejects(edit(p.definition.code.replace('last one', 'last')), (e) => describeError(e).includes(`script ${p.caller.id} still calls`));
    await edit(p.definition.code.replace('(first,', '(tint,').replace('say(first)', 'say(tint)'));
    assert.deepEqual(p.passed(), ['1', null, '3', '4']);
    assert.match(await p.use('read_scripts', { sprite: 'Sprite1' }), /say\(tint\)[\s\S]*undefined, "3", "4"\)|undefined, "3", "4"\)[\s\S]*say\(tint\)/);
});

test('a custom block that returns a value stays pluggable through an edit', async () => {
    const p = await open(TEMPLATE);
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [
        { code: 'define("double %s", (n) => {\n  returnValue(multiply(n, 2));\n});' },
        { code: 'whenFlagClicked(() => {\n  say(call("double %s", 21));\n  ifThen(call("double %s", 1), () => {\n    show();\n  });\n  call("double %s", 3);\n});' },
    ] });
    const returns = () => Object.values<any>(p.target('Sprite1').blocks._blocks).filter((b) => b.opcode === 'procedures_call').map((b) => String(b.mutation.return ?? '')).sort();
    assert.deepEqual(returns(), ['', '1', '2']);
    const caller = (await p.scripts('Sprite1')).find((s) => s.code.includes('21'))!;
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: caller.id, rev: caller.rev, code: caller.code.replace('21', '22') }] });
    assert.deepEqual(returns(), ['', '1', '2']);
});

/** The first edit number in a tool's answer, or the ids and revs of what it lists. */
const listed = (out: string, kind: string) => [...out.matchAll(new RegExp(`${kind} (\\S+) rev (\\S+)`, 'g'))].map(([, id, rev]) => ({ id, rev }));

test('scripts move with their comments, tidy up, and go back unless the user moved them', async () => {
    const p = await withScript('// about this\nwhenFlagClicked(() => {\n  say("hello");\n});');
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code: 'whenFlagClicked(() => {\n  hide();\n});' }] });
    const { blocks, comments } = p.target('Sprite1');
    const top = blocks.getBlock(p.script.top);
    const comment: any = Object.values(comments)[0];
    const [x, y, gap] = [top.x, top.y, comment.x - top.x];
    await p.use('arrange_scripts', { sprite: 'Sprite1', moves: [{ script: p.script.id, x: 900, y: 50 }] });
    assert.deepEqual([top.x, top.y, comment.x - top.x], [900, 50, gap]);
    assert.equal((await p.scripts('Sprite1')).find((s) => s.id === p.script.id)!.rev, p.script.rev, 'moving is no edit');
    assert.match(await p.use('read_scripts', { sprite: 'Sprite1' }), /at 900,50 size \d+x\d+/);
    await p.use('undo_edit');
    assert.deepEqual([top.x, top.y, comment.x - top.x], [x, y, gap]);

    assert.match(await p.use('arrange_scripts', { sprite: 'Sprite1', tidy: true }), /Moved 2 scripts/);
    top.x = 555;
    const other = (await p.scripts('Sprite1')).find((s) => s.id !== p.script.id)!;
    await p.use('undo_edit');
    assert.equal(top.x, 555, 'where the user put it');
    assert.ok(blocks.getBlock(other.top));
    await p.use('arrange_scripts', { sprite: 'Sprite1', moves: [{ script: p.script.id, x: 1, y: 2 }] });
    top.x = 3;
    await assert.rejects(p.use('undo_edit'), { code: 'conflict' });
    await assert.rejects(p.use('arrange_scripts', { sprite: 'Sprite1', moves: [{ script: 'a1', x: 1, y: 2 }] }), { code: 'no-script' });
});

test('comments on their own and on blocks: add, change, conflict, delete, undo', async () => {
    const p = await withScript();
    const { comments } = p.target('Sprite1');
    const out = await p.use('edit_comments', { sprite: 'Sprite1', edits: [{ text: 'TODO\nジャンプ' }, { text: 'second' }, { text: 'greets', script: p.script.id }] });
    const [free, second, attached] = Object.values<any>(comments).sort((a, b) => ['TODO\nジャンプ', 'second', 'greets'].indexOf(a.text) - ['TODO\nジャンプ', 'second', 'greets'].indexOf(b.text));
    assert.equal(attached.blockId, p.script.top);
    assert.equal(p.target('Sprite1').blocks.getBlock(p.script.top).comment, attached.id);
    assert.ok(Math.abs(free.x - second.x) >= 200 || Math.abs(free.y - second.y) >= 200, 'they do not cover each other');
    assert.equal(listed(out, 'comment').length, 3);
    const read = await p.use('read_scripts', { sprite: 'Sprite1' });
    assert.match(read, /\/\/ greets\n[\s\S]*whenFlagClicked/);
    const [, id, rev] = /comment (\S+) rev (\S+) .*\nTODO\nジャンプ/.exec(read)!;
    const note = { id, rev };

    // Moving it is not a conflict; writing in it is.
    comments[free.id].x = 5;
    await p.use('edit_comments', { sprite: 'Sprite1', edits: [{ comment: note.id, rev: note.rev, text: 'done', minimized: true }] });
    assert.deepEqual([comments[free.id].text, comments[free.id].x, comments[free.id].minimized], ['done', 5, true]);
    comments[free.id].x = 77;
    await p.use('undo_edit');
    assert.deepEqual([comments[free.id].text, comments[free.id].x], ['TODO\nジャンプ', 77]);
    comments[free.id].text = 'by hand';
    await assert.rejects(p.use('edit_comments', { sprite: 'Sprite1', edits: [{ comment: note.id, rev: note.rev, text: null }] }), (e: any) => e.code === 'conflict' && /by hand/.test(e.message));
    await assert.rejects(p.use('undo_edit'), { code: 'conflict' });

    // The comment of a block goes by the rev of its script, which is what agents see.
    const [script] = await p.scripts('Sprite1');
    const label = /@(c\d+)/.exec(script.code)![1];
    const deleted = await p.use('edit_comments', { sprite: 'Sprite1', edits: [{ comment: label, rev: script.rev, text: null }] });
    assert.equal(comments[attached.id], undefined);
    assert.equal(p.target('Sprite1').blocks.getBlock(p.script.top).comment, undefined);
    assert.equal(listed(deleted, 'script').length, 1);
    await p.use('undo_edit');
    assert.equal(comments[attached.id].text, 'greets');
});

test('monitors: show, style, move, hide, undo', async () => {
    const p = await withScript();
    const state = p.vm.runtime._monitorState;
    await p.use('create_variable', { name: 'score' });
    await p.use('create_variable', { name: 'hp', sprite: 'Sprite1' });
    await p.use('create_variable', { name: 'items', list: true });
    const shown = JSON.parse((await p.use('monitors', { changes: [
        { name: 'score', mode: 'slider', sliderMin: 1, sliderMax: 9, x: 10, y: 20 },
        { name: 'Sprite1.hp', mode: 'large' }, { name: 'items', x: 300, y: 5, width: 120, height: 150 }, { name: 'timer' }, { name: 'Sprite1.costume' },
    ] })).replace(/^.*\n/, ''));
    assert.deepEqual(shown.monitors.map((m: any) => m.name), ['score', 'Sprite1.hp', 'items', 'timer', 'Sprite1.costume']);
    p.target('Sprite1').lookupVariableByNameAndType('hp', '').value = 42;
    p.vm.runtime._step();
    p.vm.runtime._step();
    const record = (name: string) => [...state.valueSeq()].find((m: any) => Object.values(m.params ?? {}).includes(name)) as any;
    assert.equal(String(record('hp').value), '42', 'it shows the sprite\'s own variable');
    assert.deepEqual([record('score').mode, record('score').sliderMax, record('score').x], ['slider', 9, 10]);
    assert.equal(record('items').width, 120);

    await assert.rejects(p.use('monitors', { changes: [{ name: 'score', visible: false }, { name: 'items', mode: 'slider' }] }), { code: 'bad-monitor' });
    assert.equal(record('score').visible, true, 'all or nothing');
    await p.use('monitors', { changes: [{ name: 'score', x: 99 }] });
    await p.use('undo_edit');
    assert.deepEqual([record('score').x, record('score').y], [10, 20]);
    record('score').visible = false;
    await assert.rejects(p.use('undo_edit'), { code: 'conflict' });
    record('score').visible = true;
    await p.use('undo_edit');
    assert.ok([...state.valueSeq()].every((m: any) => !m.visible));
    // They are saved with the project.
    await p.use('monitors', { changes: [{ name: 'timer' }] });
    assert.ok(sb3.serialize(p.vm.runtime).monitors.some((m: any) => m.opcode === 'sensing_timer' && m.visible));
});

test('settings: change, save in the project, undo', async () => {
    const p = await withScript();
    const { runtime } = p.vm;
    const before = JSON.parse(await p.use('settings')).settings;
    assert.deepEqual([before.framerate, before.turbo, before.cloneLimit, before.stageWidth], [30, false, 300, 480]);
    await p.use('settings', { changes: { framerate: 60, turbo: true, cloneLimit: 'infinite', removeFencing: true, stageWidth: 640, username: 'tester' }, save: true });
    assert.deepEqual([runtime.frameLoop.framerate, runtime.turboMode, runtime.runtimeOptions.maxClones, runtime.runtimeOptions.fencing, runtime.stageWidth], [60, true, Infinity, false, 640]);
    assert.equal(runtime.ioDevices.userData.getUsername(), 'tester');
    const saved = runtime.findProjectOptionsComment();
    assert.match(saved.text, /"framerate":60/);
    assert.doesNotMatch(saved.text, /tester/);
    await p.use('undo_edit');
    assert.deepEqual(JSON.parse(await p.use('settings')).settings, before);
    // What stays is the id of the project.
    assert.match(runtime.findProjectOptionsComment().text, /\n\{"agentwarp":"[a-z0-9]{20}"\} \/\/ _twconfig_$/);
    assert.equal(JSON.parse(await p.use('settings')).savedInProject, false);
    for (const changes of [{ framerate: 1000 }, { turbo: 'yes' }, { username: 'a b' }, { speed: 1 }]) await assert.rejects(p.use('settings', { changes }), { code: 'bad-setting' });
});

test('a project keeps its id: through edits, stored settings, saving and loading', async () => {
    const p = await open(TEMPLATE);
    const id = async () => ((await p.call('identity')) as any).id;
    assert.equal(await id(), null, 'reading leaves no trace');
    await p.use('read_scripts', { sprite: 'Sprite1' });
    assert.equal(p.vm.runtime.findProjectOptionsComment(), null);
    await p.use('create_variable', { name: 'n' });
    const mine = await id();
    assert.match(mine, /^[a-z0-9]{20}$/);
    await p.use('create_variable', { name: 'm' });
    p.vm.setFramerate(60);
    p.vm.runtime.storeProjectOptions(); // the user's "store settings in project"
    assert.match(p.vm.runtime.findProjectOptionsComment().text, /"framerate":60/);
    assert.equal(await id(), mine);

    const dir = await mkdtemp(join(tmpdir(), 'aw-id-'));
    try {
        await saveSb3File(join(dir, 'copy.sb3'), JSON.stringify(sb3.serialize(p.vm.runtime)), new Map());
        const json = JSON.parse((await loadSb3File(join(dir, 'copy.sb3'))).projectText);
        const q = await open(TEMPLATE);
        q.target('Stage').comments = {};
        for (const [key, c] of Object.entries<any>(json.targets[0].comments)) q.target('Stage').createComment(key, null, c.text, c.x, c.y, c.width, c.height, c.minimized);
        q.vm.runtime.parseProjectOptions();
        q.vm.runtime.emit('PROJECT_LOADED');
        assert.equal(((await q.call('identity')) as any).id, mine);
        assert.equal(q.vm.runtime.frameLoop.framerate, 60, 'TurboWarp still reads its settings');
        const other: any = await q.call('newIdentity');
        assert.notEqual(other.id, mine);
        assert.match(q.vm.runtime.findProjectOptionsComment().text, /"framerate":60/);
    } finally {
        await rm(dir, { recursive: true });
    }
});

/** What the debugger addon does when it starts. */
function addDebugger(p: any) {
    const heard: any[] = [];
    for (const [name, args] of [['\u200B\u200Blog\u200B\u200B %s', ['content']], ['\u200B\u200Bwarn\u200B\u200B %s', ['content']], ['\u200B\u200Berror\u200B\u200B %s', ['content']], ['\u200B\u200Bbreakpoint\u200B\u200B', []], ['\u200B\u200Bstart timer\u200B\u200B %s', ['label']], ['\u200B\u200Bstop timer\u200B\u200B %s', ['label']]] as any) {
        p.vm.addAddonBlock({ procedureCode: name, arguments: args, callback: (a: any) => heard.push([name, a.content]) });
    }
    return heard;
}

test('debugger: agents write its blocks and read what they log', async () => {
    const p = await withScript();
    // Off until someone turns it on.
    await assert.rejects(p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code: 'whenFlagClicked(() => {\n  call("debugger: breakpoint");\n});' }] }), /debugger addon is off/);
    let heard: any[] = [];
    p.live.pauser = { isPaused: () => false, setPaused() {}, enableDebugger: () => setTimeout(() => { heard = addDebugger(p); }, 30) };
    assert.doesNotMatch(await p.use('debugger', { action: 'on' }), /addon is off/);
    const code = 'whenFlagClicked(() => {\n  repeat(3, () => {\n    call("debugger: log %s", xPosition());\n  });\n  call("debugger: error %s", "stop");\n  call("debugger: breakpoint");\n});';
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code }] });
    const mine = (await p.scripts('Sprite1')).find((s) => s.code.includes('debugger'))!;
    assert.match(mine.code, /call\("debugger: log %s", xPosition\(\)\)/);
    assert.ok(Object.values<any>(p.target('Sprite1').blocks._blocks).some((b) => b.mutation?.proccode === '\u200B\u200Blog\u200B\u200B %s' && b.mutation.argumentids === '["arg0"]'));
    // Writing it back changes nothing, like any script.
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: mine.id, rev: mine.rev, code: mine.code.replace('"stop"', '"halt"') }] });
    p.vm.greenFlag();
    for (let i = 0; i < 8; i++) p.vm.runtime._step();
    const out = await p.use('debugger', { action: 'logs' });
    assert.match(out, /"type":"log","text":"0"/);
    assert.match(out, /"count":3/);
    assert.match(out, /"type":"error","text":"halt"/);
    assert.match(out, /"type":"breakpoint"/);
    assert.equal(heard.length, 5, 'the debugger window gets them as well');
    const { next } = JSON.parse(out.split('\n')[0]);
    assert.match(await p.use('debugger', { action: 'logs', since: next }), /No logs/);
    await assert.rejects(p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code: 'whenFlagClicked(() => {\n  call("debugger: log %s");\n});' }] }), /passes 0 argument/);
    await assert.rejects(p.use('debugger', { action: 'step' }), { code: 'no-debugger' });
});

/** Stands in for the browser half of loading: runs the code and registers what it makes, as the VM does. */
function browserLoads(p: any, asked: string[], allow = () => true) {
    const manager = p.vm.extensionManager;
    manager.securityManager.canLoadExtensionFromProject = async (url: string) => { asked.push(url); return allow(); };
    manager.loadExtensionURL = async (url: string) => {
        if (manager.isBuiltinExtension(url)) return manager.loadExtensionIdSync(url);
        if (manager.isExtensionURLLoaded(url)) return;
        const made: any[] = [];
        new Function('Scratch', decodeURIComponent(url.slice(url.indexOf(',') + 1)))({ extensions: { register: (e: any) => made.push(e) } });
        const worker = manager.nextExtensionWorker++;
        for (const extension of made) {
            const name = `unsandboxed.${worker}.${extension.getInfo().id}`;
            const dispatch = require('scratch-vm/src/dispatch/central-dispatch');
            dispatch.setServiceSync(name, extension);
            manager.registerExtensionServiceSync(name);
            manager._loadedExtensions.set(extension.getInfo().id, name);
        }
        manager.workerURLs[worker] = url;
    };
}

const EXTENSION = (factor: number, extra = '') => `Scratch.extensions.register(new class {
  getInfo () { return {id: 'e2ecalc', name: 'Calc', blocks: [
    {opcode: 'times', blockType: 'reporter', text: 'scale [N] by [MODE]', arguments: {N: {type: 'number', defaultValue: 5}, MODE: {type: 'string', menu: 'modes'}}},
    {opcode: 'both', blockType: 'conditional', text: 'do', branchCount: 1},
    ${extra}
  ], menus: {modes: {acceptReporters: true, items: ['a', 'b']}}}; }
  times ({N, MODE}) { return N * ${factor} + MODE; }
  both () { return true; }
  old () {}
}());`;

test('extensions: add your own, use its blocks, load a new version, ask the user every time', async () => {
    const p = await withScript();
    const asked: string[] = [];
    let allowed = false;
    browserLoads(p, asked, () => allowed);
    const folder = await mkdtemp(join(tmpdir(), 'agentwarp-'));
    const file = join(folder, 'calc.js');
    try {
        await writeFile(file, EXTENSION(2, "{opcode: 'old', blockType: 'command', text: 'old'},"));
        await assert.rejects(p.use('add_extension', { file }), { code: 'denied' });
        assert.equal(p.vm.runtime._blockInfo.some((c: any) => c.id === 'e2ecalc'), false);
        allowed = true;
        const added = await p.use('add_extension', { file });
        assert.match(added, /Added Calc \(e2ecalc\)/);
        assert.match(added, /block\("e2ecalc_times", \{ inputs: \{ "N": 5, "MODE": "" \} \}\)/);

        const code = 'whenFlagClicked(() => {\n  block("e2ecalc_both", { inputs: { "SUBSTACK": () => {\n    say(block("e2ecalc_times", { inputs: { "N": 21, "MODE": "b" } }));\n  } } });\n  block("e2ecalc_old");\n});';
        await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code }] });
        const mine = (await p.scripts('Sprite1')).find((s) => s.code.includes('e2ecalc'))!;
        assert.match(mine.code, /block\("e2ecalc_times", \{ inputs: \{ "N": 21, "MODE": "b" \} \}\)/);
        const menu: any = Object.values<any>(p.target('Sprite1').blocks._blocks).find((b) => b.opcode === 'e2ecalc_menu_modes');
        assert.deepEqual([menu.shadow, menu.fields.modes.value], [true, 'b']);
        await assert.rejects(p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: mine.id, rev: mine.rev, code: mine.code.replace('"b"', '"zzz"') }] }), /zzz/);
        const says: string[] = [];
        p.vm.runtime.on('SAY', (_: any, __: string, what: string) => says.push(String(what)));
        const run = () => { p.vm.greenFlag(); for (let i = 0; i < 3; i++) p.vm.runtime._step(); return says.at(-1); };
        assert.equal(run(), '42b');

        await writeFile(file, EXTENSION(3));
        const updated = await p.use('add_extension', { file });
        assert.match(updated, /Updated Calc/);
        assert.match(updated, /Sprite1 still uses e2ecalc_old/);
        assert.equal(p.vm.runtime._blockInfo.filter((c: any) => c.id === 'e2ecalc').length, 1);
        assert.equal(run(), '63b');
        assert.equal(asked.length, 3, 'new code is a new question');

        // The project carries the new version.
        const url = p.vm.extensionManager.getExtensionURLs().e2ecalc;
        assert.match(decodeURIComponent(url), /N \* 3/);
        assert.match(await p.use('extensions'), /"custom code"[\s\S]*e2ecalc_times/);
        assert.match(await p.use('add_extension', { extension: 'pen' }), /Pen/);
        for (const extension of ['http://localhost:8000/x.js', 'http://']) await assert.rejects(p.use('add_extension', { extension }), { code: 'bad-extension' });
        await writeFile(file, 'throw new Error("broken")');
        await assert.rejects(p.use('add_extension', { file }), /broken/);
        assert.equal(run(), '63b', 'the version that worked stays');
    } finally {
        await rm(folder, { recursive: true });
    }
});

test('a number that became text when the script was drawn again is not an edit', async () => {
    const p = await withScript();
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code: 'whenFlagClicked(() => {\n  moveSteps(7);\n});' }] });
    const mine = (await p.scripts('Sprite1')).find((s) => s.code.includes('7'))!;
    const numbers = Object.values<any>(p.target('Sprite1').blocks._blocks).filter((b) => b.fields.NUM && String(b.fields.NUM.value) === '7');
    assert.equal(numbers.length, 1);
    for (const value of [7, '7']) {
        numbers[0].fields.NUM.value = value;
        p.target('Sprite1').blocks.resetCache();
        assert.equal((await p.scripts('Sprite1')).find((s) => s.id === mine.id)!.rev, mine.rev);
    }
    numbers[0].fields.NUM.value = '8';
    await assert.rejects(p.use('undo_edit', {}), { code: 'conflict' });
    numbers[0].fields.NUM.value = 7;
    await p.use('undo_edit', {});
});

test('search finds a name in every sprite, and what each script does with it', async () => {
    const p = await open(TEMPLATE);
    await p.use('create_variable', { name: 'score' });
    await p.use('create_variable', { name: 'score max' });
    await p.use('create_sprite', { name: 'Cat', svg: '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><rect width="9" height="9"/></svg>' });
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [
        { code: 'whenFlagClicked(() => {\n  setVariableTo(vars.score, 0);\n  forever(() => {\n    ifThen(greaterThan(vars.score, 9), () => {\n      broadcast("Won");\n    });\n  });\n});' },
        { code: 'define("jump %n", { warp: false }, (height = 10) => {\n  changeY(height);\n  call("jump %n", 1);\n});' },
    ] });
    const cat = await p.use('edit_scripts', { sprite: 'Cat', edits: [{ code: 'whenBroadcastReceived("Won", () => {\n  say(join("points: ", vars.score));\n});' }] });
    const id = /script (a\d+) rev/.exec(cat)![1];

    const found = await p.use('search_project', { find: 'score' });
    assert.match(found, /^variable "score" \(all sprites\)$/m);
    assert.match(found, /^ {2}set in Sprite1 script a\d+: setVariableTo\(vars\.score, "0"\);$/m);
    assert.match(found, /^ {2}read in Sprite1 script a\d+: ifThen\(.*vars\.score.*\);$/m, 'one line, without what is inside');
    assert.match(found, new RegExp(`^ {2}read in Cat script ${id}: say\\(join\\("points: ", vars\\.score\\)\\);$`, 'm'));
    assert.match(found, /Names that contain it: variable "score max"/);
    assert.match(await p.use('search_project', { find: 'score max' }), /no script uses it/);

    const message = await p.use('search_project', { find: 'won', kind: 'message' });
    assert.match(message, /sent in Sprite1 script/);
    assert.match(message, new RegExp(`received in Cat script ${id}`));
    assert.match(await p.use('search_project', { find: 'jump', kind: 'block' }), /defined in Sprite1[^]*called in Sprite1/);
    assert.match(await p.use('search_project', { find: 'points:' }), new RegExp(`^In the code:\\n {2}Cat script ${id}: say`, 'm'));
    assert.match(await p.use('search_project', { find: 'nowhere' }), /Nothing in the project contains "nowhere"/);
    await assert.rejects(p.use('search_project', { find: ' ' }), /Give a name/);
});

test('an edit is checked against the whole project, and only what it caused is reported', async () => {
    const p = await open(TEMPLATE);
    const edit = (sprite: string, ...edits: any[]) => p.use('edit_scripts', { sprite, edits });
    await p.use('create_sprite', { name: 'Cat', svg: '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><rect width="9" height="9"/></svg>' });
    const sent = await edit('Sprite1', { code: 'whenFlagClicked(() => {\n  broadcast("go");\n});' });
    const [, id, rev] = /script (a\d+) rev (\S+):/.exec(sent)!;
    assert.match(sent, new RegExp(`check: message "go" is sent, but no script receives it \\(Sprite1 script ${id}\\)`));
    const received = await edit('Cat', { code: 'whenBroadcastReceived("GO", () => {\n  show();\n});' });
    assert.match(received, /check: nothing in the project was left unconnected/, 'connected across sprites, whatever the case');
    // Taking the last sender away breaks the other sprite.
    assert.match(await edit('Sprite1', { script: id, rev, code: null }), /check: a script waits for message "go", but nothing sends it \(Cat script a\d+\)/);
    assert.match(await edit('Sprite1', { code: HELLO }), /nothing in the project/, 'old problems are not repeated');

    await p.use('create_variable', { name: 'speed' });
    assert.match(await edit('Sprite1', { code: 'whenFlagClicked(() => {\n  moveSteps(vars.speed);\n});' }), /check: variable "speed" is read, but no script sets it/);
    assert.match(await edit('Cat', { code: 'whenFlagClicked(() => {\n  setVariableTo(vars.speed, 3);\n});' }), /nothing in the project/);

    assert.match(await edit('Sprite1', { code: 'define("spin", { warp: false }, () => {\n  turnRight(5);\n  call("spin");\n});' }), /check: custom block "spin" is defined, but nothing calls it/);
    assert.match(await edit('Sprite1', { code: 'whenFlagClicked(() => {\n  call("spin");\n});' }), /nothing in the project/);
    assert.match(await edit('Sprite1', { code: 'script(() => {\n  moveSteps(10);\n});' }), /check: this script has no hat block/);
    assert.match(await edit('Sprite1', { code: 'whenStartAsClone(() => {\n  show();\n});' }), /check: a script waits for clones, but nothing makes a clone of Sprite1/);
    assert.match(await edit('Cat', { code: 'whenFlagClicked(() => {\n  createCloneOf("Sprite1");\n});' }), /nothing in the project/);

    // With names made while running, any message may be meant.
    await edit('Cat', { code: 'whenFlagClicked(() => {\n  broadcast(join("level ", 1));\n});' });
    assert.match(await edit('Sprite1', { code: 'whenBroadcastReceived("level 1", () => {\n  show();\n});' }), /nothing in the project/);
});

test('rewriting any script of a real project as it is reports nothing, and every use has a place', async () => {
    for (const file of ['eval/fixtures/platformer-853110869.sb3', 'eval/fixtures/lightcube-134430880.sb3']) {
        const p = await open(file);
        const target = p.vm.runtime.targets.find((t: any) => t.isOriginal && !t.isStage && t.blocks._scripts.length);
        const [script] = await p.scripts(target.getName());
        assert.match(await p.use('edit_scripts', { sprite: target.getName(), edits: [{ script: script.id, rev: script.rev, code: script.code }] }), /check: nothing in the project/, file);
        const names = Object.values<any>(p.target('Stage').variables).map((v) => v.name);
        for (const name of names.slice(0, 10)) assert.doesNotMatch(await p.use('search_project', { find: name }), /undefined|script a\d+: $/m, `${file} ${name}`);
    }
});

/** Slots with nothing to type in: under a reporter, or empty. */
function holes(vm: any): string[] {
    const found: string[] = [];
    for (const t of vm.runtime.targets) {
        const blocks = t.blocks._blocks;
        for (const b of Object.values<any>(blocks)) {
            if (b.shadow) continue;
            const names = b.opcode === 'procedures_call'
                ? JSON.parse(b.mutation.argumentids).filter((_: string, i: number) => [...b.mutation.proccode.matchAll(/%([snb])/g)][i][1] !== 'b')
                : ((catalog.blocks as any)[b.opcode]?.inputs ?? []).filter((i: any) => i.shadowOpcode).map((i: any) => i.name);
            for (const name of names) if (!blocks[b.inputs[name]?.shadow]?.shadow) found.push(`${t.getName()} ${b.opcode}.${name}`);
        }
    }
    return found;
}

const SLOTS = `define("move %s at %n if %b", (a, n, yes) => {
  say(a);
});
whenFlagClicked(() => {
  call("move %s at %n if %b", itemOfList(3, lists.things), vars.count, greaterThan(vars.count, 1));
  call("move %s at %n if %b", "typed", 5, greaterThan(1, 2));
  goToXY(vars.count, vars.count + random(1, 2) * 3);
  say(join(vars.count, join("a", "b")));
  goTo(join("a", "b"));
  switchCostumeTo(vars.count);
  startSound(join("a", "b"));
  broadcast(join("a", "b"));
  wait(itemOfList(vars.count, lists.things));
  repeat(vars.count, () => { createCloneOf(join("a", "b")); });
  addToList(answer(), lists.things);
});`;

test('slots: whatever is pulled out of a block, there is something to type in', async () => {
    const p = await open(TEMPLATE, { blockSpecs: {} }); // What the edit itself writes, without the app's safety net.
    await p.use('create_variable', { name: 'count', global: true });
    await p.use('create_variable', { name: 'things', list: true, global: true });
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code: SLOTS }] });
    assert.deepEqual(holes(p.vm), []);

    // What was typed stays under what takes its place.
    const script = (await p.scripts('Sprite1')).find((s) => s.code.includes('typed'))!;
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: script.id, rev: script.rev, code: script.code.replace('"typed", 5', 'vars.count, round(2)').replace('goToXY(vars.count', 'goToXY(round(1)') }] });
    assert.deepEqual(holes(p.vm), []);
    const { _blocks: blocks } = p.target('Sprite1').blocks as any;
    const under = Object.values<any>(blocks).filter((b) => b.opcode === 'procedures_call').flatMap((b) => Object.values<any>(b.inputs).map((i) => i.shadow && Object.values<any>(blocks[i.shadow].fields)[0].value));
    assert.ok(under.includes('typed') && under.map(String).includes('5'), JSON.stringify(under));
});

test('slots: a project that lacks them gets them when it is opened, edited or undone, and runs as before', async () => {
    const p = await open(TEMPLATE);
    await p.use('create_variable', { name: 'count', global: true });
    await p.use('create_variable', { name: 'things', list: true, global: true });
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code: SLOTS }] });
    const json = JSON.parse(p.vm.toJSON());
    const read = async () => (await p.scripts('Sprite1')).map((s) => s.code.replace(/^\/\/ @.*\n/, ''));
    const code = await read();
    let broken = 0;
    for (const t of json.targets) for (const b of Object.values<any>(t.blocks)) for (const [name, i] of Object.entries<any>(b.inputs ?? {})) {
        if (i[0] !== 3) continue;
        b.inputs[name] = broken++ % 2 ? [2, i[1]] : [1, i[1]]; // Both ways that files have it.
        if (typeof i[2] === 'string') delete t.blocks[i[2]];
    }
    assert.ok(broken > 12);
    let changed = 0;
    p.vm.runtime.on('PROJECT_CHANGED', () => changed++);
    for (const t of json.targets) t.sounds = [];
    await p.vm.loadProject(JSON.stringify(json));
    assert.deepEqual(holes(p.vm), []);
    assert.deepEqual(await read(), code, 'reads the same');
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(changed > 0, 'there is something to save');

    // Nothing left to do the next time, so revisions stay valid.
    const before = p.vm.toJSON();
    p.vm.emitWorkspaceUpdate();
    assert.equal(p.vm.toJSON(), before);

    // A hole that appeared in the meantime is gone with the next edit of its script, and with its undo.
    const blocks = p.target('Sprite1').blocks._blocks as any;
    const call: any = Object.values<any>(blocks).find((b) => b.opcode === 'procedures_call');
    const [arg] = Object.values<any>(call.inputs);
    delete blocks[arg.shadow];
    arg.shadow = null;
    p.target('Sprite1').blocks.resetCache();
    const script = (await p.scripts('Sprite1')).find((s) => s.code.includes('typed'))!;
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: script.id, rev: script.rev, code: script.code.replace('"typed"', '"again"') }] });
    assert.deepEqual(holes(p.vm), []);
    await p.use('undo_edit');
    assert.deepEqual(holes(p.vm), []);
});

test('slots: an empty one stays empty', async () => {
    const p = await withScript('whenFlagClicked(() => {\n  say("hello");\n  goTo("_random_");\n});');
    const json = JSON.parse(p.vm.toJSON());
    for (const b of Object.values<any>(json.targets[1].blocks)) if (/looks_say|motion_goto$/.test(b.opcode)) b.inputs = {};
    for (const t of json.targets) t.sounds = [];
    await p.vm.loadProject(JSON.stringify(json));
    assert.deepEqual(holes(p.vm), []);
    assert.match((await p.scripts('Sprite1'))[0].code, /say\(""\);\n\s*goTo\(""\)/);
});

test('blocks agents write have the same form as those made in the editor', async () => {
    const p = await open(TEMPLATE, { blockSpecs: {} });
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [
        { code: 'define("go %s %n", { warp: true }, (a, n) => {\n  say(a);\n});' },
        { code: 'whenFlagClicked(() => {\n  call("go %s %n", 13.5, 5);\n  goToXY(add(1, 2), 0);\n});' },
    ] });
    const blocks: any[] = Object.values(JSON.parse(p.vm.toJSON()).targets[1].blocks);
    const call = blocks.find((b) => b.opcode === 'procedures_call');
    assert.equal(call.mutation.warp, 'true', 'as its definition says');
    assert.deepEqual(Object.values(call.inputs), [[1, [10, '13.5']], [1, [4, 5]]], 'any text can be typed over a number in %s');
    assert.equal(typeof blocks.find((b) => b.opcode === 'motion_gotoxy').inputs.X[2][1], 'string');
});

test('an argument outside its custom block stays a block', async () => {
    const p = await withScript();
    const json = JSON.parse(p.vm.toJSON());
    const { blocks } = json.targets[1];
    const [id, say] = Object.entries<any>(blocks).find(([, b]) => b.opcode === 'looks_say')!;
    say.inputs.MESSAGE = [3, 'stray', say.inputs.MESSAGE[1]];
    blocks.stray = { opcode: 'argument_reporter_string_number', next: null, parent: id, inputs: {}, fields: { VALUE: ['x1', null] }, shadow: false, topLevel: false };
    json.targets[1].sounds = json.targets[0].sounds = [];
    await p.vm.loadProject(JSON.stringify(json));
    const [script] = await p.scripts('Sprite1');
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code: script.code.replace(/^\/\/ @.*\n/, '') }, { script: script.id, rev: script.rev, code: script.code.replace('say(', 'think(') }] });
    const now = Object.values<any>(p.target('Sprite1').blocks._blocks);
    assert.equal(now.filter((b) => b.opcode === 'argument_reporter_string_number' && !b.shadow && b.fields.VALUE.value === 'x1').length, 2);
});

test('two definitions of one custom block do not keep other scripts from being edited', async () => {
    const p = await open(TEMPLATE);
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code: 'define("go %s", (a) => {\n  say(a);\n});' }, { code: HELLO }] });
    const json = JSON.parse(p.vm.toJSON());
    const { blocks } = json.targets[1];
    // Copied by hand: the same with other ids.
    const copy = JSON.parse(JSON.stringify(blocks));
    for (const id of Object.keys(copy)) {
        let top = id;
        while (copy[top].parent) top = copy[top].parent;
        if (copy[top].opcode !== 'procedures_definition') continue;
        const again = (x: any): any => (typeof x === 'string' && x in copy ? `${x}2` : Array.isArray(x) ? x.map(again) : x);
        const b = copy[id];
        blocks[`${id}2`] = { ...b, next: again(b.next), parent: again(b.parent), inputs: Object.fromEntries(Object.entries(b.inputs).map(([k, v]) => [k, again(v)])) };
    }
    json.targets[1].sounds = json.targets[0].sounds = [];
    await p.vm.loadProject(JSON.stringify(json));
    const scripts = await p.scripts('Sprite1');
    assert.equal(scripts.filter((s) => s.code.includes('define(')).length, 2);
    const hello = scripts.find((s) => s.code.includes('hello'))!;
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ script: hello.id, rev: hello.rev, code: hello.code.replace('hello', 'bye') }] });
    assert.equal((await p.scripts('Sprite1')).filter((s) => /define\(|bye/.test(s.code)).length, 3);
});

test('what no editor would leave behind is put right when a project is opened, and only that', async () => {
    const p = await open(TEMPLATE);
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [
        { code: 'define("go %s", { warp: true }, (a) => {\n  say(a);\n});' },
        { code: 'whenFlagClicked(() => {\n  call("go %s", "5");\n  wait(1);\n  moveSteps(2);\n});' },
    ] });
    const json = JSON.parse(p.vm.toJSON());
    json.targets[1].sounds = json.targets[0].sounds = [];
    const good = JSON.stringify(json);
    const { blocks } = json.targets[1];
    const find = (opcode: string): [string, any] => Object.entries<any>(blocks).find(([, b]) => b.opcode === opcode)!;
    const [callId, call] = find('procedures_call');
    call.mutation.warp = 'false';
    call.inputs[Object.keys(call.inputs)[0]] = [1, [4, '5']];
    find('control_wait')[1].inputs.DURATION = [1, [10, '1']];
    find('motion_movesteps')[1].inputs.STEPS = [1, [10, 'two']]; // Not a number, so it stays.
    const block = { next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: false };
    blocks.left = { ...block, opcode: 'operator_add', parent: callId, inputs: { NUM1: [3, 'left2', [4, '']], NUM2: [1, [4, '1']] } };
    blocks.left2 = { ...block, opcode: 'sensing_answer', parent: 'left' };
    blocks.lost = { ...block, opcode: 'looks_hide' };
    blocks.name = { ...block, opcode: 'argument_reporter_string_number', fields: { VALUE: ['old', null] }, parent: find('procedures_prototype')[0], shadow: true };
    await p.vm.loadProject(JSON.stringify(json));
    const { _blocks: live } = p.target('Sprite1').blocks as any;
    assert.deepEqual(['left', 'left2', 'lost', 'name'].map((id) => id in live), [false, false, true, true]);
    const now = JSON.parse(p.vm.toJSON()).targets[1].blocks;
    const nowCall: any = Object.values<any>(now).find((b) => b.opcode === 'procedures_call');
    assert.equal(nowCall.mutation.warp, 'true');
    assert.deepEqual(Object.values(nowCall.inputs), [[1, [10, '5']]]);
    const inputs = (opcode: string) => Object.values<any>(Object.values<any>(now).find((b) => b.opcode === opcode).inputs)[0];
    assert.deepEqual(inputs('control_wait'), [1, [5, '1']]);
    assert.deepEqual(inputs('motion_movesteps'), [1, [10, 'two']]);

    await p.vm.loadProject(good);
    assert.deepEqual(JSON.parse(p.vm.toJSON()).targets[1].blocks, JSON.parse(good).targets[1].blocks, 'nothing to put right, nothing changed');
});
