/**
 * Where the open project uses its variables, lists, messages, custom blocks, costumes, sounds and
 * sprites: for searching all of it at once, and for noticing what an edit left unconnected.
 */
import { getBlockSpec } from '../core/catalog/index.ts';
import type { Snapshot } from './project-text.ts';

export type Kind = 'variable' | 'list' | 'message' | 'block' | 'costume' | 'backdrop' | 'sound' | 'sprite';
export type Role = 'define' | 'set' | 'read' | 'send' | 'receive' | 'call' | 'use';

export interface Use {
    /** Same for every use of the same thing, in any sprite. */
    key: string;
    role: Role;
    /** The statement it is in, and the first block of its script. */
    statement: string;
    top: string;
}

export interface Thing {
    key: string;
    kind: Kind;
    name: string;
    /** The sprite it belongs to, or null if every sprite can use it. */
    owner: string | null;
}

/** One sprite with everything its scripts mention. */
export interface View {
    snapshot: Snapshot;
    uses: Use[];
    /** Sends messages whose names are only known while running, or has blocks that may send or receive on their own. */
    anyMessage: boolean;
    /** Makes clones of a sprite that is only known while running. */
    anyClone: boolean;
    /** Sprites (by name) it makes clones of. */
    clones: Set<string>;
    /** First blocks of scripts that nothing can start, and of those that wait for a clone. */
    loose: string[];
    cloneHats: string[];
}

const WRITES = new Set(['data_setvariableto', 'data_changevariableby', 'data_addtolist', 'data_deleteoflist', 'data_deletealloflist', 'data_insertatlist', 'data_replaceitemoflist']);
const SENDS = new Set(['event_broadcast', 'event_broadcastandwait']);
const SPRITE_FIELDS = new Set(['TO', 'TOWARDS', 'TOUCHINGOBJECTMENU', 'DISTANCETOMENU', 'OBJECT', 'CLONE_OPTION', 'WHENTOUCHINGOBJECTMENU', 'VIDEO_STATE_TARGET']);

// Messages are the same to Scratch whatever their case.
const messageKey = (name: string) => `message:${name.toLowerCase()}`;
const targetsOf = (s: Snapshot): any[] => [...(s.stage ? [s.stage] : []), s.target, ...s.others];
const stageOf = (s: Snapshot): any => s.stage ?? s.target;

