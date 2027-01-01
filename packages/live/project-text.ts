/**
 * Scripts of the open project as text, and edited text back to blocks.
 *
 * Works on a snapshot of one sprite (see `snapshot()` in the app's live-core.mjs) and reuses the
 * text format and the reconciler that the CLI uses. Only the scripts an edit names are ever
 * rebuilt; block ids survive wherever the block does.
 */
import { withBlockSpecs, type BlockSpec } from '../core/catalog/index.ts';
import type { Block, Diagnostic, Script } from '../core/ir.ts';
import { argKeys, renamedArgs } from '../core/ir.ts';
import type { AnchorMap } from '../core/extract.ts';
import { extractTarget } from '../core/extract.ts';
import { reconcileTarget, type TargetDecls } from '../core/reconcile.ts';
import { cleanUpPlus, placeNew, scriptBoxes } from '../core/layout.ts';
import { validateProject } from '../core/validate.ts';
import { tsFormat } from '../../formats/ts/index.ts';

export interface Snapshot {
    session: string;
    target: any;
    stage: any | null;
    others: any[];
    revs: Record<string, string>;
    commentRevs: Record<string, string>;
    agentRevs: Record<string, string>;
    /** Blocks of loaded extensions that the catalog does not know. */
    extensionBlocks: BlockSpec[];
    /** Blocks of addons: called like custom blocks, but defined nowhere in the project. */
    addonBlocks: Array<{ proccode: string; args: string[] }>;
}

export interface ScriptText {
    /** Short label, the same for as long as the script exists. */
    id: string;
    /** Id of the top block. */
    top: string;
    rev: string;
    code: string;
    blocks: number;
    /** Where it is in the code area, and its size with its comments. */
    box: { x: number; y: number; width: number; height: number };
}

export interface CommentText {
    /** Short label, like those of scripts. */
    id: string;
    commentId: string;
    rev: string;
    text: string;
    /** The script it hangs on, or null for a comment on its own. */
    script: string | null;
    box: { x: number; y: number; width: number; height: number };
    minimized: boolean;
}

export interface SerializedScript {
    top: string;
    blocks: Record<string, any>;
    comments: Record<string, any>;
}

export interface EditRequest {
    /** Label of the script to change; absent to add a new script. */
    script?: string;
    rev?: string;
    /** New code; null deletes the script. */
    code: string | null;
}

export interface EditPlan {
    ops: Array<{ remove: { top: string; rev: string } | null; add: SerializedScript | null }>;
    variables: Array<{ targetId: string; id: string; name: string; type: string }>;
    warnings: string[];
}

export class EditError extends Error {}

const isTop = (b: any): boolean => Array.isArray(b) || b?.topLevel === true;

/** A label made from the id alone, so it does not depend on what else is in the sprite. */
function label(prefix: 'a' | 'c', id: string, taken: Set<string>): string {
    let h = 2166136261;
    for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
    let n = (h >>> 0) % 900000;
    while (taken.has(`${prefix}${100000 + n}`)) n = (n + 1) % 900000;
    const out = `${prefix}${100000 + n}`;
    taken.add(out);
    return out;
}

function eachBlock(top: Block | undefined, visit: (b: Block) => void): void {
    for (let b = top; b; b = b.next) {
        visit(b);
        for (const input of Object.values(b.inputs)) {
            if ((input.kind === 'block' || input.kind === 'stack') && input.block) eachBlock(input.block, visit);
        }
    }
}

function projectOf(snapshot: Snapshot, target = snapshot.target): any {
    return { targets: [...(snapshot.stage ? [snapshot.stage] : []), target, ...snapshot.others] };
}

interface Extracted {
    scripts: Script[];
    anchors: AnchorMap;
    nodeById: Map<string, Block>;
}

