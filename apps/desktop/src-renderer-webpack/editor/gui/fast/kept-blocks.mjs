// Scratch throws away all blocks on the screen when another sprite is chosen, and makes those of the other sprite.
// With thousands of blocks that takes seconds. Here they are put aside instead, and come back as they were.
// The sprites that have not been on the screen yet are made while the user does nothing.
//
// What the VM would draw is an XML text. Blocks only come back if that text is exactly the one they stand for.
// Whenever somebody asks for the blocks to be drawn again (addons, the theme, the language), all are made anew.

/** Blocks to keep, over all sprites. 12000 blocks need about 100 MB. */
const MOST_BLOCKS = 40000;

/** Smaller sprites are quick enough to make. */
const FEWEST_BLOCKS = 60;

/** Work ahead only after this long without any input (ms), and for about this long at a time. */
const QUIET = 1200;
const SLICE = 16;

/** What belongs to the blocks, not to the editor around them. */
const STATE = ['topBlocks_', 'topComments_', 'commentDB_', 'blockDB_', 'variableMap_', 'connectionDBList', 'highlightedBlocks_'];

/** Class names of Blockly for the two elements with all blocks and with all comments. Only those on the screen have them. */
const CANVAS = 'blocklyBlockCanvas';
const BUBBLES = 'blocklyBubbleCanvas';

/**
 * Elements for the blocks of one more sprite, next to those on the screen. They never move: taking 70000 elements
 * out of the page and back in needs 100 ms, even if all of them are hidden.
 * @param {object} workspace the workspace
 * @returns {{canvas: SVGElement, bubbles: SVGElement}} empty and without class names
 */
const makeCanvases = (workspace) => {
  const canvas = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  const bubbles = canvas.cloneNode();
  workspace.getCanvas().before(canvas, bubbles);
  return {canvas, bubbles};
};

const hideBlocks = (state) => {
  for (const block of state.topBlocks_) block.setIntersects(false);
};

export class KeptBlocks {
  /**
   * @param {object} options the editor
   * @param {object} options.vm the VM
   * @param {object} options.Blockly ScratchBlocks
   * @param {() => object|null} options.getWorkspace the workspace with the scripts
   */
  constructor ({vm, Blockly, getWorkspace}) {
    this.vm = vm;
    this.Blockly = Blockly;
    this.getWorkspace = getWorkspace;
    this.fewest = FEWEST_BLOCKS;
    /** Target ID to what is put aside, the one used last at the end. */
    this.kept = new Map();
    /** Set while the VM changes to another sprite. */
    this.change = null;
    /** The scripts while another tab is in front of them, and the same while that changes back. */
    this.hidden = null;
    this.returning = null;
    this.work = null;
    this.lastInput = 0;
    /** IDs of targets that could not be prepared. */
    this.failed = new Set();
    this._watch();
  }

