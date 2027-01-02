// AgentWarp: the history of a project, as a Git repository of its own in the app's folder.
//
// Everything in a version is an ordinary file, so that Git, and anybody who looks with it, sees what changed:
//   project.json                    what belongs to no sprite (extensions, monitors)
//   sprites/<n>/sprite.json         a sprite without its scripts
//   sprites/<n>/values.json         its variables and lists, which change whenever the project runs
//   sprites/<n>/scripts/<id>.json   one script, by its first block
//   assets/<md5>.<format>           costumes, sounds and fonts, once for all versions
// A line of work is a branch. "main" is the project itself, every other one an alternative to it.
//
// No Electron in here: it runs in a worker (history-worker.js) and in the tests.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const git = require('isomorphic-git');

const MAIN = 'main';
const ID = /^[a-z0-9]{12,40}$/;
/** Nobody in particular: a history can be given away with the project. */
const AUTHOR = {name: 'AgentWarp', email: 'agentwarp@localhost'};
const META = '\n\nAgentWarp: ';

const pretty = (value) => `${JSON.stringify(value, null, 1)}\n`;
const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
};
/** Never half a file, also if the computer stops. */
const writeFile = (file, data) => {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, data);
  fs.renameSync(temporary, file);
};

const isTop = (block) => Array.isArray(block) || block.topLevel === true;

/** The blocks of one sprite by script: a map from the first block to all of its blocks, in their order. */
const splitBlocks = (blocks) => {
  const scripts = new Map();
  const taken = new Set();
  for (const top of Object.keys(blocks).filter((id) => isTop(blocks[id]))) {
    const script = {};
    const stack = [top];
    while (stack.length) {
      const id = stack.pop();
      if (typeof id !== 'string' || taken.has(id) || !Object.prototype.hasOwnProperty.call(blocks, id)) continue;
      taken.add(id);
      script[id] = blocks[id];
      if (Array.isArray(blocks[id])) continue;
      const inputs = Object.values(blocks[id].inputs || {}).flatMap((input) => input.slice(1));
      stack.push(blocks[id].next, ...inputs.reverse());
    }
    scripts.set(top, script);
  }
  // Blocks that hang on nothing. They do nothing, but are not ours to throw away.
  const rest = Object.fromEntries(Object.entries(blocks).filter(([id]) => !taken.has(id)));
  return {scripts, rest};
};

/** Block ids have characters that files cannot have, and differ in case only. */
const scriptFile = (top) => `${crypto.createHash('sha1').update(top).digest('hex').slice(0, 16)}.json`;

/** @returns {Map<string, string>} Path to text */
const splitProject = (project) => {
  const files = new Map();
  const {targets, ...others} = project;
  files.set('project.json', pretty({...others, sprites: targets.length}));
  targets.forEach((target, i) => {
    const folder = `sprites/${i}`;
    const {blocks, variables, lists, ...sprite} = target;
    const {scripts, rest} = splitBlocks(blocks);
    files.set(`${folder}/sprite.json`, pretty({...sprite, scripts: [...scripts.keys()]}));
    files.set(`${folder}/values.json`, pretty({variables, lists}));
    for (const [top, script] of scripts) files.set(`${folder}/scripts/${scriptFile(top)}`, pretty(script));
    if (Object.keys(rest).length) files.set(`${folder}/scripts/rest.json`, pretty(rest));
  });
  return files;
};

/** @param {(file: string) => Promise<string|null>} read */
const joinProject = async (read) => {
  const {sprites, ...others} = JSON.parse(await read('project.json'));
  const targets = [];
  for (let i = 0; i < sprites; i++) {
    const folder = `sprites/${i}`;
    const {scripts, ...sprite} = JSON.parse(await read(`${folder}/sprite.json`));
    const values = JSON.parse(await read(`${folder}/values.json`));
    const blocks = {};
    for (const top of scripts) Object.assign(blocks, JSON.parse(await read(`${folder}/scripts/${scriptFile(top)}`)));
    const rest = await read(`${folder}/scripts/rest.json`);
    if (rest) Object.assign(blocks, JSON.parse(rest));
    targets.push({...sprite, ...values, blocks});
  }
  return {...others, targets};
};

/** A zip without compression: images and sounds are packed already. */
const zip = (files) => {
  const parts = [];
  const list = [];
  let at = 0;
  for (const [name, data] of files) {
    const text = Buffer.from(name);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6);
    head.writeUInt16LE(0x21, 12);
    head.writeUInt32LE(zlib.crc32(data), 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(text.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    head.copy(entry, 6, 4, 28);
    entry.writeUInt32LE(at, 42);
    parts.push(head, text, data);
    list.push(entry, text);
    at += head.length + text.length + data.length;
  }
  const directory = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, directory, end]);
};

class HistoryStore {
  /** @param {string} root Folder for the histories of all projects */
  constructor (root) {
    this.root = root;
  }