/** The debugger's blocks have invisible characters in their names. Agents see and write these instead. */
const DEBUGGER_BLOCKS = ['log %s', 'warn %s', 'error %s', 'breakpoint', 'start timer %s', 'stop timer %s'].map((name) => {
    const [, words, rest] = /^([a-z ]*[a-z])(.*)$/.exec(name)!;
    return { shown: `debugger: ${name}`, proccode: `\u200B\u200B${words}\u200B\u200B${rest}` };
});
const hideMarks = (text: string): string => DEBUGGER_BLOCKS.reduce((t, b) => t.replaceAll(b.proccode, b.shown), text);
const addMarks = (code: string): string =>
    DEBUGGER_BLOCKS.reduce((t, b) => t.replaceAll(`"${b.shown}"`, JSON.stringify(b.proccode)).replaceAll(`'${b.shown}'`, JSON.stringify(b.proccode)), code);

const ADDON = 'agentwarp-addon-';
const withoutAddons = (blocks: Record<string, any>): Record<string, any> => Object.fromEntries(Object.entries(blocks).filter(([id]) => !id.startsWith(ADDON)));

/** The snapshot with a definition for every addon block, so that calls of them are understood like any other. */
function withAddons(snapshot: Snapshot): Snapshot {
    const blocks: Record<string, any> = { ...snapshot.target.blocks };
    const used = new Set(Object.values<any>(blocks).filter((b) => b?.opcode === 'procedures_definition').map((b) => blocks[b.inputs?.custom_block?.[1]]?.mutation?.proccode));
    for (const [i, { proccode, args }] of (snapshot.addonBlocks ?? []).entries()) {
        if (used.has(proccode)) continue;
        const [definition, prototype] = [`${ADDON}${i}`, `${ADDON}${i}-prototype`];
        const block = { next: null, parent: null, inputs: {}, fields: {}, shadow: false, topLevel: false };
        blocks[definition] = { ...block, opcode: 'procedures_definition', inputs: { custom_block: [1, prototype] }, topLevel: true, x: 0, y: 0 };
        blocks[prototype] = {
            ...block, opcode: 'procedures_prototype', parent: definition, shadow: true,
            mutation: {
                tagName: 'mutation', children: [], proccode, warp: 'false',
                argumentids: JSON.stringify(args.map((_, n) => `arg${n}`)), argumentnames: JSON.stringify(args), argumentdefaults: JSON.stringify(args.map(() => '')),
            },
        };
    }
    return { ...snapshot, target: { ...snapshot.target, blocks } };
}

function extract(snapshot: Snapshot): Extracted {
    const { scripts, nodeById } = extractTarget(snapshot.target, projectOf(snapshot));
    const anchors: AnchorMap = {};
    const taken = new Set<string>();
    // Sorted, so that two ids whose labels collide are told apart the same way every time.
    const bySrc = [...scripts].filter((s) => s.srcId).sort((a, b) => (a.srcId! < b.srcId! ? -1 : 1));
    for (const s of bySrc) {
        if (s.kind === 'comment') continue;
        s.anchor = label('a', s.srcId!, taken);
        anchors[s.anchor] = s.srcId!;
    }
    for (const s of bySrc) {
        const claim = (c: any) => {
            if (!c?.srcId) return;
            c.anchor = label('c', c.srcId, taken);
            anchors[c.anchor] = c.srcId;
        };
        if (s.kind === 'comment') {
            claim(s.comment);
            s.anchor = s.comment?.anchor;
        } else {
            eachBlock(s.top, (b) => claim(b.comment));
        }
    }
    return { scripts, anchors, nodeById: nodeById as Map<string, Block> };
}

const named = (table: Record<string, any>) => Object.values(table).map((v: any) => ({ name: String(Array.isArray(v) ? v[0] : v) }));

function formatCtx(snapshot: Snapshot, file: string) {
    const json = (t: any) => ({ name: t.name, variables: named(t.variables), lists: named(t.lists), costumes: t.costumes, sounds: t.sounds });
    const targetJson: any = json(snapshot.target);
    if (snapshot.stage) {
        // Globals are visible from every sprite.
        targetJson.variables.push(...named(snapshot.stage.variables));
        targetJson.lists.push(...named(snapshot.stage.lists));
    }
    return {
        targetName: snapshot.target.name,
        file,
        targetJson,
        isStage: snapshot.target.isStage === true,
        stageJson: snapshot.stage ? json(snapshot.stage) : targetJson,
    };
}

