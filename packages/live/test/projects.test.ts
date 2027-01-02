/** Which project a call goes to, with several open: chosen by the agent, never by what the user looks at. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from '../connection.ts';
import { createTools } from '../tools.ts';
import { readId, writeId } from '../../../apps/desktop/src-renderer-webpack/editor/gui/live/live-identity.mjs';

/** The app's side: windows that answer `control` slowly, and note what reached them. */
async function app(folder: string) {
    const open = [
        { window: 3, id: 'aaaaaaaaaaaa', title: 'Jump', file: join(folder, 'one', 'Jump.sb3') },
        { window: 7, id: null as string | null, title: 'Intro', file: join(folder, 'two', 'Intro.sb3') },
    ];
    const log: string[] = [];
    const server = createServer(async (request, response) => {
        let body = '';
        for await (const chunk of request) body += chunk;
        const { method, window, params = {} } = JSON.parse(body);
        const answer = (value: object) => response.end(JSON.stringify(value));
        if (method === 'projects') return answer({ result: { projects: open } });
        if (method === 'open') {
            const project = { window: 9, id: null, title: 'New', file: params.file };
            open.push(project);
            return answer({ result: { project } });
        }
        if (!open.some((p) => p.window === window)) return answer({ error: { code: 'project-changed', message: 'closed' } });
        if (params.session && params.session !== `s${window}`) return answer({ error: { code: 'project-changed', message: 'changed' } });
        log.push(`begin ${window}`);
        await new Promise((resolve) => setTimeout(resolve, params.action === 'start' ? 150 : 10));
        log.push(`end ${window}`);
        answer({ result: { session: `s${window}` } });
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const live = join(folder, 'live.json');
    await writeFile(live, JSON.stringify({ port: (server.address() as any).port, token: 't' }));
    const agent = (cwd = folder) => {
        const tools = new Map(createTools(connect(live, cwd)).map((t) => [t.name, t]));
        return async (name: string, args: any = {}) => (await tools.get(name)!.run(args)).map((c: any) => c.text).join('\n');
    };
    return { open, log, agent, close: () => server.close() };
}

async function withApp(run: (a: Awaited<ReturnType<typeof app>>, folder: string) => Promise<void>) {
    const folder = await mkdtemp(join(tmpdir(), 'aw-projects-'));
    for (const name of ['one', 'two']) await mkdir(join(folder, name));
    for (const file of ['one/Jump.sb3', 'two/Intro.sb3', 'two/Old.sb3']) await writeFile(join(folder, file), '');
    const a = await app(folder);
    try {
        await run(a, folder);
    } finally {
        a.close();
        await rm(folder, { recursive: true });
    }
}

test('with several projects open nothing is guessed, and the agent chooses', async () => {
    await withApp(async (a, folder) => {
        const use = a.agent();
        await assert.rejects(use('control', { action: 'stop' }), (e: any) => e.code === 'which-project' && /open-3: "Jump", id aaaaaaaaaaaa/.test(e.message) && /open-7/.test(e.message));
        assert.deepEqual(a.log, []);
        assert.match(await use('projects'), /None is chosen yet/);
        for (const name of ['open-7', join(folder, 'two', 'Intro.sb3'), 'two/Intro.sb3', 'Intro']) {
            await use('projects', { action: 'choose', project: name });
            a.log.length = 0;
            await use('control', { action: 'stop' });
            assert.deepEqual(a.log, ['begin 7', 'end 7'], name);
        }
        // For one call only.
        a.log.length = 0;
        await use('control', { action: 'stop', project: 'aaaaaaaaaaaa' });
        await use('control', { action: 'stop' });
        assert.deepEqual(a.log, ['begin 3', 'end 3', 'begin 7', 'end 7']);
        await assert.rejects(use('control', { action: 'stop', project: 'two/Old.sb3' }), /is not open. Open it with projects/);
        await assert.rejects(use('control', { action: 'stop', project: 'Nobody' }), { code: 'which-project' });
    });
});

test('the folder an agent works in says which project is meant', async () => {
    await withApp(async (a, folder) => {
        const two = a.agent(join(folder, 'two'));
        await two('control', { action: 'stop' });
        assert.deepEqual(a.log, ['begin 7', 'end 7']);
        assert.match(await two('projects'), /open-7.*<- yours[^]*Not open: Old\.sb3/);

        const use = a.agent();
        assert.match(await use('projects', { action: 'choose', folder: 'one' }), /open-3.*<- yours/);
        a.log.length = 0;
        await use('control', { action: 'stop', project: 'Jump.sb3' });
        assert.deepEqual(a.log, ['begin 3', 'end 3'], 'paths start in the folder');
        await assert.rejects(use('projects', { action: 'choose', folder: 'nowhere' }), { code: 'bad-file' });
        await assert.rejects(use('projects', { action: 'choose' }), { code: 'which-project' });
    });
});

test('agents work in different projects at the same time', async () => {
    await withApp(async (a) => {
        const use = a.agent();
        await Promise.all([use('control', { action: 'start', project: 'open-3' }), use('control', { action: 'stop', project: 'open-7' })]);
        assert.deepEqual(a.log, ['begin 3', 'begin 7', 'end 7', 'end 3'].sort((x, y) => a.log.indexOf(x) - a.log.indexOf(y)));
        assert.ok(a.log.indexOf('end 7') < a.log.indexOf('end 3'), a.log.join());
    });
});

test('opening another project does not change which one is worked on, and a closed one is reported', async () => {
    await withApp(async (a, folder) => {
        a.open.pop();
        const use = a.agent();
        await use('control', { action: 'stop' });
        assert.match(await use('projects', { action: 'open', project: 'two/Old.sb3' }), /open-9: "New"/);
        a.log.length = 0;
        await use('control', { action: 'stop' });
        assert.deepEqual(a.log, ['begin 3', 'end 3']);
        a.open.shift();
        await assert.rejects(use('control', { action: 'stop' }), (e: any) => e.code === 'project-changed' && /Jump.*not open any more/.test(e.message));
        assert.equal(a.log.length, 2, 'not sent to the other one instead');
        await use('control', { action: 'stop' });
        assert.deepEqual(a.log.slice(2), ['begin 9', 'end 9'], 'now there is only one');
        void folder;
    });
});

test('the id lives among the settings in TurboWarp\'s comment', () => {
    const comment = (json: string) => `Configuration for https://turbowarp.org/\nYou can move…\n${json} // _twconfig_`;
    const id = 'k3f9k3f9k3f9k3f9';
    for (const json of ['{}', '{"framerate":60}', '{"runtimeOptions":{"maxClones":Infinity},"hq":true}']) {
        const text = writeId(comment(json), id);
        assert.equal(readId(text), id);
        const line = text.split('\n')[2].replace(' // _twconfig_', '').replace('Infinity', '1e999');
        const { agentwarp, ...rest } = JSON.parse(line);
        assert.equal(agentwarp, id);
        assert.deepEqual(rest, JSON.parse(json.replace('Infinity', '1e999')));
        assert.equal(readId(writeId(text, 'z'.repeat(20))), 'z'.repeat(20));
    }
    assert.equal(readId(comment('{"framerate":60}')), null);
    assert.equal(readId('{"agentwarp":"k3f9k3f9k3f9k3f9"}'), null);
    assert.equal(readId(comment('{"agentwarp":"<script>"}')), null);
});
