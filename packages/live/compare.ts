/** What is different between two projects, script by script. */
import { readScripts, type ScriptText, type Snapshot } from './project-text.ts';
import { changedLines } from './text-edit.ts';

/**
 * Code without what differs between copies that do the same: labels come from block ids, which change when
 * a project is saved, and the editor turns a 5 that somebody else's tool wrote into "5".
 */
const plain = (code: string): string => code.split('\n').filter((l) => !/^\s*\/\/ @[ac]\d+\s*$/.test(l)).join('\n')
    .replace(/\blit\(("(?:[^"\\]|\\.)*"), \d+\)/g, '$1')
    .replace(/"(-?(?:0|[1-9]\d*)(?:\.\d+)?)"/g, '$1');
const heading = (code: string): string => plain(code).split('\n').find((l) => l.trim() && !l.trim().startsWith('//')) ?? '';

/**
 * Pair the scripts of two versions of a sprite: the same code, else the same hat or definition (of the same
 * script, if there are several), else the same first block. Projects made by tools use ids like "a" again.
 */
export function pairScripts(before: ScriptText[], after: ScriptText[]): Array<[ScriptText | null, ScriptText | null]> {
    const pairs: Array<[ScriptText | null, ScriptText | null]> = [];
    let left = [...before];
    let right = [...after];
    for (const key of [(s: ScriptText) => plain(s.code), (s: ScriptText) => `${s.top} ${heading(s.code)}`, (s: ScriptText) => heading(s.code), (s: ScriptText) => s.top]) {
        for (const a of [...left]) {
            const b = right.find((s) => key(s) === key(a));
            if (!b) continue;
            pairs.push([a, b]);
            left = left.filter((s) => s !== a);
            right = right.filter((s) => s !== b);
        }
    }
    return [...pairs, ...left.map((a): [ScriptText, null] => [a, null]), ...right.map((b): [null, ScriptText] => [null, b])];
}

const MAX_LINES = 400;
const MAX_PER_SCRIPT = 60;

export function compareProjects(before: Snapshot[], after: Snapshot[]): string {
    const out: string[] = [];
    const keyOf = (s: Snapshot) => (s.target.isStage ? '' : `sprite ${s.target.name}`);
    const old = new Map(before.map((s) => [keyOf(s), s]));
    const now = new Map(after.map((s) => [keyOf(s), s]));
    let same = 0;
    for (const key of new Set([...old.keys(), ...now.keys()])) {
        const [a, b] = [old.get(key), now.get(key)];
        if (!a || !b) {
            const s = (a ?? b)!;
            out.push(`${b ? '+' : '-'} sprite ${s.target.name} (${readScripts(s).length} scripts, ${s.target.costumes.length} costumes)`);
            continue;
        }
        const lines: string[] = [];
        for (const [x, y] of pairScripts(readScripts(a), readScripts(b))) {
            if (x && y) {
                const changed = changedLines(plain(x.code), plain(y.code));
                if (!changed.length) same++;
                else lines.push(`changed: script ${x.id}${y.id === x.id ? '' : ` -> ${y.id}`} ${heading(y.code).slice(0, 120)}`, ...changed.slice(0, MAX_PER_SCRIPT), ...(changed.length > MAX_PER_SCRIPT ? [`  … ${changed.length - MAX_PER_SCRIPT} more lines`] : []));
            } else {
                const s = (x ?? y)!;
                lines.push(`${y ? 'added' : 'deleted'}: script ${s.id} (${s.blocks} blocks) ${heading(s.code).slice(0, 120)}`);
            }
        }
        for (const [kind, list] of [['costume', 'costumes'], ['sound', 'sounds']] as const) {
            const was = new Map<string, any>(a.target[list].map((c: any) => [c.name, c]));
            const is = new Map<string, any>(b.target[list].map((c: any) => [c.name, c]));
            for (const [name, c] of is) {
                const from = was.get(name);
                if (!from) lines.push(`added: ${kind} ${name}`);
                else if (from.assetId !== c.assetId) lines.push(`changed: ${kind} ${name}`);
                else if (from.rotationCenterX !== c.rotationCenterX || from.rotationCenterY !== c.rotationCenterY) lines.push(`moved: center of ${kind} ${name} from ${from.rotationCenterX},${from.rotationCenterY} to ${c.rotationCenterX},${c.rotationCenterY}`);
            }
            for (const name of was.keys()) if (!is.has(name)) lines.push(`deleted: ${kind} ${name}`);
        }
        for (const [kind, list] of [['variable', 'variables'], ['list', 'lists']] as const) {
            const names = (s: Snapshot) => new Set(Object.values<any>(s.target[list]).map((v) => v[0]));
            const [was, is] = [names(a), names(b)];
            for (const name of is) if (!was.has(name)) lines.push(`added: ${kind} ${name}`);
            for (const name of was) if (!is.has(name)) lines.push(`deleted: ${kind} ${name}`);
        }
        if (lines.length) out.push(`== ${b.target.name}`, ...lines);
    }
    if (!out.length) return `No differences in scripts, costumes, sounds and variables (${same} scripts).`;
    return [...out.slice(0, MAX_LINES), ...(out.length > MAX_LINES ? [`… ${out.length - MAX_LINES} more lines. Read single scripts for the rest.`] : []), `${same} scripts are the same.`].join('\n');
}