  _dir (id) {
    if (typeof id !== 'string' || !ID.test(id)) throw new Error('This is not the id of a project.');
    return path.join(this.root, `${id}.git`);
  }

  has ({id}) {
    return fs.existsSync(path.join(this._dir(id), 'HEAD'));
  }

  /** What Git has no place for: names of lines, where the project is saved, which versions are in the file. */
  _info (dir) {
    return {files: [], lines: {}, saved: {}, ...readJson(path.join(dir, 'agentwarp.json'), {})};
  }

  _setInfo (dir, change) {
    const info = this._info(dir);
    change(info);
    writeFile(path.join(dir, 'agentwarp.json'), pretty(info));
    return info;
  }

  async _open (id) {
    const dir = this._dir(id);
    if (!this.has({id})) {
      fs.mkdirSync(dir, {recursive: true});
      await git.init({fs, gitdir: dir, bare: true, defaultBranch: MAIN});
    }
    return dir;
  }

  /** The files of assets that are in the history already, with their Git ids. */
  _assets (dir) {
    return readJson(path.join(dir, 'assets.json'), {});
  }

  async _tree (gitdir, files) {
    // Folder by folder, from the inside out.
    const folders = new Map([['', []]]);
    const folder = (name) => {
      if (!folders.has(name)) {
        folders.set(name, []);
        folder(path.posix.dirname(name) === '.' ? '' : path.posix.dirname(name));
      }
      return folders.get(name);
    };
    for (const [file, oid] of files) {
      const parent = path.posix.dirname(file);
      folder(parent === '.' ? '' : parent).push({mode: '100644', path: path.posix.basename(file), oid, type: 'blob'});
    }
    for (const name of [...folders.keys()].filter(Boolean).sort((a, b) => b.split('/').length - a.split('/').length)) {
      const oid = await git.writeTree({fs, gitdir, tree: folders.get(name)});
      const parent = path.posix.dirname(name);
      folders.get(parent === '.' ? '' : parent).push({mode: '040000', path: path.posix.basename(name), oid, type: 'tree'});
    }
    return git.writeTree({fs, gitdir, tree: folders.get('')});
  }

  async _tip (gitdir, line) {
    return git.resolveRef({fs, gitdir, ref: `refs/heads/${line}`}).catch(() => null);
  }

  files ({id}) {
    return this.has({id}) ? Object.keys(this._assets(this._dir(id))) : [];
  }

  /**
   * @param {object} v
   * @param {string} v.id Of the project
   * @param {string} [v.line] Branch
   * @param {string} v.json project.json
   * @param {string[]} v.names All files the project uses
   * @param {Record<string, Uint8Array>} v.assets Those that are not in the history yet
   * @param {{kind: string, name?: string, by?: string, saved?: boolean}} v.info
   * @param {string} v.title
   * @param {Uint8Array} [v.picture] JPEG
   * @param {string} [v.file] Where the project is saved
   * @param {string} [v.merge] The version of another line that is part of this one now
   */
  async commit ({id, line = MAIN, json, names, assets, info, title, picture, file, merge}) {
    const dir = await this._open(id);
    const gitdir = dir;
    const known = this._assets(dir);
    const write = (data) => git.writeBlob({fs, gitdir, blob: data});
    let added = false;
    for (const [name, data] of Object.entries(assets)) {
      if (known[name] || !/^[\w-]+\.\w+$/.test(name)) continue;
      known[name] = await write(data);
      added = true;
    }
    const files = new Map();
    for (const name of new Set(names)) {
      if (known[name]) files.set(`assets/${name}`, known[name]);
      else throw new Error(`${name} is missing, so this version was not kept.`);
    }
    for (const [name, text] of splitProject(JSON.parse(json))) files.set(name, await write(Buffer.from(text)));
    if (added) writeFile(path.join(dir, 'assets.json'), JSON.stringify(known));

    const tree = await this._tree(gitdir, files);
    const parent = await this._tip(gitdir, line);
    const timestamp = Math.floor(Date.now() / 1000);
    const who = {...AUTHOR, timestamp, timezoneOffset: new Date().getTimezoneOffset()};
    const commit = await git.writeCommit({fs, gitdir, commit: {
      tree, parent: [parent, merge].filter(Boolean), author: who, committer: who,
      message: `${info.name || info.kind}${META}${JSON.stringify(info)}\n`
    }});
    await git.writeRef({fs, gitdir, ref: `refs/heads/${line}`, value: commit, force: true});
    if (picture) {
      fs.mkdirSync(path.join(dir, 'pictures'), {recursive: true});
      fs.writeFileSync(path.join(dir, 'pictures', `${commit}.jpg`), picture);
    }
    this._setInfo(dir, (i) => {
      if (line === MAIN) i.title = title;
      if (info.saved) i.saved[commit] = true;
      if (file && line === MAIN && !i.files.includes(file)) i.files.push(file);
    });
    return {id: commit};
  }

