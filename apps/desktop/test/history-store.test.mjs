import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {loadSb3Buffer, loadSb3File} from '../../../packages/core/sb3.ts';

const {HistoryStore, splitProject, joinProject} = createRequire(import.meta.url)('../src-main/history-store.js');
const FIXTURES = path.resolve(import.meta.dirname, '../../../eval/fixtures');
const id = 'abcdefghij0123456789';

const withStore = async (run) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-history-'));
  try {
    await run(new HistoryStore(root), (...args) => execFileSync('git', ['--git-dir', path.join(root, `${id}.git`), ...args], {encoding: 'utf8'}));
  } finally {
    fs.rmSync(root, {recursive: true});
  }
};
const md5 = (data) => createHash('md5').update(data).digest('hex');
const costume = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
const asset = `${md5(costume)}.svg`;
const project = (say, value = 0) => ({
  targets: [
    {isStage: true, name: 'Stage', variables: {v: ['score', value]}, lists: {}, broadcasts: {}, blocks: {}, comments: {}, costumes: [], sounds: []},
    {
      isStage: false, name: 'Cat/..', variables: {}, lists: {l: ['items', [1, 'two']]}, broadcasts: {}, comments: {}, costumes: [], sounds: [],
      blocks: {
        A: {opcode: 'event_whenflagclicked', next: 'a', parent: null, inputs: {}, fields: {}, topLevel: true, x: 0, y: 0},
        a: {opcode: 'looks_say', next: null, parent: 'A', inputs: {MESSAGE: [1, [10, say]]}, fields: {}, topLevel: false},
        B: {opcode: 'event_whenflagclicked', next: null, parent: null, inputs: {}, fields: {}, topLevel: true, x: 9, y: 9},
        lone: [12, 'score', 'v', 1, 2],
        lost: {opcode: 'motion_movesteps', next: null, parent: 'gone', inputs: {}, fields: {}, topLevel: false}
      }
    }
  ],
  monitors: [], extensions: ['pen'], meta: {semver: '3.0.0'}
});
const commit = (store, json, info, more = {}) => store.commit({id, json: JSON.stringify(json), names: [asset], assets: {}, info, title: 'Test', ...more});

test('real projects come back exactly as they were, in the same order', async () => {
  for (const name of fs.readdirSync(FIXTURES).filter((f) => f.endsWith('.sb3'))) {
    const {project: json} = await loadSb3File(path.join(FIXTURES, name));
    const files = splitProject(json);
    const back = await joinProject(async (file) => files.get(file) ?? null);
    assert.deepEqual(back, json, name);
    const tops = (p) => p.targets.map((t) => Object.keys(t.blocks).filter((b) => Array.isArray(t.blocks[b]) || t.blocks[b].topLevel));
    assert.deepEqual(tops(back), tops(json), 'scripts start in this order');
  }
});

test('versions are ordinary Git commits, and only what changed is added', async () => {
  await withStore(async (store, git) => {
    assert.deepEqual(await store.list({id}), {versions: [], lines: []});
    const one = await commit(store, project('hello'), {kind: 'edit', by: 'agent'}, {assets: {[asset]: costume}, picture: Buffer.from('jpeg')});
    const two = await commit(store, project('bye'), {kind: 'named', name: '2番まで', by: 'user', saved: true}, {file: '/somewhere/a.sb3'});
    assert.match(git('fsck', '--full', '--strict'), /^$/);
    assert.equal(git('log', '--format=%s').trim(), '2番まで\nedit');
    assert.equal(git('diff', '--name-only', one.id, two.id).trim().split('\n').length, 1, 'one script, one file');
    const {versions} = await store.list({id});
    assert.deepEqual(versions.map(({id: v, kind, name, by, saved}) => [v, kind, name, by, saved]), [[two.id, 'named', '2番まで', 'user', true], [one.id, 'edit', '', 'agent', false]]);
    assert.equal(await store.resolve({id, version: one.id.slice(0, 10)}), one.id);
    assert.equal(await store.resolve({id, version: 'ffffffff'}), null);
    assert.equal(await store.resolve({id, version: '--help'}), null);
    assert.equal(store.picture({id, version: one.id}).toString(), 'jpeg');
    assert.deepEqual(store.about({id}).files, ['/somewhere/a.sb3']);

    const sb3 = await loadSb3Buffer(await store.sb3({id, version: one.id}));
    assert.deepEqual(sb3.project, project('hello'));
    assert.deepEqual(Buffer.from(sb3.files.get(asset)), costume);
    await assert.rejects(store.commit({id, json: JSON.stringify(project('x')), names: ['missing.svg'], assets: {}, info: {kind: 'edit'}, title: ''}), /missing/);
    // The user, or an agent, can tidy up with Git.
    git('gc', '--quiet');
    assert.deepEqual(JSON.parse((await store.read({id, version: two.id})).json), project('bye'));
    await commit(store, project('after gc'), {kind: 'edit'});
    assert.match(git('fsck', '--full'), /^$/);
  });
});

test('an alternative has its own versions, and is part of the project when it is taken over', async () => {
  await withStore(async (store, git) => {
    const base = await commit(store, project('hello'), {kind: 'edit'}, {assets: {[asset]: costume}});
    const {line} = await store.fork({id, version: base.id, name: '重力あり'});
    const other = await commit(store, project('gravity'), {kind: 'edit'}, {line});
    assert.equal((await store.list({id})).versions.length, 1, 'the project did not move');
    assert.equal((await store.list({id, line})).versions.length, 2);
    const [entry] = (await store.list({id})).lines;
    assert.deepEqual([entry.name, entry.base, entry.tip, entry.away], ['重力あり', base.id, other.id, false]);

    const played = await commit(store, project('hello', 99), {kind: 'edit'});
    assert.equal(await store.same({id, a: base.id, b: played.id}), true, 'running it changes values only');
    assert.equal(await store.same({id, a: base.id, b: other.id}), false);

    await commit(store, project('gravity'), {kind: 'adopted', name: '重力あり'}, {merge: other.id});
    assert.equal(git('log', '-1', '--format=%P', 'main').trim(), `${played.id} ${other.id}`);
    assert.equal((await store.list({id})).versions.length, 3, 'the steps of the alternative are not among them');
    store.setLine({id, line, adopted: true, away: true});
    assert.equal((await store.list({id})).lines[0].away, true);
    assert.match(git('branch', '--list', line), new RegExp(line), 'nothing is thrown away');
    assert.throws(() => store.setLine({id, line: 'nobody', away: true}), /no such/);
  });
});

test('ids cannot lead out of the folder', async () => {
  await withStore(async (store) => {
    for (const bad of ['../../etc', 'ABC', '', null]) assert.throws(() => store.has({id: bad}), /not the id/);
  });
});
