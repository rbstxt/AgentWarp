/**
 * IR: format-independent tree representation of a Scratch target's scripts.
 *
 * Variables/lists/broadcasts are referenced by NAME; resolution to ids
 * happens in reconcile using the target then Stage tables. Procedure calls
 * reference the proccode with inputs keyed by argument NAME — formats never
 * see argument ids.
 */

export interface Loc {
    file: string;
    line: number;
    col: number;
}

export type ScriptKind = 'stack' | 'reporter' | 'comment';

export interface Script {
    /** Short stable label (a1, a2, …) the printer emits; agents keep it. */
    anchor?: string;
    kind: ScriptKind;
    /** Set for kind 'stack' | 'reporter'. */
    top?: Block;
    /** Set for kind 'comment' (workspace comment). */
    comment?: Comment;
    /** Base block id (top-level) or raw array id; present after extract. */
    srcId?: string;
    loc?: Loc;
}

export interface Block {
    opcode: string;
    inputs: Record<string, Input>;
    fields: Record<string, Field>;
    /** Opaque mutation object, copied verbatim (except procedures, rebuilt). */
    mutation?: Record<string, unknown>;
    /** Present on procedures_definition / procedures_call. */
    proc?: ProcDef;
    /** On procedures_call, after extract: every argument of the definition, in order (see argKeys). */
    args?: string[];
    comment?: Comment;
    next?: Block;
    /** Base block id; present after extract. */
    srcId?: string;
    loc?: Loc;
}

export type Input =
    | { kind: 'literal'; value: string | number; litType?: number }
    | { kind: 'menu'; value: string }
    | { kind: 'block'; block: Block }
    | { kind: 'stack'; block?: Block }
    | { kind: 'var'; name: string }
    | { kind: 'list'; name: string }
    | { kind: 'broadcast'; name: string };

export interface Field {
    /** Variable/list/broadcast/option NAME (never an id). */
    value: string;
}

export interface ProcDef {
    proccode: string;
    argumentnames: string[];
    argumentdefaults: string[];
    warp: boolean;
}

/**
 * What the arguments of a custom block are called as keys of a call's inputs: their names, told
 * apart where a definition uses the same name twice.
 */
export function argKeys(names: string[]): string[] {
    const taken = new Set(names);
    return names.map((name, i) => {
        if (names.indexOf(name) === i) return name;
        let n = 2;
        while (taken.has(`${name}#${n}`)) n++;
        taken.add(`${name}#${n}`);
        return `${name}#${n}`;
    });
}

/** Arguments that were given another name in the same place: new key -> old key. */
export function renamedArgs(oldKeys: string[], newKeys: string[]): Map<string, string> {
    const out = new Map<string, string>();
    if (oldKeys.length !== newKeys.length) return out;
    newKeys.forEach((key, i) => {
        if (key !== oldKeys[i] && !oldKeys.includes(key) && !newKeys.includes(oldKeys[i])) out.set(key, oldKeys[i]);
    });
    return out;
}

export interface Comment {
    text: string;
    anchor?: string;
    minimized?: boolean;
    /** Base comment id; present after extract. */
    srcId?: string;
    loc?: Loc;
}

/** Name tables used to resolve IR names back to ids. */
export interface NameTables {
    variables: Map<string, string>; // name -> id (target's own, then Stage)
    lists: Map<string, string>; // name -> id
    broadcasts: Map<string, string>; // name -> id (all targets' declarations)
}

export interface Diagnostic {
    message: string;
    file?: string;
    line?: number;
    col?: number;
    severity: 'error' | 'warning' | 'info';
    /** Machine-stable check id, e.g. `say-before-stop` (core validate/lint). */
    rule?: string;
    /** One-line fix hint (core lint). */
    hint?: string;
}

export interface FormatCtx {
    targetName: string;
    /** Scripts file path (for diagnostics and locs). */
    file: string;
    /** Parsed <Target>/target.json (variables, lists, broadcasts, costumes, sounds, …). */
    targetJson?: any;
    isStage?: boolean;
    /** Parsed Stage/target.json (global variables, lists, broadcasts, backdrops). */
    stageJson?: any;
}

/** Pluggable script-text format (e.g. ir-json, scratchblocks, …). */
export interface Format {
    /** File extension for the scripts file, without dot. */
    ext: string;
    print(scripts: Script[], ctx: FormatCtx): string;
    parse(text: string, ctx: FormatCtx): { scripts: Script[]; diagnostics: Diagnostic[] };
}