export function viewOf(snapshot: Snapshot): View {
    const { target } = snapshot;
    const blocks: Record<string, any> = target.blocks;
    const targets = targetsOf(snapshot);
    const view: View = { snapshot, uses: [], anyMessage: false, anyClone: false, clones: new Set(), loose: [], cloneHats: [] };

    /** The statement around a block: up through what it is plugged into, not through what it is inside of. */
    const places = new Map<string, { statement: string; top: string }>();
    const placeOf = (id: string): { statement: string; top: string } => {
        const known = places.get(id);
        if (known) return known;
        let statement = id;
        let isStatement = false;
        let at = id;
        for (const seen = new Set<string>(); !seen.has(at);) {
            seen.add(at);
            const b = blocks[at];
            const parent = Array.isArray(b) || b.topLevel ? null : b.parent;
            if (typeof parent !== 'string' || !blocks[parent]) break;
            if (!isStatement) {
                const plugged = Object.entries<any>(blocks[parent].inputs ?? {}).some(([name, input]) => input?.[1] === at && !/^SUBSTACK/.test(name));
                if (plugged) statement = parent;
                else isStatement = true;
            }
            at = parent;
        }
        const place = { statement, top: at };
        places.set(id, place);
        return place;
    };
    const add = (blockId: string, key: string, role: Role) => view.uses.push({ key, role, ...placeOf(blockId) });
    const compact = (blockId: string, value: any[]) => {
        if (value[0] === 11) add(blockId, messageKey(String(value[1])), 'send');
        else if (value[0] === 12) add(blockId, `variable:${value[2]}`, 'read');
        else if (value[0] === 13) add(blockId, `list:${value[2]}`, 'read');
    };

    // Only what is really plugged in: a menu under another block does nothing.
    const covered = new Set<string>();
    for (const b of Object.values(blocks)) {
        if (Array.isArray(b)) continue;
        for (const input of Object.values<any>(b.inputs ?? {})) if (input?.[0] === 3 && typeof input[2] === 'string') covered.add(input[2]);
    }

    for (const [id, b] of Object.entries(blocks)) {
        if (covered.has(id)) continue;
        if (Array.isArray(b)) {
            compact(id, b);
            continue;
        }
        const { opcode, fields = {}, inputs = {} } = b;
        const spec = getBlockSpec(opcode);
        if (b.topLevel && spec && spec.shape !== 'hat' && opcode !== 'procedures_definition') view.loose.push(id);
        if (opcode === 'control_start_as_clone') view.cloneHats.push(id);
        if (/broadcast|message|receive/i.test(opcode) && !/^event_/.test(opcode)) view.anyMessage = true;
        for (const input of Object.values<any>(inputs)) if (Array.isArray(input?.[1])) compact(id, input[1]);
        if (SENDS.has(opcode)) {
            const input = inputs.BROADCAST_INPUT?.[1];
            const menu = typeof input === 'string' ? blocks[input] : input;
            if (menu && !(Array.isArray(menu) && menu[0] === 11) && menu.opcode !== 'event_broadcast_menu') view.anyMessage = true;
        }
        if (opcode === 'control_create_clone_of') {
            const menu = blocks[inputs.CLONE_OPTION?.[1]];
            const name = menu?.opcode === 'control_create_clone_of_menu' ? menu.fields?.CLONE_OPTION?.[0] : undefined;
            if (name === undefined) view.anyClone = true;
            else view.clones.add(name === '_myself_' ? target.name : name);
        }
        if (opcode === 'procedures_call' && b.mutation?.proccode) add(id, `block:${target.id}:${b.mutation.proccode}`, 'call');
        if (opcode === 'procedures_prototype' && b.mutation?.proccode) add(id, `block:${target.id}:${b.mutation.proccode}`, 'define');
        if (opcode === 'sensing_of') {
            // "score of Sprite1", and "score of Stage" for those every sprite can use.
            const object = blocks[inputs.OBJECT?.[1]]?.fields?.OBJECT?.[0];
            const other = object === '_stage_' ? stageOf(snapshot) : targets.find((t) => !t.isStage && t.name === object);
            const found = other && Object.entries<any>(other.variables).find(([, v]) => v[0] === fields.PROPERTY?.[0]);
            if (found) add(id, `variable:${found[0]}`, 'read');
        }
        for (const [name, field] of Object.entries<any>(fields)) {
            const value = String(field?.[0] ?? '');
            if (name === 'VARIABLE' && field[1]) add(id, `variable:${field[1]}`, WRITES.has(opcode) ? 'set' : opcode === 'data_variable' ? 'read' : 'use');
            else if (name === 'LIST' && field[1]) add(id, `list:${field[1]}`, WRITES.has(opcode) ? 'set' : /show|hide/.test(opcode) ? 'use' : 'read');
            else if (name === 'BROADCAST_OPTION') add(id, messageKey(value), opcode === 'event_whenbroadcastreceived' ? 'receive' : 'send');
            else if (name === 'COSTUME') add(id, `costume:${target.id}:${value}`, 'use');
            else if (name === 'BACKDROP') add(id, `backdrop:${value}`, opcode === 'event_whenbackdropswitchesto' ? 'receive' : 'use');
            else if (name === 'SOUND_MENU') add(id, `sound:${target.id}:${value}`, 'use');
            else if (SPRITE_FIELDS.has(name) && !/^_.*_$/.test(value)) add(id, `sprite:${value}`, 'use');
        }
    }
    return view;
}

/**
 * Scripts that pick a costume, backdrop or sound in a way that does not show its name: by number, the
 * next one, or a name they put together. Gives the sprite and the first block of each.
 */
