// AgentWarp live editing: reads and patches the project that is open in the editor, in place.
//
// Nothing here ever calls vm.loadProject(): agent edits replace single scripts, costumes or
// variables, so the running project, its timer, the selected sprite, the scroll position and the
// user's own undo history all stay as they are.
//
// Three rules protect the human's work:
//  - Every script and costume has a revision (a hash of its contents). An edit names the revision
//    the agent read; if the human changed it since, the edit is refused and nothing is touched.
//  - Edits wait while the human is dragging blocks or typing in a field of a script they change.
//  - Agent edits are kept in a journal of their own. undo() puts back exactly what the agent
//    changed, and only where nobody has edited it since.
//
// Nothing here imports a package, so all of it runs under plain Node in the tests.

import {
  LiveError, canonical, clone, commentRev, cutScript, has, hash, isTop, reachable, scriptRev, setTopPosition, topPosition, wait
} from './live-util.mjs';
import {workspaceMethods} from './live-workspace.mjs';
import {settingsMethods} from './live-settings.mjs';
import {extensionMethods} from './live-extensions.mjs';
import {debugMethods} from './live-debug.mjs';
import {copyMethods} from './live-copy.mjs';
import {identityMethods} from './live-identity.mjs';
import {assetMethods} from './live-assets.mjs';
import {slotMethods} from './live-slots.mjs';

export {LiveError, hash, reachable, scriptRev};

const ALLOWED_VARIABLE_TYPES = ['', 'list', 'broadcast_msg'];
const MAX_JOURNAL = 200;
/** What changes the project. There is a version from before the first of these. */
const EDITS = new Set(['apply', 'writeCostume', 'createVariable', 'addBitmap', 'editAssets', 'createSprite', 'arrange', 'setMonitors', 'setSettings', 'loadExtension']);

