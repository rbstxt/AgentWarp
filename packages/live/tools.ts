/** The tools T3 Code's agents get for the project that is open in AgentWarp. */
import { makeId } from '../core/ids.ts';
import { LiveError, type Call } from './connection.ts';
import { EditError, planEdits, readBlock, readScripts, type EditRequest, type ScriptText, type Snapshot } from './project-text.ts';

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
const SPRITE = string('Sprite name, or "Stage". Default: the sprite the user is editing');

const image = (dataUrl: string): Content => {
    const [head, data] = dataUrl.split(',');
    return { type: 'image', data, mimeType: head.slice(5).split(';')[0] };
};

const show = (s: ScriptText): string => `--- script ${s.id} rev ${s.rev} (${s.blocks} blocks)\n${s.code}`;
const firstLine = (code: string): string => code.split('\n').find((l) => l.trim() && !l.startsWith('//')) ?? '';

interface Seen {
    scripts: Map<string, ScriptText>;
    costumes: Map<string, string>;
}

export function createTools(call: Call): Tool[] {
    /** What this agent saw last, per sprite, to report what changed since. */
    let session: string | undefined;
    const seen = new Map<string, Seen>();

    const load = async (sprite?: string): Promise<{ snapshot: Snapshot; scripts: ScriptText[] }> => {
        const snapshot: Snapshot = await call('snapshot', sprite ? { sprite } : {});
        if (snapshot.session !== session) {
            seen.clear();
            session = snapshot.session;
        }
        return { snapshot, scripts: readScripts(snapshot) };
    };
    const remember = (snapshot: Snapshot, scripts: ScriptText[]) => {
        seen.set(snapshot.target.id, {
            scripts: new Map(scripts.map((s) => [s.id, s])),
            costumes: new Map(snapshot.target.costumes.map((c: any) => [c.name, c.assetId])),
        });
    };

    return [
        {
            name: 'get_state',
            description: 'What is open in the AgentWarp editor right now: project, sprites and their costumes, the sprite and block the user has selected (with its code), whether the project is running, and the timer. Start here. "This block" or "here" in a request usually means the selection.',
            inputSchema: object({}),
            annotations: readOnly,
            async run() {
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
                return text({ ...state, targets: state.targets.map(({ id, ...t }: any) => t), selected });
            },
        },
        {
            name: 'read_scripts',
            description: 'Read the scripts of a sprite as text (one TypeScript-like statement per script), each with the id and rev needed to edit it. Large sprites give an outline; then pass the ids you need in `scripts`, or `find`.',
            inputSchema: object({
                sprite: SPRITE,
                scripts: { type: 'array', items: { type: 'string' }, description: 'Only these script ids' },
                find: string('Only scripts whose code contains this text'),
            }),
            annotations: readOnly,
            async run({ sprite, scripts: ids, find }) {
                const { snapshot, scripts } = await load(sprite);
                remember(snapshot, scripts);
                const wanted = scripts.filter((s) => (!ids || ids.includes(s.id)) && (!find || s.code.includes(find)));
                const names = (t: any) => ({ variables: Object.values<any>(t.variables).map((v) => v[0]), lists: Object.values<any>(t.lists).map((v) => v[0]) });
                const head = [
                    `${snapshot.target.name}: ${wanted.length} of ${scripts.length} scripts`,
                    ...(ids ? [] : [
                        `own: ${JSON.stringify(names(snapshot.target))}`,
                        ...(snapshot.stage ? [`global: ${JSON.stringify(names(snapshot.stage))}`] : []),
                    ]),
                ];
                const full = wanted.map(show).join('\n\n');
                if (full.length <= MAX_TEXT || ids) return text([...head, '', full].join('\n'));
                return text([...head, 'Too long to show in full. Outline (read the ones you need with `scripts`):', '',
                    ...wanted.map((s) => `${s.id} rev ${s.rev} (${s.blocks} blocks) ${firstLine(s.code).slice(0, 140)}`)].join('\n'));
            },
        },
        {
            name: 'edit_scripts',
            description: [
                'Change, add or delete scripts of one sprite. The change appears in the open editor at once, without reloading the project: the stage keeps running and the user keeps their place. A running script uses its new blocks from its next start.',
                'Each edit is {script, rev, code}: the whole new code of that script. Leave out script and rev to add a new script; code null deletes. Several edits apply together or not at all.',
                'If the user changed a script since you read it, the edit is refused: read it again and redo your change on top of theirs.',
                'Code: whenFlagClicked(() => { forever(() => { moveSteps(10); }); }); — vars.name and lists.name for data, define("jump %n", { warp: true }, (height = 10) => {...}) and call("jump %n", 5) for custom blocks, `// text` above a block for a comment. Keep the `// @a…` and `// @c…` lines. Copy the style of the scripts you read. New variables: create_variable first.',
            ].join('\n'),
            inputSchema: object({
                sprite: string('Sprite name, or "Stage"'),
                edits: {
                    type: 'array',
                    minItems: 1,
                    items: object({
                        script: string('Script id from read_scripts'),
                        rev: string('Its rev from read_scripts'),
                        code: { type: ['string', 'null'], description: 'The complete new code, or null to delete the script' },
                    }, ['code']),
                },
                summary: string('A few words on what this changes, shown to the user for undo'),
            }, ['sprite', 'edits']),
            async run({ sprite, edits, summary }: { sprite: string; edits: EditRequest[]; summary?: string }) {
                const { snapshot, scripts } = await load(sprite);
                const stale = edits.filter((e) => {
                    const now = scripts.find((s) => s.id === e.script);
                    return e.script && e.rev && now && now.rev !== e.rev;
                });
                if (stale.length) {
                    throw new LiveError('conflict', [
                        'The user changed this after you read it, so nothing was applied. Redo your edit on top of the current version:',
                        ...stale.map((e) => show(scripts.find((s) => s.id === e.script)!)),
                    ].join('\n\n'));
                }
                const plan = planEdits(snapshot, edits);
                const result = await call('apply', { targetId: snapshot.target.id, ops: plan.ops, variables: plan.variables, label: summary?.slice(0, 200) });
                const after = await load(sprite);
                // Only what this edit touched: other changes are still news to the agent.
                const known = seen.get(snapshot.target.id);
                const tops = new Set(result.scripts.filter(Boolean).map((s: any) => s.top));
                const touched = after.scripts.filter((s) => tops.has(s.top));
                if (known) {
                    for (const e of edits) if (e.script) known.scripts.delete(e.script);
                    for (const s of touched) known.scripts.set(s.id, s);
                }
                return text([
                    `Applied as edit ${result.edit}.${result.running ? ' The project is running; the new blocks take effect the next time these scripts start.' : ''}`,
                    ...plan.warnings.map((w) => `warning: ${w}`),
                    ...touched.map((s) => `script ${s.id} rev ${s.rev}: ${firstLine(s.code).slice(0, 140)}`),
                ].join('\n'));
            },
        },
        {
            name: 'get_changes',
            description: 'What changed in a sprite since you last read or edited it here: scripts and costumes added, changed or deleted, and whether you or the user did it, with the code before and after.',
            inputSchema: object({ sprite: SPRITE }),
            annotations: readOnly,
            async run({ sprite }) {
                const previousSession = session;
                const { snapshot, scripts } = await load(sprite);
                const before = previousSession === snapshot.session ? seen.get(snapshot.target.id) : undefined;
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
            inputSchema: object({ sprite: SPRITE, costume: string('Costume name. Default: the current one') }),
            annotations: readOnly,
            async run({ sprite, costume }) {
                const { svg, base64, session: _, ...info } = await call('costume', { sprite, costume });
                if (svg !== undefined) return [...text(info), ...text(svg)];
                return [...text(info), { type: 'image', data: base64, mimeType: info.format === 'jpg' ? 'image/jpeg' : `image/${info.format}` }];
            },
        },
        {
            name: 'write_costume',
            description: 'Replace a vector costume with new SVG (pass the rev you read), or add a new one (a new name, no rev). The stage and the costume editor show it at once. Refused if the user changed the costume since you read it. The SVG has to be self-contained: no scripts, no external files.',
            inputSchema: object({
                sprite: SPRITE,
                costume: string('Costume name'),
                rev: string('Its rev from read_costume; leave out to add a new costume'),
                svg: string('Complete SVG document'),
                centerX: number('Rotation center. Default: unchanged, or the middle for a new costume'),
                centerY: number('Rotation center'),
            }, ['costume', 'svg']),
            async run(args) {
                const result = await call('writeCostume', args);
                return text(`Applied as edit ${result.edit}. Costume ${result.costume} rev ${result.rev}`);
            },
        },
        {
            name: 'see_stage',
            description: 'A picture of the stage as it looks right now, with the timer.',
            inputSchema: object({}),
            annotations: readOnly,
            async run() {
                const result = await call('stageImage');
                return [...text(`timer: ${result.timer}`), image(result.image)];
            },
        },
        {
            name: 'control',
            description: 'Click the green flag (start) or the stop button. Starting begins the project from the top and resets the timer, so only do it when the user expects that.',
            inputSchema: object({ action: { type: 'string', enum: ['start', 'stop'] } }, ['action']),
            async run({ action }) {
                await call('control', { action });
                return text(action === 'start' ? 'Started.' : 'Stopped.');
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
