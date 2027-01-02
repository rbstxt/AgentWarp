#!/usr/bin/env node
/**
 * MCP server (stdio) for the project open in the AgentWarp app. T3 Code starts one per agent
 * session; see README.md for the settings. stdout carries only the protocol.
 */
import { createInterface } from 'node:readline';
import { connect } from './connection.ts';
import { createTools, describeError } from './tools.ts';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const INSTRUCTIONS = 'These tools work on the Scratch/TurboWarp project the user has open in AgentWarp, live, next to the user. Call get_state first. Several projects can be open, and you stay with yours whatever the user looks at: projects lists, chooses and opens them, and every tool takes project, so agents can work in different ones side by side. search_project finds where something is used in all sprites. Reading tools also take the path of an .sb3 file that is not open as project, and compare_projects shows the differences. To change part of a script, use replace in edit_scripts. The user edits the same project at the same time: when both changed the same lines you get both sides, so sort it out yourself and keep what they meant. After changing something, try it out with play (keys, clicks, values over time, screenshots), which runs in the background and leaves the stage of the user alone. Edits show up in the editor immediately; never ask the user to reopen the project, and do not edit the .sb3 file while it is open. Edits reach that file only when the project is saved (versions). When the user wants to try something, or several variants, use alternatives.';

const tools = createTools(connect());
const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

async function handle(method: string, params: any): Promise<unknown> {
    switch (method) {
        case 'initialize':
            return {
                protocolVersion: VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : VERSIONS[0],
                capabilities: { tools: {} },
                serverInfo: { name: 'agentwarp', version: '0.4.0' },
                instructions: INSTRUCTIONS,
            };
        case 'ping':
            return {};
        case 'tools/list':
            return { tools: tools.map(({ run: _, ...tool }) => tool) };
        case 'tools/call': {
            const tool = tools.find((t) => t.name === params?.name);
            if (!tool) throw Object.assign(new Error(`unknown tool ${params?.name}`), { code: -32602 });
            try {
                return { content: await tool.run(params.arguments ?? {}) };
            } catch (error) {
                return { content: [{ type: 'text', text: describeError(error) }], isError: true };
            }
        }
        default:
            throw Object.assign(new Error(`unknown method ${method}`), { code: -32601 });
    }
}

// One at a time in each project: what an agent sees next must include what it just did. Calls that name different
// projects do not wait for each other.
const queues = new Map<string, Promise<unknown>>();
createInterface({ input: process.stdin }).on('line', (line) => {
    if (!line.trim()) return;
    let message: any;
    try {
        message = JSON.parse(line);
    } catch {
        send({ id: null, error: { code: -32700, message: 'parse error' } });
        return;
    }
    if (message.id === undefined || !message.method) return; // notifications need no answer
    const key = String(message.params?.arguments?.project ?? '');
    const turn = (queues.get(key) ?? Promise.resolve()).then(() => handle(message.method, message.params)).then(
        (result) => send({ id: message.id, result }),
        (error) => send({ id: message.id, error: { code: error.code ?? -32603, message: String(error.message ?? error) } }),
    );
    queues.set(key, turn);
    void turn.then(() => { if (queues.get(key) === turn) queues.delete(key); });
});
