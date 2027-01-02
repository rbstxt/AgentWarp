/** The tools T3 Code's agents get for the project that is open in AgentWarp. */
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import { makeId } from '../core/ids.ts';
import { describe, LiveError, nameOf, samePath, type Call, type Connection } from './connection.ts';
import type { BlockSpec } from '../core/catalog/index.ts';
import { EditError, placeComment, planEdits, readBlock, readComments, readScripts, readStatements, tidyPlaces, type CommentText, type EditRequest, type ScriptText, type Snapshot } from './project-text.ts';
import { compareProjects } from './compare.ts';
import { assetOf, openProjectFile, type ProjectFile } from './sb3-file.ts';
import { changedLines, replaceText, type Replacement } from './text-edit.ts';
import { looseEnds, picksUnnamed, thingsOf, viewOf, type Kind, type Use, type View } from './uses.ts';

export type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export interface Tool {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: Record<string, unknown>;
    run(args: any): Promise<Content[]>;
}

/** Longer listings than this turn into an outline, unless scripts are asked for by id. */
const MAX_TEXT = 60_000;

const text = (value: unknown): Content[] => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) }];
const string = (description: string) => ({ type: 'string', description });
const number = (description: string) => ({ type: 'number', description });
const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const readOnly = { readOnlyHint: true, openWorldHint: false };
const WHERE = { type: 'string', enum: ['editor', 'test'], description: 'Default: editor' };
const PROJECT = string('Which project: id, name ("open-2") or file, from projects. Default: the chosen one. A file that is not open can be read, and is not changed');
const SPRITE = string('Sprite name, or "Stage". Default: the sprite the user is editing');
/** For changes: what the user happens to have selected must not decide where they go. */
const TARGET = string('Sprite name, or "Stage"');
const needsSprite = (sprite: unknown) => {
    if (typeof sprite !== 'string' || !sprite) throw new LiveError('no-target', 'Name the sprite this is for, or "Stage".');
};
/** A sprite can have thousands of costumes. */
const MAX_NAMES = 60;

const image = (dataUrl: string): Content => {
    const [head, data] = dataUrl.split(',');
    return { type: 'image', data, mimeType: head.slice(5).split(';')[0] };
};

const PICTURES = join(tmpdir(), 'agentwarp-pictures');
const KEEP_PICTURES = 24 * 60 * 60 * 1000;
let nextPicture = 1;

/**
 * A picture of the stage as a file too: some agents cannot open the pictures in an answer, or only see them small.
 * Gives the path, or null if it could not be written; the picture is in the answer anyway.
 */
