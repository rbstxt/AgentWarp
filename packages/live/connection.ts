/** Finds the running AgentWarp app and calls it. See apps/desktop/src-main/live-server.js. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

export class LiveError extends Error {
    code: string;
    data: any;
    constructor(code: string, message: string, data?: any) {
        super(message);
        this.code = code;
        this.data = data;
    }
}

export type Call = (method: string, params?: Record<string, unknown>) => Promise<any>;

/** A project that is open in a window of the app. */
export interface OpenProject {
    window: number;
    /** The id in the project, or null before an agent has edited it. */
    id: string | null;
    title: string;
    /** Where it is saved, or null. */
    file: string | null;
    /** Its name, if this window shows an alternative to the project. */
    alternative?: string | null;
}

/** Calls to one project after another, or to several side by side. Which one is never guessed from what the user looks at. */
export interface Connection {
    /** Goes to the project of the surrounding in(), else to the chosen one. */
    call: Call;
    list(): Promise<OpenProject[]>;
    /** The open project with this id, window ("open-3"), file or title. Null if there is none. */
    find(name: string): Promise<OpenProject | null>;
    /** What calls go to without a name: the chosen project, or the only one that can be meant. */
    target(): Promise<OpenProject>;
    /** Null: whichever can be meant, as at the start. */
    choose(project: OpenProject | null): void;
    /** The folder that paths start from, and whose project is meant if several are open. */
    folder: string;
    open(file: string): Promise<OpenProject>;
    in<T>(project: OpenProject, run: () => Promise<T>): Promise<T>;
}

const NOT_RUNNING = 'AgentWarp is not running. Ask the user to open their project in the AgentWarp app.';

/** Links and, on a Mac, the two spellings of ガ point to the same file. */
const real = (path: string): string => {
    try {
        return realpathSync.native(path).normalize('NFC');
    } catch {
        return path.normalize('NFC');
    }
};
export const samePath = (a: string, b: string): boolean => real(a) === real(b);
const isIn = (folder: string, file: string): boolean => {
    const path = relative(real(folder), real(file));
    return !!path && !path.startsWith('..') && !isAbsolute(path);
};

export const nameOf = (p: OpenProject): string => `open-${p.window}`;
export const describe = (p: OpenProject): string => `${nameOf(p)}: ${JSON.stringify(p.title || 'untitled')}${p.alternative ? `, alternative ${JSON.stringify(p.alternative)}` : ''}${p.id ? `, id ${p.id}` : ''}, ${p.file ?? (p.alternative ? 'kept in the history' : 'not saved yet')}`;

export function connect(file = process.env.AGENTWARP_LIVE_FILE ?? join(homedir(), '.config', 'agentwarp', 'live.json'), folder = process.cwd()): Connection {
    const current = new AsyncLocalStorage<OpenProject>();
    /** What this agent saw last in each window. Edits meant for a project that was closed since are refused. */
    const sessions = new Map<number, string>();
    let chosen: OpenProject | null = null;

    const send = async (body: Record<string, unknown>): Promise<any> => {
        let live: { port: number; token: string };
        try {
            live = JSON.parse(readFileSync(file, 'utf8'));
        } catch {
            throw new LiveError('not-running', NOT_RUNNING);
        }
        let reply: any;
        try {
            const response = await fetch(`http://127.0.0.1:${live.port}/call`, {
                method: 'POST',
                headers: { authorization: `Bearer ${live.token}`, 'content-type': 'application/json' },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(45000),
            });
            reply = await response.json();
        } catch (error: any) {
            if (error?.name === 'TimeoutError') throw new LiveError('timeout', 'AgentWarp did not answer in time. Check the current state before trying again.');
            throw new LiveError('not-running', NOT_RUNNING);
        }
        if (reply.error) throw new LiveError(reply.error.code, reply.error.message, reply.error.data);
        return reply.result;
    };

    const connection: Connection = {
        folder,

        list: async () => (await send({ method: 'projects' })).projects,

        async find(name) {
            const all = await connection.list();
            const path = /[\\/]|\.sb3$/i.test(name) ? resolve(connection.folder, name) : null;
            const found = [
                all.filter((p) => nameOf(p) === name),
                all.filter((p) => path && p.file && samePath(p.file, path)),
                // Alternatives share the id of their project.
                all.filter((p) => p.id === name && !p.alternative),
                all.filter((p) => p.id === name),
                all.filter((p) => p.title === name),
            ].find((list) => list.length) ?? [];
            if (found.length > 1) throw new LiveError('which-project', `Several open projects are called ${JSON.stringify(name)}. Use one of these names:\n${found.map(describe).join('\n')}`);
            return found[0] ?? null;
        },

        async target() {
            const all = await connection.list();
            if (chosen) {
                const now = all.find((p) => p.window === chosen!.window);
                if (now) return now;
                const was = chosen;
                chosen = null;
                throw new LiveError('project-changed', `${describe(was)} is not open any more. Look with projects, and choose again.`);
            }
            if (!all.length) throw new LiveError('no-window', 'No project is open in AgentWarp. Open one with projects, action open, or ask the user to.');
            const here = all.filter((p) => p.file && isIn(connection.folder, p.file));
            const only = all.length === 1 ? all[0] : here.length === 1 ? here[0] : null;
            if (!only) throw new LiveError('which-project', `Several projects are open. Name one with project (for this call), or choose one with projects, action choose (for all that follow). If the request does not say which, ask the user.\n${all.map(describe).join('\n')}`);
            // It stays this one, also when more are opened.
            chosen = only;
            return only;
        },

        choose(project) {
            chosen = project;
        },

        open: async (path) => (await send({ method: 'open', params: { file: path } })).project,

        in: (project, run) => current.run(project, run),

        async call(method, params = {}) {
            const { window } = current.getStore() ?? await connection.target();
            const session = method === 'state' ? undefined : sessions.get(window);
            try {
                const result = await send({ method, window, params: session === undefined ? params : { ...params, session } });
                // Background tests run in a copy with a session of its own.
                if (method !== 'test' && result?.session) sessions.set(window, result.session);
                return result;
            } catch (error) {
                if (error instanceof LiveError && error.code === 'project-changed') sessions.delete(window);
                throw error;
            }
        },
    };
    return connection;
}