export function picksUnnamed(views: View[], kind: 'costume' | 'backdrop' | 'sound'): Array<{ view: View; top: string }> {
    const input = { costume: 'COSTUME', backdrop: 'BACKDROP', sound: 'SOUND_MENU' }[kind];
    const next = { costume: 'looks_nextcostume', backdrop: 'looks_nextbackdrop', sound: '' }[kind];
    const found = new Map<string, { view: View; top: string }>();
    for (const view of views) {
        const blocks: Record<string, any> = view.snapshot.target.blocks;
        for (const [id, b] of Object.entries(blocks)) {
            if (Array.isArray(b)) continue;
            const slot = b.inputs?.[input];
            const menu = slot && blocks[slot[1]];
            const unnamed = b.opcode === next || (slot && !menu?.fields?.[input])
                || (kind === 'backdrop' && /^(next|previous|random) backdrop$/.test(b.fields?.BACKDROP?.[0] ?? ''));
            if (!unnamed) continue;
            let top = id;
            for (const seen = new Set<string>(); blocks[top]?.parent && !seen.has(top); top = blocks[top].parent) seen.add(top);
            found.set(`${view.snapshot.target.id} ${top}`, { view, top });
        }
    }
    return [...found.values()];
}

/** Everything in the project that has a name, used or not. */
export function thingsOf(views: View[]): Thing[] {
    const things = new Map<string, Thing>();
    const add = (kind: Kind, id: string, name: string, owner: string | null) => {
        const key = `${kind}:${id}`;
        if (!things.has(key)) things.set(key, { key, kind, name, owner });
    };
    for (const { snapshot, uses } of views) {
        const t = snapshot.target;
        const own = t.isStage ? null : t.name;
        for (const [id, v] of Object.entries<any>(t.variables)) add('variable', id, String(v[0]), own);
        for (const [id, v] of Object.entries<any>(t.lists)) add('list', id, String(v[0]), own);
        for (const name of Object.values<string>(t.broadcasts)) add('message', name.toLowerCase(), name, null);
        for (const c of t.costumes) add(t.isStage ? 'backdrop' : 'costume', t.isStage ? c.name : `${t.id}:${c.name}`, c.name, own);
        for (const s of t.sounds) add('sound', `${t.id}:${s.name}`, s.name, t.name);
        if (!t.isStage) add('sprite', t.name, t.name, null);
        // Calls of blocks that addons bring are defined nowhere.
        for (const { key } of uses) if (key.startsWith('block:')) add('block', key.slice(6), key.slice(7 + t.id.length), t.name);
    }
    return [...things.values()];
}

/** What cannot work, or does nothing, as far as the scripts tell: a key for each, and what to say about it. */
export function looseEnds(views: View[]): Map<string, { message: string; sprite?: string; top?: string }> {
    const found = new Map<string, { message: string; sprite?: string; top?: string }>();
    const uses = new Map<string, Array<Use & { view: View }>>();
    for (const view of views) for (const use of view.uses) uses.set(use.key, [...(uses.get(use.key) ?? []), { ...use, view }]);
    const anyMessage = views.some((v) => v.anyMessage);
    const anyClone = views.some((v) => v.anyClone);
    for (const { key, kind, name } of thingsOf(views)) {
        const all = uses.get(key) ?? [];
        const first = (role: Role) => all.find((u) => u.role === role);
        const say = (message: string, use: Use & { view: View }) => found.set(`${kind} ${key} ${message}`, { message, sprite: use.view.snapshot.target.name, top: use.top });
        const quoted = JSON.stringify(name);
        if (kind === 'message' && !anyMessage) {
            const [send, receive] = [first('send'), first('receive')];
            if (send && !receive) say(`message ${quoted} is sent, but no script receives it`, send);
            if (receive && !send) say(`a script waits for message ${quoted}, but nothing sends it`, receive);
        } else if (kind === 'variable' && !name.startsWith('☁')) {
            const read = first('read');
            if (read && !first('set')) say(`variable ${quoted} is read, but no script sets it, so it keeps the value it has now`, read);
        } else if (kind === 'block') {
            const define = first('define');
            // A block that only calls itself is never started.
            if (define && !all.some((u) => u.role === 'call' && u.top !== define.top)) say(`custom block ${quoted} is defined, but nothing calls it`, define);
        }
    }
    for (const view of views) {
        const { target } = view.snapshot;
        for (const top of view.loose) found.set(`loose ${top}`, { message: 'this script has no hat block, so nothing starts it', sprite: target.name, top });
        if (!anyClone && !views.some((v) => v.clones.has(target.name))) {
            for (const top of view.cloneHats) found.set(`clone ${target.id}`, { message: `a script waits for clones, but nothing makes a clone of ${target.name}`, sprite: target.name, top });
        }
    }
    return found;
}