function print(script: Script, snapshot: Snapshot): string {
    return tsFormat.print([script], formatCtx(snapshot, 'script.ts')).trim();
}

const known = <T>(snapshot: Snapshot, run: () => T): T => withBlockSpecs(snapshot.extensionBlocks ?? [], run);
const round = (b: { x: number; y: number; w: number; h: number }) => ({ x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.w), height: Math.round(b.h) });

/** Every script of the sprite as text, in reading order. */
export const readScripts = (snapshot: Snapshot): ScriptText[] => known(snapshot, () => scriptTexts(withAddons(snapshot)));

function scriptTexts(snapshot: Snapshot): ScriptText[] {
    const { scripts } = extract(snapshot);
    const boxes = scriptBoxes({ ...snapshot.target, blocks: withoutAddons(snapshot.target.blocks) });
    return scripts
        .filter((s) => s.kind !== 'comment' && s.srcId && snapshot.revs[s.srcId])
        .map((s) => {
            let blocks = 0;
            eachBlock(s.top, () => blocks++);
            const top = snapshot.target.blocks[s.srcId!];
            const [x, y] = Array.isArray(top) ? [top[3], top[4]] : [top.x, top.y];
            // A variable on its own is not measured.
            const { w, h } = boxes.get(s.srcId!) ?? { w: 120, h: 40 };
            return { id: s.anchor!, top: s.srcId!, rev: snapshot.revs[s.srcId!], code: hideMarks(print(s, snapshot)), blocks, box: round({ x: Number(x) || 0, y: Number(y) || 0, w, h }) };
        });
}

/** Every comment of the sprite, those on blocks included. */
export function readComments(snapshot: Snapshot): CommentText[] {
    return known(snapshot, () => {
        const { scripts, anchors } = extract(snapshot);
        const scriptOf = new Map<string, string>();
        for (const s of scripts) if (s.kind !== 'comment') eachBlock(s.top, (b) => { if (b.srcId) scriptOf.set(b.srcId, s.anchor!); });
        return Object.entries(anchors).filter(([label, id]) => label.startsWith('c') && snapshot.target.comments[id]).map(([label, id]) => {
            const c = snapshot.target.comments[id];
            return {
                id: label, commentId: id, rev: snapshot.commentRevs[id], text: c.text, script: c.blockId ? scriptOf.get(c.blockId) ?? null : null,
                box: round({ x: Number(c.x) || 0, y: Number(c.y) || 0, w: c.width, h: c.height }), minimized: c.minimized === true,
            };
        });
    });
}

/** Where a new comment fits: on its own in free space, or beside the first block of a script. */
export function placeComment(snapshot: Snapshot, comment: { blockId: string | null; width: number; height: number; minimized: boolean; text: string }): { x: number; y: number } {
    return known(snapshot, () => {
        const id = 'agentwarp-new-comment';
        const { blocks, comments } = snapshot.target;
        return placeNew({ blocks, comments: { ...comments, [id]: { ...comment, x: 0, y: 0 } } }, [], [id]).comments.get(id) ?? { x: 48, y: 64 };
    });
}

/** Where "Clean up Plus" would put every script, by the id of its first block. */
export function tidyPlaces(snapshot: Snapshot): Array<{ top: string; x: number; y: number }> {
    return known(snapshot, () => [...cleanUpPlus(snapshot.target).blocks].map(([top, { x, y }]) => ({ top, x: Math.round(x), y: Math.round(y) })));
}

/** Without the script(() => {…}) around blocks that have no hat. */
const bare = (text: string): string => (text.startsWith('script(') ? text.replace(/^script\(\(\) => \{\n?|\n?\}\);$/g, '').replace(/^ {2}/gm, '') : text).trim();

/** One block (with what is plugged into it, without what follows) as text. */
export const readBlock = (snapshot: Snapshot, blockId: string): string | null => known(snapshot, () => blockText(withAddons(snapshot), blockId));