  _watch () {
    const {vm, Blockly} = this;
    const keeper = this;
    const {setEditingTarget} = vm;
    vm.setEditingTarget = function (id) {
      const from = vm.editingTarget;
      const to = vm.runtime.getTargetById(id);
      if (!from || !to || from === to) return setEditingTarget.call(vm, id);
      keeper.change = {from, to, leaving: keeper._describeLeaving(from)};
      try {
        return setEditingTarget.call(vm, id);
      } finally {
        keeper.change = null;
        keeper._plan();
      }
    };

    const {textToDom, clearWorkspaceAndLoadFromXml} = Blockly.Xml;
    Blockly.Xml.textToDom = function (text) {
      const {change} = keeper;
      if (change) {
        change.text = text;
        const entry = keeper._find(change.to.id, text);
        if (entry) return {kept: entry};
      } else if (keeper.returning && keeper.returning.text === text) {
        return {same: true};
      }
      return textToDom.call(this, text);
    };
    Blockly.Xml.clearWorkspaceAndLoadFromXml = function (dom, workspace) {
      if (workspace !== keeper.getWorkspace()) return clearWorkspaceAndLoadFromXml.call(this, dom, workspace);
      if (dom.same) return workspace.topBlocks_.map((block) => block.id);
      const {change, hidden} = keeper;
      keeper.hidden = null;
      if (!change) {
        // Something about how blocks look may have changed.
        keeper.clear();
        keeper._plan();
        return clearWorkspaceAndLoadFromXml.call(this, dom, workspace);
      }
      const entry = dom.kept || null;
      if (entry) keeper.kept.delete(entry.id);
      else keeper._drop(change.to.id);
      if (change.leaving !== null && keeper._canLeave(workspace)) keeper._putAside(workspace, change.from.id, change.leaving);
      if (!entry) return clearWorkspaceAndLoadFromXml.call(this, dom, workspace);
      workspace.setResizesEnabled(false);
      workspace.clear();
      keeper._bringBack(workspace, entry);
      workspace.setResizesEnabled(true);
      // Behind another tab. They were made in sight, so they are fine when it comes back.
      if (hidden) keeper.hidden = {text: change.text, workspace};
      return workspace.topBlocks_.map((block) => block.id);
    };

    // The editor draws all blocks twice when it comes back from the costumes or sounds.
    const {setVisible} = Blockly.WorkspaceSvg.prototype;
    Blockly.WorkspaceSvg.prototype.setVisible = function (isVisible) {
      if (this !== keeper.getWorkspace() || !vm.editingTarget) return setVisible.call(this, isVisible);
      const {hidden} = keeper;
      if (!isVisible) {
        const text = keeper._describeLeaving(vm.editingTarget);
        keeper.hidden = text === null ? null : {text, workspace: this};
        return setVisible.call(this, false);
      }
      keeper.hidden = null;
      if (!hidden || hidden.workspace !== this) return setVisible.call(this, true);
      // Until the editor has asked for the blocks, right after this.
      keeper.returning = hidden;
      setTimeout(() => {
        keeper.returning = null;
      });
      this.render = () => {};
      try {
        return setVisible.call(this, true);
      } finally {
        delete this.render;
      }
    };

    const noteInput = () => {
      this.lastInput = performance.now();
    };
    for (const type of ['pointerdown', 'pointermove', 'wheel', 'keydown']) window.addEventListener(type, noteInput, {capture: true, passive: true});
    this._plan();
  }

  /** @returns {object|null} the blocks for this text. If they are only half done, this makes the rest. */
  _find (id, text) {
    const workspace = this.getWorkspace();
    const entry = this.kept.get(id);
    if (!entry || entry.text !== text || entry.workspace !== workspace) return null;
    try {
      if (!entry.done) this._build(workspace, entry, Infinity);
      return entry;
    } catch (error) {
      console.error('AgentWarp: could not prepare blocks', error);
      return null;
    }
  }

  /** Forget everything, because blocks may look different from now on. */
  clear () {
    this.hidden = null;
    for (const id of [...this.kept.keys()]) this._drop(id);
  }

  _drop (id) {
    const entry = this.kept.get(id);
    if (!entry) return;
    this.kept.delete(id);
    entry.canvas.remove();
    entry.bubbles.remove();
  }

  /**
   * @param {object} target a sprite
   * @returns {string} the XML text that the VM would draw for it
   */
  _describe (target) {
    const {vm} = this;
    const {editingTarget} = vm;
    const emit = Object.getOwnPropertyDescriptor(vm, 'emit');
    let text = '';
    vm.emit = (name, data) => {
      if (name === 'workspaceUpdate') text = data.xml;
    };
    vm.editingTarget = target;
    // The VM also forgets messages that no block uses yet. Looking must not change the project.
    const stage = vm.runtime.getTargetForStage();
    const {variables} = stage;
    stage.variables = {...variables};
    try {
      // Without what others do around it: nothing is drawn here.
      Object.getPrototypeOf(vm).emitWorkspaceUpdate.call(vm);
    } finally {
      stage.variables = variables;
      vm.editingTarget = editingTarget;
      if (emit) Object.defineProperty(vm, 'emit', emit);
      else delete vm.emit;
    }
    return text;
  }

