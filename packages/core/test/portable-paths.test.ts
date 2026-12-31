import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { unpackInto } from '../project-dir.ts';
import { md5extFor, sanitizeSegment } from '../assets.ts';
import { freshDir, irJson, packSelf, readJson, tinyProject } from './lifecycle-helpers.ts';

const portableKey = (name: string) => name.normalize('NFC').toLowerCase();
const forbidden = /[<>:"/\\|?*\x00-\x1f]|[. ]$|^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i;

test('filenames are valid on Windows while preserving readable Unicode', () => {
    assert.equal(sanitizeSegment('日本語'), '日本語');
    for (const name of [
        'text:',
        'a<b',
        'x\\y',
        'name. ',
        'NUL',
        'con.txt',
        'LPT¹.svg',
        'COM9',
        '\u0003',
        '...',
    ]) {
        const stem = sanitizeSegment(name);
        assert.ok(
            stem.length && !forbidden.test(stem),
            `${JSON.stringify(name)} became ${JSON.stringify(stem)}`,
        );
    }
});

test('case-colliding assets survive unpack, pack, and a second unpack without loss', async () => {
    const { project, files } = tinyProject();
    const cat = project.targets[1];
    const names = ['a', 'A', ':', '_', 'NUL', 'nul', 'é', 'e\u0301'];
    cat.costumes = names.map((name, i) => {
        const bytes = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${i + 1}" height="1"/>`);
        const md5ext = md5extFor(bytes, 'svg');
        files.set(md5ext, bytes);
        return {
            name,
            md5ext,
            assetId: md5ext.split('.')[0],
            dataFormat: 'svg',
            rotationCenterX: 0,
            rotationCenterY: 0,
        };
    });
    const dir = await freshDir();
    try {
        for (let cycle = 0; cycle < 2; cycle++) {
            const result = await unpackInto(project, files, dir, irJson);
            assert.deepEqual(
                result.diagnostics.filter((d) => d.severity === 'error'),
                [],
            );
            await writeFile(join(dir, '.agentwarp', 'base.json'), JSON.stringify(project));
            const meta = await readJson(join(dir, 'Cat', 'target.json'));
            assert.deepEqual(
                meta.costumes.map((c) => c.name),
                names,
            );
            assert.equal(new Set(meta.costumes.map((c) => portableKey(c.file))).size, names.length);
            for (const [i, c] of meta.costumes.entries()) {
                assert.ok(!forbidden.test(c.file.split('/').at(-1)));
                assert.deepEqual(await readFile(join(dir, 'Cat', c.file)), files.get(cat.costumes[i].md5ext));
            }
            const packed = await packSelf(dir);
            assert.deepEqual(
                packed.diagnostics.filter((d) => d.severity === 'error'),
                [],
            );
            assert.equal(packed.changed, false);
        }
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('new target directories do not alias existing targets or non-target files', async () => {
    const { project, files } = tinyProject();
    const dir = await freshDir();
    try {
        await unpackInto(project, files, dir, irJson);
        await writeFile(join(dir, 'notes.txt'), 'keep this');
        for (const name of ['cat', 'CON', 'AGENTWARP.JSON', 'NOTES.TXT']) {
            project.targets.push({ ...structuredClone(project.targets[1]), name, blocks: {}, lists: {} });
        }
        const result = await unpackInto(project, files, dir, irJson);
        assert.deepEqual(
            result.diagnostics.filter((d) => d.severity === 'error'),
            [],
        );
        const names = await readdir(dir);
        assert.equal(names.length, new Set(names.map(portableKey)).size);
        assert.equal(await readFile(join(dir, 'notes.txt'), 'utf8'), 'keep this');
        const targets = [];
        for (const name of names) {
            try {
                targets.push((await readJson(join(dir, name, 'target.json'))).name);
            } catch {}
        }
        assert.deepEqual(targets.sort(), project.targets.map((t) => t.name).sort());
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