function blockText(snapshot: Snapshot, blockId: string): string | null {
    const { scripts } = extract(snapshot);
    let found: Block | undefined;
    for (const s of scripts) eachBlock(s.top, (b) => { if (b.srcId === blockId) found = b; });
    if (!found) return null;
    const alone: Block = { ...found, next: undefined, comment: undefined };
    const text = print({ kind: 'stack', top: alone }, snapshot);
    return hideMarks(bare(text));
}

/** Statements in one line each, without the blocks inside and after them. Null for what is not there. */
export function readStatements(snapshot: Snapshot, blockIds: string[]): Array<string | null> {
    return known(snapshot, () => {
        const full = withAddons(snapshot);
        const { nodeById } = extract(full);
        return blockIds.map((id) => {
            const node = nodeById.get(id);
            if (!node) return null;
            const inputs = Object.fromEntries(Object.entries(node.inputs).filter(([, i]) => i.kind !== 'stack'));
            return hideMarks(bare(print({ kind: 'stack', top: { ...node, inputs, next: undefined, comment: undefined } }, full))).replace(/\s+/g, ' ');
        });
    });
}

function declsOf(target: any): TargetDecls {
    return {
        variables: Object.entries<any>(target.variables).map(([id, v]) => ({ id, name: String(v[0]), value: v[1] })),
        lists: Object.entries<any>(target.lists).map(([id, v]) => ({ id, name: String(v[0]), items: [] })),
        broadcasts: [],
        costumes: target.costumes,
        sounds: target.sounds,
        scalars: { isStage: target.isStage, name: target.name },
    };
}

function cut(blocks: Record<string, any>, comments: Record<string, any>, top: string): SerializedScript {
    const out: SerializedScript = { top, blocks: {}, comments: {} };
    const stack: unknown[] = [top];
    while (stack.length) {
        const id = stack.pop();
        if (typeof id !== 'string' || id in out.blocks || !(id in blocks)) continue;
        const b = blocks[id];
        out.blocks[id] = b;
        if (Array.isArray(b)) continue;
        stack.push(b.next);
        for (const input of Object.values<any>(b.inputs ?? {})) stack.push(input[1], input[2]);
    }
    for (const [id, c] of Object.entries<any>(comments)) {
        if (c?.blockId && c.blockId in out.blocks) out.comments[id] = c;
    }
    return out;
}

const where = (d: Diagnostic): string => (d.line ? `line ${d.line}${d.col ? `:${d.col}` : ''}: ` : '');

/** Errors in `after` that were not already in `before` (projects often have a few of their own). */
function newErrors(before: Diagnostic[], after: Diagnostic[]): string[] {
    const count = new Map<string, number>();
    const key = (d: Diagnostic) => d.message.replace(/"[^"]{20}"/g, '"…"');
    for (const d of before) if (d.severity === 'error') count.set(key(d), (count.get(key(d)) ?? 0) + 1);
    const out: string[] = [];
    for (const d of after) {
        if (d.severity !== 'error') continue;
        const left = count.get(key(d)) ?? 0;
        if (left > 0) count.set(key(d), left - 1);
        else out.push(where(d) + d.message);
    }
    return out;
}

const definitions = (scripts: Script[]) =>
    new Map(scripts.flatMap((s) => (s.top?.opcode === 'procedures_definition' && s.top.proc ? [[s.top.proc.proccode, s.top.proc] as const] : [])));

/**
 * Keep the scripts that are not being edited in step with edited definitions: calls follow a renamed
 * argument. Returns an error for each script that calls a block the edit takes away.
 */