  _describeLeaving (target) {
    const workspace = this.getWorkspace();
    if (!workspace || Object.keys(workspace.blockDB_).length < this.fewest) return null;
    // The VM has not heard of the last edits yet.
    if (this.Blockly.Events.FIRE_QUEUE_.length !== 0) return null;
    return this._describe(target);
  }

  _canLeave (workspace) {
    return !workspace.currentGesture_ && !workspace.isDragging() && workspace.rendered && !workspace.RTL;
  }

  /** Take what is on the screen off it, without disposing it. */
  _putAside (workspace, id, text) {
    const {Blockly} = this;
    Blockly.hideChaff(true);
    Blockly.DropDownDiv.hideWithoutAnimation();
    Blockly.WidgetDiv.hide(true);
    if (Blockly.selected) Blockly.selected.unselect();
    workspace.highlightBlock(null);
    const blocks = Object.values(workspace.blockDB_);
    // The VM forgets what glows when another sprite is chosen.
    for (const block of blocks) {
      if (block.isGlowingStack_) block.setGlowStack(false);
      if (block.isGlowingBlock_) block.setGlowBlock(false);
    }
    const state = this._takeState(workspace);
    hideBlocks(state);
    const entry = {id, text, workspace, count: blocks.length, canvas: workspace.getCanvas(), bubbles: workspace.getBubbleCanvas(), state, done: true};
    this._show(workspace, makeCanvases(workspace));
    entry.bubbles.style.display = 'none';
    this._freshState(workspace);
    this._keep(entry);
  }

  /** From now on, these elements are the ones of the workspace. */
  _show (workspace, {canvas, bubbles}) {
    const old = workspace.getCanvas();
    const transform = old.getAttribute('transform');
    old.removeAttribute('class');
    workspace.getBubbleCanvas().removeAttribute('class');
    canvas.setAttribute('class', CANVAS);
    bubbles.setAttribute('class', BUBBLES);
    bubbles.style.display = '';
    if (transform) for (const element of [canvas, bubbles]) element.setAttribute('transform', transform);
    workspace.svgBlockCanvas_ = canvas;
    workspace.svgBubbleCanvas_ = bubbles;
  }

  _takeState (workspace) {
    const state = Object.fromEntries(STATE.map((name) => [name, workspace[name]]));
    state.observing = workspace.intersectionObserver ? workspace.intersectionObserver.observing : null;
    return state;
  }

  _setState (workspace, {observing, ...state}) {
    Object.assign(workspace, state);
    if (workspace.intersectionObserver) workspace.intersectionObserver.observing = observing || [];
  }

  _freshState (workspace) {
    const {Blockly} = this;
    this._setState(workspace, {
      topBlocks_: [],
      topComments_: [],
      commentDB_: Object.create(null),
      blockDB_: Object.create(null),
      variableMap_: new Blockly.VariableMap(workspace),
      highlightedBlocks_: [],
      observing: []
    });
    Blockly.ConnectionDB.init(workspace);
  }

  _bringBack (workspace, entry) {
    this._setState(workspace, entry.state);
    const empty = [workspace.getCanvas(), workspace.getBubbleCanvas()];
    this._show(workspace, entry);
    for (const element of empty) element.remove();
    workspace.queueIntersectionCheck();
  }

  _keep (entry) {
    this.kept.delete(entry.id);
    this.kept.set(entry.id, entry);
    let count = 0;
    for (const other of this.kept.values()) count += other.count;
    for (const [id, other] of this.kept) {
      if (count <= MOST_BLOCKS) break;
      count -= other.count;
      this._drop(id);
    }
  }

  // ---- Working ahead ----

