// A small MCP client: what T3 Code does with AgentWarp's server.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';

export const startMcp = ({command, args, env}) => {
  const child = spawn(command, args, {env: {...process.env, ...env}, stdio: ['pipe', 'pipe', 'inherit']});
  const waiting = new Map();
  let nextId = 1;
  child.on('exit', (code) => {
    for (const {reject} of waiting.values()) reject(new Error(`the MCP server exited (${code})`));
  });
  createInterface({input: child.stdout}).on('line', (line) => {
    const message = JSON.parse(line);
    const call = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) call.reject(new Error(message.error.message));
    else call.resolve(message.result);
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 60000);
    waiting.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); }
    });
    child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id, method, params})}\n`);
  });
  return {
    request,
    /** @returns {Promise<{ok: boolean, text: string, content: object[]}>} */
    tool: async (name, args = {}) => {
      const result = await request('tools/call', {name, arguments: args});
      return {ok: !result.isError, content: result.content, text: result.content.map((c) => c.text ?? '').join('\n')};
    },
    initialize: () => request('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'e2e', version: '0'}}),
    stop: () => child.kill()
  };
};

export const parseScripts = (text) => [...text.matchAll(/^--- script (\S+) rev (\S+) .*\n([\s\S]*?)(?=\n\n--- (?:script|comment) |$(?![\s\S]))/gm)]
  .map(([, id, rev, code]) => ({id, rev, code}));
