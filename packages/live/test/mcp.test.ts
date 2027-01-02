/** The server itself, started the way T3 Code does. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

test('the MCP server starts, lists its tools and says when the app is not running', async () => {
    const server = spawn(process.execPath, [fileURLToPath(new URL('../mcp.ts', import.meta.url))], {
        env: { ...process.env, AGENTWARP_LIVE_FILE: '/nowhere/live.json' }, stdio: ['pipe', 'pipe', 'inherit'],
    });
    try {
        const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
        const ask = async (id: number, method: string, params = {}) => {
            server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
            const { value, done } = await lines.next();
            assert.ok(!done, 'the server ended');
            return JSON.parse(value).result;
        };
        assert.match((await ask(1, 'initialize')).instructions, /get_state first/);
        const { tools } = await ask(2, 'tools/list');
        for (const name of ['edit_scripts', 'compare_projects', 'play']) assert.ok(tools.some((t: any) => t.name === name), name);
        const answer = await ask(3, 'tools/call', { name: 'get_state', arguments: {} });
        assert.equal(answer.isError, true);
        assert.match(answer.content[0].text, /not running/);
    } finally {
        server.kill();
    }
});