  _plan () {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this._ahead(), QUIET);
  }

  _isQuiet () {
    const {vm} = this;
    return performance.now() - this.lastInput > QUIET && vm.runtime.threads.length === 0 && !document.hidden && this.getWorkspace().isVisible();
  }

  _ahead () {
    const workspace = this.getWorkspace();
    if (!workspace || !workspace.rendered || workspace.RTL || !this._isQuiet()) {
      this._plan();
      return;
    }
    for (const entry of this.kept.values()) if (entry.workspace !== workspace) this._drop(entry.id);
    this.work = this.work && this.work.workspace === workspace && this.kept.get(this.work.id) === this.work ? this.work : this._nextWork(workspace);
    if (!this.work) return;
    try {
      this._build(workspace, this.work);
    } catch (error) {
      // It is made when it is needed, as always.
      console.error('AgentWarp: could not prepare blocks', error);
      this._drop(this.work.id);
      this.failed.add(this.work.id);
      this.work = null;
    }
    // requestIdleCallback() is for shorter work, and others are waiting for it after a project has loaded.
    this.timer = setTimeout(() => this._ahead(), 4);
  }

  /** Begin with a sprite that has not been on the screen. */
  _nextWork (workspace) {
    const {vm, kept} = this;
    let count = 0;
    for (const entry of kept.values()) count += entry.count;
    for (const target of vm.runtime.targets) {
      if (!target.isOriginal || target === vm.editingTarget || kept.has(target.id) || this.failed.has(target.id)) continue;
      const size = Object.keys(target.blocks._blocks).length;
      if (size < this.fewest || count + (size * 2) > MOST_BLOCKS) continue;
      const text = this._describe(target);
      const dom = this.Blockly.Xml.textToDom(text);
      const entry = {id: target.id, text, workspace, count: size * 2, parts: [...dom.childNodes].filter((node) => node.nodeType === 1), dom, done: false, state: null};
      Object.assign(entry, makeCanvases(workspace));
      entry.bubbles.style.display = 'none';
      kept.set(target.id, entry);
      return entry;
    }
    return null;
  }

  /** Make some more blocks, in place of the ones on the screen. Those are back before anybody can look. */
  _build (workspace, entry, time = SLICE) {
    const {Blockly} = this;
    const end = performance.now() + time;
    const screen = this._takeState(workspace);
    const {svgBlockCanvas_, svgBubbleCanvas_, resizesEnabled_, toolboxRefreshEnabled_} = workspace;
    const own = ['setResizesEnabled', 'resizeContents', 'refreshToolboxSelection_', 'queueIntersectionCheck'];
    const before = own.map((name) => Object.getOwnPropertyDescriptor(workspace, name));
    if (entry.state) this._setState(workspace, entry.state);
    else this._freshState(workspace);
    Blockly.Events.disable();
    try {
      for (const name of own) workspace[name] = () => {};
      workspace.svgBlockCanvas_ = entry.canvas;
      workspace.svgBubbleCanvas_ = entry.bubbles;
      workspace.toolboxRefreshEnabled_ = false;
      while (entry.parts.length && performance.now() < end) {
        const part = document.createElementNS(entry.dom.namespaceURI, 'xml');
        part.append(entry.parts.shift());
        Blockly.Xml.domToWorkspace(part, workspace);
      }
      entry.state = this._takeState(workspace);
      hideBlocks(entry.state);
    } finally {
      own.forEach((name, index) => {
        if (before[index]) Object.defineProperty(workspace, name, before[index]);
        else delete workspace[name];
      });
      Object.assign(workspace, {svgBlockCanvas_, svgBubbleCanvas_, resizesEnabled_, toolboxRefreshEnabled_});
      this._setState(workspace, screen);
      Blockly.Events.enable();
    }
    if (entry.parts.length) return;
    entry.count = Object.keys(entry.state.blockDB_).length;
    delete entry.dom;
    delete entry.parts;
    entry.done = true;
    this.work = null;
  }
}
