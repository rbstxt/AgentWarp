/**
 * Projects in .sb3 files, next to the one that is open: read only, and without starting Scratch.
 *
 * An .sb3 is a zip with project.json and the costumes and sounds. Only the list of entries and
 * project.json are read; a costume or sound when it is asked for. So a file with many megabytes of
 * images costs no more than its scripts.
 */
import { open, stat, type FileHandle } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { inflateRaw } from 'node:zlib';
import { LiveError, type Call } from './connection.ts';

const inflate = promisify(inflateRaw) as (data: Buffer, options: { maxOutputLength: number }) => Promise<Buffer>;

/** Unpacked. Larger than anything Scratch opens, but not a file made to fill the memory. */
const MAX_ENTRY = 200e6;
const MAX_LIST = 20e6;
const KEPT = 3;

interface Entry {
    at: number;
    packed: number;
    size: number;
    method: number;
}

export interface ProjectFile {
    path: string;
    project: any;
    /** Answers what the tools ask the editor for when they only read. */
    call: Call;
    asset(name: string): Promise<Buffer>;
}

const bad = (path: string, why: string) => new LiveError('bad-file', `${path} cannot be read as an .sb3 project: ${why}.`);

async function bytes(file: FileHandle, at: number, length: number): Promise<Buffer> {
    const out = Buffer.alloc(length);
    const { bytesRead } = await file.read(out, 0, length, at);
    return out.subarray(0, bytesRead);
}

async function entriesOf(path: string, file: FileHandle, size: number): Promise<Map<string, Entry>> {
    // The list of entries is at the end, before a comment of at most 64 KB.
    const tail = await bytes(file, Math.max(0, size - 65557), Math.min(size, 65557));
    const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
    if (end < 0 || end + 22 > tail.length) throw bad(path, 'it is not a zip file');
    const [length, start] = [tail.readUInt32LE(end + 12), tail.readUInt32LE(end + 16)];
    if (length > MAX_LIST || start + length > size) throw bad(path, 'its list of files is damaged');
    const list = await bytes(file, start, length);
    const out = new Map<string, Entry>();
    for (let i = 0; i + 46 <= list.length && list.readUInt32LE(i) === 0x02014b50;) {
        const [name, extra, comment] = [list.readUInt16LE(i + 28), list.readUInt16LE(i + 30), list.readUInt16LE(i + 32)];
        out.set(list.toString('utf8', i + 46, i + 46 + name), {
            method: list.readUInt16LE(i + 10), packed: list.readUInt32LE(i + 20), size: list.readUInt32LE(i + 24), at: list.readUInt32LE(i + 42),
        });
        i += 46 + name + extra + comment;
    }
    return out;
}

async function unpack(path: string, file: FileHandle, entry: Entry): Promise<Buffer> {
    if (entry.size > MAX_ENTRY || entry.packed > MAX_ENTRY) throw bad(path, 'a file in it is too large');
    const head = await bytes(file, entry.at, 30);
    if (head.length < 30 || head.readUInt32LE(0) !== 0x04034b50) throw bad(path, 'it is damaged');
    const data = await bytes(file, entry.at + 30 + head.readUInt16LE(26) + head.readUInt16LE(28), entry.packed);
    if (entry.method === 0) return data;
    if (entry.method !== 8) throw bad(path, 'it is packed in an unknown way');
    return inflate(data, { maxOutputLength: MAX_ENTRY }).catch(() => { throw bad(path, 'it is damaged'); });
}

const kept = new Map<string, { mark: string; file: ProjectFile }>();

export async function openProjectFile(path: string): Promise<ProjectFile> {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new LiveError('bad-file', 'project must be an absolute path of an .sb3 file.');
    const info = await stat(path).catch((error) => { throw new LiveError('bad-file', `Could not read ${path} (${error.code ?? error.message}).`); });
    if (!info.isFile()) throw new LiveError('bad-file', `${path} is not a file.`);
    const mark = `${info.size} ${info.mtimeMs}`;
    const known = kept.get(path);
    if (known?.mark === mark) return known.file;

    const withFile = async <T>(run: (file: FileHandle) => Promise<T>): Promise<T> => {
        const file = await open(path, 'r');
        try {
            return await run(file);
        } finally {
            await file.close();
        }
    };
    const { project, entries } = await withFile(async (file) => {
        const list = await entriesOf(path, file, info.size);
        const entry = list.get('project.json');
        if (!entry) throw bad(path, 'there is no project.json in it');
        let json: any;
        try {
            json = JSON.parse((await unpack(path, file, entry)).toString('utf8'));
        } catch (error) {
            if (error instanceof LiveError) throw error;
            throw bad(path, 'its project.json is damaged');
        }
        if (!Array.isArray(json?.targets)) throw bad(path, json?.objName ? 'it is a Scratch 2 project; open it in AgentWarp and save it once' : 'its project.json has no sprites');
        return { project: json, entries: list };
    });
    const asset = (name: string) => withFile(async (file) => {
        const entry = entries.get(name);
        if (!entry) throw new LiveError('no-asset', `${name} is missing in ${path}.`);
        return unpack(path, file, entry);
    });
    const result: ProjectFile = { path, project, asset, call: answer(path, project, asset) };
    kept.delete(path);
    kept.set(path, { mark, file: result });
    if (kept.size > KEPT) kept.delete(kept.keys().next().value!);
    return result;
}

