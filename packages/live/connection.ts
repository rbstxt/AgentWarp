/** Finds the running AgentWarp app and calls it. See apps/desktop/src-main/live-server.js. */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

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

const NOT_RUNNING = 'AgentWarp is not running. Ask the user to open their project in the AgentWarp app.';

/**
 * Calls go to the window that was in front at the first call and stay with that window and project,
 * so switching windows never sends an edit to the wrong project. `state` looks at the front window again.
 */
export function connect(file = process.env.AGENTWARP_LIVE_FILE ?? join(homedir(), '.config', 'agentwarp', 'live.json')): Call {
    let window: number | undefined;
    let session: string | undefined;
    return async (method, params = {}) => {
        let live: { port: number; token: string };
        try {
            live = JSON.parse(readFileSync(file, 'utf8'));
        } catch {
            throw new LiveError('not-running', NOT_RUNNING);
        }
        const fresh = method === 'state' || session === undefined;
        const body = fresh ? { method, params } : { method, params: { ...params, session }, window };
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
        if (reply.error) {
            if (reply.error.code === 'project-changed') {
                window = undefined;
                session = undefined;
            }
            throw new LiveError(reply.error.code, reply.error.message, reply.error.data);
        }
        window = reply.window;
        // Background tests run in a copy with a session of its own.
        if (method !== 'test') session = reply.result?.session ?? session;
        return reply.result;
    };
}