  markSaved ({id, version, file}) {
    this._setInfo(this._dir(id), (i) => {
      i.saved[version] = true;
      if (file && !i.files.includes(file)) i.files.push(file);
    });
  }

  async list ({id, line = MAIN, depth = 200}) {
    if (!this.has({id})) return {versions: [], lines: []};
    const gitdir = this._dir(id);
    const info = this._info(gitdir);
    // The versions of this line only: those of an alternative that was taken over hang on the second parent.
    const log = [];
    for (let oid = await this._tip(gitdir, line); oid && log.length < depth;) {
      const {commit} = await git.readCommit({fs, gitdir, oid});
      log.push({oid, commit});
      oid = commit.parent[0];
    }
    const versions = log.map(({oid, commit}) => {
      const meta = commit.message.split(META)[1];
      let own = {};
      try {
        own = JSON.parse(meta);
      } catch (e) {
        // Made by somebody with Git itself.
        own = {kind: 'named', name: commit.message.split('\n')[0]};
      }
      return {id: oid, created: commit.author.timestamp, kind: own.kind, name: own.name || '', by: own.by || 'user', saved: !!info.saved[oid]};
    });
    const lines = [];
    for (const [key, {name, base, created, away, adopted}] of Object.entries(info.lines)) {
      lines.push({line: key, name, base, created, away: !!away, adopted: !!adopted, tip: await this._tip(gitdir, key)});
    }
    return {versions, lines: lines.sort((a, b) => b.created - a.created)};
  }

  /** A full version id from its beginning. */
  async resolve ({id, version}) {
    if (typeof version !== 'string' || !/^[0-9a-f]{6,40}$/.test(version) || !this.has({id})) return null;
    return git.expandOid({fs, gitdir: this._dir(id), oid: version}).catch(() => null);
  }

  async read ({id, version}) {
    const gitdir = this._dir(id);
    const entries = new Map();
    const walk = async (oid, prefix) => {
      for (const e of (await git.readTree({fs, gitdir, oid})).tree) {
        if (e.type === 'tree') await walk(e.oid, `${prefix}${e.path}/`);
        else entries.set(prefix + e.path, e.oid);
      }
    };
    await walk(version, '');
    const blob = async (name) => Buffer.from((await git.readBlob({fs, gitdir, oid: entries.get(name)})).blob);
    const project = await joinProject(async (name) => (entries.has(name) ? (await blob(name)).toString('utf8') : null));
    const assets = {};
    for (const name of entries.keys()) if (name.startsWith('assets/')) assets[name.slice(7)] = await blob(name);
    return {json: JSON.stringify(project), assets};
  }

  async sb3 ({id, version}) {
    const {json, assets} = await this.read({id, version});
    return zip([['project.json', Buffer.from(json)], ...Object.entries(assets)]);
  }

  picture ({id, version}) {
    try {
      return fs.readFileSync(path.join(this._dir(id), 'pictures', `${path.basename(version)}.jpg`));
    } catch (e) {
      return null;
    }
  }

  /** Whether two versions differ in more than the values of variables. */
  async same ({id, a, b}) {
    const gitdir = this._dir(id);
    const ids = async (oid, prefix = '') => {
      const out = [];
      for (const e of (await git.readTree({fs, gitdir, oid})).tree) {
        if (e.type === 'tree' && e.path !== 'assets') out.push(...await ids(e.oid, `${prefix}${e.path}/`));
        else if (e.path !== 'values.json') out.push(`${prefix}${e.path} ${e.oid}`);
      }
      return out;
    };
    const [x, y] = [await ids(a), await ids(b)];
    return x.length === y.length && x.every((line, i) => line === y[i]);
  }

  /** Begin an alternative at a version. */
  async fork ({id, version, name}) {
    const gitdir = this._dir(id);
    const line = `alt-${crypto.randomBytes(5).toString('hex')}`;
    await git.writeRef({fs, gitdir, ref: `refs/heads/${line}`, value: version});
    this._setInfo(gitdir, (i) => { i.lines[line] = {name, base: version, created: Math.floor(Date.now() / 1000)}; });
    return {line};
  }

  setLine ({id, line, ...changes}) {
    this._setInfo(this._dir(id), (i) => {
      if (!i.lines[line]) throw new Error('There is no such alternative.');
      Object.assign(i.lines[line], changes);
    });
  }

  about ({id}) {
    return this.has({id}) ? this._info(this._dir(id)) : null;
  }

  addFile ({id, file}) {
    this._setInfo(this._dir(id), (i) => { if (!i.files.includes(file)) i.files.push(file); });
  }
}

module.exports = {HistoryStore, splitProject, joinProject, zip, MAIN};