const nameOf = (a: any): string => a.md5ext ?? `${a.assetId}.${a.dataFormat}`;

function answer(path: string, project: any, asset: ProjectFile['asset']): Call {
    const targets: any[] = project.targets;
    const idOf = (t: any) => `file:${targets.indexOf(t)}`;
    const find = ({ sprite, targetId }: any) => {
        if (targetId !== undefined) return targets.find((t) => idOf(t) === targetId);
        // Nobody is editing a sprite here: take the one with the most in it.
        if (sprite === undefined) return [...targets].sort((a, b) => Object.keys(b.blocks ?? {}).length - Object.keys(a.blocks ?? {}).length)[0];
        const found = targets.find((t) => !t.isStage && t.name === sprite) ?? (/^(stage|ステージ)$/i.test(sprite) ? targets.find((t) => t.isStage) : undefined);
        if (!found) throw new LiveError('no-target', `There is no sprite called ${JSON.stringify(sprite)} in ${path}. Sprites: ${targets.map((t) => t.name).join(', ')}`);
        return found;
    };
    // Lists and variables without their contents, like the editor gives them.
    const describe = (t: any) => ({
        id: idOf(t), isStage: t.isStage === true, name: t.name,
        variables: Object.fromEntries(Object.entries<any>(t.variables ?? {}).map(([id, v]) => [id, [v[0], 0]])),
        lists: Object.fromEntries(Object.entries<any>(t.lists ?? {}).map(([id, v]) => [id, [v[0], []]])),
        broadcasts: t.broadcasts ?? {}, blocks: {}, comments: {},
        currentCostume: t.currentCostume, costumes: t.costumes ?? [], sounds: t.sounds ?? [],
    });
    return async (method, params: any = {}) => {
        if (method === 'state') {
            return {
                title: basename(path).replace(/\.sb3$/i, ''), file: path,
                targets: targets.map((t) => ({
                    name: t.name, isStage: t.isStage === true,
                    scripts: Object.values<any>(t.blocks ?? {}).filter((b) => Array.isArray(b) || b.topLevel).length,
                    costumes: (t.costumes ?? []).map((c: any) => c.name), sounds: (t.sounds ?? []).map((s: any) => s.name),
                })),
                extensions: project.extensions ?? [],
            };
        }
        const target = find(params);
        if (method === 'snapshot') {
            const stage = targets.find((t) => t.isStage);
            const blocks = target.blocks ?? {};
            return {
                session: `file:${path}`,
                target: { ...describe(target), blocks, comments: target.comments ?? {} },
                stage: target === stage || !stage ? null : describe(stage),
                others: targets.filter((t) => t !== target && t !== stage).map(describe),
                // Nothing here can be edited, so there are no revisions; what is there is marked.
                revs: Object.fromEntries(Object.keys(blocks).filter((id) => Array.isArray(blocks[id]) || blocks[id].topLevel).map((id) => [id, '-'])),
                commentRevs: Object.fromEntries(Object.keys(target.comments ?? {}).map((id) => [id, '-'])),
                agentRevs: {}, extensionBlocks: [], addonBlocks: [],
            };
        }
        if (method === 'costume') {
            const costumes: any[] = target.costumes ?? [];
            const costume = params.costume === undefined ? costumes[target.currentCostume ?? 0] : costumes.find((c) => c.name === params.costume);
            if (!costume) throw new LiveError('no-costume', `${target.name} has no costume called ${JSON.stringify(params.costume)}. Costumes: ${costumes.map((c) => c.name).join(', ')}`);
            const data = await asset(nameOf(costume));
            const { name, dataFormat: format, rotationCenterX, rotationCenterY } = costume;
            return { sprite: target.name, name, format, rotationCenterX, rotationCenterY, ...(format === 'svg' ? { svg: data.toString('utf8') } : { base64: data.toString('base64') }) };
        }
        throw new LiveError('read-only', 'Projects in files can only be read.');
    };
}

/** A costume or sound of a project file, ready to be added to the open project. */
export async function assetOf(file: ProjectFile, a: any): Promise<Record<string, unknown>> {
    const data = await file.asset(nameOf(a));
    const center = typeof a.rotationCenterX === 'number' && typeof a.rotationCenterY === 'number' ? [a.rotationCenterX, a.rotationCenterY] : undefined;
    if (a.dataFormat === 'svg') return { format: 'svg', svg: data.toString('utf8'), center };
    return { format: a.dataFormat, base64: data.toString('base64'), ...(center ? { center, bitmapResolution: a.bitmapResolution ?? 1 } : {}) };
}
