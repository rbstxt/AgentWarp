// AgentWarp live editing: reads and patches the project that is open in the editor, in place.
//
// Nothing here ever calls vm.loadProject(): agent edits replace single scripts, costumes or
// variables, so the running project, its timer, the selected sprite, the scroll position and the
// user's own undo history all stay as they are.
//
// Three rules protect the human's work:
//  - Every script and costume has a revision (a hash of its contents). An edit names the revision
//    the agent read; if the human changed it since, the edit is refused and nothing is touched.
//  - Edits wait while the human is dragging blocks or typing in a field.
//  - Agent edits are kept in a journal of their own. undo() puts back exactly what the agent
//    changed, and only where nobody has edited it since.
//
// This module has no imports, so it runs under plain Node in the tests.

const ALLOWED_VARIABLE_TYPES = ['', 'list', 'broadcast_msg'];
const MAX_JOURNAL = 200;

export class LiveError extends Error {
  constructor (code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const clone = (value) => JSON.parse(JSON.stringify(value));

/** JSON with sorted keys, so that key order does not count as a change. */
const canonical = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
};

/** cyrb53: a fast 53-bit hash. Detects edits; not a security boundary. */
export const hash = (text) => {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return ((4294967296 * (2097151 & b)) + (a >>> 0)).toString(36);
};

/** Ids of the serialized blocks that belong to the script starting at `top`. */
export const reachable = (blocks, top) => {
  const seen = new Set();
  const stack = [top];
  while (stack.length) {
    const id = stack.pop();
    if (typeof id !== 'string' || seen.has(id) || !has(blocks, id)) continue;
    seen.add(id);
    const block = blocks[id];
    if (Array.isArray(block)) continue;
    stack.push(block.next);
    for (const input of Object.values(block.inputs || {})) stack.push(input[1], input[2]);
  }
  return seen;
};

const isTop = (block) => Array.isArray(block) || block.topLevel === true;

/** One script of serialized blocks, with the comments attached to it. */
const cutScript = (blocks, comments, top) => {
  const script = {top, blocks: {}, comments: {}};
  for (const id of reachable(blocks, top)) script.blocks[id] = clone(blocks[id]);
  for (const id of Object.keys(comments)) {
    if (comments[id].blockId && has(script.blocks, comments[id].blockId)) script.comments[id] = clone(comments[id]);
  }
  return script;
};

/** Revision of a script. Where it sits on the workspace is not part of it. */
export const scriptRev = (script) => {
  const blocks = {};
  for (const id of Object.keys(script.blocks)) {
    const block = script.blocks[id];
    if (id !== script.top) {
      blocks[id] = block;
    } else if (Array.isArray(block)) {
      blocks[id] = block.slice(0, 3);
    } else {
      blocks[id] = {...block, x: 0, y: 0};
    }
  }
  const comments = Object.keys(script.comments).sort()
    .map((id) => [script.comments[id].blockId, script.comments[id].text, !!script.comments[id].minimized]);
  return hash(canonical([script.top, blocks, comments]));
};

const topPosition = (block) => (Array.isArray(block) ? [block[3], block[4]] : [block.x, block.y]);
const setTopPosition = (block, [x, y]) => {
  if (Array.isArray(block)) {
    block[3] = x;
    block[4] = y;
  } else {
    block.x = x;
    block.y = y;
  }
};

/** Why this text is not acceptable as a costume, or null. */
export const svgProblem = (svg) => {
  if (typeof svg !== 'string' || !/<svg[\s>]/i.test(svg)) return 'not an SVG document';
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

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class LiveEditor {
  /**
   * @param {object} options
   * @param {VM} options.vm scratch-vm (with ttw attached as vm.ttw, if used)
   * @param {object} options.sb3 scratch-vm/src/serialization/sb3
   * @param {() => object|null} [options.getBlockly] ScratchBlocks, or null while there is none
   * @param {() => object|null} [options.getWorkspace] The main workspace, or null
   * @param {() => string} [options.getTitle] Project title
   * @param {(count: number) => void} [options.onJournal] Called when the number of undoable edits changes
   * @param {number} [options.busyTimeout] How long to wait for the human to finish a drag, in ms
   */
  constructor (options) {
    this.vm = options.vm;
    this.sb3 = options.sb3;
    this.getBlockly = options.getBlockly || (() => null);
    this.getWorkspace = options.getWorkspace || (() => null);
    this.getTitle = options.getTitle || (() => '');
    this.onJournal = options.onJournal || (() => {});
    this.busyTimeout = options.busyTimeout === undefined ? 8000 : options.busyTimeout;
    this.journal = [];
    this.nextEntry = 1;
    this.newSession();
    this.queue = Promise.resolve();
    this.vm.runtime.on('PROJECT_LOADED', () => {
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

  /** Entry point: one method call from an agent. Calls run one at a time. */
  call (method, params = {}) {
    const METHODS = {
      state: () => this.state(),
      snapshot: () => this.snapshot(params),
      costume: () => this.costume(params),
      apply: () => this.apply(params),
      writeCostume: () => this.writeCostume(params),
      createVariable: () => this.createVariable(params),
      undo: () => this.undo(params),
      control: () => this.control(params),
      stageImage: () => this.stageImage()
    };
    const run = async () => {
      if (!has(METHODS, method)) throw new LiveError('unknown-method', `unknown method ${method}`);
      if (params.session && params.session !== this.session) {
        throw new LiveError('project-changed', 'Another project was opened in the editor since you last looked. Read the state again before editing.');
      }
      return METHODS[method]();
    };
    const result = this.queue.then(run);
    this.queue = result.catch(() => {});
    return result;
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
    const {vm} = this;
    const session = vm.ttw && vm.ttw.session;
    try {
      // ttw keeps its own timer while it runs the project (8: "timer" in its attribute table).
      if (session) return Number(session.core.text(session.rt.attr_text(0, 8)));
    } catch (e) {
      // fall through to the VM's clock
    }
    return vm.runtime.ioDevices.clock.projectTimer();
  }

  _running () {
    const session = this.vm.ttw && this.vm.ttw.session;
    if (session) return session.rt.thread_count() > 0;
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
      running: this._running(),
      engine: vm.ttw && vm.ttw.session ? 'ttw' : 'scratch-vm',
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
      agentRevs: this._agentRevs(target.id)
    };
  }

  /** Scripts whose current contents were written by the agent. */
  _agentRevs (targetId) {
    const result = {};
    for (const entry of this.journal) {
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

  _isBusy () {
    const Blockly = this.getBlockly();
    const workspace = this.getWorkspace();
    if (!Blockly || !workspace) return false;
    if (workspace.isDragging && workspace.isDragging()) return true;
    const flyout = workspace.getFlyout && workspace.getFlyout();
    if (flyout && flyout.getWorkspace && flyout.getWorkspace().isDragging && flyout.getWorkspace().isDragging()) return true;
    return !!(Blockly.WidgetDiv && Blockly.WidgetDiv.isVisible && Blockly.WidgetDiv.isVisible());
  }

  async _untilIdle () {
    const end = Date.now() + this.busyTimeout;
    for (;;) {
      if (!this._isBusy()) {
        // The workspace reports changes to the VM asynchronously; let those arrive first.
        await wait(20);
        if (!this._isBusy()) return;
      }
      if (Date.now() > end) throw new LiveError('busy', 'The user is dragging a block or typing in one right now. Nothing was changed; try again in a moment.');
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
    await this._untilIdle();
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

    const variables = (params.variables || []).map((v) => this._createVariable(v)).filter(Boolean);
    this._patch(target, ops);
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
    this._setJournal([...this.journal, entry].slice(-MAX_JOURNAL));
    return {
      session: this.session,
      edit: entry.id,
      running: this._running(),
      scripts: entry.ops.map((op) => op.after)
    };
  }

  /** Swap scripts in the VM and in the visible workspace. */
  _patch (target, ops) {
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
    if (this.vm.editingTarget === target) this._patchWorkspace(target, ops);
    this.vm.runtime.emitProjectChanged();
  }

  /** Redraw only the scripts that changed. The user's undo history, scroll and selection stay. */
  _patchWorkspace (target, ops) {
    const Blockly = this.getBlockly();
    const workspace = this.getWorkspace();
    if (!Blockly || !workspace) return;
    const selected = Blockly.selected && Blockly.selected.workspace === workspace ? Blockly.selected.id : null;
    Blockly.Events.disable();
    try {
      for (const op of ops) {
        if (op.remove) {
          const old = workspace.getBlockById(op.remove.top);
          if (old) old.dispose(false, false);
        }
        if (op.add) {
          const xml = target.blocks.blockToXML(op.add.top, target.comments);
          const dom = Blockly.Xml.textToDom(`<xml xmlns="http://www.w3.org/1999/xhtml">${xml}</xml>`).firstElementChild;
          const block = Blockly.Xml.domToBlock(dom, workspace);
          const x = Number(dom.getAttribute('x')) || 0;
          block.moveBy(workspace.RTL ? workspace.getWidth() - x : x, Number(dom.getAttribute('y')) || 0);
          // Moving the script moved its comments along; put them back where they belong.
          for (const child of block.getDescendants(false)) {
            const comment = child.comment && target.comments[child.comment.id];
            if (!comment || !child.comment.moveTo || typeof comment.x !== 'number') continue;
            const left = workspace.RTL ? workspace.getWidth() - comment.x - child.comment.getBubbleSize().width : comment.x;
            child.comment.moveTo(left, comment.y);
          }
        }
      }
      if (selected && !Blockly.selected) {
        const block = workspace.getBlockById(selected);
        if (block && block.select) block.select();
      }
    } catch (error) {
      console.error('AgentWarp: could not redraw the edited scripts, reloading the workspace', error);
      this.vm.emitWorkspaceUpdate();
    } finally {
      Blockly.Events.enable();
    }
    // The toolbox lists the sprite's custom blocks; nothing else in it depends on scripts.
    const defines = (script) => !!script && Object.values(script.blocks).some((b) => b.opcode === 'procedures_definition');
    if (ops.some((op) => defines(op.remove) || defines(op.add))) this._refreshToolbox();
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
    this._setJournal([...this.journal, entry].slice(-MAX_JOURNAL));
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
    return storage.createAsset(storage.AssetType.ImageVector, storage.DataFormat.SVG, new TextEncoder().encode(svg), null, true);
  }

  /** Give a costume this SVG. A new skin id makes an open paint editor load it too. */
  _setSvg (target, costume, svg, center) {
    const {renderer} = this.vm.runtime;
    if (renderer) {
      const old = costume.skinId;
      costume.skinId = renderer.createSVGSkin(svg, center);
      costume.size = renderer.getSkinSize(costume.skinId);
      const actual = renderer.getSkinRotationCenter(costume.skinId);
      center = [actual[0], actual[1]];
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

  async writeCostume (params) {
    const problem = svgProblem(params.svg);
    if (problem) throw new LiveError('bad-svg', `This SVG cannot be used as a costume: ${problem}.`);
    if (typeof DOMParser !== 'undefined') {
      const error = new DOMParser().parseFromString(params.svg, 'image/svg+xml').querySelector('parsererror');
      if (error) throw new LiveError('bad-svg', `This SVG does not parse: ${error.textContent.slice(0, 300)}`);
    }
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
    this._setJournal([...this.journal, entry].slice(-MAX_JOURNAL));
    return {session: this.session, edit: entry.id, costume: entry.costume.name, rev: entry.afterRev};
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
    if (entry.kind === 'costume') {
      const index = target.getCostumes().indexOf(entry.costume);
      if (index === -1 || entry.costume.assetId !== entry.afterRev) refuse();
      if (entry.before) {
        this._setSvg(target, entry.costume, entry.before.svg, entry.before.center);
      } else {
        if (target.getCostumes().length < 2) refuse();
        target.deleteCostume(index);
      }
      this._costumesChanged();
    } else {
      const now = this._serialized(target);
      const ops = entry.ops.map((op) => {
        const current = op.after ? this._script(target, op.after.top, now) : null;
        if (op.after && (!current || scriptRev(current) !== op.after.rev)) refuse();
        const back = op.before ? clone(op.before) : null;
        // The user may have moved the script: put the old contents where it is now.
        if (back && current) setTopPosition(back.blocks[back.top], topPosition(current.blocks[current.top]));
        return {remove: current, add: back};
      });
      const freed = new Set();
      for (const op of ops) if (op.remove) for (const id of Object.keys(op.remove.blocks)) freed.add(id);
      for (const op of ops) {
        if (op.add && Object.keys(op.add.blocks).some((id) => has(now.blocks, id) && !freed.has(id))) refuse();
      }
      if (ops.length) this._patch(target, ops);
      this._removeUnusedVariables(entry.variables);
      this.vm.runtime.emitProjectChanged();
    }
    this._setJournal(this.journal.filter((e) => e !== entry));
    return {session: this.session, undone: entry.label, left: this.journal.length};
  }

  // ---- Running ----

  control ({action}) {
    if (action === 'start') this.vm.greenFlag();
    else if (action === 'stop') this.vm.stopAll();
    else throw new LiveError('bad-action', 'action must be "start" or "stop"');
    return {session: this.session, action};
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