function adaptCalls(before: Script[], after: Script[], replaced: Map<string, unknown>): string[] {
    const old = definitions(before);
    const now = definitions(after);
    const errors: string[] = [];
    for (const s of after) {
        if (!s.anchor || replaced.has(s.anchor) || s.kind === 'comment') continue;
        const gone = new Set<string>();
        eachBlock(s.top, (b) => {
            const was = b.opcode === 'procedures_call' ? old.get(b.proc!.proccode) : undefined;
            if (!was) return;
            const is = now.get(was.proccode);
            if (!is) {
                gone.add(was.proccode);
                return;
            }
            for (const [to, from] of renamedArgs(argKeys(was.argumentnames), argKeys(is.argumentnames))) {
                if (!(from in b.inputs)) continue;
                b.inputs[to] = b.inputs[from];
                delete b.inputs[from];
            }
        });
        for (const proccode of gone) errors.push(`script ${s.anchor} still calls ${JSON.stringify(proccode)}, which this edit removes or renames; change that script in the same edit`);
    }
    return errors;
}

/** Turn edited text into script replacements. Throws EditError, with line numbers, if any of it is wrong. */
export function planEdits(snapshot: Snapshot, edits: EditRequest[]): EditPlan {
    const marked = edits.map((e) => ({ ...e, code: e.code === null ? null : addMarks(e.code) }));
    try {
        const plan = known(snapshot, () => buildPlan(withAddons(snapshot), marked));
        return { ...plan, warnings: plan.warnings.map(hideMarks) };
    } catch (error) {
        if (!(error instanceof EditError)) throw error;
        const off = DEBUGGER_BLOCKS.some((b) => error.message.includes(`${JSON.stringify(b.proccode)} doesn't match`));
        throw new EditError(hideMarks(error.message) + (off ? '\nThe debugger addon is off. Turn it on with debugger, action on, and try again.' : ''));
    }
}

