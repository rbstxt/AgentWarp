/** What the agent sees is what is there: centers of costumes, and pictures. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHeadlessVM, loadProjectHeadless } from '../../../tools/vmrun/lib/harness.mjs';
import { createTools } from '../tools.ts';
import { LiveEditor } from '../../../apps/desktop/src-renderer-webpack/editor/gui/live/live-core.mjs';

test('the project keeps the center that is on the screen', async () => {
    const { vm } = createHeadlessVM();
    await loadProjectHeadless(vm, await readFile(fileURLToPath(new URL('../../cli/template.sb3', import.meta.url))));
    const live: any = new LiveEditor({ vm, sb3: null as any });
    live._makeAsset = () => ({ assetId: 'x', data: new Uint8Array() });
    const shown: any[] = [];
    vm.runtime.renderer = { createSVGSkin: (_: string, center: any) => shown.push(center) - 1, getSkinSize: () => [300, 100], getSkinRotationCenter: () => [150, 50], destroySkin() {} };
    const costume: any = {};
    const target = { sprite: { clones: [] } };
    live._setSvg(target, costume, '<svg/>', [20, 30]);
    assert.deepEqual([costume.rotationCenterX, costume.rotationCenterY], [20, 30]);
    assert.deepEqual(shown, [[20, 30]]);
    live._setSvg(target, costume, '<svg/>');
    assert.deepEqual([costume.rotationCenterX, costume.rotationCenterY], [150, 50], 'the middle, if nobody says');
});

test('pictures come as files too', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const url = `data:image/png;base64,${png.toString('base64')}`;
    const call = async (method: string, params: any) => {
        if (method === 'stageImage') return { timer: 1, image: url };
        assert.equal(params.method, 'play');
        return { stopped: null, timeline: [], screenshots: [{ ms: 10, image: url }, { ms: 20, image: url }] };
    };
    const tools = new Map(createTools(call as any).map((t) => [t.name, t]));
    const files: string[] = [];
    for (const [name, args] of [['play', { start: true }], ['see_stage', {}]] as const) {
        const answer = await tools.get(name)!.run(args);
        files.push(...answer.flatMap((c) => ('text' in c ? c.text.match(/\/\S+\.png|[A-Z]:\\\S+\.png/g) ?? [] : [])));
        assert.ok(answer.some((c) => c.type === 'image'), 'and in the answer');
    }
    assert.equal(new Set(files).size, 3);
    for (const file of files) {
        assert.deepEqual(await readFile(file), png);
        await rm(file);
    }
});
