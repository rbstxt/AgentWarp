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

async function open(file: string) {
    const { vm, clock } = createHeadlessVM();
    await loadProjectHeadless(vm, await readFile(`${ROOT}${file}`));
    vm.runtime.storage = storage;
    let edits = 0;
    const live = new LiveEditor({ vm, sb3, busyTimeout: 300, onJournal: (n: number) => { edits = n; } });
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
        const out = await p.use('play', { start: true, watch: ['score', 'Sprite1.x', 'Sprite1.y'], every: 20, steps: [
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

        const failed = await p.use('play', { steps: [{ keyDown: 'right' }, { until: 'score > 99', timeout: 100 }, { key: 'space' }] });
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
    ] as const) await assert.rejects(p.use('play', args), message);
    assert.equal(p.vm.runtime.ioDevices.keyboard.getLastKeyPressed(), '');
});

test('play answers a question, and stops when there is none', async () => {
    const p = await open(TEMPLATE);
    await p.use('edit_scripts', { sprite: 'Sprite1', edits: [{ code: 'whenFlagClicked(() => {\n  askAndWait("name?");\n  say(answer());\n});' }] }).catch((e: any) => { throw new Error(describeError(e)); });
    const stop = running(p);
    try {
        const out = await p.use('play', { start: true, steps: [{ wait: 50 }, { answer: 'cat' }, { wait: 50 }, { answer: 'again' }] });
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
        await p.use('add_sound', { sprite: 'Sprite1', file: join(dir, 'jump.wav') });
        assert.deepEqual(sounds(), [...had, 'jump']);
        await assert.rejects(p.use('add_sound', { sprite: 'Sprite1', file: join(dir, 'jump.wav') }), { code: 'exists' });
        await assert.rejects(p.use('add_sound', { file: join(dir, 'notes.txt') }), { code: 'bad-file' });
        await assert.rejects(p.use('write_costume', { file: join(dir, 'notes.txt') }), { code: 'bad-file' });
        await assert.rejects(p.use('write_costume', { file: 'star.svg' }), { code: 'bad-file' });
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
    assert.match(p.caller.code, /, 1, undefined, 3, 4\)/);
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
    await refused('1, undefined, 3, 4', '1, 3, 4', /passes 3 argument\(s\) but the block takes 4: first, when \(boolean\), x, x#2.*undefined/);
    await refused('1, undefined, 3, 4', '1, undefined, 3, 4, 5', /passes 5/);
    await refused('1, undefined, 3, 4', '1, 3, 4, undefined', /argument 2 .* takes only a boolean block/);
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
    assert.match(await p.use('read_scripts', { sprite: 'Sprite1' }), /say\(tint\)[\s\S]*undefined, 3, 4\)|undefined, 3, 4\)[\s\S]*say\(tint\)/);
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
