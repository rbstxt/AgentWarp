import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { unpackInto } from '../../core/project-dir.ts';
import { tinyProject, freshDir, irJson, readJson, packSelf } from '../../core/test/lifecycle-helpers.ts';
import { reunpackText } from '../unpack-safe.ts';

test('live sync retains allocated portable target paths when target order changes', async () => {
    const dir = await freshDir();
    const { project, files } = tinyProject();
    project.targets.push({ ...structuredClone(project.targets[1]), name: 'cat', blocks: {}, lists: {} });
    try {
        await unpackInto(project, files, dir, irJson);
        await writeFile(join(dir, 'Cat', 'notes.txt'), 'original Cat');
        const before = await readdir(dir);
        [project.targets[1], project.targets[2]] = [project.targets[2], project.targets[1]];
        const result = await reunpackText(dir, irJson, project, JSON.stringify(project), files);
        assert.deepEqual(
            result.diagnostics.filter((d) => d.severity === 'error'),
            [],
        );
        assert.deepEqual(await readdir(dir), before);
        assert.equal((await readJson(join(dir, 'Cat', 'target.json'))).name, 'Cat');
        assert.equal(await readFile(join(dir, 'Cat', 'notes.txt'), 'utf8'), 'original Cat');
        assert.equal((await packSelf(dir)).changed, false);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('live sync does not overwrite non-target files when creating a similarly named sprite', async () => {
    const dir = await freshDir();
    const { project, files } = tinyProject();
    try {
        await unpackInto(project, files, dir, irJson);
        await writeFile(join(dir, 'notes.txt'), 'keep');
        project.targets.push({
            ...structuredClone(project.targets[1]),
            name: 'NOTES.TXT',
            blocks: {},
            lists: {},
        });
        const result = await reunpackText(dir, irJson, project, JSON.stringify(project), files);
        assert.deepEqual(
            result.diagnostics.filter((d) => d.severity === 'error'),
            [],
        );
        const entries = await readdir(dir);
        assert.equal(entries.length, new Set(entries.map((s) => s.toLowerCase())).size);
        assert.equal(await readFile(join(dir, 'notes.txt'), 'utf8'), 'keep');
        assert.equal((await packSelf(dir)).changed, false);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