function buildPlan(snapshot: Snapshot, edits: EditRequest[]): EditPlan {
    const { scripts, anchors } = extract(snapshot);
    const byLabel = new Map(scripts.filter((s) => s.kind !== 'comment').map((s) => [s.anchor!, s]));
    const errors: string[] = [];
    const warnings: string[] = [];
    const replaced = new Map<string, Script[]>();
    const added: Script[] = [];
    const seen = new Set<string>();

    for (const [i, edit] of edits.entries()) {
        const name = edits.length > 1 ? `edit ${i + 1}: ` : '';
        if (edit.script !== undefined) {
            if (!byLabel.has(edit.script)) throw new EditError(`${name}there is no script ${edit.script} in ${snapshot.target.name}. It may have been deleted; read the scripts again.`);
            if (seen.has(edit.script)) throw new EditError(`${name}script ${edit.script} is edited twice`);
            if (!edit.rev) throw new EditError(`${name}pass the rev of script ${edit.script} that you read`);
            seen.add(edit.script);
        }
        if (edit.code === null) {
            if (edit.script === undefined) throw new EditError(`${name}code is null but no script is named`);
            replaced.set(edit.script, []);
            continue;
        }
        const own = edit.code.replace(/\s*$/, '\n');
        const lines = own.split('\n').length;
        // Custom blocks this code may call: those defined in other scripts and in the other edits.
        const defines = scripts
            .filter((s) => s.top?.opcode === 'procedures_definition' && !edits.some((e) => e.script === s.anchor))
            .map((s) => print({ kind: 'stack', top: { ...s.top!, next: undefined, comment: undefined } }, snapshot));
        const others = edits.filter((e) => e !== edit && e.code && /\bdefine\(/.test(e.code)).map((e) => e.code!);
        const parsed = tsFormat.parse([own, ...defines, ...others].join('\n'), formatCtx(snapshot, 'code.ts'));
        const mine = (line: number | undefined) => line === undefined || line <= lines;
        for (const d of parsed.diagnostics) {
            if (!mine(d.line)) continue;
            (d.severity === 'error' ? errors : warnings).push(name + where(d) + d.message);
        }
        const result = parsed.scripts.filter((s) => mine(s.loc?.line));
        if (result.some((s) => s.kind === 'comment')) errors.push(`${name}write // comments above a block here; comments on their own are for edit_comments`);
        if (!result.length && !errors.length) errors.push(`${name}the code contains no blocks (pass null to delete a script)`);
        // The first statement continues the edited script; anything after it is new.
        result.forEach((s, n) => { s.anchor = n === 0 ? edit.script : undefined; });
        if (edit.script === undefined) added.push(...result);
        else replaced.set(edit.script, result);
    }
    if (errors.length) throw new EditError(errors.join('\n'));

    const { target } = snapshot;
    const all: Script[] = [];
    for (const s of scripts) {
        const edited = s.anchor !== undefined && s.kind !== 'comment' ? replaced.get(s.anchor) : undefined;
        if (edited) all.push(...edited);
        else all.push(s);
    }
    all.push(...added);

    errors.push(...adaptCalls(scripts, all, replaced));
    if (errors.length) throw new EditError(errors.join('\n'));

    const project = projectOf(snapshot);
    const usedIds = new Set<string>();
    const broadcasts = new Map<string, string>();
    for (const t of project.targets) {
        for (const table of [t.blocks, t.comments, t.variables, t.lists, t.broadcasts]) for (const id of Object.keys(table)) usedIds.add(id);
        for (const [id, n] of Object.entries<string>(t.broadcasts)) if (!broadcasts.has(n)) broadcasts.set(n, id);
    }
    const known = new Set(broadcasts.values());
    const stage = snapshot.stage ?? target;
    const table = (entries: Record<string, any>) => {
        const out = new Map<string, string>();
        for (const [id, v] of Object.entries<any>(entries)) if (!out.has(String(v[0]))) out.set(String(v[0]), id);
        return out;
    };
    const result = reconcileTarget(target, all, anchors, declsOf(target), {
        usedIds,
        broadcasts,
        stageVariables: table(stage.variables),
        stageLists: table(stage.lists),
        file: 'code.ts',
    }, target.name);
    for (const d of result.diagnostics) {
        (d.severity === 'error' ? errors : warnings).push(where(d) + d.message.replace('declare it in target.json first', 'create it with create_variable first'));
    }
    if (errors.length) throw new EditError(errors.join('\n'));

    const variables = [...broadcasts]
        .filter(([, id]) => !known.has(id))
        .map(([name, id]) => ({ targetId: stage.id, id, name, type: 'broadcast_msg' }));

    // Which rebuilt script belongs to which edit.
    const newTops = new Set(result.newScriptIds);
    const placed = placeNew({ name: target.name, blocks: withoutAddons(result.blocks), comments: result.comments }, result.newScriptIds);
    for (const [id, at] of placed.blocks) {
        const b = result.blocks[id];
        if (Array.isArray(b)) [b[3], b[4]] = [at.x, at.y];
        else Object.assign(b, at);
    }
    for (const [id, at] of placed.comments) Object.assign(result.comments[id], at);
    // An edited script whose first block was replaced comes back under another id.
    const renamed = Object.keys(result.blocks).filter((id) => isTop(result.blocks[id]) && !newTops.has(id) && !(id in target.blocks && isTop(target.blocks[id])));
    const ops: EditPlan['ops'] = [];
    for (const edit of edits) {
        if (edit.script === undefined) continue;
        const top = anchors[edit.script];
        const remove = { top, rev: edit.rev! };
        if (edit.code === null) {
            ops.push({ remove, add: null });
            continue;
        }
        const now = result.blocks[top] !== undefined && isTop(result.blocks[top]) ? top : renamed.shift();
        if (!now) throw new EditError(`could not rebuild script ${edit.script}`);
        ops.push({ remove, add: cut(result.blocks, result.comments, now) });
    }
    for (const id of result.newScriptIds) ops.push({ remove: null, add: cut(result.blocks, result.comments, id) });

    const after = { ...target, blocks: result.blocks, comments: result.comments };
    const afterProject = projectOf(snapshot, after);
    const afterStage = afterProject.targets.find((t: any) => t.isStage);
    const withNew = { targets: afterProject.targets.map((t: any) => (t === afterStage ? { ...t, broadcasts: { ...t.broadcasts, ...Object.fromEntries(variables.map((v) => [v.id, v.name])) } } : t)) };
    const problems = newErrors(validateProject(project), validateProject(withNew, result.sourcemap));
    if (problems.length) throw new EditError(problems.join('\n'));
    return { ops, variables, warnings };
}