/** Why this text is not acceptable as a costume, or null. */
export const svgProblem = (svg) => {
  if (typeof svg !== 'string' || !/<svg[\s/>]/i.test(svg)) return 'not an SVG document';
  if (svg.length > 8e6) return 'larger than 8 MB';
  if (/<(script|foreignObject|iframe|embed|object)[\s>/]/i.test(svg)) return 'scripts and embedded documents are not allowed';
  if (/\son[a-z]+\s*=/i.test(svg)) return 'event handlers are not allowed';
  if (/(href|src)\s*=\s*["']\s*(?!#|data:image\/)[^"'\s]/i.test(svg)) return 'links to other files are not allowed (embed images as data: URLs)';
  if (/url\(\s*["']?\s*(?!#|["']?#|data:)[^)\s]/i.test(svg)) return 'links to other files are not allowed (embed images as data: URLs)';
  if (/<!ENTITY/i.test(svg)) return 'entities are not allowed';
  return null;
};

const bytesToBase64 = (bytes) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

const base64ToBytes = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

/** What the browser calls the keys that have a name. */
const KEYS = {
  space: ' ', enter: 'Enter', escape: 'Escape', backspace: 'Backspace', delete: 'Delete', shift: 'Shift', control: 'Control',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  'up arrow': 'ArrowUp', 'down arrow': 'ArrowDown', 'left arrow': 'ArrowLeft', 'right arrow': 'ArrowRight'
};
const browserKey = (name) => {
  const text = String(name);
  if (text.length === 1) return text;
  const key = KEYS[text.toLowerCase()] || Object.values(KEYS).find((k) => k === text);
  if (!key) throw new LiveError('bad-step', `There is no key called ${JSON.stringify(name)}. Use one character, or: ${Object.keys(KEYS).join(', ')}`);
  return key;
};

const COMPARE = {
  '=': (a, b) => String(a).toLowerCase() === String(b).toLowerCase() || (a !== '' && b !== '' && Number(a) === Number(b)),
  '>': (a, b) => Number(a) > Number(b),
  '<': (a, b) => Number(a) < Number(b),
  '>=': (a, b) => Number(a) >= Number(b),
  '<=': (a, b) => Number(a) <= Number(b)
};
COMPARE['!='] = (a, b) => !COMPARE['='](a, b);
const SPRITE_VALUES = {
  x: (t) => t.x,
  y: (t) => t.y,
  direction: (t) => t.direction,
  size: (t) => t.size,
  visible: (t) => t.visible,
  costume: (t) => (t.getCurrentCostume() ? t.getCurrentCostume().name : null)
};
const STEPS = ['wait', 'until', 'key', 'keyDown', 'keyUp', 'click', 'move', 'mouseDown', 'mouseUp', 'answer', 'screenshot', 'pause'];
/** Longest play() in ms. Agents and the server in between give up on a call soon after 30 seconds. */
const MAX_PLAY = 20000;
const MAX_SAMPLES = 300;
const MAX_SCREENSHOTS = 8;

/** Lists that WebAssembly works on would be moved out of its memory by reading .value. */
const valueOf = (variable) => (variable.peek ? variable.peek() : variable.value);

export class LiveEditor {
  /**
   * @param {object} options
   * @param {VM} options.vm scratch-vm
   * @param {object} options.sb3 scratch-vm/src/serialization/sb3
   * @param {() => object|null} [options.getBlockly] ScratchBlocks, or null while there is none
   * @param {() => object|null} [options.getWorkspace] The main workspace, or null
   * @param {() => string} [options.getTitle] Project title
   * @param {() => boolean} [options.isReady] Whether a project is there, and not being loaded
   * @param {(count: number) => void} [options.onJournal] Called when the number of undoable edits changes
   * @param {{isPaused: () => boolean, setPaused: (paused: boolean) => void, singleStep: () => void, enableDebugger: () => void}} [options.pauser]
   *   The debugger's pause and step buttons
   * @param {object} [options.monitorView] How monitors look on the screen (see index.js)
   * @param {{get: () => string, set: (name: string) => void}} [options.username]
   * @param {object} [options.versions] Saving and earlier versions (see versions.js)
   * @param {object} [options.blockSpecs] The block catalog (packages/core/catalog/blocks.json), by opcode
   * @param {number} [options.busyTimeout] How long to wait for the human to finish a drag, in ms
   * @param {number} [options.maxPlay] Longest play(), in ms of the project
   */
  constructor (options) {
    this.vm = options.vm;
    this.sb3 = options.sb3;
    this.getBlockly = options.getBlockly || (() => null);
    this.getWorkspace = options.getWorkspace || (() => null);
    this.getTitle = options.getTitle || (() => '');
    this.isReady = options.isReady || (() => true);
    this.onJournal = options.onJournal || (() => {});
    this.busyTimeout = options.busyTimeout === undefined ? 8000 : options.busyTimeout;
    this.maxPlay = options.maxPlay || MAX_PLAY;
    this.pauser = options.pauser || null;
    this.versions = options.versions || null;
    this.blockSpecs = options.blockSpecs || {};
    this.monitorView = options.monitorView || {size: () => null, settle: async () => {}, move: () => {}};
    this.username = options.username || {
      get: () => this.vm.runtime.ioDevices.userData.getUsername(),
      set: (username) => this.vm.postIOData('userData', {username})
    };
    this.journal = [];
    this.nextEntry = 1;
    this.staged = new Map();
    this.nextStaged = 1;
    this.question = null;
    this.problems = [];
    const {runtime} = this.vm;
    runtime.on('QUESTION', (question) => { this.question = question; });
    // First of all listeners: the VM asks its next question from inside this event.
    runtime.prependListener('ANSWER', () => { this.question = null; });
    runtime.on('COMPILE_ERROR', (target, error) => {
      this.problems.push({sprite: target && target.getName ? target.getName() : null, error: String(error)});
      this.problems = this.problems.slice(-20);
    });
    this._watchDebugger();
    this._watchSlots();
    this._watchChanges();
    this._watchButtons();
    this._watchIdentity();
    this.newSession();
    this.queue = Promise.resolve();
    this.vm.runtime.on('PROJECT_LOADED', () => {
      this.question = null;
      this.problems = [];
      this.logs = [];
      this.extensionLoad = null;
      this.newSession();
      this._setJournal([]);
    });
  }

  /** Identifies the open project. Edits meant for a project that was closed since are refused. */
  newSession () {
    this.session = Math.random().toString(36).slice(2, 12);
  }

  _setJournal (journal) {
    this.journal = journal;
    this.onJournal(journal.length);
  }

  _pushJournal (entry) {
    this._setJournal([...this.journal, entry].slice(-MAX_JOURNAL));
    return entry.id;
  }

  /** Entry point: one method call from an agent. Calls run one at a time. */
  call (method, params = {}) {
    const METHODS = {
      state: () => this.state(),
      identity: () => this.identity(),
      newIdentity: () => this.newIdentity(),
      snapshot: () => this.snapshot(params),
      costume: () => this.costume(params),
      apply: () => this.apply(params),
      writeCostume: () => this.writeCostume(params),
      createVariable: () => this.createVariable(params),
      undo: () => this.undo(params),
      addBitmap: () => this.addBitmap(params),
      stageAsset: () => this.stageAsset(params),
      editAssets: () => this.editAssets(params),
      createSprite: () => this.createSprite(params),
      inspect: () => this.inspect(params),
      play: () => this.play(params),
      control: () => this.control(params),
      stageImage: () => this.stageImage(),
      copy: () => this.copy(params),
      arrange: () => this.arrange(params),
      monitors: () => this.monitors(),
      setMonitors: () => this.setMonitors(params),
      settings: () => this.settings(),
      setSettings: () => this.setSettings(params),
      extensions: () => this.extensions(params),
      loadExtension: () => this.loadExtension(params),
      debug: () => this.debug(params),
      versions: () => this._versions(async (v) => ({...v.status(), ...await v.list()})),
      keepVersion: () => this._versions(async (v) => ({id: await v.keep(String(params.name || '').slice(0, 100), 'agent')})),
      restoreVersion: () => this._versions(async (v) => {
        await this._untilIdle();
        return v.restore(params.id, 'agent');
      }),
      saveFile: () => this._versions(async (v) => {
        await this._untilIdle();
        return v.save();
      }),
      checkpoint: () => this._versions((v) => v.checkpoint()),
      versionFile: () => this._versions((v) => v.file(params.id)),
      beginAlternative: () => this._versions((v) => v.begin(String(params.name || '').slice(0, 100))),
      adoptAlternative: () => this._versions(async (v) => {
        await this._untilIdle();
        return v.adopt(params.name, 'agent');
      }),
      finishAlternative: () => this._versions((v) => v.finish(params.name)),
      putAwayAlternative: () => this._versions((v) => v.putAway(params.name))
    };
    const run = async () => {
      if (!has(METHODS, method)) throw new LiveError('unknown-method', `unknown method ${method}`);
      if (params.session && params.session !== this.session) {
        throw new LiveError('project-changed', 'Another project, or another version of this one, was opened in the editor since you last looked. Read the state again before editing.');
      }
      if (EDITS.has(method)) this._identify();
      if (!this.versions || !EDITS.has(method)) return METHODS[method]();
      await this.versions.beforeEdit();
      try {
        return await METHODS[method]();
      } finally {
        this.versions.afterEdit();
      }
    };
    const result = this.queue.then(run);
    this.queue = result.catch(() => {});
    return result;
  }

  async _versions (run) {
    if (!this.versions) throw new LiveError('no-versions', 'Versions are not available.');
    const result = await run(this.versions);
    // Loading a version starts a new session, which this caller knows about.
    return {...result, session: this.session};
  }

  // ---- Reading ----

  _originals () {
    return this.vm.runtime.targets.filter((t) => t.isOriginal);
  }

  _target (params) {
    const targets = this._originals();
    let target;
    if (params.targetId) target = targets.find((t) => t.id === params.targetId);
    else if (params.sprite) target = targets.find((t) => t.getName() === params.sprite && !t.isStage) || targets.find((t) => t.isStage && /^(stage|ステージ)$/i.test(params.sprite));
    else target = this.vm.editingTarget;
    if (!target) throw new LiveError('no-target', `There is no sprite called ${JSON.stringify(params.sprite || params.targetId || '')}. Sprites: ${targets.map((t) => t.getName()).join(', ')}`);
    return target;
  }

  _serializedComments (target) {
    const result = {};
    for (const id of Object.keys(target.comments)) {
      const {blockId, x, y, width, height, minimized, text} = target.comments[id];
      result[id] = {blockId, x, y, width, height, minimized, text};
    }
    return result;
  }

  _serialized (target) {
    // Through JSON: the serializer can share objects with the VM, and those must not be modified.
    const blocks = clone(this.sb3.serializeBlocks(target.blocks._blocks)[0]);
    return {blocks, comments: this._serializedComments(target)};
  }

  _script (target, top, serialized = this._serialized(target)) {
    if (!has(serialized.blocks, top) || !isTop(serialized.blocks[top])) return null;
    return cutScript(serialized.blocks, serialized.comments, top);
  }

  _timer () {
    return this.vm.runtime.ioDevices.clock.projectTimer();
  }

  _running () {
    return this.vm.runtime.threads.some((t) => !t.updateMonitor);
  }

  /** The block the human has selected, as {blockId, scriptId}, or null. */
  _selection () {
    const Blockly = this.getBlockly();
    const workspace = this.getWorkspace();
    const target = this.vm.editingTarget;
    let selected = Blockly && Blockly.selected;
    if (!selected || !target || !workspace || selected.workspace !== workspace) return null;
    const {_blocks: blocks} = target.blocks;
    let block = blocks[selected.id];
    // Typing slots are shadow blocks: report the block they sit in.
    while (block && block.shadow && block.parent) block = blocks[block.parent];
    if (!block) return null;
    let top = block;
    while (top.parent && blocks[top.parent]) top = blocks[top.parent];
    return {blockId: block.id, scriptId: top.id, opcode: block.opcode};
  }

  state () {
    const {vm} = this;
    const {runtime} = vm;
    const editing = vm.editingTarget;
    return {
      session: this.session,
      title: this.getTitle(),
      id: this.projectId,
      ...(this.versions ? this.versions.status() : {}),
      running: this._running(),
      paused: this._paused(),
      engine: runtime.compilerOptions.enabled && runtime.compilerOptions.wasm ? 'webassembly' : 'scratch-vm',
      timer: this._timer(),
      framerate: runtime.frameLoop && runtime.frameLoop.framerate,
      stage: {width: runtime.stageWidth || 480, height: runtime.stageHeight || 360},
      editing: editing ? editing.getName() : null,
      selection: this._selection(),
      agentEdits: this.journal.map(({id, label}) => ({id, label})),
      targets: this._originals().map((t) => ({
        id: t.id,
        name: t.getName(),
        isStage: t.isStage,
        x: t.x,
        y: t.y,
        size: t.size,
        direction: t.direction,
        visible: t.visible,
        scripts: t.blocks._scripts.length,
        costume: t.getCurrentCostume() ? t.getCurrentCostume().name : null,
        costumes: t.getCostumes().map((c) => ({name: c.name, format: c.dataFormat, rev: c.assetId})),
        sounds: t.getSounds().map((s) => s.name)
      }))
    };
  }

  /** One sprite as project.json data (lists and variables without their contents), with revisions. */
  snapshot (params) {
    const target = this._target(params);
    const stage = this._originals().find((t) => t.isStage);
    const describe = (t) => {
      const result = {
        id: t.id,
        isStage: t.isStage,
        name: t.getName(),
        variables: {},
        lists: {},
        broadcasts: {},
        blocks: {},
        comments: {},
        currentCostume: t.currentCostume,
        costumes: t.getCostumes().map((c) => ({
          name: c.name, assetId: c.assetId, dataFormat: c.dataFormat, rotationCenterX: c.rotationCenterX, rotationCenterY: c.rotationCenterY
        })),
        sounds: t.getSounds().map((s) => ({name: s.name, assetId: s.assetId, dataFormat: s.dataFormat}))
      };
      for (const variable of Object.values(t.variables)) {
        if (variable.type === 'list') result.lists[variable.id] = [variable.name, []];
        else if (variable.type === 'broadcast_msg') result.broadcasts[variable.id] = variable.name;
        else result.variables[variable.id] = [variable.name, 0];
      }
      return result;
    };
    const described = describe(target);
    const serialized = this._serialized(target);
    Object.assign(described, serialized);
    const revs = {};
    for (const id of Object.keys(serialized.blocks)) {
      if (isTop(serialized.blocks[id])) revs[id] = scriptRev(cutScript(serialized.blocks, serialized.comments, id));
    }
    return {
      session: this.session,
      target: described,
      stage: target === stage ? null : describe(stage),
      // Other sprites are only named: enough to check references to them.
      others: this._originals().filter((t) => t !== target && t !== stage).map(describe),
      revs,
      commentRevs: Object.fromEntries(Object.entries(serialized.comments).map(([id, c]) => [id, commentRev(c)])),
      agentRevs: this._agentRevs(target.id),
      extensionBlocks: this._extensionBlocks(),
      addonBlocks: this._addonBlocks()
    };
  }

  /** Scripts whose current contents were written by the agent. */
  _agentRevs (targetId) {
    const result = {};
    for (const entry of this.journal) {
      for (const t of entry.touched || []) if (t.targetId === targetId) Object.assign(result, t.revs);
      if (entry.targetId !== targetId || entry.kind !== 'scripts') continue;
      for (const op of entry.ops) if (op.after) result[op.after.top] = op.after.rev;
    }
    return result;
  }

  _findCostume (target, name) {
    const costumes = target.getCostumes();
    const index = name === undefined || name === null ? target.currentCostume : costumes.findIndex((c) => c.name === name);
    if (index < 0 || !costumes[index]) {
      throw new LiveError('no-costume', `${target.getName()} has no costume called ${JSON.stringify(name)}. Costumes: ${costumes.map((c) => c.name).join(', ')}`);
    }
    return {index, costume: costumes[index]};
  }

  costume (params) {
    const target = this._target(params);
    const {costume} = this._findCostume(target, params.costume);
    if (!costume.asset || !costume.asset.data) throw new LiveError('no-asset', 'This costume has no image data.');
    const isSvg = costume.dataFormat === 'svg';
    return {
      session: this.session,
      sprite: target.getName(),
      name: costume.name,
      rev: costume.assetId,
      format: costume.dataFormat,
      rotationCenterX: costume.rotationCenterX,
      rotationCenterY: costume.rotationCenterY,
      size: costume.size,
      ...(isSvg ? {svg: new TextDecoder().decode(costume.asset.data)} : {base64: bytesToBase64(costume.asset.data)})
    };
  }

  // ---- Waiting for the human ----

  /**
   * Whether the user has their hands on something an edit would touch.
   * @param {{target: object, tops: Set<string>}} [scope] What the edit touches, if it is only these scripts
   */
  _isBusy (scope) {
    const Blockly = this.getBlockly();
    const workspace = this.getWorkspace();
    if (!Blockly || !workspace) return false;
    // Scripts of another sprite are not on the screen.
    if (scope && scope.target !== this.vm.editingTarget) return false;
    if (workspace.isDragging && workspace.isDragging()) return true;
    const flyout = workspace.getFlyout && workspace.getFlyout();
    if (flyout && flyout.getWorkspace && flyout.getWorkspace().isDragging && flyout.getWorkspace().isDragging()) return true;
    if (!(Blockly.WidgetDiv && Blockly.WidgetDiv.isVisible && Blockly.WidgetDiv.isVisible())) return false;
    // Typing in one script does not get in the way of changing another.
    const field = Blockly.WidgetDiv.owner_;
    const block = field && field.sourceBlock_;
    if (!scope || !block || block.workspace !== workspace || !block.getRootBlock) return true;
    return scope.tops.has(block.getRootBlock().id);
  }

  async _untilIdle (scope) {
    const end = Date.now() + this.busyTimeout;
    for (;;) {
      if (!this._isBusy(scope)) {
        // The workspace reports changes to the VM asynchronously; let those arrive first.
        await wait(20);
        if (!this._isBusy(scope)) return;
      }
      if (Date.now() > end) {
        throw new LiveError('busy', scope ?
          'The user is dragging a block, or typing in a script that this edit changes. Nothing was changed. Do something else first, then send the edit again; do not ask them to stop.' :
          'The user is dragging a block or typing in one right now. Nothing was changed; try again in a moment.');
      }
      await wait(100);
    }
  }

  // ---- Scripts ----

  /**
   * Replace, add and delete scripts of one sprite. All or nothing.
   * @param {object} params
   * @param {string} params.targetId
   * @param {Array} params.ops [{remove: {top, rev}|null, add: {top, blocks, comments}|null}]
   * @param {Array} [params.variables] New variables to create first: [{targetId, id, name, type}]
   * @param {string} [params.label]
   */
  async apply (params) {
    // A new variable changes the palette, so that waits for everything.
    await this._untilIdle(params.variables && params.variables.length ? undefined : {
      target: this._target(params),
      tops: new Set(params.ops.filter((op) => op.remove).map((op) => op.remove.top))
    });
    const target = this._target(params);
    const before = this._serialized(target);
    const ops = params.ops.map((op) => ({
      remove: op.remove ? this._script(target, op.remove.top, before) : null,
      add: op.add || null
    }));

    const conflicts = [];
    params.ops.forEach((op, i) => {
      if (!op.remove) return;
      const current = ops[i].remove;
      if (!current) conflicts.push({script: op.remove.top, reason: 'deleted'});
      else if (scriptRev(current) !== op.remove.rev) conflicts.push({script: op.remove.top, reason: 'edited'});
    });
    if (conflicts.length) {
      throw new LiveError('conflict', 'The user changed this script after you read it, so nothing was applied. Read it again and redo your edit on top of their version.', {conflicts});
    }
    const removed = new Set();
    for (const op of ops) if (op.remove) for (const id of Object.keys(op.remove.blocks)) removed.add(id);
    for (const op of ops) {
      if (!op.add) continue;
      if (!has(op.add.blocks, op.add.top)) throw new LiveError('bad-script', 'script without a top block');
      for (const id of Object.keys(op.add.blocks)) {
        if (has(before.blocks, id) && !removed.has(id)) throw new LiveError('bad-script', `block id ${id} is already in use`);
      }
    }

    const typing = this._typingComment();
    if (typing && ops.some((op) => op.remove && has(op.remove.comments, typing))) this._refuseTyping();
    const variables = this._commit(target, ops, params.variables);
    const after = this._serialized(target);
    const entry = {
      id: this.nextEntry++,
      kind: 'scripts',
      label: params.label || `Edited ${target.getName()}`,
      targetId: target.id,
      variables,
      ops: ops.map((op) => ({
        before: op.remove,
        after: op.add ? {top: op.add.top, rev: scriptRev(this._script(target, op.add.top, after))} : null
      }))
    };
    this._pushJournal(entry);
    return {
      session: this.session,
      edit: entry.id,
      running: this._running(),
      scripts: entry.ops.map((op) => op.after)
    };
  }

  /** Put these scripts in place, or throw and leave everything as it was. Returns the variables it created. */
  _commit (target, ops, newVariables = []) {
    this._checkDrawable(target, ops);
    const variables = newVariables.map((v) => this._createVariable(v)).filter(Boolean);
    const problem = this._patch(target, ops);
    if (problem) {
      // Never leave the user with blocks they cannot see.
      this._patch(target, ops.map((op) => ({
        remove: op.add ? this._script(target, op.add.top, this._serialized(target)) : null,
        add: op.remove
      })), false);
      this._removeUnusedVariables(variables);
      this._reloadWorkspace();
      throw new LiveError('not-drawable', `The editor could not draw these blocks, so the edit was taken back: ${problem.message || problem}`);
    }
    return variables;
  }

  /**
   * Build the new scripts in a workspace nobody sees. The editor throws at a block that does not
   * fit where it is, and then leaves it half drawn and every script after it out of the workspace.
   */
  _checkDrawable (target, ops) {
    const Blockly = this.getBlockly();
    if (!Blockly || !Blockly.Workspace) return;
    for (const op of ops) {
      if (!op.add) continue;
      const blocks = Object.create(target.blocks, {_blocks: {value: this.sb3.deserializeBlocks(clone(op.add.blocks))}});
      const workspace = new Blockly.Workspace();
      const newBlock = workspace.newBlock;
      workspace.newBlock = function (...args) {
        const block = newBlock.apply(this, args);
        // Custom blocks draw their arguments as they are built.
        block.initSvg = block.render = () => {};
        return block;
      };
      // Only a workspace on the screen has a palette to add the "return" block to.
      workspace.enableProcedureReturns = () => {};
      // Its own way to do this also closes the menu or text box the user has open.
      workspace.clear = function () {
        while (this.topBlocks_.length) this.topBlocks_[0].dispose();
        this.variableMap_.clear();
      };
      Blockly.Events.disable();
      try {
        Blockly.Xml.domToBlock(this._scriptDom(blocks, op.add.top, {}), workspace);
      } catch (error) {
        // scratch-blocks throws plain strings.
        throw new LiveError('not-drawable', `The editor cannot show these blocks, so nothing was applied: ${error.message || error}`);
      } finally {
        workspace.dispose();
        Blockly.Events.enable();
      }
    }
  }

  _scriptDom (blocks, top, comments) {
    const xml = blocks.blockToXML(top, comments);
    return this.getBlockly().Xml.textToDom(`<xml xmlns="http://www.w3.org/1999/xhtml">${xml}</xml>`).firstElementChild;
  }

  /**
   * Swap scripts in the VM and in the visible workspace.
   * @returns {Error|null} Why the workspace could not be redrawn, if it could not.
   */
  _patch (target, ops, draw = true) {
    const {blocks} = target;
    const oldOrder = Object.keys(blocks._blocks);
    for (const op of ops) {
      const position = op.remove ? blocks._scripts.indexOf(op.remove.top) : -1;
      const firstKey = op.remove ? oldOrder.indexOf(op.remove.top) : -1;
      if (op.remove) {
        blocks.deleteBlock(op.remove.top);
        for (const id of Object.keys(op.remove.comments)) delete target.comments[id];
      }
      if (!op.add) continue;
      const added = this.sb3.deserializeBlocks(clone(op.add.blocks));
      this._fillSlots(target, added);
      for (const id of Object.keys(added)) blocks.createBlock(added[id]);
      for (const id of Object.keys(op.add.comments || {})) {
        const c = op.add.comments[id];
        target.createComment(id, c.blockId, c.text, c.x, c.y, c.width, c.height, c.minimized);
      }
      if (position !== -1) {
        // Scripts start in this order, so an edited script keeps its turn...
        const now = blocks._scripts.indexOf(op.add.top);
        if (now !== -1) {
          blocks._scripts.splice(now, 1);
          blocks._scripts.splice(position, 0, op.add.top);
        }
        // ...also after saving and loading, which goes by the order of the blocks.
        const names = new Set(Object.keys(added));
        const reordered = {};
        const rank = (id) => (names.has(id) ? firstKey : oldOrder.indexOf(id));
        const ids = Object.keys(blocks._blocks);
        ids.map((id, i) => [id, rank(id), i])
          .sort((a, b) => ((a[1] === -1 ? Infinity : a[1]) - (b[1] === -1 ? Infinity : b[1]) || a[2] - b[2]))
          .forEach(([id]) => { reordered[id] = blocks._blocks[id]; });
        blocks._blocks = reordered;
      }
    }
    blocks.resetCache();
    const problem = draw && this.vm.editingTarget === target ? this._patchWorkspace(target, ops) : null;
    this.vm.runtime.emitProjectChanged();
    return problem;
  }

  /** Redraw only the scripts that changed. The user's undo history, scroll and selection stay. */
  _patchWorkspace (target, ops) {
    const Blockly = this.getBlockly();
    const workspace = this.getWorkspace();
    if (!Blockly || !workspace) return null;
    const selected = Blockly.selected && Blockly.selected.workspace === workspace ? Blockly.selected.id : null;
    Blockly.Events.disable();
    try {
      for (const op of ops) {
        if (op.remove) {
          const old = workspace.getBlockById(op.remove.top);
          if (old) old.dispose(false, false);
        }
        if (op.add) {
          const dom = this._scriptDom(target.blocks, op.add.top, target.comments);
          const block = Blockly.Xml.domToBlock(dom, workspace);
          const x = Number(dom.getAttribute('x')) || 0;
          block.moveBy(workspace.RTL ? workspace.getWidth() - x : x, Number(dom.getAttribute('y')) || 0);
          this._placeComments(target, block);
        }
      }
      if (selected && !Blockly.selected) {
        const block = workspace.getBlockById(selected);
        if (block && block.select) block.select();
      }
    } catch (error) {
      console.error('AgentWarp: could not redraw the edited scripts', error);
      return error;
    } finally {
      Blockly.Events.enable();
    }
    // The toolbox lists the sprite's custom blocks; nothing else in it depends on scripts.
    const defines = (script) => !!script && Object.values(script.blocks).some((b) => b.opcode === 'procedures_definition');
    if (ops.some((op) => defines(op.remove) || defines(op.add))) this._refreshToolbox();
    return null;
  }

  /** Draw every script again. A load that failed half way leaves these switched off. */
  _reloadWorkspace () {
    const workspace = this.getWorkspace();
    if (workspace) {
      workspace.setResizesEnabled(true);
      workspace.setToolboxRefreshEnabled(true);
    }
    this.vm.emitWorkspaceUpdate();
  }

  _refreshToolbox () {
    const workspace = this.getWorkspace();
    if (workspace && workspace.refreshToolboxSelection_) workspace.refreshToolboxSelection_();
  }

  // ---- Variables ----

  _createVariable ({targetId, id, name, type}) {
    if (!ALLOWED_VARIABLE_TYPES.includes(type)) throw new LiveError('bad-variable', `unknown variable type ${type}`);
    const target = this._target({targetId});
    if (Object.values(target.variables).some((v) => v.name === name && v.type === type)) return null;
    target.createVariable(id, name, type, false);
    const workspace = this.getWorkspace();
    const Blockly = this.getBlockly();
    if (Blockly && workspace && (target.isStage || this.vm.editingTarget === target)) {
      Blockly.Events.disable();
      try {
        workspace.createVariable(name, type, id, !target.isStage, false);
      } finally {
        Blockly.Events.enable();
      }
      this._refreshToolbox();
    }
    return {targetId: target.id, id, name, type};
  }

  async createVariable (params) {
    await this._untilIdle();
    const target = params.global ? this._originals().find((t) => t.isStage) : this._target(params);
    const type = params.list ? 'list' : '';
    if (!params.name || typeof params.name !== 'string') throw new LiveError('bad-variable', 'A variable needs a name.');
    const visible = target.isStage ? this._originals() : [target, this._originals().find((t) => t.isStage)];
    if (visible.some((t) => Object.values(t.variables).some((v) => v.name === params.name && v.type === type))) {
      throw new LiveError('exists', `${params.list ? 'A list' : 'A variable'} called ${JSON.stringify(params.name)} already exists.`);
    }
    const variable = this._createVariable({targetId: target.id, id: params.id, name: params.name, type});
    this.vm.runtime.emitProjectChanged();
    const entry = {id: this.nextEntry++, kind: 'variable', label: `Created ${params.name}`, targetId: target.id, variables: [variable], ops: []};
    this._pushJournal(entry);
    return {session: this.session, edit: entry.id, scope: target.isStage ? 'global' : target.getName()};
  }

  /** Take back variables the agent created, unless something uses them now. */
  _removeUnusedVariables (variables) {
    for (const {targetId, id, type} of variables) {
      const target = this.vm.runtime.getTargetById(targetId);
      if (!target || !target.variables[id]) continue;
      const used = this._originals().some((t) => Object.values(t.blocks._blocks).some((b) => Object.values(b.fields || {}).some((f) => f.id === id)));
      const {value} = target.variables[id];
      const touched = type === 'list' ? value.length > 0 : (type === '' && value !== 0);
      if (used || touched) continue;
      target.deleteVariable(id);
      const workspace = this.getWorkspace();
      const Blockly = this.getBlockly();
      if (Blockly && workspace && workspace.getVariableById && workspace.getVariableById(id)) {
        Blockly.Events.disable();
        try {
          workspace.getVariableMap().deleteVariable(workspace.getVariableById(id));
        } finally {
          Blockly.Events.enable();
        }
        this._refreshToolbox();
      }
    }
  }

  // ---- Costumes ----

  _makeAsset (svg) {
    const {storage} = this.vm.runtime;
    return this._keep(storage.createAsset(storage.AssetType.ImageVector, storage.DataFormat.SVG, new TextEncoder().encode(svg), null, true));
  }

  /** Creating an asset does not store it, and what the VM cannot find in storage it shows as a "?". */
  _keep (asset) {
    this.vm.runtime.storage.builtinHelper._store(asset.assetType, asset.dataFormat, asset.data, asset.assetId);
    return asset;
  }

  /** Give a costume this SVG. A new skin id makes an open paint editor load it too. */
  _setSvg (target, costume, svg, center) {
    const {renderer} = this.vm.runtime;
    if (renderer) {
      const old = costume.skinId;
      costume.skinId = renderer.createSVGSkin(svg, center);
      costume.size = renderer.getSkinSize(costume.skinId);
      // The renderer only works out the middle of the image. Asked for a center of ours, it would say that too, and
      // the project would be saved, and tested, with another center than the one on the screen.
      if (!center) {
        const middle = renderer.getSkinRotationCenter(costume.skinId);
        center = [middle[0], middle[1]];
      }
      for (const c of target.sprite.clones) c.updateAllDrawableProperties();
      if (typeof old === 'number') renderer.destroySkin(old);
    }
    if (center) [costume.rotationCenterX, costume.rotationCenterY] = center;
    delete costume.broken;
    costume.dataFormat = 'svg';
    costume.bitmapResolution = 1;
    costume.asset = this._makeAsset(svg);
    costume.assetId = costume.asset.assetId;
    costume.md5 = `${costume.assetId}.svg`;
  }

  _costumesChanged () {
    this.vm.emitTargetsUpdate();
    this.vm.runtime.emitProjectChanged();
  }

  _checkSvg (svg) {
    const problem = svgProblem(svg);
    if (problem) throw new LiveError('bad-svg', `This SVG cannot be used as a costume: ${problem}.`);
    if (typeof DOMParser === 'undefined') return;
    const error = new DOMParser().parseFromString(svg, 'image/svg+xml').querySelector('parsererror');
    if (error) throw new LiveError('bad-svg', `This SVG does not parse: ${error.textContent.slice(0, 300)}`);
  }

  async writeCostume (params) {
    this._checkSvg(params.svg);
    await this._untilIdle();
    const target = this._target(params);
    const center = typeof params.centerX === 'number' && typeof params.centerY === 'number' ? [params.centerX, params.centerY] : undefined;
    const existing = target.getCostumes().find((c) => c.name === params.costume);
    let entry;
    if (existing) {
      if (existing.assetId !== params.rev) {
        throw new LiveError('conflict', params.rev ?
          'The user changed this costume after you read it, so nothing was applied. Read it again and redo your edit on top of their version.' :
          'This costume already exists. Read it first and pass its rev to replace it, or choose another name.');
      }
      if (existing.dataFormat !== 'svg') throw new LiveError('bitmap', 'This costume is a bitmap. Add a new costume instead of replacing it with an SVG.');
      const before = {
        svg: new TextDecoder().decode(existing.asset.data),
        center: [existing.rotationCenterX, existing.rotationCenterY]
      };
      this._setSvg(target, existing, params.svg, center || before.center);
      entry = {kind: 'costume', label: `Edited costume ${existing.name}`, before};
      entry.costume = existing;
    } else {
      if (params.rev) throw new LiveError('conflict', 'The user renamed or deleted this costume after you read it, so nothing was applied.');
      const costume = {name: params.costume || 'costume'};
      this._setSvg(target, costume, params.svg, center);
      if (costume.rotationCenterX === undefined) costume.rotationCenterX = costume.rotationCenterY = 0;
      // Added at the end without switching to it: the stage keeps showing what it shows.
      target.addCostume(costume);
      entry = {kind: 'costume', label: `Added costume ${costume.name}`, before: null, costume};
    }
    Object.assign(entry, {id: this.nextEntry++, targetId: target.id, afterRev: entry.costume.assetId, variables: [], ops: []});
    this._costumesChanged();
    this._pushJournal(entry);
    return {session: this.session, edit: entry.id, costume: entry.costume.name, rev: entry.afterRev};
  }

  /** Store a file, so that the VM finds it by its hash. */
  _storeAsset (kind, format, base64) {
    const {storage} = this.vm.runtime;
    const bytes = base64ToBytes(base64);
    return this._keep(storage.createAsset(storage.AssetType[kind], format, bytes, null, true));
  }

  /** A PNG or JPEG as an unloaded costume, shown at its own size (half, if it is larger than the stage). */
  async _bitmapCostume (name, format, base64) {
    let image;
    try {
      image = await createImageBitmap(new Blob([base64ToBytes(base64)]));
    } catch (e) {
      throw new LiveError('bad-image', 'This image could not be read.');
    }
    const {width, height} = image;
    image.close();
    const {stageWidth = 480, stageHeight = 360} = this.vm.runtime;
    const asset = this._storeAsset('ImageBitmap', format, base64);
    const bitmapResolution = width > stageWidth || height > stageHeight ? 2 : 1;
    return {
      name, asset, assetId: asset.assetId, dataFormat: format, md5: `${asset.assetId}.${format}`,
      bitmapResolution, rotationCenterX: width / 2, rotationCenterY: height / 2
    };
  }

  _journalAsset (entry) {
    Object.assign(entry, {id: this.nextEntry++, variables: [], ops: []});
    this._costumesChanged();
    return this._pushJournal(entry);
  }

  async addBitmap (params) {
    await this._untilIdle();
    const target = this._target(params);
    if (target.getCostumes().some((c) => c.name === params.costume)) {
      throw new LiveError('exists', `${target.getName()} already has a costume called ${JSON.stringify(params.costume)}. Images can only be added, under a new name.`);
    }
    const costume = await this._bitmapCostume(params.costume, params.format, params.base64);
    const {currentCostume} = target;
    await this.vm.addCostume(costume.md5, costume, target.id);
    // The VM switches to a new costume; the stage should keep showing what it shows.
    target.setCostume(currentCostume);
    const edit = this._journalAsset({kind: 'costume', label: `Added costume ${costume.name}`, before: null, costume, targetId: target.id, afterRev: costume.assetId});
    return {session: this.session, edit, costume: costume.name, rev: costume.assetId, shownAs: costume.size && costume.size.map((n) => n / costume.bitmapResolution)};
  }

  async _checkSound (base64) {
    const {audioEngine} = this.vm.runtime;
    if (!audioEngine) return;
    // The VM would quietly put a default sound in place of one that does not decode.
    try {
      await audioEngine.audioContext.decodeAudioData(base64ToBytes(base64).buffer);
    } catch (e) {
      throw new LiveError('bad-sound', 'This sound file could not be decoded. Use a WAV or MP3 file.');
    }
  }

  async createSprite (params) {
    const name = params.name;
    if (!name || typeof name !== 'string') throw new LiveError('bad-sprite', 'A sprite needs a name.');
    let costume;
    if (params.svg !== undefined) {
      const problem = svgProblem(params.svg);
      if (problem) throw new LiveError('bad-svg', `This SVG cannot be used as a costume: ${problem}.`);
    }
    await this._untilIdle();
    if (/^(stage|ステージ|_\w+_)$/i.test(name) || this._originals().some((t) => t.getName() === name)) throw new LiveError('exists', `The name ${JSON.stringify(name)} is already in use.`);
    if (params.svg === undefined) {
      costume = await this._bitmapCostume(name, params.format, params.base64);
    } else {
      const asset = this._makeAsset(params.svg);
      costume = {name, assetId: asset.assetId, dataFormat: 'svg', md5: `${asset.assetId}.svg`, bitmapResolution: 1};
    }
    const {asset: _, md5, ...rest} = costume;
    const editing = this.vm.editingTarget;
    const before = new Set(this.vm.runtime.targets);
    await this.vm.addSprite(JSON.stringify({
      isStage: false, name, variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {},
      currentCostume: 0, costumes: [{...rest, md5ext: md5}], sounds: [], volume: 100, visible: true,
      x: Number(params.x) || 0, y: Number(params.y) || 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around'
    }));
    const target = this.vm.runtime.targets.find((t) => !before.has(t));
    if (target.getCostumes()[0].broken) {
      this.vm.deleteSprite(target.id);
      if (editing) this.vm.setEditingTarget(editing.id);
      throw new LiveError('bad-image', 'This image could not be loaded, so no sprite was added.');
    }
    // The VM opens the new sprite. Bring the user back to the one they were editing.
    if (editing && this.vm.editingTarget !== editing) this.vm.setEditingTarget(editing.id);
    const edit = this._journalAsset({kind: 'sprite', label: `Added sprite ${name}`, targetId: target.id, afterRev: this._spriteRev(target)});
    return {session: this.session, edit, sprite: target.getName()};
  }

  /** Changes when anything in a sprite is made, renamed or edited (not when it moves). */
  _spriteRev (target) {
    return hash(canonical([
      target.getName(), this._serialized(target),
      Object.values(target.variables).map((v) => [v.name, v.type]),
      target.getCostumes().map((c) => [c.name, c.assetId]), target.getSounds().map((s) => [s.name, s.assetId])
    ]));
  }

  // ---- Undo (agent edits only) ----

  async undo (params = {}) {
    await this._untilIdle();
    const entry = params.edit ? this.journal.find((e) => e.id === params.edit) : this.journal[this.journal.length - 1];
    if (!entry) throw new LiveError('nothing-to-undo', 'There is no agent edit to undo.');
    const target = this.vm.runtime.getTargetById(entry.targetId);
    if (!target) throw new LiveError('conflict', 'The sprite this edit was made in is gone.');
    const refuse = () => {
      throw new LiveError('conflict', `"${entry.label}" was changed again after the agent's edit, so undoing it would lose that work. Nothing was changed.`);
    };
    if (entry.kind === 'monitors') {
      await this._undoMonitors(entry, refuse);
    } else if (entry.kind === 'settings') {
      this._undoSettings(entry, target, refuse);
    } else if (entry.kind === 'costume') {
      const index = target.getCostumes().indexOf(entry.costume);
      if (index === -1 || entry.costume.assetId !== entry.afterRev) refuse();
      if (entry.before) {
        this._setSvg(target, entry.costume, entry.before.svg, entry.before.center);
      } else {
        if (target.getCostumes().length < 2) refuse();
        target.deleteCostume(index);
      }
      this._costumesChanged();
    } else if (entry.kind === 'assets') {
      await this._undoAssets(entry, target, refuse);
    } else if (entry.kind === 'sprite') {
      if (this._spriteRev(target) !== entry.afterRev) refuse();
      this.vm.deleteSprite(target.id);
      this.vm.runtime.emitProjectChanged();
    } else {
      const now = this._serialized(target);
      const ops = entry.ops.map((op) => {
        const current = op.after ? this._script(target, op.after.top, now) : null;
        if (op.after && (!current || scriptRev(current) !== op.after.rev)) refuse();
        const back = op.before ? clone(op.before) : null;
        // The user may have moved the script: put the old contents where it is now.
        if (back && current) {
          const [fromX, fromY] = topPosition(back.blocks[back.top]);
          const [x, y] = topPosition(current.blocks[current.top]);
          setTopPosition(back.blocks[back.top], [x, y]);
          for (const comment of Object.values(back.comments)) {
            if (typeof comment.x !== 'number') continue;
            comment.x += x - fromX;
            comment.y += y - fromY;
          }
        }
        return {remove: current, add: back};
      });
      const freed = new Set();
      for (const op of ops) if (op.remove) for (const id of Object.keys(op.remove.blocks)) freed.add(id);
      for (const op of ops) {
        if (op.add && Object.keys(op.add.blocks).some((id) => has(now.blocks, id) && !freed.has(id))) refuse();
      }
      const arranged = this._planArrangeUndo(target, entry, now, refuse);
      if (ops.length && this._patch(target, ops)) this._reloadWorkspace();
      arranged();
      this._removeUnusedVariables(entry.variables);
      this.vm.runtime.emitProjectChanged();
    }
    this._setJournal(this.journal.filter((e) => e !== entry));
    return {session: this.session, undone: entry.label, left: this.journal.length};
  }

  // ---- Running ----

  _paused () {
    return !!(this.pauser && this.pauser.isPaused());
  }

  /** The green flag and the stop button, to tell the user's clicks from the project's own "stop all". */
  _watchButtons () {
    this.onPress = null;
    const {vm} = this;
    this.press = {};
    for (const [method, what] of [['greenFlag', 'clicked the green flag'], ['stopAll', 'clicked stop']]) {
      const original = vm[method].bind(vm);
      this.press[method] = original;
      vm[method] = (...args) => {
        if (this.onPress) this.onPress(what);
        return original(...args);
      };
    }
  }

  control ({action}) {
    if (action === 'start') {
      if (this._paused()) this.pauser.setPaused(false);
      this.press.greenFlag();
    } else if (action === 'stop') {
      this.press.stopAll();
    } else if (action === 'pause' || action === 'resume') {
      if (!this.pauser) throw new LiveError('no-pause', 'Pausing is not available.');
      this.pauser.setPaused(action === 'pause');
    } else {
      throw new LiveError('bad-action', 'action must be "start", "stop", "pause" or "resume"');
    }
    return {session: this.session, action};
  }

  /** The variable or list called "score" or "Sprite1.score", as {target, variable}; null if there is none. */
  _findVariable (name, isList) {
    const targets = this._originals();
    const variable = (target, key) => {
      const found = Object.values(target.variables)
        .filter((v) => v.name === key && v.type !== 'broadcast_msg' && (isList === undefined || (v.type === 'list') === isList));
      return found.find((v) => v.type === '') || found[0];
    };
    const stage = targets.find((t) => t.isStage);
    if (variable(stage, name)) return {target: stage, variable: variable(stage, name)};
    const [target, key] = this._splitName(name);
    if (target && variable(target, key)) return {target, variable: variable(target, key)};
    const local = targets.filter((t) => variable(t, name));
    if (local.length === 1) return {target: local[0], variable: variable(local[0], name)};
    if (local.length) {
      throw new LiveError('no-value', `Several sprites have a variable called ${JSON.stringify(name)}. Say which: ${local.map((t) => `${t.getName()}.${name}`).join(', ')}`);
    }
    return null;
  }

  /** "Sprite1.x" as [target, "x"]. Names can contain dots themselves, so the sprites decide where it splits. */
  _splitName (name) {
    for (const target of this._originals()) {
      const prefix = `${target.isStage ? 'Stage' : target.getName()}.`;
      if (name.startsWith(prefix)) return [target, name.slice(prefix.length)];
    }
    return [null, name];
  }

  /** A getter for something with a value: "score", "Sprite1.score", "Sprite1.x", "timer", "clones". */
  _lookup (name) {
    if (name === 'timer') return () => this._timer();
    if (name === 'clones') return () => this.vm.runtime._cloneCounter;
    const [target, key] = this._splitName(String(name));
    const isValue = target && has(SPRITE_VALUES, key);
    const found = this._findVariable(String(name));
    if (found) {
      return () => {
        const value = valueOf(found.variable);
        return Array.isArray(value) ? value.slice(0, 100) : value;
      };
    }
    if (isValue) return () => SPRITE_VALUES[key](target);
    throw new LiveError('no-value', `Nothing is called ${JSON.stringify(name)}. Use a variable or list name, "Sprite.variable", "Sprite.x" (${Object.keys(SPRITE_VALUES).join(', ')}), "timer" or "clones".`);
  }

  /** What the project is doing right now, beyond its code: values, input, questions and errors. */
  inspect ({names} = {}) {
    const {vm} = this;
    const {runtime} = vm;
    const values = {};
    if (names) {
      for (const name of names) values[name] = this._lookup(name)();
    } else {
      for (const target of this._originals()) {
        for (const v of Object.values(target.variables)) {
          if (v.type === 'broadcast_msg') continue;
          const name = target.isStage ? v.name : `${target.getName()}.${v.name}`;
          const value = valueOf(v);
          values[name] = Array.isArray(value) ? {length: value.length, first: value.slice(0, 10)} : value;
        }
      }
    }
    return {
      session: this.session,
      running: this._running(),
      paused: this._paused(),
      timer: this._timer(),
      clones: runtime._cloneCounter,
      question: this.question,
      mouse: {x: runtime.ioDevices.mouse.getScratchX(), y: runtime.ioDevices.mouse.getScratchY(), down: runtime.ioDevices.mouse.getIsDown()},
      keysDown: [...runtime.ioDevices.keyboard._keysPressed],
      values,
      problems: [...this.problems]
    };
  }

  _postMouse (x, y, isDown) {
    const {runtime, renderer} = this.vm;
    const width = runtime.stageWidth || 480;
    const height = runtime.stageHeight || 360;
    if (![x, y].every((n) => Number.isFinite(n)) || Math.abs(x) > width / 2 || Math.abs(y) > height / 2) {
      throw new LiveError('bad-step', `The mouse can only go from (${-width / 2}, ${-height / 2}) to (${width / 2}, ${height / 2}).`);
    }
    // The same data as a real mouse event over the stage, whatever size it is shown in.
    const canvas = renderer && renderer.canvas;
    const canvasWidth = (canvas && canvas.clientWidth) || width;
    const canvasHeight = (canvas && canvas.clientHeight) || height;
    const inside = (value, max) => Math.max(0.01, Math.min(value, max - 0.01));
    this.vm.postIOData('mouse', {
      x: inside(((x / width) + 0.5) * canvasWidth, canvasWidth),
      y: inside((0.5 - (y / height)) * canvasHeight, canvasHeight),
      canvasWidth,
      canvasHeight,
      ...(isDown === undefined ? {} : {isDown})
    });
  }

  /** Where a step points: {x, y}, or {sprite} for the middle of a sprite. */
  _point (value) {
    if (value && value.sprite) {
      const target = this._target({sprite: value.sprite});
      return [target.x, target.y];
    }
    if (!value || typeof value !== 'object') throw new LiveError('bad-step', 'Give a place on the stage: {"x": 0, "y": 0} or {"sprite": "Name"}.');
    return [Number(value.x), Number(value.y)];
  }

  /**
   * Use the project like a person: a list of key presses, clicks and waits, with values recorded on the way.
   * Everything pressed is released at the end, also when a step fails.
   */
  /** Give variables and lists a value before a test. {"31": 0.7} changes single items of a list. */
  _setValues (values) {
    const plan = Object.entries(values).map(([name, value]) => {
      const isList = Array.isArray(value) || (!!value && typeof value === 'object');
      const found = this._findVariable(name, isList);
      if (!found) throw new LiveError('no-value', `There is no ${isList ? 'list' : 'variable'} called ${JSON.stringify(name)}.`);
      return [found.variable, value];
    });
    for (const [variable, value] of plan) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        variable.value = Array.isArray(value) ? [...value] : value;
        continue;
      }
      const items = [...variable.value];
      for (const [index, item] of Object.entries(value)) {
        const i = Number(index);
        if (!Number.isInteger(i) || i < 1 || i > 200000) throw new LiveError('bad-value', `${index} is not the number of a list item.`);
        while (items.length < i) items.push('');
        items[i - 1] = item;
      }
      variable.value = items;
    }
  }

  /**
   * @param {object} params
   * @param {boolean} [params.start] Click the green flag first
   * @param {string} [params.script] Start the script with this first block instead
   * @param {object} [params.set] Values for variables and lists before that
   */
  async play ({start, script, set, steps = [], watch = [], every}) {
    const {vm, session} = this;
    const {runtime} = vm;
    if (!Array.isArray(steps) || steps.length > 100) throw new LiveError('bad-step', 'steps must be a list of at most 100 steps.');
    // Everything is checked before anything is pressed.
    const values = watch.map((name) => [name, this._lookup(name)]);
    const plan = steps.map((step, i) => {
      const kinds = step && typeof step === 'object' ? STEPS.filter((k) => has(step, k)) : [];
      if (kinds.length !== 1) throw new LiveError('bad-step', `Step ${i + 1} needs exactly one of: ${STEPS.join(', ')}`);
      const [kind] = kinds;
      const value = step[kind];
      if (kind === 'key' || kind === 'keyDown' || kind === 'keyUp') return {kind, step, key: browserKey(value)};
      if (kind === 'until') {
        const match = /^\s*(.+?)\s*(>=|<=|!=|=|>|<)=?\s*(.*?)\s*$/.exec(String(value));
        if (!match) throw new LiveError('bad-step', `Step ${i + 1}: write a condition like "score >= 10".`);
        const get = this._lookup(match[1]);
        const expected = match[3].replace(/^"(.*)"$/, '$1');
        return {kind, step, isMet: () => COMPARE[match[2]](get(), expected)};
      }
      if (kind === 'wait' && !(Number(value) >= 0)) throw new LiveError('bad-step', `Step ${i + 1}: wait takes milliseconds.`);
      if (kind === 'pause' && !this.pauser) throw new LiveError('no-pause', 'Pausing is not available.');
      return {kind, step, value};
    });
    if (plan.filter((p) => p.kind === 'screenshot').length > MAX_SCREENSHOTS) throw new LiveError('bad-step', `At most ${MAX_SCREENSHOTS} screenshots at a time.`);
    if (this._paused() && !start) throw new LiveError('paused', 'The project is paused. Resume it first (control).');

    if (set) this._setValues(set);

    let frames = 0;
    const onFrame = () => { frames++; };
    runtime.on('AFTER_EXECUTE', onFrame);
    // On the user's own stage, whatever they press comes first.
    let taken = null;
    this.onPress = (button) => { taken = taken || button; };
    const keysDown = new Set();
    let mouse = null;
    let begin = Date.now();
    const end = begin + this.maxPlay;
    const timeline = [];
    const screenshots = [];
    let stopped = null;
    let lastSample = 0;
    const lastLog = this.nextLog;

    const record = (did) => {
      lastSample = Date.now();
      if (timeline.length >= MAX_SAMPLES) return;
      timeline.push({ms: lastSample - begin, frame: frames, ...(did ? {did} : {}), ...Object.fromEntries(values.map(([name, get]) => [name, get()]))});
    };
    const guard = () => {
      if (this.session !== session) throw new LiveError('project-changed', 'Another project was opened while this was running.');
      if (taken) throw new LiveError('taken', `The user ${taken} meanwhile, so this was ended. These values are not a test result.`);
      if (Date.now() > end) throw new LiveError('too-long', `This took longer than ${this.maxPlay / 1000} seconds. Split it into several calls.`);
    };
    /** Wait until `done`, or `ms` at most, taking samples. */
    const pass = async (ms, done = () => false) => {
      const until = Date.now() + ms;
      for (;;) {
        if (done()) return true;
        const left = until - Date.now();
        if (left <= 0) return false;
        guard();
        await wait(Math.min(left, 8));
        if (every && Date.now() - lastSample >= every) record();
      }
    };
    /** Scripts only see input when a frame runs, so hold it for at least two. */
    const hold = async (ms) => {
      const from = frames;
      await pass(ms);
      await pass(1000, () => frames >= from + 2);
    };
    const post = (key, isDown) => {
      vm.postIOData('keyboard', {key, isDown});
      if (isDown) keysDown.add(key);
      else keysDown.delete(key);
    };
    const point = (place, isDown) => {
      if (place) mouse = {...mouse, at: this._point(place)};
      if (!mouse || !mouse.at) throw new LiveError('bad-step', 'Move the mouse somewhere first.');
      this._postMouse(...mouse.at, isDown);
      if (isDown !== undefined) mouse.down = isDown;
    };

    try {
      if (start || script) {
        if (script) {
          const target = runtime.targets.find((t) => t.isOriginal && t.blocks.getBlock(script));
          if (!target) throw new LiveError('no-script', 'The script to start is not there.');
          runtime.toggleScript(script, {target, stackClick: false});
        } else {
          this.control({action: 'start'});
        }
        await pass(8000, () => this._running());
        begin = Date.now();
        frames = 0;
        record(script ? 'started the script' : 'green flag');
      } else {
        record();
      }
      for (const {kind, step, key, value, isMet} of plan) {
        guard();
        if (kind === 'wait') {
          await pass(Number(value));
        } else if (kind === 'until') {
          if (!await pass(Number(step.timeout) || 5000, isMet)) stopped = `"${step.until}" did not become true in time; the steps after it were not run`;
        } else if (kind === 'key') {
          post(key, true);
          await hold(Number(step.hold) || 50);
          post(key, false);
        } else if (kind === 'keyDown' || kind === 'keyUp') {
          post(key, kind === 'keyDown');
          await hold(0);
        } else if (kind === 'click') {
          point(value);
          await hold(0);
          point(null, true);
          await hold(Number(step.hold) || 50);
          point(null, false);
          await hold(0);
        } else if (kind === 'move') {
          point(value);
          await hold(0);
        } else if (kind === 'mouseDown' || kind === 'mouseUp') {
          point(value === true ? null : value, kind === 'mouseDown');
          await hold(0);
        } else if (kind === 'answer') {
          if (this.question === null) throw new LiveError('no-question', 'The project is not asking anything right now.');
          runtime.emit('ANSWER', String(value));
          await hold(0);
        } else if (kind === 'screenshot') {
          const {image} = await this.stageImage();
          screenshots.push({ms: Date.now() - begin, image});
        } else if (kind === 'pause') {
          this.pauser.setPaused(true);
        }
        record(JSON.stringify(step));
        if (stopped || kind === 'pause') break;
      }
    } catch (error) {
      if (!(error instanceof LiveError)) throw error;
      // What happened until then is worth more than the bare error.
      stopped = error.message;
    } finally {
      runtime.off('AFTER_EXECUTE', onFrame);
      this.onPress = null;
      if (this.session === session) {
        for (const key of [...keysDown]) post(key, false);
        if (mouse && mouse.down) this._postMouse(...mouse.at, false);
      }
    }
    const ms = Date.now() - begin;
    return {
      session: this.session, stopped, ms, frames, fps: ms > 200 ? Math.round(frames / ms * 1000) : null,
      running: this._running(), paused: this._paused(), question: this.question, problems: this.problems,
      logs: this.logs.filter((l) => l.id >= lastLog).slice(-100), timeline, screenshots
    };
  }

  stageImage () {
    const {renderer} = this.vm;
    if (!renderer) throw new LiveError('no-renderer', 'The stage is not available.');
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new LiveError('timeout', 'The stage did not draw a frame in time.')), 5000);
      renderer.requestSnapshot((image) => {
        clearTimeout(timeout);
        resolve({session: this.session, image, timer: this._timer()});
      });
      renderer.dirty = true;
      renderer.draw();
    });
  }
}

Object.assign(LiveEditor.prototype, workspaceMethods, settingsMethods, extensionMethods, debugMethods, assetMethods, slotMethods, copyMethods, identityMethods);
