/**
 * Background tests of a project, without the window: the clock that moves frame by frame, and play() on it.
 * In its own file, because the clock of this process is replaced.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { installVirtualTime } from '../../../apps/desktop/src-renderer-webpack/editor/tester/virtual-time.mjs';
import { SilentAudio } from '../../../apps/desktop/src-renderer-webpack/editor/tester/silent-audio.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
// The test runner needs the real clock, so this only replaces what scratch-vm and the live editor look up.
const scope: any = { performance: {  now: performance.now.bind(performance) }, setTimeout, clearTimeout, setInterval, clearInterval, Date, MessageChannel };
const time = installVirtualTime(scope);

const frame = { frameLength: () => 1000 / 60, step: () => {} };

test('time moves by frames and stands still in between', async () => {
    await time.load(async () => {});
    const begin = scope.performance.now();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(scope.performance.now(), begin);
    let steps = 0;
    const real = performance.now();
    const { result, frames } = await time.run(() => new Promise<string>((resolve) => scope.setTimeout(resolve, 10_000, 'done')), { ...frame, step: () => { steps++; } });
    assert.equal(result, 'done');
    assert.ok(Math.abs(scope.performance.now() - begin - 10_000) <= 1);
    assert.ok(Math.abs(steps - 600) <= 1, `${steps} frames`);
    assert.equal(frames!.length, steps);
    assert.ok(performance.now() - real < 5000, 'faster than watching it');
});

test('timers run in order, repeat and can be cancelled', async () => {
    const seen: string[] = [];
    await time.run(() => new Promise<void>((resolve) => {
        scope.setTimeout(() => seen.push('b'), 20);
        scope.setTimeout(() => seen.push('a'), 10);
        scope.clearTimeout(scope.setTimeout(() => seen.push('never'), 15));
        const every = scope.setInterval(() => {
            seen.push('tick');
            if (seen.filter((s) => s === 'tick').length === 3) scope.clearInterval(every);
        }, 25);
        scope.setTimeout(resolve, 200);
    }), frame);
    assert.deepEqual(seen, ['a', 'b', 'tick', 'tick', 'tick']);
});

test('a script that waits for the frame to pass sees it pass, and no more', async () => {
    let longest = 0;
    await time.run(() => new Promise<void>((resolve) => scope.setTimeout(resolve, 40)), {
        ...frame,
        step: () => {
            const from = scope.Date.now();
            const real = performance.now();
            while (scope.Date.now() - from < 12) assert.ok(performance.now() - real < 1000);
            const slow = performance.now() + 30;
            while (performance.now() < slow);
            longest = Math.max(longest, scope.Date.now() - from);
        },
    });
    assert.ok(longest <= 17, `${longest} ms in one frame`);
});

test('a test that computes for too long is given up', async () => {
    const { late } = await time.run(() => new Promise<void>(() => {}), { ...frame, limit: 50 });
    assert.equal(late, true);
});

test('sounds that nobody hears take their time', async () => {
    const realTimeout = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    Object.assign(globalThis, { setTimeout: scope.setTimeout, clearTimeout: scope.clearTimeout });
    try {
        const audio = new SilentAudio();
        const bank = audio.createBank();
        const player = await audio.decodeSoundPlayer({ rate: 48000, sampleCount: 96000 });
        bank.addSoundPlayer(player);
        const target = { id: 't' };
        const begin = scope.performance.now();
        await time.run(() => bank.playSound(target, player.id), frame);
        const took = scope.performance.now() - begin;
    assert.ok(Math.abs(took - 2000) <= 1, `${took}`);
        await time.run(() => {
            const playing = bank.playSound(target, player.id);
            bank.stopAllSounds(target);
            return playing;
        }, frame);
        assert.ok(scope.performance.now() - begin - took <= 1, 'stopping ends the wait');
        assert.equal(+audio.audioContext.createGain().gain.value, 0);
    } finally {
        Object.assign(globalThis, { setTimeout: realTimeout, clearTimeout: realClear });
    }
});

test('the project for a test: values and one script of its own', async () => {
    const { createHeadlessVM, loadProjectHeadless } = await import('../../../tools/vmrun/lib/harness.mjs');
    const { LiveEditor } = await import('../../../apps/desktop/src-renderer-webpack/editor/gui/live/live-core.mjs');
    const sb3 = createRequire(new URL('../../../tools/vmrun/package.json', import.meta.url))('scratch-vm/src/serialization/sb3');
    const { createTools } = await import('../tools.ts');
    const open = async (input: any) => {
        const { vm } = createHeadlessVM();
        await loadProjectHeadless(vm, input);
        return { vm, live: new LiveEditor({ vm, sb3, busyTimeout: 300 }) as any };
    };
    const editor = await open(await readFile(`${ROOT}packages/cli/template.sb3`));
    let copy: any;
    const loads: any[] = [];
    const call = async (method: string, params: any = {}) => {
        if (method !== 'test') return editor.live.call(method, JSON.parse(JSON.stringify(params)));
        if (params.fresh) {
            editor.vm.serializeAssets = () => [];
            const project = await editor.live.call('copy', {});
            loads.push(project.version);
            copy = await open(await readFile(`${ROOT}packages/cli/template.sb3`));
            // Only scripts and values differ in this test, so it can be laid over the same template.
            const json = JSON.parse(project.json);
            for (const t of json.targets) {
                const target = copy.vm.runtime.targets.find((x: any) => x.getName() === t.name);
                for (const [id, [name, value]] of Object.entries<any>(t.variables)) { target.createVariable(id, name, '', false); target.variables[id].value = value; }
                for (const [id, [name, value]] of Object.entries<any>(t.lists)) { target.createVariable(id, name, 'list', false); target.variables[id].value = value; }
                for (const b of Object.values(sb3.deserializeBlocks(t.blocks))) target.blocks.createBlock(b);
            }
        }
        const { script, ...rest } = params.params ?? {};
        if (script) rest.script = (await copy.live.call('apply', { sprite: script.sprite, ops: script.ops, variables: [] })).scripts[0].top;
        const pump = setInterval(() => copy.vm.runtime._step(), 1);
        try {
            return await copy.live.call(params.method, rest);
        } finally {
            clearInterval(pump);
        }
    };
    const tools = new Map(createTools(call as any).map((t) => [t.name, t]));
    const use = async (name: string, args: any = {}) => (await tools.get(name)!.run(args)).map((c: any) => c.text).join('\n');
    await use('create_variable', { name: 'n' });
    await use('create_variable', { name: 'items', list: true });
    await use('edit_scripts', { sprite: 'Sprite1', edits: [{ code: 'define("double %s", { warp: true }, (x) => {\n  setVariableTo(vars.n, multiply(x, 2));\n});' }] });
    const scripts = await use('read_scripts', { sprite: 'Sprite1' });

    const out = await use('play', {
        run: { sprite: 'Sprite1', code: 'whenFlagClicked(() => {\n  call("double %s", itemOfList(3, lists.items));\n});' },
        set: { items: { 3: 21 } }, watch: ['n', 'items'], steps: [{ until: 'n = 42', timeout: 2000 }],
    });
    assert.doesNotMatch(out, /STOPPED/, out);
    assert.match(out, /"n":42,"items":\["","",21\]/);
    assert.equal(await use('read_scripts', { sprite: 'Sprite1' }), scripts, 'the open project does not get the script');
    assert.match(await use('inspect', { names: ['n'] }), /"n": 0/);
    assert.match(await use('inspect', { where: 'test', names: ['n'] }), /"n": 42/);
    await assert.rejects(use('play', { where: 'editor', set: { n: 1 } }), /only for background tests/);
    await assert.rejects(use('play', { run: { sprite: 'Sprite1', code: 'x' }, start: true }), /either start or run/);
    await assert.rejects(use('play', { start: true, set: { nobody: 1 } }), /no variable called/);
    const [before] = loads.slice(-1);
    assert.equal((await editor.live.call('copy', { version: before })).same, true);
    await use('create_variable', { name: 'another' });
    assert.ok(!(await editor.live.call('copy', { version: before })).same);
});

test('a click of the user on the flag or stop ends a test on their stage', async () => {
    const { createHeadlessVM, loadProjectHeadless } = await import('../../../tools/vmrun/lib/harness.mjs');
    const { LiveEditor } = await import('../../../apps/desktop/src-renderer-webpack/editor/gui/live/live-core.mjs');
    const { vm } = createHeadlessVM();
    await loadProjectHeadless(vm, await readFile(`${ROOT}packages/cli/template.sb3`));
    const live: any = new LiveEditor({ vm, sb3: null as any });
    const pump = setInterval(() => vm.runtime._step(), 1);
    try {
        setTimeout(() => vm.stopAll(), 60);
        const { stopped } = await live.call('play', { start: false, steps: [{ wait: 1000 }] });
        assert.match(stopped, /clicked stop/);
        setTimeout(() => vm.runtime.stopAll(), 20);
        assert.equal((await live.call('play', { steps: [{ wait: 80 }] })).stopped, null, 'the project may stop itself');
    } finally {
        clearInterval(pump);
    }
});