async function savePicture(dataUrl: string): Promise<string | null> {
    try {
        await mkdir(PICTURES, { recursive: true, mode: 0o700 });
        if (nextPicture === 1) {
            for (const name of await readdir(PICTURES)) {
                const old = join(PICTURES, name);
                if (name.endsWith('.png') && Date.now() - (await stat(old)).mtimeMs > KEEP_PICTURES) await rm(old, { force: true });
            }
        }
        const file = join(PICTURES, `${Date.now()}-${process.pid}-${nextPicture++}.png`);
        await writeFile(file, Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'), { mode: 0o600 });
        return file;
    } catch {
        return null;
    }
}

const MAX_FILE = 20e6;
const FILE = string('Absolute path of the file on this computer');

/** Read an image or sound the agent made. The format comes from the contents, so nothing else gets through. */
export async function readAsset(path: string, kind: 'image' | 'sound'): Promise<{ name: string; format: string; base64: string; svg?: string }> {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new LiveError('bad-file', 'file must be an absolute path.');
    let data: Buffer;
    try {
        data = await readFile(path);
    } catch (error: any) {
        throw new LiveError('bad-file', `Could not read ${path} (${error.code ?? error.message}).`);
    }
    if (data.length > MAX_FILE) throw new LiveError('bad-file', 'The file is larger than 20 MB.');
    const name = basename(path, extname(path));
    const base64 = () => data.toString('base64');
    const starts = (...bytes: number[]) => bytes.every((b, i) => data[i] === b);
    if (kind === 'sound') {
        if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WAVE') return { name, format: 'wav', base64: base64() };
        if (data.toString('latin1', 0, 3) === 'ID3' || (data[0] === 0xff && (data[1] & 0xe0) === 0xe0)) return { name, format: 'mp3', base64: base64() };
        throw new LiveError('bad-file', 'Sounds have to be WAV or MP3 files. Convert it first (for example with ffmpeg).');
    }
    if (starts(0x89, 0x50, 0x4e, 0x47)) return { name, format: 'png', base64: base64() };
    if (starts(0xff, 0xd8, 0xff)) return { name, format: 'jpg', base64: base64() };
    const svg = data.toString('utf8');
    if (/<svg[\s/>]/i.test(svg.slice(0, 5000))) return { name, format: 'svg', base64: '', svg };
    throw new LiveError('bad-file', 'Images have to be SVG, PNG or JPEG files.');
}

const MAX_ASSETS = 200;
const ASSET_FILES = { costume: /\.(svg|png|jpe?g)$/i, sound: /\.(wav|mp3)$/i };
const byName = new Intl.Collator(undefined, { numeric: true }).compare;

/** The files to add: one, or all images or sounds right in a folder, in the order people count them. */
async function assetFiles(path: string, kind: 'costume' | 'sound'): Promise<string[]> {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new LiveError('bad-file', 'file must be an absolute path.');
    if (!(await stat(path).catch(() => null))?.isDirectory()) return [path];
    const files = (await readdir(path, { withFileTypes: true }))
        .filter((f) => !f.isDirectory() && !f.name.startsWith('.') && ASSET_FILES[kind].test(f.name))
        .map((f) => f.name).sort(byName);
    if (!files.length) throw new LiveError('bad-file', `${path} has no ${kind === 'sound' ? 'WAV or MP3' : 'SVG, PNG or JPEG'} files.`);
    return files.map((name) => join(path, name));
}

/** What the * in a pattern stands for in this name: '' without one, null if the name does not fit. */
function matchName(pattern: string, name: string): string | null {
    const star = pattern.indexOf('*');
    if (star === -1) return pattern === name ? '' : null;
    const [start, end] = [pattern.slice(0, star), pattern.slice(star + 1)];
    return name.length >= start.length + end.length && name.startsWith(start) && name.endsWith(end) ? name.slice(start.length, name.length - end.length) : null;
}

/** "walk {nn}" and "new *": the new name of the number-th thing. */
const fillName = (pattern: string, star: string | null, number: number): string =>
    pattern.replace(/\*|\{(n+)\}/g, (found, n) => (n ? String(number).padStart(n.length, '0') : star ?? found));

interface Asset { index: number; name: string; rev: string }

/** All costumes or sounds a name or pattern means. Something that is really called "a*" comes first. */
function pickAssets(all: Asset[], pattern: unknown, where: string): Array<Asset & { star: string | null }> {
    if (typeof pattern !== 'string' || !pattern) throw new LiveError('bad-name', 'Give a name, or a pattern like "walk*".');
    const exact = all.filter((a) => a.name === pattern);
    if (exact.length) return exact.slice(0, 1).map((a) => ({ ...a, star: null }));
    const found = pattern.includes('*') ? all.flatMap((a) => {
        const star = matchName(pattern, a.name);
        return star === null ? [] : [{ ...a, star }];
    }) : [];
    if (!found.length) throw new LiveError('no-asset', `Nothing was changed: ${where} has nothing called ${JSON.stringify(pattern)}. It has: ${all.slice(0, 200).map((a) => JSON.stringify(a.name)).join(', ') || 'nothing'}`);
    return found;
}

const place = (box: ScriptText['box']): string => `at ${box.x},${box.y} size ${box.width}x${box.height}`;
/** Scripts in files have no rev, as they cannot be edited. */
const revOf = ({ rev }: { rev: string }): string => (rev === '-' ? '' : ` rev ${rev}`);
const show = (s: ScriptText): string => `--- script ${s.id}${revOf(s)} (${s.blocks} blocks) ${place(s.box)}\n${s.code}`;
const showComment = (c: CommentText): string => `--- comment ${c.id}${revOf(c)} ${place(c.box)}${c.minimized ? ' minimized' : ''}\n${c.text}`;

/** How to write a block of an extension in a script. */
function usage(spec: BlockSpec): string {
    const inputs: string[] = [];
    const fields: string[] = [];
    const choices: string[] = [];
    const options = (name: string, field: BlockSpec['fields'][number] | undefined) => {
        if (field?.options?.length) choices.push(`${name}: ${field.options.slice(0, 30).map((o) => o[1]).join(', ')}${field.options.length > 30 ? ', …' : ''}`);
    };
    for (const i of spec.inputs) {
        if (i.kind === 'stack') inputs.push(`${JSON.stringify(i.name)}: () => {}`);
        else if (i.kind === 'boolean') inputs.push(`${JSON.stringify(i.name)}: undefined /* boolean block */`);
        else inputs.push(`${JSON.stringify(i.name)}: ${JSON.stringify(i.kind === 'number' && i.default !== undefined && i.default !== '' ? Number(i.default) : i.default ?? '')}`);
    }
    for (const f of spec.fields) {
        fields.push(`${JSON.stringify(f.name)}: ${JSON.stringify(f.options?.[0]?.[1] ?? '')}`);
        options(f.name, f);
    }
    const sections = [...(inputs.length ? [`inputs: { ${inputs.join(', ')} }`] : []), ...(fields.length ? [`fields: { ${fields.join(', ')} }`] : [])];
    const code = `block(${[JSON.stringify(spec.opcode), ...(sections.length ? [`{ ${sections.join(', ')} }`] : []), ...(spec.shape === 'hat' ? ['() => {}'] : [])].join(', ')})`;
    return `${code}  // ${spec.shape}: ${spec.text.en}${choices.length ? ` (${choices.join('; ')})` : ''}`;
}
const firstLine = (code: string): string => code.split('\n').find((l) => l.trim() && !l.startsWith('//')) ?? '';

const MAX_THINGS = 20;
const MAX_LINES = 120;
const ROLES: Array<[Use['role'], string]> = [['define', 'defined'], ['set', 'set'], ['send', 'sent'], ['receive', 'received'], ['call', 'called'], ['read', 'read'], ['use', 'used']];

function search(views: View[], find: string, kind?: Kind | 'text'): string {
    const wanted = find.toLowerCase();
    const scripts = new Map<View, ScriptText[]>();
    const scriptsOf = (view: View) => {
        if (!scripts.has(view)) scripts.set(view, readScripts(view.snapshot));
        return scripts.get(view)!;
    };
    const out: string[] = [];
    let left = MAX_LINES;
    let hidden = 0;
    const line = (l: string) => {
        if (left-- > 0) out.push(l);
        else hidden++;
    };

    const named = kind === 'text' ? [] : thingsOf(views).filter((t) => (!kind || t.kind === kind) && t.name.toLowerCase().includes(wanted));
    const exact = named.filter((t) => t.name.toLowerCase() === wanted);
    const things = exact.length ? exact : named;
    for (const thing of things.slice(0, MAX_THINGS)) {
        out.push(`${thing.kind} ${JSON.stringify(thing.name)} (${thing.owner ?? 'all sprites'})`);
        let any = false;
        for (const [role, word] of ROLES) {
            for (const view of views) {
                const ids = [...new Map(view.uses.filter((u) => u.key === thing.key && u.role === role).map((u) => [u.statement, u.top]))];
                if (!ids.length) continue;
                any = true;
                const statements = readStatements(view.snapshot, ids.slice(0, MAX_LINES).map(([id]) => id));
                ids.forEach(([, top], i) => line(`  ${word} in ${view.snapshot.target.name} script ${scriptsOf(view).find((s) => s.top === top)?.id}: ${(statements[i] ?? '').slice(0, 240)}`));
            }
        }
        if (!any) out.push('  no script uses it');
    }
    if (things.length > MAX_THINGS) out.push(`Also: ${things.slice(MAX_THINGS, MAX_THINGS + 100).map((t) => `${t.kind} ${JSON.stringify(t.name)}`).join(', ')}${things.length > MAX_THINGS + 100 ? ', …' : ''}`);
    if (exact.length && named.length > exact.length) out.push(`Names that contain it: ${named.filter((t) => !exact.includes(t)).slice(0, 50).map((t) => `${t.kind} ${JSON.stringify(t.name)}`).join(', ')}`);

    if (kind === 'text' || (!kind && !exact.length)) {
        const before = out.length;
        for (const view of views) {
            const { name } = view.snapshot.target;
            for (const s of scriptsOf(view)) {
                for (const l of s.code.split('\n')) if (l.toLowerCase().includes(wanted)) line(`  ${name} script ${s.id}: ${l.trim().slice(0, 240)}`);
            }
            for (const c of readComments(view.snapshot)) if (!c.script && c.text.toLowerCase().includes(wanted)) line(`  ${name} comment ${c.id}: ${c.text.replace(/\s+/g, ' ').slice(0, 240)}`);
        }
        if (out.length > before) out.splice(before, 0, 'In the code:');
    }
    if (hidden) out.push(`and ${hidden} more places. Search for something narrower, or give kind.`);
    return out.length ? out.join('\n') : `Nothing in the project ${kind && kind !== 'text' ? `is a ${kind} named` : 'contains'} ${JSON.stringify(find)}.`;
}

/** An edit as agents send it: a whole script, or changes to parts of one. */
interface ScriptEdit {
    script?: string;
    rev?: string;
    code?: string | null;
    replace?: Replacement[];
}

/** Longer lists of changed lines are left out of an answer. */
const MAX_SHOWN = 80;

/**
 * The whole new code for every edit. Parts are replaced in the script as it is now, so they go together
 * with what the user did elsewhere in it. Where both changed the same, it is for the agent to sort out.
 */
function resolveEdits(edits: ScriptEdit[], scripts: ScriptText[], read?: Map<string, ScriptText>): EditRequest[] {
    const conflicts: string[] = [];
    const errors: string[] = [];
    const out = edits.map((e, i): EditRequest => {
        const name = edits.length > 1 ? `edit ${i + 1}: ` : '';
        if ((e.code === undefined) === (e.replace === undefined)) throw new EditError(`${name}give either replace or code`);
        const now = scripts.find((s) => s.id === e.script);
        const base = e.script ? read?.get(e.script) : undefined;
        const conflict = (what: string) => {
            const known = base && base.rev !== now!.rev && (!e.rev || base.rev === e.rev) ? changedLines(base.code, now!.code) : [];
            conflicts.push([
                `${name}${what}`,
                ...(known.length && known.length <= MAX_SHOWN ? ['What the user changed since you read it (- before, + now):', ...known] : []),
                ...(known.length && known.length <= MAX_SHOWN && now!.blocks > 60 ? [`script ${now!.id} is now rev ${now!.rev}`] : ['It is now:', show(now!)]),
            ].join('\n'));
        };
        if (!e.replace) {
            if (now && e.rev && now.rev !== e.rev) conflict(`The user changed script ${now.id} after you read it.`);
            return { script: e.script, rev: e.rev, code: e.code! };
        }
        if (!e.script) throw new EditError(`${name}replace needs the script it is for`);
        if (!now) throw new EditError(`${name}there is no script ${e.script} here. It may have been deleted; read the scripts again.`);
        const result = replaceText(now.code, e.replace);
        if ('code' in result) return { script: e.script, rev: now.rev, code: result.code };
        const changed = !!base && base.rev !== now.rev;
        const gone = result.misfits.filter((m) => m.found === 0);
        if (changed && gone.length) {
            conflict(`The user changed lines of script ${now.id} that you replace.`);
        } else {
            for (const m of result.misfits) {
                const start = JSON.stringify(e.replace[m.index].old.slice(0, 120));
                errors.push(`${name}${m.found ? `this is in script ${now.id} ${m.found} times; add lines around it until there is only one: ${start}` : `this is not in script ${now.id}; copy it exactly, with its spaces: ${start}`}`);
            }
        }
        return { script: e.script, rev: now.rev, code: now.code };
    });
    if (conflicts.length) throw new LiveError('conflict', ['Nothing was applied.', ...conflicts].join('\n\n'));
    if (errors.length) throw new EditError(errors.join('\n'));
    return out;
}

interface Seen {
    scripts: Map<string, ScriptText>;
    costumes: Map<string, string>;
    /** Of the project this was in. */
    session: string;
}

/** These read projects in files as well. */
const READERS = new Set(['get_state', 'read_scripts', 'search_project', 'read_costume']);
/** These say themselves which projects they are about. */
const CHOOSERS = new Set(['projects', 'compare_projects']);

/** Only for tests: one project, without an app around it. */
const alone = (call: Call): Connection => ({
    call, folder: process.cwd(), list: async () => [], find: async () => null, choose: () => {},
    open: async () => { throw new LiveError('not-running', 'No app.'); },
    target: async () => ({ window: 1, id: null, title: '', file: null }), in: (_, run) => run(),
});

export function createTools(to: Connection | Call): Tool[] {
    const connection = typeof to === 'function' ? alone(to) : to;
    return projectTools(connection).map((tool) => {
        if (CHOOSERS.has(tool.name)) return tool;
        const { properties, ...schema } = tool.inputSchema as any;
        return {
            ...tool,
            inputSchema: { ...schema, properties: { project: READERS.has(tool.name) ? PROJECT : string('Which open project: id, name ("open-2") or file, from projects. Default: the chosen one'), ...properties } },
            async run({ project, ...args } = {} as any) {
                if (project === undefined) return connection.in(await connection.target(), () => tool.run(args));
                if (typeof project !== 'string' || !project) throw new LiveError('which-project', 'project must be an id, a name like "open-2" or a file.');
                const open = await connection.find(project);
                if (open) return connection.in(open, () => tool.run(args));
                if (!/\.sb3$/i.test(project)) throw new LiveError('which-project', `No open project is called ${JSON.stringify(project)}. Look with projects.`);
                const file = resolve(connection.folder, project);
                if (READERS.has(tool.name)) return tool.run({ ...args, project: file });
                throw new LiveError('which-project', `${file} is not open. Open it with projects, action open, to work on it.`);
            },
        };
    });
}

function projectTools(connection: Connection): Tool[] {
    const { call } = connection;
    /** What this agent saw last, per sprite, to report what changed since. */
    const seen = new Map<string, Seen>();

    const load = async (sprite?: string): Promise<{ snapshot: Snapshot; scripts: ScriptText[] }> => {
        const snapshot: Snapshot = await call('snapshot', sprite ? { sprite } : {});
        // The project was loaded again: what was seen before says nothing any more.
        if (seen.get(snapshot.target.id)?.session !== snapshot.session) seen.delete(snapshot.target.id);
        return { snapshot, scripts: readScripts(snapshot) };
    };
    const remember = (snapshot: Snapshot, scripts: ScriptText[]) => {
        seen.set(snapshot.target.id, {
            session: snapshot.session,
            scripts: new Map(scripts.map((s) => [s.id, s])),
            costumes: new Map(snapshot.target.costumes.map((c: any) => [c.name, c.assetId])),
        });
    };

    /** Every other sprite of the project, and the Stage. */
    const loadOthers = async ({ stage, others }: Snapshot, from: Call = call): Promise<Snapshot[]> => {
        const out: Snapshot[] = [];
        for (const t of [...(stage ? [stage] : []), ...others]) out.push(await from('snapshot', { targetId: t.id }));
        return out;
    };

    /** All sprites of the open project, or of one in a file. */
    const loadAll = async (project?: string): Promise<Snapshot[]> => {
        const from = project === undefined ? call : (await openProjectFile(project)).call;
        const first: Snapshot = await from('snapshot', {});
        return [first, ...await loadOthers(first, from)].sort((a, b) => Number(b.target.isStage) - Number(a.target.isStage));
    };

    /** What an edit left unconnected anywhere in the project, that was not so before it. */
    const check = async (before: Snapshot, after: Snapshot): Promise<string[]> => {
        try {
            const others = (await loadOthers(after)).map(viewOf);
            const old = looseEnds([viewOf(before), ...others]);
            const found = [...looseEnds([viewOf(after), ...others])].filter(([key]) => !old.has(key)).map(([, end]) => end);
            if (!found.length) return ['check: nothing in the project was left unconnected.'];
            const labels = new Map([after, ...others.map((v) => v.snapshot)].map((s) => [s.target.name, s]));
            const label = (sprite?: string, top?: string) => (sprite && top ? readScripts(labels.get(sprite)!).find((s) => s.top === top)?.id : undefined);
            return [
                ...found.slice(0, 10).map(({ message, sprite, top }) => `check: ${message} (${sprite} script ${label(sprite, top)})`),
                ...(found.length > 10 ? [`check: and ${found.length - 10} more like these`] : []),
                'The edit is in place. Fix these unless you meant them or your next edit connects them.',
            ];
        } catch (error) {
            // The edit itself went well.
            return [`check: could not look at the whole project (${error instanceof Error ? error.message : error})`];
        }
    };

    return [
        {
            name: 'projects',
            description: [
                'The projects that are open in AgentWarp, each in a window of its own, and which one you work on. What the user looks at does not matter: you stay with your project, and several agents can work in different ones side by side.',
                'list: all open projects with id, name and file, and the other .sb3 files in your folder.',
                'choose: the project for all calls that do not name one. Give project (id, name or file), or folder: then paths start there, and the project that is open from it is chosen.',
                'open: open an .sb3 in a window of its own, behind what the user is doing. It is not chosen by that; name it with project, or choose it.',
                'To work on several at once, give every call its project instead of choosing back and forth.',
            ].join('\n'),
            inputSchema: object({
                action: { type: 'string', enum: ['list', 'choose', 'open'], description: 'Default: list' },
                project: string('For choose: id, name like "open-2", or file. For open: the .sb3 file'),
                folder: string('For choose: a folder on this computer'),
            }),
            async run({ action = 'list', project, folder } = {} as any) {
                if (action === 'choose') {
                    if ((project === undefined) === (folder === undefined)) throw new LiveError('which-project', 'Give either project or folder.');
                    if (folder !== undefined) {
                        const path = resolve(connection.folder, folder);
                        if (!(await stat(path).catch(() => null))?.isDirectory()) throw new LiveError('bad-file', `${path} is not a folder.`);
                        connection.folder = path;
                        connection.choose(null);
                    } else {
                        const found = await connection.find(project);
                        if (!found) throw new LiveError('which-project', `No open project is called ${JSON.stringify(project)}.${/\.sb3$/i.test(project) ? ' Open it with action open first.' : ''}`);
                        connection.choose(found);
                    }
                } else if (action === 'open') {
                    if (typeof project !== 'string' || !project) throw new LiveError('which-project', 'Give project, the .sb3 file to open.');
                    return text(`Open: ${describe(await connection.open(resolve(connection.folder, project)))}`);
                } else if (action !== 'list') {
                    throw new LiveError('bad-action', 'action must be "list", "choose" or "open".');
                }
                const all = await connection.list();
                const chosen = await connection.target().catch(() => null);
                const files = (await readdir(connection.folder).catch(() => [])).filter((f) => /\.sb3$/i.test(f) && !f.startsWith('.')).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
                const closed = files.filter((f) => !all.some((p) => p.file && samePath(p.file, join(connection.folder, f))));
                return text([
                    all.length ? 'Open projects:' : 'No project is open in AgentWarp.',
                    ...all.map((p) => `${describe(p)}${chosen && nameOf(chosen) === nameOf(p) ? '  <- yours' : ''}`),
                    ...(all.length > 1 && !chosen ? ['None is chosen yet.'] : []),
                    `Folder: ${connection.folder}`,
                    ...(closed.length ? [`Not open: ${closed.slice(0, 50).join(', ')}${closed.length > 50 ? ` and ${closed.length - 50} more` : ''}`] : []),
                ].join('\n'));
            },
        },
        {
            name: 'get_state',
            description: 'What is open in the AgentWarp editor right now: project, sprites and their costumes, the sprite and block the user has selected (with its code), whether the project is running, and the timer; the file it was opened from, and whether there are unsaved changes. Start here. "This block" or "here" in a request usually means the selection. With project: what is in that file.',
            inputSchema: object({ project: PROJECT }),
            annotations: readOnly,
            async run({ project } = {} as any) {
                if (project !== undefined) {
                    const { title, file, targets, extensions } = await (await openProjectFile(project)).call('state');
                    const names = (list: string[]) => `${list.length}${list.length ? `: ${list.slice(0, 60).join(', ')}${list.length > 60 ? ', …' : ''}` : ''}`;
                    return text([
                        `${title} (${file})`, ...(extensions.length ? [`extensions: ${extensions.join(', ')}`] : []),
                        ...targets.flatMap((t: any) => [`${t.isStage ? 'Stage' : `sprite ${JSON.stringify(t.name)}`}: ${t.scripts} scripts`, `  costumes ${names(t.costumes)}`, `  sounds ${names(t.sounds)}`]),
                    ].join('\n'));
                }
                const { session: _, selection, ...state } = await call('state');
                let selected = null;
                if (selection) {
                    const { snapshot, scripts } = await load();
                    const script = scripts.find((s) => s.top === selection.scriptId);
                    selected = {
                        sprite: snapshot.target.name,
                        block: readBlock(snapshot, selection.blockId) ?? selection.opcode,
                        script: script && { id: script.id, rev: script.rev, code: script.code },
                    };
                }
                // Each sprite on one line, and long lists cut short: this is read at the start of every task.
                const short = (list: any[]) => (list.length > MAX_NAMES ? [...list.slice(0, MAX_NAMES), `… ${list.length - MAX_NAMES} more; search_project finds them by name`] : list);
                const targets = state.targets.map(({ id, costumes, sounds, ...t }: any) => `  ${JSON.stringify({ ...t, costumes: short(costumes.map((c: any) => c.name)), sounds: short(sounds) })}`);
                const edits = state.agentEdits ?? [];
                const head = JSON.stringify({ ...state, targets: undefined, agentEdits: edits.slice(-10), selected }, null, 1);
                return text(`${head.slice(0, -2)},\n "targets": [\n${targets.join(',\n')}\n ]\n}`);
            },
        },
        {
            name: 'read_scripts',
            description: 'Read the scripts of a sprite as text (one TypeScript-like statement per script), each with the id and rev needed to edit it and its place in the code area; also the comments that stand on their own. Large sprites give an outline; then pass the ids you need in `scripts`, or `find`. Works on other projects too: when the user names one of their other works, read how it is done there instead of guessing.',
            inputSchema: object({
                project: PROJECT,
                sprite: SPRITE,
                scripts: { type: 'array', items: { type: 'string' }, description: 'Only these script ids' },
                find: string('Only scripts whose code contains this text'),
            }),
            annotations: readOnly,
            async run({ project, sprite, scripts: ids, find }) {
                let snapshot: Snapshot;
                let scripts: ScriptText[];
                if (project === undefined) {
                    ({ snapshot, scripts } = await load(sprite));
                    remember(snapshot, scripts);
                } else {
                    snapshot = await (await openProjectFile(project)).call('snapshot', sprite === undefined ? {} : { sprite });
                    scripts = readScripts(snapshot);
                }
                const wanted = scripts.filter((s) => (!ids || ids.includes(s.id)) && (!find || s.code.includes(find)));
                const names = (t: any) => ({ variables: Object.values<any>(t.variables).map((v) => v[0]), lists: Object.values<any>(t.lists).map((v) => v[0]) });
                const head = [
                    `${snapshot.target.name}: ${wanted.length} of ${scripts.length} scripts`,
                    ...(ids ? [] : [
                        `own: ${JSON.stringify(names(snapshot.target))}`,
                        ...(snapshot.stage ? [`global: ${JSON.stringify(names(snapshot.stage))}`] : []),
                    ]),
                ];
                // Comments on blocks are part of the code; these stand on their own.
                const comments = ids ? [] : readComments(snapshot).filter((c) => !c.script && (!find || c.text.includes(find)));
                const full = [...wanted.map(show), ...comments.map(showComment)].join('\n\n');
                if (full.length <= MAX_TEXT || ids) return text([...head, '', full].join('\n'));
                return text([...head, 'Too long to show in full. Outline (read the ones you need with `scripts`):', '',
                    ...wanted.map((s) => `${s.id}${revOf(s)} (${s.blocks} blocks) ${place(s.box)} ${firstLine(s.code).slice(0, 140)}`),
                    ...comments.map((c) => `comment ${c.id}${revOf(c)} ${place(c.box)} ${c.text.split('\n')[0].slice(0, 140)}`)].join('\n'));
            },
        },
        {
            name: 'search_project',
            description: 'Find where something is used in all sprites at once: which scripts set or read a variable or list, send or receive a message, define or call a custom block, use a costume, sound or sprite; or which code contains a text. Use it before you rename, change or delete something, and to find your way in a big project. Gives script ids for read_scripts. Names a script puts together while it runs are not found.',
            inputSchema: object({
                project: PROJECT,
                find: string('The name, or part of it; or any text in the code or comments'),
                kind: { type: 'string', enum: ['variable', 'list', 'message', 'block', 'costume', 'backdrop', 'sound', 'sprite', 'text'], description: 'Only this kind of thing, or text for the code. Default: names, and the code if no name is exactly this' },
            }, ['find']),
            annotations: readOnly,
            async run({ project, find, kind }: { project?: string; find: string; kind?: Kind | 'text' }) {
                if (typeof find !== 'string' || !find.trim()) throw new LiveError('bad-search', 'Give a name or text to find.');
                return text(search((await loadAll(project)).map(viewOf), find.trim(), kind));
            },
        },
        {
            name: 'compare_projects',
            description: 'What is different between an .sb3 file and the open project, or between two files: sprites, scripts line by line, costumes, sounds and variables. For an older copy, a remix, or a copy that came back from somebody else.',
            inputSchema: object({ project: string('Absolute path of the .sb3 file that counts as before'), with: string('Absolute path of the .sb3 file that counts as after. Default: the open project') }, ['project']),
            annotations: readOnly,
            async run({ project, with: other }) {
                return text(compareProjects(await loadAll(resolve(connection.folder, String(project))), await loadAll(other === undefined ? undefined : resolve(connection.folder, other))));
            },
        },
        {
            name: 'edit_scripts',
            description: [
                'Change, add or delete scripts of one sprite. The change appears in the open editor at once, without reloading the project: the stage keeps running and the user keeps their place. A running script uses its new blocks from its next start.',
                'To change part of a script, give {script, replace: [{old, new}, …]}: each old text has to be in the script exactly once, so copy whole lines, with enough around them. This is the way for anything but a rewrite: it is short, and it leaves alone what the user changes elsewhere in the same script meanwhile.',
                'To rewrite a script, give {script, rev, code} with its whole new code. Without script and rev it is a new script; code null deletes. Several edits apply together or not at all.',
                'The user works in the same project. If they changed the very lines you replace, or a script you rewrite, nothing is applied and you get what they changed: work out what both of you want, keep their intent, and send the edit again. Ask them only if the two cannot go together.',
                'Code: whenFlagClicked(() => { forever(() => { moveSteps(10); }); }); — vars.name and lists.name for data, define("jump %n", { warp: true }, (height = 10) => {...}) and call("jump %n", 5) for custom blocks, `// text` above a block for a comment. The arguments of call() go by position, so pass every one and write undefined for an empty slot; a boolean slot (%b, and the conditions of if, and, or, not) takes a boolean block or undefined, never a number or text. Keep the `// @a…` and `// @c…` lines. Copy the style of the scripts you read. New variables: create_variable first.',
                'Debugger blocks (after debugger with action on): call("debugger: log %s", vars.x), and the same with warn, error, breakpoint (no %s), start timer, stop timer; read the output with debugger. They slow the project down, so remove them when you are done. Blocks of extensions: block("opcode", { inputs: {…}, fields: {…} }), as add_extension or extensions lists them.',
                'The answer ends with a check of the whole project: messages nobody receives or sends, custom blocks nobody calls, variables nobody sets, scripts nothing starts, as far as this edit caused them.',
            ].join('\n'),
            inputSchema: object({
                sprite: string('Sprite name, or "Stage"'),
                edits: {
                    type: 'array',
                    minItems: 1,
                    items: object({
                        script: string('Script id from read_scripts'),
                        replace: {
                            type: 'array', minItems: 1, description: 'Changes to parts of the script, in order',
                            items: object({ old: string('Text that is in the script exactly once'), new: string('What to put there') }, ['old', 'new']),
                        },
                        rev: string('For code: its rev from read_scripts'),
                        code: { type: ['string', 'null'], description: 'Instead of replace: the complete new code, or null to delete the script' },
                    }),
                },
                summary: string('A few words on what this changes, shown to the user for undo'),
            }, ['sprite', 'edits']),
            async run({ sprite, edits, summary }: { sprite: string; edits: ScriptEdit[]; summary?: string }) {
                // The user may change a script between reading it here and applying the edit.
                for (let attempt = 1; ; attempt++) {
                    const { snapshot, scripts } = await load(sprite);
                    const before = seen.get(snapshot.target.id);
                    const plan = planEdits(snapshot, resolveEdits(edits, scripts, before?.scripts));
                    let result: any;
                    try {
                        result = await call('apply', { targetId: snapshot.target.id, ops: plan.ops, variables: plan.variables, label: summary?.slice(0, 200) });
                    } catch (error) {
                        if (attempt < 4 && (error as any)?.code === 'conflict') continue;
                        throw error;
                    }
                    const after = await load(sprite);
                    const tops = new Set(result.scripts.filter(Boolean).map((s: any) => s.top));
                    const touched = after.scripts.filter((s) => tops.has(s.top));
                    const theirs: string[] = [];
                    const mine = new Map<string, string[]>();
                    for (const e of edits) {
                        if (!e.script || !e.replace) continue;
                        const now = scripts.find((s) => s.id === e.script)!;
                        const read = before?.scripts.get(e.script);
                        if (read && read.rev !== now.rev) theirs.push(`The user also changed script ${e.script} since you read it. That is kept:`, ...changedLines(read.code, now.code));
                        const edited = touched.find((s) => s.top === now.top);
                        const lines = edited ? changedLines(now.code, edited.code) : [];
                        if (lines.length && lines.length <= MAX_SHOWN) mine.set(edited!.id, lines);
                    }
                    // Only what this edit touched: other changes are still news to the agent.
                    if (before) {
                        for (const e of edits) if (e.script) before.scripts.delete(e.script);
                        for (const s of touched) before.scripts.set(s.id, s);
                    }
                    return text([
                        `Applied as edit ${result.edit}.${result.running ? ' The project is running; the new blocks take effect the next time these scripts start.' : ''}`,
                        ...plan.warnings.map((w) => `warning: ${w}`),
                        ...theirs,
                        ...touched.flatMap((s) => [`script ${s.id} rev ${s.rev}: ${firstLine(s.code).slice(0, 140)}`, ...(mine.get(s.id) ?? [])]),
                        ...await check(snapshot, after.snapshot),
                    ].join('\n'));
                }
            },
        },
        {
            name: 'get_changes',
            description: 'What changed in a sprite since you last read or edited it here: scripts and costumes added, changed or deleted, and whether you or the user did it, with the code before and after.',
            inputSchema: object({ sprite: SPRITE }),
            annotations: readOnly,
            async run({ sprite }) {
                const { snapshot, scripts } = await load(sprite);
                const before = seen.get(snapshot.target.id);
                remember(snapshot, scripts);
                if (!before) return text(`This is the first look at ${snapshot.target.name}; changes from now on will be reported.`);
                const out: string[] = [];
                for (const s of scripts) {
                    const old = before.scripts.get(s.id);
                    if (old && old.rev === s.rev) continue;
                    const by = snapshot.agentRevs[s.top] === s.rev ? 'agent' : 'user';
                    out.push(old ? `changed by ${by}: script ${s.id}\nbefore:\n${old.code}\nnow (rev ${s.rev}):\n${s.code}` : `added by ${by}: ${show(s)}`);
                }
                for (const [id, s] of before.scripts) {
                    if (!scripts.some((now) => now.id === id)) out.push(`deleted: script ${id}, was:\n${s.code}`);
                }
                for (const c of snapshot.target.costumes) {
                    const old = before.costumes.get(c.name);
                    if (old !== c.assetId) out.push(`${old ? 'changed' : 'added'}: costume ${c.name} (rev ${c.assetId})`);
                }
                for (const name of before.costumes.keys()) {
                    if (!snapshot.target.costumes.some((c: any) => c.name === name)) out.push(`deleted or renamed: costume ${name}`);
                }
                return text(out.length ? out.join('\n\n') : `Nothing changed in ${snapshot.target.name}.`);
            },
        },
        {
            name: 'arrange_scripts',
            description: 'Move scripts in the code area, or tidy up all of them into columns. Nothing about what they do changes, and running scripts keep running. x grows to the right, y down; read_scripts gives places and sizes. The comments on a script move along.',
            inputSchema: object({
                sprite: string('Sprite name, or "Stage"'),
                moves: { type: 'array', items: object({ script: string('Script id'), x: number('Left edge'), y: number('Top edge') }, ['script', 'x', 'y']) },
                tidy: { type: 'boolean', description: 'Line up every script of the sprite, instead of moves. Only when the user wants it: it takes their own arrangement apart' },
            }, ['sprite']),
            async run({ sprite, moves, tidy }) {
                if ((tidy === true) === (moves !== undefined)) throw new LiveError('bad-place', 'Give either moves or tidy.');
                const { snapshot, scripts } = await load(sprite);
                const places = tidy ? tidyPlaces(snapshot) : moves.map(({ script, x, y }: any) => {
                    const found = scripts.find((s) => s.id === script);
                    if (!found) throw new LiveError('no-script', `There is no script ${script} in ${snapshot.target.name}. Read the scripts again.`);
                    return { top: found.top, x, y };
                });
                if (!places.length) throw new LiveError('no-script', `${snapshot.target.name} has no scripts to move.`);
                const result = await call('arrange', { targetId: snapshot.target.id, moves: places });
                return text(`Moved ${places.length} script${places.length === 1 ? '' : 's'} as edit ${result.edit}.`);
            },
        },
        {
            name: 'edit_comments',
            description: [
                'Add, change, move or delete comments in the code area. A new one stands on its own, or with `script` it is attached to the first block of that script. To put one on any other block, write `// text` above that block with edit_scripts.',
                'To change one, give its id (c…, from read_scripts) and rev and only what should change; text null deletes it. Without x and y a new comment goes where there is room.',
            ].join('\n'),
            inputSchema: object({
                sprite: string('Sprite name, or "Stage"'),
                edits: {
                    type: 'array',
                    minItems: 1,
                    items: object({
                        comment: string('Comment id; leave out to add one'),
                        rev: string('Its rev; for a comment on a block, the rev of its script'),
                        text: { type: ['string', 'null'], description: 'Text, or null to delete' },
                        script: string('Attach a new comment to this script'),
                        x: number('Left edge'), y: number('Top edge'), width: number('Default 200'), height: number('Default 200'),
                        minimized: { type: 'boolean', description: 'Show only its first line' },
                    }),
                },
            }, ['sprite', 'edits']),
            async run({ sprite, edits }) {
                const { snapshot, scripts } = await load(sprite);
                const existing = readComments(snapshot);
                const ids: string[] = [];
                const touched = new Set<string>();
                const comments = edits.map(({ comment, rev, script, text: words, ...rest }: any) => {
                    if (comment !== undefined) {
                        const found = existing.find((c) => c.id === comment);
                        if (!found) throw new LiveError('no-comment', `There is no comment ${comment} in ${snapshot.target.name}. Read the scripts again.`);
                        const owner = found.script ? scripts.find((s) => s.id === found.script) : undefined;
                        if (rev !== found.rev && rev !== owner?.rev) {
                            throw new LiveError('conflict', `${rev ? 'The user changed this after you read it, so nothing was applied.' : 'Pass the rev you read.'} The current version:\n${owner ? show(owner) : showComment(found)}`);
                        }
                        if (found.script) touched.add(found.script);
                        ids.push(found.commentId);
                        return { id: found.commentId, rev: found.rev, value: words === null ? null : { ...(words === undefined ? {} : { text: words }), ...rest } };
                    }
                    if (typeof words !== 'string' || !words) throw new LiveError('bad-comment', 'A new comment needs a text.');
                    const owner = script === undefined ? undefined : scripts.find((s) => s.id === script);
                    if (script !== undefined && !owner) throw new LiveError('no-script', `There is no script ${script} in ${snapshot.target.name}. Read the scripts again.`);
                    const value = { blockId: owner?.top ?? null, text: words, width: 200, height: 200, minimized: false, ...rest };
                    const id = makeId();
                    if (value.x === undefined || value.y === undefined) Object.assign(value, placeComment(snapshot, value));
                    // The next one of this call must not land on it.
                    snapshot.target.comments[id] = value;
                    if (owner) touched.add(owner.id);
                    ids.push(id);
                    return { id, rev: null, value };
                });
                const result = await call('arrange', { targetId: snapshot.target.id, comments });
                const after = await load(sprite);
                const known = seen.get(snapshot.target.id);
                const changed = after.scripts.filter((s) => touched.has(s.id));
                if (known) for (const s of changed) known.scripts.set(s.id, s);
                return text([
                    `Applied as edit ${result.edit}.`,
                    ...readComments(after.snapshot).filter((c) => ids.includes(c.commentId)).map((c) => `comment ${c.id} rev ${c.rev} ${place(c.box)}${c.script ? ` on script ${c.script}` : ''}`),
                    ...changed.map((s) => `script ${s.id} rev ${s.rev}`),
                ].join('\n'));
            },
        },
        {
            name: 'create_variable',
            description: 'Create a variable or list so that scripts can use it as vars.name or lists.name.',
            inputSchema: object({
                name: string('Name'),
                sprite: string('Make it for this sprite only. Default: for all sprites'),
                list: { type: 'boolean', description: 'A list instead of a variable' },
            }, ['name']),
            async run({ name, sprite, list }) {
                const result = await call('createVariable', { name, list: list === true, id: makeId(), ...(sprite ? { sprite } : { global: true }) });
                return text(`Created ${list ? 'list' : 'variable'} ${name} (${result.scope}) as edit ${result.edit}.`);
            },
        },
        {
            name: 'read_costume',
            description: 'Read a costume or backdrop: SVG source for vector ones, the image for bitmaps. Gives the rev needed to replace it.',
            inputSchema: object({ project: PROJECT, sprite: SPRITE, costume: string('Costume name. Default: the current one') }),
            annotations: readOnly,
            async run({ project, sprite, costume }) {
                const from = project === undefined ? call : (await openProjectFile(project)).call;
                const { svg, base64, session: _, ...info } = await from('costume', { sprite, costume });
                if (svg !== undefined) return [...text(info), ...text(svg)];
                return [...text(info), { type: 'image', data: base64, mimeType: info.format === 'jpg' ? 'image/jpeg' : `image/${info.format}` }];
            },
        },
        {
            name: 'write_costume',
            description: 'Replace a vector costume with new SVG (pass the rev you read), or add a new costume or backdrop (a new name, no rev). Give the SVG itself, or a file: SVG, or PNG/JPEG for a new costume. The stage and the costume editor show it at once. Refused if the user changed the costume since you read it. SVGs have to be self-contained: no scripts, no external files.',
            inputSchema: object({
                sprite: TARGET,
                costume: string('Costume name. Default with a file: the file name'),
                rev: string('Its rev from read_costume; leave out to add a new costume'),
                svg: string('Complete SVG document'),
                file: FILE,
                centerX: number('Rotation center (SVG only). Default: unchanged, or the middle for a new costume'),
                centerY: number('Rotation center'),
            }, ['sprite']),
            async run({ file, ...args }) {
                needsSprite(args.sprite);
                if ((file === undefined) === (args.svg === undefined)) throw new LiveError('bad-costume', 'Give either svg or file.');
                if (file !== undefined) {
                    const asset = await readAsset(file, 'image');
                    args.costume ??= asset.name;
                    if (asset.svg === undefined) {
                        if (args.rev) throw new LiveError('bitmap', 'Images can only be added as a new costume. Leave out rev and choose a new name.');
                        const { sprite, costume } = args;
                        const added = await call('addBitmap', { sprite, costume, format: asset.format, base64: asset.base64 });
                        return text(`Applied as edit ${added.edit}. Costume ${added.costume} rev ${added.rev}, shown as ${added.shownAs?.join(' x ')} on the stage`);
                    }
                    args.svg = asset.svg;
                }
                if (!args.costume) throw new LiveError('bad-costume', 'Give the costume a name.');
                const result = await call('writeCostume', args);
                return text(`Applied as edit ${result.edit}. Costume ${result.costume} rev ${result.rev}`);
            },
        },
        {
            name: 'edit_assets',
            description: [
                'Add, rename and delete costumes (backdrops of the Stage) or sounds of one sprite, one or many at once. Everything in a call applies together or not at all, and is one edit to undo.',
                'rename: blocks that use the old name get the new one. Names can be patterns: {"name": "walk*", "to": "run*"} keeps the rest of each name, {"name": "*", "to": "frame {nn}"} numbers them 01, 02… in their order ({n} is 1, 2…). Swapping names works.',
                'delete: names or patterns like "old*". Refused if a script uses one of them, unless used is "delete"; used "keep" deletes only what no script uses and the sprite is not showing. To replace a file and keep its name and place, delete it and add the new one in the same call.',
                'add: {file} is an SVG, PNG or JPEG for costumes, a WAV or MP3 for sounds, or a folder to add all of those in it; {copy} takes one (or a pattern) from this sprite, or from another with from, or from another project with project and from; centers are kept. to names it: * is the name it had, {n} its number. For SVG you write yourself: write_costume.',
            ].join('\n'),
            inputSchema: object({
                sprite: TARGET,
                kind: { type: 'string', enum: ['costume', 'sound'] },
                rename: { type: 'array', items: object({ name: string('Name or pattern'), to: string('New name or pattern') }, ['name', 'to']) },
                delete: { type: 'array', items: { type: 'string' }, description: 'Names or patterns' },
                used: { type: 'string', enum: ['refuse', 'keep', 'delete'], description: 'What to do with those of delete that scripts use. Default: refuse' },
                add: { type: 'array', items: object({ file: string('Absolute path of a file or folder on this computer'), copy: string('Name or pattern to copy instead'), from: string('Sprite to copy from. Default: the same one'), project: string('Absolute path of an .sb3 file to copy from'), to: string('Name in the project. Default: the name it has') }) },
            }, ['sprite', 'kind']),
            annotations: { destructiveHint: true },
            async run({ sprite, kind, rename = [], delete: remove = [], used = 'refuse', add = [] }: {
                sprite?: string; kind: 'costume' | 'sound'; rename?: Array<{ name: string; to: string }>; delete?: string[]; used?: 'refuse' | 'keep' | 'delete';
                add?: Array<{ file?: string; copy?: string; from?: string; project?: string; to?: string }>;
            }) {
                needsSprite(sprite);
                if (kind !== 'costume' && kind !== 'sound') throw new LiveError('bad-kind', 'kind must be "costume" or "sound".');
                if (!['refuse', 'keep', 'delete'].includes(used)) throw new LiveError('bad-used', 'used must be "refuse", "keep" or "delete".');
                if (![rename, remove, add].every(Array.isArray) || !(rename.length + remove.length + add.length)) throw new LiveError('nothing-to-do', 'Give rename, delete or add, each as a list.');
                const assetsOf = (s: Snapshot): Asset[] => ((kind === 'sound' ? s.target.sounds : s.target.costumes) as any[]).map((a, index) => ({ index, name: a.name, rev: a.assetId }));
                const quote = (names: string[]) => `${names.slice(0, 30).map((n) => JSON.stringify(n)).join(', ')}${names.length > 30 ? ` and ${names.length - 30} more` : ''}`;
                const { snapshot } = await load(sprite);
                const { target } = snapshot;
                const all = assetsOf(snapshot);
                const word: 'costume' | 'backdrop' | 'sound' = kind === 'costume' && target.isStage ? 'backdrop' : kind;
                const where = `${target.name} (${word}s)`;
                // Every sprite can use a backdrop, but only its own costumes and sounds.
                const views = [snapshot, ...(word === 'backdrop' ? await loadOthers(snapshot) : [])].map(viewOf);

                const renames = new Map<number, Asset & { to: string }>();
                for (const { name, to } of rename) {
                    if (typeof to !== 'string' || !to) throw new LiveError('bad-name', 'Every rename needs to, the new name.');
                    pickAssets(all, name, where).forEach((a, i) => {
                        if (!renames.has(a.index)) renames.set(a.index, { index: a.index, name: a.name, rev: a.rev, to: fillName(to, a.star, i + 1) });
                    });
                }
                let removes = [...new Map(remove.flatMap((name) => pickAssets(all, name, where)).map(({ star: _, ...a }) => [a.index, a])).values()].sort((x, y) => x.index - y.index);
                const both = removes.filter((a) => renames.has(a.index));
                if (both.length) throw new LiveError('bad-name', `Nothing was changed: these would be both renamed and deleted: ${quote(both.map((a) => a.name))}`);

                const adds: Array<{ name: string; path?: string; copy?: Asset & { targetId: string }; other?: { file: ProjectFile; asset: any } }> = [];
                for (const { file, copy, from, project, to } of add) {
                    if ((file === undefined) === (copy === undefined)) throw new LiveError('bad-file', 'Every add needs either file or copy.');
                    if (file !== undefined) {
                        (await assetFiles(file, kind)).forEach((path, i) => {
                            const own = basename(path, extname(path));
                            adds.push({ name: to ? fillName(to, own, i + 1) : own, path });
                        });
                    } else if (project !== undefined) {
                        const other = await openProjectFile(project);
                        const source: Snapshot = await other.call('snapshot', { sprite: from ?? target.name });
                        pickAssets(assetsOf(source), copy!, `${source.target.name} (${kind}s) in that file`).forEach((a, i) => {
                            const asset = (kind === 'sound' ? source.target.sounds : source.target.costumes)[a.index];
                            adds.push({ name: to ? fillName(to, a.name, i + 1) : a.name, other: { file: other, asset } });
                        });
                    } else {
                        const source = from === undefined ? snapshot : (await load(from)).snapshot;
                        pickAssets(assetsOf(source), copy, `${source.target.name} (${kind}s)`).forEach(({ star: _, ...a }, i) => {
                            adds.push({ name: to ? fillName(to, a.name, i + 1) : a.name, copy: { ...a, targetId: source.target.id } });
                        });
                    }
                }
                if (adds.length > MAX_ASSETS) throw new LiveError('too-many', `That would add ${adds.length} ${word}s. At most ${MAX_ASSETS} at a time.`);

                const unnamed = picksUnnamed(views, word);
                const scriptsOf = new Map<View, ScriptText[]>();
                const label = ({ view, top }: { view: View; top: string }) => {
                    if (!scriptsOf.has(view)) scriptsOf.set(view, readScripts(view.snapshot));
                    return `${view.snapshot.target.name} script ${scriptsOf.get(view)!.find((s) => s.top === top)?.id}`;
                };
                const keyOf = (name: string) => (word === 'backdrop' ? `backdrop:${name}` : `${word}:${target.id}:${name}`);
                const uses = new Set(views.flatMap((v) => v.uses.map((u) => u.key)));
                const added = new Set([...adds.map((a) => a.name), ...[...renames.values()].map((r) => r.to)]);
                let kept: string[] = [];
                if (removes.length && used === 'keep') {
                    if (unnamed.length) throw new LiveError('unclear', `Nothing was changed. Which ${word}s are used cannot be told, because scripts pick them by number, by a name they put together, or as the next one: ${unnamed.slice(0, 10).map(label).join(', ')}. Read those, then delete by name.`);
                    const isUsed = (a: Asset) => uses.has(keyOf(a.name)) || (kind === 'costume' && a.index === target.currentCostume);
                    kept = removes.filter(isUsed).map((a) => a.name);
                    removes = removes.filter((a) => !isUsed(a));
                } else if (used === 'refuse') {
                    const inUse = removes.filter((a) => uses.has(keyOf(a.name)) && !added.has(a.name));
                    if (inUse.length) throw new LiveError('in-use', `Nothing was changed, because scripts use ${quote(inUse.map((a) => a.name))}. Find where with search_project. Change those scripts first, or pass used "keep" or "delete".`);
                }
                const changes = [...renames.values()].filter((r) => r.to !== r.name);
                if (!changes.length && !removes.length && !adds.length) return text(`Nothing to change.${kept.length ? ` In use and kept: ${quote(kept)}` : ''}`);
                const after = [...all.filter((a) => !removes.some((r) => r.index === a.index)).map((a) => renames.get(a.index)?.to ?? a.name), ...adds.map((a) => a.name)];
                const twice = [...new Set([...changes.map((r) => r.to), ...adds.map((a) => a.name)])].filter((n) => after.indexOf(n) !== after.lastIndexOf(n));
                if (twice.length) throw new LiveError('exists', `Nothing was changed, because these names would be in use twice: ${quote(twice)}`);

                // One by one, so that each fits through; nothing shows in the project until all of them are fine.
                const ready: Array<Record<string, unknown>> = [];
                for (const { name, path, copy, other } of adds) {
                    if (other) {
                        ready.push({ name, staged: (await call('stageAsset', { kind, ...await assetOf(other.file, other.asset) })).id });
                        continue;
                    }
                    if (path === undefined) {
                        ready.push({ name, copy });
                        continue;
                    }
                    try {
                        const asset = await readAsset(path, kind === 'sound' ? 'sound' : 'image');
                        ready.push({ name, staged: (await call('stageAsset', { kind, format: asset.format, ...(asset.svg === undefined ? { base64: asset.base64 } : { svg: asset.svg }) })).id });
                    } catch (error) {
                        if (error instanceof LiveError && error.code.startsWith('bad-')) throw new LiveError(error.code, `Nothing was changed. ${path}: ${error.message}`);
                        throw error;
                    }
                }
                const result = await call('editAssets', { targetId: target.id, kind, rename: changes, remove: removes, add: ready });

                // Do not report this edit as news in get_changes.
                for (const { targetId, revs } of [...result.touched, { targetId: target.id, revs: {} }]) {
                    const known = seen.get(targetId);
                    if (!known) continue;
                    const now: Snapshot = await call('snapshot', { targetId });
                    for (const s of readScripts(now)) if (revs[s.top]) known.scripts.set(s.id, s);
                    if (targetId === target.id) known.costumes = new Map(now.target.costumes.map((c: any) => [c.name, c.assetId]));
                }

                const old = new Set([...changes.map((r) => r.name), ...removes.map((r) => r.name)].filter((n) => !after.includes(n)));
                const texts = new Map<string, string>();
                for (const view of views) {
                    for (const [id, b] of Object.entries<any>(view.snapshot.target.blocks)) {
                        if (Array.isArray(b)) continue;
                        for (const input of Object.values<any>(b.inputs ?? {})) {
                            const value = Array.isArray(input?.[1]) && input[1][0] === 10 ? String(input[1][1]) : '';
                            if (!value || !old.has(value)) continue;
                            let top = id;
                            for (const at = new Set<string>(); view.snapshot.target.blocks[top]?.parent && !at.has(top); top = view.snapshot.target.blocks[top].parent) at.add(top);
                            texts.set(`${label({ view, top })}: ${JSON.stringify(value)}`, value);
                        }
                    }
                }
                const scripts = result.touched.map((t: any) => `${t.sprite} (${Object.keys(t.revs).length})`);
                const few = <T,>(list: T[], show: (item: T) => string) => [...list.slice(0, 40).map((i) => `  ${show(i)}`), ...(list.length > 40 ? [`  and ${list.length - 40} more`] : [])];
                return text([
                    `Applied as edit ${result.edit}. ${where} has ${after.length} now.`,
                    ...(changes.length ? [`Renamed ${changes.length}:`, ...few(changes, (r) => `${JSON.stringify(r.name)} -> ${JSON.stringify(r.to)}`)] : []),
                    ...(removes.length ? [`Deleted ${removes.length}: ${quote(removes.map((r) => r.name))}`] : []),
                    ...(kept.length ? [`In use and kept: ${quote(kept)}`] : []),
                    ...(result.added.length ? [`Added ${result.added.length}:`, ...few(result.added, (a: any) => `${JSON.stringify(a.name)}${a.seconds ? ` (${a.seconds} s)` : ''}${a.shownAs ? ` shown as ${a.shownAs.join(' x ')}` : ''}`)] : []),
                    ...(scripts.length ? [`Scripts with the new names: ${scripts.join(', ')}. They have new revs, so read them again before you edit them.${result.running ? ' The project is running; restart it to be sure they use the new names.' : ''}`] : []),
                    ...(removes.length && used === 'delete' ? removes.filter((r) => uses.has(keyOf(r.name)) && !after.includes(r.name)).slice(0, 20).map((r) => `warning: scripts still use the deleted ${word} ${JSON.stringify(r.name)}`) : []),
                    ...[...texts.keys()].slice(0, 10).map((t) => `warning: this text is the same as an old name and was not changed: ${t}`),
                    ...((changes.length || removes.length) && unnamed.length ? [`warning: these scripts pick a ${word} by number, by a name they put together, or as the next one, so check them: ${unnamed.slice(0, 10).map(label).join(', ')}${unnamed.length > 10 ? ' and more' : ''}`] : []),
                ].join('\n'));
            },
        },
        {
            name: 'create_sprite',
            description: 'Add a new sprite with one costume, from SVG or an SVG/PNG/JPEG file. The user stays on the sprite they are editing.',
            inputSchema: object({ name: string('Sprite name'), svg: string('Complete SVG document'), file: FILE, x: number('Default 0'), y: number('Default 0') }, ['name']),
            async run({ name, svg, file, x, y }) {
                if ((file === undefined) === (svg === undefined)) throw new LiveError('bad-costume', 'Give either svg or file.');
                const asset = file === undefined ? { svg } : await readAsset(file, 'image');
                const costume = asset.svg === undefined ? { format: (asset as any).format, base64: (asset as any).base64 } : { svg: asset.svg };
                const result = await call('createSprite', { name, x, y, ...costume });
                return text(`Applied as edit ${result.edit}. Sprite ${result.sprite}`);
            },
        },
        {
            name: 'monitors',
            description: [
                'The displays on the stage for variables, lists and values such as the timer. Without changes: lists them. With changes: show or hide them, change their style, move them.',
                'Names: "score", "Sprite1.hp", a list name, "timer", "answer", "loudness", "mouseX", "mouseY", "mouseDown", "Sprite1.x" (y, direction, size, volume, costume, costumeNumber), "Stage.backdrop". x and y are the top left corner of the display in stage pixels, counted from the top left of the stage (0 to 480, 0 to 360), unlike sprite positions.',
            ].join('\n'),
            inputSchema: object({
                changes: {
                    type: 'array',
                    minItems: 1,
                    items: object({
                        name: string('What it shows'),
                        list: { type: 'boolean', description: 'Only needed if a variable and a list have the same name' },
                        visible: { type: 'boolean', description: 'Default: true for a new one, or if nothing else is given' },
                        mode: { type: 'string', enum: ['default', 'large', 'slider', 'list'], description: 'Style. slider is for variables only; lists always have list' },
                        x: number('Left edge'), y: number('Top edge'),
                        width: number('Lists only'), height: number('Lists only'),
                        sliderMin: number('Default 0'), sliderMax: number('Default 100'),
                        decimals: { type: 'boolean', description: 'The slider may stop between whole numbers' },
                    }, ['name']),
                },
            }),
            async run({ changes }) {
                const { session: _, edit, ...result } = await call(changes ? 'setMonitors' : 'monitors', changes ? { changes } : {});
                return text(`${edit ? `Applied as edit ${edit}.\n` : ''}${JSON.stringify(result, null, 1)}`);
            },
        },
        {
            name: 'settings',
            description: [
                'The settings of the player. Without changes: shows them. framerate (30 is normal, 0 follows the screen), turbo, interpolation (smooths movement at 30 FPS), highQualityPen, cloneLimit (300, or "infinite"), removeFencing (sprites may leave the stage), removeLimits (sizes, effects, sound), warpTimer, disableCompiler, stageWidth, stageHeight, username.',
                'They hold until the project is closed; save stores them in the project (as a comment on the Stage, like TurboWarp\'s own button). The username belongs to this app and is never stored in the project.',
            ].join('\n'),
            inputSchema: object({
                changes: object({
                    framerate: number('Frames per second'), stageWidth: number('Pixels'), stageHeight: number('Pixels'),
                    cloneLimit: { type: ['number', 'string'], description: 'A number, or "infinite"' }, username: string('Letters, digits, _ and -'),
                    ...Object.fromEntries(['turbo', 'interpolation', 'highQualityPen', 'removeFencing', 'removeLimits', 'warpTimer', 'disableCompiler'].map((key) => [key, { type: 'boolean' }])),
                }),
                save: { type: 'boolean', description: 'Also store the settings in the project' },
            }),
            async run({ changes, save }) {
                const { session: _, edit, ...result } = await call(changes || save ? 'setSettings' : 'settings', changes || save ? { changes, save } : {});
                return text(`${edit ? `Applied as edit ${edit}.\n` : ''}${JSON.stringify(result, null, 1)}`);
            },
        },
        {
            name: 'debugger',
            description: [
                'TurboWarp\'s debugger. on: turn the debugger addon on, which adds its blocks and window; do this first, it is off until someone turns it on, and stays on. logs: what the debugger blocks in the scripts wrote (log, warn, error, breakpoint, timers), with where they are; pass since to get only what is new. clear: forget those logs (the user\'s debugger window keeps its own). threads: the scripts running now and the block each one is at. step: while paused, run the next block and stop again.',
                'Put the blocks in with edit_scripts: call("debugger: log %s", vars.x). A breakpoint pauses the project; go on with control resume. threads and step need the setting disableCompiler to be true before the project is started; set it back afterwards.',
            ].join('\n'),
            inputSchema: object({
                action: { type: 'string', enum: ['on', 'logs', 'clear', 'threads', 'step'] },
                since: number('Only logs after this number: next of the previous call'),
                count: number('Blocks to step, up to 200. Default 1'),
            }, ['action']),
            async run(args) {
                const { session: _, logs, threads = [], at, available, next, ...result } = await call('debug', args);
                // Say where in the words of the scripts.
                const code = new Map<string, { snapshot: Snapshot; scripts: ScriptText[] }>();
                const where = async ({ sprite, blockId, scriptId, ...rest }: any) => {
                    if (sprite && !code.has(sprite) && code.size < 10) code.set(sprite, await load(sprite));
                    const known = code.get(sprite);
                    return {
                        ...rest, sprite,
                        ...(scriptId ? { script: known?.scripts.find((s) => s.top === scriptId)?.id } : {}),
                        ...(blockId && known ? { block: readBlock(known.snapshot, blockId)?.slice(0, 300) } : {}),
                    };
                };
                const lines: string[] = [JSON.stringify({ ...result, next })];
                if (!available) lines.push('The debugger addon is off, so its blocks do nothing. Turn it on with action on.');
                for (const { id, count, ...log } of logs) lines.push(JSON.stringify({ n: id, ...(count > 1 ? { count } : {}), ...await where(log) }));
                if (args.action === 'logs' && !logs.length) lines.push('No logs.');
                if (threads.length) lines.push('threads:');
                for (const t of threads.slice(0, 100)) lines.push(JSON.stringify(await where(t)));
                if (threads.length > 100) lines.push(`and ${threads.length - 100} more`);
                if (at) lines.push(`next block: ${JSON.stringify(await where(at))}`);
                return text(lines.join('\n'));
            },
        },
        {
            name: 'extensions',
            description: 'The extensions the project has loaded, with how to write their blocks in scripts. With search: also look in TurboWarp\'s extension gallery.',
            inputSchema: object({ search: string('Words from the name or description, in English or the user\'s language'), blocks: string('List the blocks of only this loaded extension') }),
            annotations: { ...readOnly, openWorldHint: true },
            async run({ search, blocks }) {
                const { session: _, ...result } = await call('extensions', { search });
                const { snapshot } = await load();
                const specs = (snapshot.extensionBlocks ?? []).filter((b) => b.shape !== 'menu' && (!blocks || b.extension === blocks));
                const lines = specs.map(usage);
                return text([JSON.stringify(result, null, 1), ...(lines.length ? ['Blocks:', ...lines] : [])].join('\n').slice(0, MAX_TEXT));
            },
        },
        {
            name: 'add_extension',
            description: [
                'Load an extension, or load it again after its code changed. extension: the id or name from TurboWarp\'s gallery, a built-in one (pen, music, …), or an https address. file: an extension of your own (JavaScript on this computer).',
                'Everything outside TurboWarp\'s gallery is only loaded if the user allows it in the question AgentWarp shows them; tell them to look. If this returns before they have answered, call it again with the same arguments.',
                'With file, an extension of the same id is replaced by the new code; with an address, pass update. Scripts keep their blocks. Listeners and drawings the old version made stay until the project is opened again. This cannot be undone with undo_edit. An extension is saved with the project only if a script uses it.',
            ].join('\n'),
            inputSchema: object({ extension: string('Id, name or https address'), file: string('Absolute path of a .js file'), update: { type: 'boolean', description: 'Load it again, even if it is already there' } }),
            annotations: { readOnlyHint: false, openWorldHint: true },
            async run({ extension, file, update }) {
                if ((file === undefined) === (extension === undefined)) throw new LiveError('bad-extension', 'Give either extension or file.');
                let code: string | undefined;
                if (file !== undefined) {
                    if (typeof file !== 'string' || !isAbsolute(file) || !/\.m?js$/i.test(file)) throw new LiveError('bad-file', 'file must be the absolute path of a .js file.');
                    try {
                        code = await readFile(file, 'utf8');
                    } catch (error: any) {
                        throw new LiveError('bad-file', `Could not read ${file} (${error.code ?? error.message}).`);
                    }
                }
                const { waiting, status, name, id, missing, blocks } = await call('loadExtension', { extension, code, update });
                if (waiting === 'permission') return text('AgentWarp is asking the user whether this extension may be loaded. Tell them, then call this again with the same arguments.');
                if (waiting) return text('The extension is still loading. Call this again with the same arguments.');
                const did = { added: 'Added', updated: 'Updated', already: 'Already loaded:' }[status as string];
                return text([
                    `${did} ${name} (${id}).`,
                    ...(missing ?? []).map((m: any) => `warning: ${m.sprite} still uses ${m.opcode}, which the new version does not have`),
                    ...(blocks.length ? ['Its blocks:', ...blocks.map(usage)] : []),
                ].join('\n').slice(0, MAX_TEXT));
            },
        },
        {
            name: 'see_stage',
            description: 'A picture of the stage as it looks right now, with the timer: what the user sees, or with where "test" the background copy as play left it.',
            inputSchema: object({ where: WHERE }),
            annotations: readOnly,
            async run({ where } = {} as any) {
                const result = where === 'test' ? await call('test', { method: 'stageImage' }) : await call('stageImage');
                const file = await savePicture(result.image);
                return [...text(`timer: ${result.timer}${file ? `\nfile: ${file}` : ''}`), image(result.image)];
            },
        },
        {
            name: 'inspect',
            description: 'What the project is doing right now: values of variables and lists, timer, clones, pressed keys, a question it is asking, and script errors. Works while it runs or is paused. This is the user\'s own stage, or with where "test" the background copy as play left it.',
            inputSchema: object({ where: WHERE, names: { type: 'array', items: { type: 'string' }, description: 'Only these: "score", "Sprite1.hp", "Sprite1.x", "timer", "clones". Lists show up to 100 items. Default: every variable, lists shortened' } }),
            annotations: readOnly,
            async run({ where, names }) {
                const { session: _, ...result } = where === 'test' ? await call('test', { method: 'inspect', params: { names } }) : await call('inspect', { names });
                return text(result);
            },
        },
        {
            name: 'play',
            description: [
                'Test the project by using it like a person: keys, mouse, answers and waits in one go, with values recorded over time and screenshots at chosen moments. This is the way to check that your change works.',
                'Each step is one of: {"wait": 500} (ms), {"until": "score >= 10", "timeout": 5000}, {"key": "space", "hold": 200}, {"keyDown": "right"}, {"keyUp": "right"}, {"click": {"x": 0, "y": 0}} or {"click": {"sprite": "Button"}}, {"move": {"x": 0, "y": 0}}, {"mouseDown": true}, {"mouseUp": true}, {"answer": "text"}, {"screenshot": true}, {"pause": true} (freezes the project there and ends).',
                'For a drag: move, mouseDown, move, mouseUp. Positions are stage coordinates. Keys still held are released at the end.',
                'It runs in a copy of the project in the background, without sound: the user\'s own stage, and what they do there, are not touched. Time moves frame by frame there, so a picture after {"wait": 1330} is exactly that moment, and a minute of the project takes less than a minute. frameMs says what a frame costs; above 16 it would not keep up at 60 FPS.',
                'Screenshots are in the answer and, full size, in the files it names. Look at them full size. Take them where things switch, start and end, not only in between, and say you checked something only if a picture shows it.',
                'start and run take over the latest edits. Without them it goes on where the last call ended, so look further with more steps, or with inspect and see_stage and where "test".',
                'run tests one part alone: a script that is only there for this test, such as whenFlagClicked(() => { call("draw %n", 5); });, together with set for the values it needs.',
                'With where "editor" it is the user\'s own stage, at most 20 seconds: only when the user asks to see it there, or for what the background cannot do (pause, camera, microphone, cloud). If they click the flag or stop meanwhile, it ends.',
            ].join('\n'),
            inputSchema: object({
                start: { type: 'boolean', description: 'Click the green flag first. Default: continue with what is running' },
                run: { ...object({ sprite: string('Sprite name, or "Stage"'), code: string('One script, written as for edit_scripts') }, ['sprite', 'code']), description: 'Instead of start: run only this script' },
                set: { type: 'object', description: 'Values to begin with: {"score": 5, "Sprite1.items": [1, 2]}, or single items of a list: {"Sprite1.items": {"31": 0.7}}' },
                where: { type: 'string', enum: ['test', 'editor'], description: 'Default: test' },
                steps: { type: 'array', items: { type: 'object' }, description: 'What to do, in order' },
                watch: { type: 'array', items: { type: 'string' }, description: 'Values to record after every step: "score", "Sprite1.x", "Sprite1.costume", "timer", "clones"' },
                every: number('Also record them every so many ms, to follow a movement'),
            }),
            async run({ where, run, ...args }) {
                let reply: any;
                if (where === 'editor') {
                    if (run || args.set) throw new LiveError('bad-step', 'run and set are only for background tests.');
                    reply = await call('play', args);
                } else {
                    let script;
                    if (run) {
                        if (args.start) throw new LiveError('bad-step', 'Give either start or run.');
                        const { snapshot } = await load(run.sprite);
                        const plan = planEdits(snapshot, [{ code: run.code }]);
                        if (plan.ops.length !== 1) throw new LiveError('bad-step', 'run takes one script.');
                        script = { sprite: snapshot.target.isStage ? 'Stage' : snapshot.target.name, ops: plan.ops, variables: plan.variables };
                    }
                    reply = await call('test', { method: 'play', fresh: !!(args.start || run), params: { ...args, ...(script ? { script } : {}) } });
                }
                const { session: _, screenshots, timeline, stopped, logs = [], ...result } = reply;
                const files: Array<string | null> = [];
                for (const s of screenshots) files.push(await savePicture(s.image));
                return [
                    ...text([
                        ...(stopped ? [`STOPPED: ${stopped}`] : []),
                        `result: ${JSON.stringify(result)}`,
                        ...(logs.length ? ['debugger logs:', ...logs.map(({ blockId, ...l }: any) => JSON.stringify(l))] : []),
                        'timeline:',
                        ...timeline.map((t: any) => JSON.stringify(t)),
                    ].join('\n')),
                    ...screenshots.flatMap((s: any, i: number) => [...text(`screenshot at ${s.ms} ms${files[i] ? `: ${files[i]}` : ''}`), image(s.image)]),
                ];
            },
        },
        {
            name: 'control',
            description: 'Press the buttons of the user\'s own stage: green flag (start), stop, pause, resume. Only when the user asks for it: they may be watching or trying something. To test, use play.',
            inputSchema: object({ action: { type: 'string', enum: ['start', 'stop', 'pause', 'resume'] } }, ['action']),
            async run({ action }) {
                await call('control', { action });
                return text({ start: 'Started.', stop: 'Stopped.', pause: 'Paused.', resume: 'Resumed.' }[action as string]);
            },
        },
        {
            name: 'versions',
            description: [
                'Save the project, and go back to earlier versions of it.',
                'save writes the open project, with the user\'s own unsaved changes, over its .sb3 file: only when the user asked for that.',
                'list shows the versions there are. They are made without you: before your first edit, after every save, before a restore. keep adds one with a name, before a big change or when something works.',
                'restore puts the whole project back to a version, including what the user did since: only when the user wants that. What is there now is kept as a version first, and the file does not change until it is saved. To take back just your own last edits, use undo_edit.',
                'file writes a version to an .sb3 and gives its path, for read_scripts, compare_projects and the like: to see what changed since, or to bring back one script of it.',
                'The history is a Git repository in the folder of the app, on this computer only.',
            ].join('\n'),
            inputSchema: object({
                action: { type: 'string', enum: ['list', 'save', 'keep', 'restore', 'file'] },
                name: string('For keep: a few words in the language of the user'),
                id: string('For restore and file: the version from list'),
            }, ['action']),
            annotations: { destructiveHint: true },
            async run({ action, name, id }: { action: string; name?: string; id?: string }) {
                const unsaved = (s: any) => `${s.file ? `File: ${s.file}` : 'No file yet'}${s.unsaved ? ', with unsaved changes' : ', everything is saved'}`;
                if (action === 'list') {
                    const result = await call('versions');
                    const what: Record<string, string> = { auto: 'automatic', edit: 'before agent edits', saved: 'when it was saved', restore: 'before another version was restored', named: 'kept', returned: 'came back in another file', adopted: 'an alternative was taken over' };
                    return text([
                        unsaved(result),
                        ...result.versions.map((v: any) => `version ${String(v.id).slice(0, 10)}: ${new Date(v.created * 1000).toLocaleString('sv')} ${v.name ? JSON.stringify(v.name) : what[v.kind] ?? v.kind}${v.saved && v.kind !== 'saved' ? ', saved to the file' : ''}${v.current ? ' (same as now)' : ''}`),
                        ...(result.versions.length ? [] : ['No versions yet.']),
                        ...(result.alternative ? [`This is the alternative ${JSON.stringify(result.alternative)}.`] : []),
                        ...(result.alternatives ?? []).filter((a: any) => !a.here).map((a: any) => `alternative ${JSON.stringify(a.name)}${a.open ? ', open' : ''}${a.adopted ? ', taken over' : ''}`),
                    ].join('\n'));
                }
                if (action === 'save') {
                    const result = await call('saveFile');
                    return text(`Saved to ${result.file} (${(result.bytes / 1e6).toFixed(1)} MB).${result.unsaved ? ' The user changed something meanwhile, which is not in the file yet.' : ''}`);
                }
                if (action === 'keep') {
                    if (!name?.trim()) throw new LiveError('bad-name', 'Give the version a name.');
                    return text(`Kept as version ${String((await call('keepVersion', { name: name.trim() })).id).slice(0, 10)}.`);
                }
                if (action === 'restore') {
                    if (!id) throw new LiveError('no-version', 'Give the id of a version from list.');
                    const result = await call('restoreVersion', { id });
                    return text(`The project is back at version ${id}. What was there before is version ${String(result.kept).slice(0, 10)}. Nothing is saved to the file yet. Read scripts again before you edit them.`);
                }
                if (action === 'file') {
                    if (!id) throw new LiveError('no-version', 'Give the id of a version from list.');
                    return text((await call('versionFile', { id })).file);
                }
                throw new LiveError('bad-action', 'action must be "list", "save", "keep", "restore" or "file".');
            },
        },
        {
            name: 'alternatives',
            description: [
                'Try something without touching the project: an alternative is a copy of it in a window of its own, with its own history. Use all of this only when the user asks for it, for example "try a version with gravity", "make three variants", "use that one".',
                'begin: start one from the project as it is now, with a short name in the language of the user. It opens behind what the user is doing. Work on it with the project it gives you ("open-3"), while the user goes on in the original. For several variants, begin several.',
                'adopt: take one over into the project it came from. If nobody changed the original meanwhile, it is done. Otherwise nothing is changed yet, and you get what the alternative changed: bring that into the original with the usual tools, next to what was done there, test it, and then call finish.',
                'away: close it and take it off the list. It stays in the history.',
                'To tell the user what differs, use compare_projects with files from versions. versions, action list, shows the alternatives there are.',
            ].join('\n'),
            inputSchema: object({
                action: { type: 'string', enum: ['begin', 'adopt', 'finish', 'away'] },
                name: string('Name of the alternative'),
            }, ['action', 'name']),
            annotations: { destructiveHint: true },
            async run({ action, name }: { action: string; name: string }) {
                if (typeof name !== 'string' || !name.trim()) throw new LiveError('bad-name', 'Give the alternative a name.');
                if (action === 'begin') {
                    const { window } = await call('beginAlternative', { name: name.trim() });
                    return text(`Begun. The alternative ${JSON.stringify(name.trim())} is open-${window}: give that as project to the other tools. It may take a moment to load. Your chosen project is still the original.`);
                }
                if (action === 'adopt') {
                    const result = await call('adoptAlternative', { name });
                    if (result.adopted) return text(`The project is now as in ${JSON.stringify(result.name)}. What was there before is version ${String(result.kept).slice(0, 10)}. Nothing is saved to the file yet. Read scripts again before you edit them.`);
                    return text([
                        `The original was changed since ${JSON.stringify(result.name)} began, so both have to be put together. Nothing was changed yet.`,
                        `Before: ${result.before}`,
                        `The alternative: ${result.after}`,
                        'Bring these changes into the project: scripts with edit_scripts, costumes and sounds with edit_assets (project: the file of the alternative). Keep what was done in the original. Ask the user only where the two cannot go together. Then test it, and call this with action finish.',
                        '',
                        compareProjects(await loadAll(result.before), await loadAll(result.after)),
                    ].join('\n'));
                }
                if (action === 'finish') return text(`${JSON.stringify((await call('finishAlternative', { name })).name)} is part of the project now. Nothing is saved to the file yet.`);
                if (action === 'away') return text(`${JSON.stringify((await call('putAwayAlternative', { name })).name)} is put away. It stays in the history.`);
                throw new LiveError('bad-action', 'action must be "begin", "adopt", "finish" or "away".');
            },
        },
        {
            name: 'undo_edit',
            description: 'Undo one of your own edits (the last one by default). The user\'s edits are never undone: if they changed the same thing afterwards, this is refused.',
            inputSchema: object({ edit: number('Edit number. Default: your last edit') }),
            async run({ edit }) {
                const result = await call('undo', edit ? { edit } : {});
                return text(`Undone: ${result.undone}. ${result.left} edits left to undo.`);
            },
        },
    ];
}

export const describeError = (error: unknown): string => {
    if (error instanceof EditError) return `Nothing was applied. Fix this and try again:\n${error.message}`;
    return error instanceof Error ? error.message : String(error);
};
