/** The center of a costume, with a renderer that answers as TurboWarp's does. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHeadlessVM, loadProjectHeadless } from '../../../tools/vmrun/lib/harness.mjs';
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
