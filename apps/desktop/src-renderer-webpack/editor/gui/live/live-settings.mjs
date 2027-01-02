// AgentWarp live editing: monitors on the stage, and the settings of the project.
import {LiveError, clone, commentRev, has} from './live-util.mjs';

const BUILT_IN = {
  timer: 'sensing_timer', answer: 'sensing_answer', loudness: 'sensing_loudness', mouseX: 'sensing_mousex', mouseY: 'sensing_mousey', mouseDown: 'sensing_mousedown'
};
const OF_SPRITE = {
  x: ['motion_xposition'], y: ['motion_yposition'], direction: ['motion_direction'], size: ['looks_size'], volume: ['sound_volume'],
  costume: ['looks_costumenumbername', {NUMBER_NAME: 'name'}], costumeNumber: ['looks_costumenumbername', {NUMBER_NAME: 'number'}]
};
const OF_STAGE = {
  volume: ['sound_volume'], backdrop: ['looks_backdropnumbername', {NUMBER_NAME: 'name'}], backdropNumber: ['looks_backdropnumbername', {NUMBER_NAME: 'number'}]
};
const MONITOR_KEYS = ['visible', 'mode', 'x', 'y', 'width', 'height', 'sliderMin', 'sliderMax', 'isDiscrete'];

const isNumber = (min, max) => (value) => typeof value === 'number' && value >= min && value <= max;
const isWhole = (min, max) => (value) => Number.isInteger(value) && value >= min && value <= max;
const isBoolean = (value) => typeof value === 'boolean';

/** Every project setting TurboWarp has: how to read it, how to change it, and what it accepts. */
const SETTINGS = {
  framerate: {
    get: ({runtime}) => runtime.frameLoop.framerate,
    set: ({vm}, value) => vm.setFramerate(value),
    ok: isNumber(0, 250), expects: 'a number from 0 to 250 (30 is normal, 0 follows the screen)'
  },
  turbo: {get: ({runtime}) => !!runtime.turboMode, set: ({vm}, value) => vm.setTurboMode(value), ok: isBoolean},
  interpolation: {get: ({runtime}) => !!runtime.interpolationEnabled, set: ({vm}, value) => vm.setInterpolation(value), ok: isBoolean},
  highQualityPen: {
    get: ({runtime}) => !!(runtime.renderer && runtime.renderer.useHighQualityRender),
    set: ({runtime}, value) => {
      if (!runtime.renderer) throw new LiveError('no-renderer', 'The stage is not available.');
      runtime.renderer.setUseHighQualityRender(value);
    },
    ok: isBoolean
  },
  cloneLimit: {
    get: ({runtime}) => (runtime.runtimeOptions.maxClones === Infinity ? 'infinite' : runtime.runtimeOptions.maxClones),
    set: ({vm}, value) => vm.setRuntimeOptions({maxClones: value === 'infinite' ? Infinity : value}),
    ok: (value) => value === 'infinite' || isWhole(0, 1e6)(value), expects: 'a number (300 is normal) or "infinite"'
  },
  removeFencing: {get: ({runtime}) => !runtime.runtimeOptions.fencing, set: ({vm}, value) => vm.setRuntimeOptions({fencing: !value}), ok: isBoolean},
  removeLimits: {get: ({runtime}) => !runtime.runtimeOptions.miscLimits, set: ({vm}, value) => vm.setRuntimeOptions({miscLimits: !value}), ok: isBoolean},
  warpTimer: {get: ({runtime}) => !!runtime.compilerOptions.warpTimer, set: ({vm}, value) => vm.setCompilerOptions({warpTimer: value}), ok: isBoolean},
  disableCompiler: {get: ({runtime}) => !runtime.compilerOptions.enabled, set: ({vm}, value) => vm.setCompilerOptions({enabled: !value}), ok: isBoolean},
  stageWidth: {get: ({runtime}) => runtime.stageWidth, set: ({vm, runtime}, value) => vm.setStageSize(value, runtime.stageHeight), ok: isWhole(1, 4096), expects: 'a whole number up to 4096 (480 is normal)'},
  stageHeight: {get: ({runtime}) => runtime.stageHeight, set: ({vm, runtime}, value) => vm.setStageSize(runtime.stageWidth, value), ok: isWhole(1, 4096), expects: 'a whole number up to 4096 (360 is normal)'},
  username: {
    get: ({live}) => live.username.get(),
    set: ({live}, value) => live.username.set(value),
    ok: (value) => typeof value === 'string' && /^[\w-]{0,20}$/.test(value), expects: 'up to 20 letters, digits, _ or -'
  }
};

export const settingsMethods = {
  // ---- Monitors ----

  /** What a monitor name stands for: {id, opcode, target, params}. */
  _monitorFor (name, isList) {
    const {runtime} = this.vm;
    const record = runtime._monitorState.get(name);
    if (record) {
      return {id: record.id, opcode: record.opcode, target: record.targetId ? runtime.getTargetById(record.targetId) : null, params: record.params || {}};
    }
    const builtIn = (opcode, target, params = {}) => {
      const fields = Object.fromEntries(Object.entries(params).map(([key, value]) => [key, {name: key, value}]));
      return {id: runtime.monitorBlockInfo[opcode].getId(target ? target.id : null, fields), opcode, target, params};
    };
    const found = this._findVariable(name, isList);
    if (found) {
      const {target, variable} = found;
      const list = variable.type === 'list';
      return {
        id: variable.id, opcode: list ? 'data_listcontents' : 'data_variable', target: target.isStage ? null : target,
        params: {[list ? 'LIST' : 'VARIABLE']: variable.name}
      };
    }
    if (has(BUILT_IN, name)) return builtIn(BUILT_IN[name], null);
    const [target, key] = this._splitName(name);
    if (target && !target.isStage && has(OF_SPRITE, key)) return builtIn(OF_SPRITE[key][0], target, OF_SPRITE[key][1]);
    if (target && target.isStage && has(OF_STAGE, key)) {
      const [opcode, params] = OF_STAGE[key];
      return builtIn(opcode, opcode === 'sound_volume' ? target : null, params);
    }
    throw new LiveError('no-monitor', `There is no monitor for ${JSON.stringify(name)}. Use a variable or list name, "Sprite.variable", ${Object.keys(BUILT_IN).join(', ')}, "Sprite." with ${Object.keys(OF_SPRITE).join(', ')}, or "Stage." with ${Object.keys(OF_STAGE).join(', ')}.`);
  },

  /** The name an agent can use for this monitor; the reverse of _monitorFor. */
  _monitorName ({id, opcode, targetId, params}) {
    const target = targetId ? this.vm.runtime.getTargetById(targetId) : null;
    const prefix = target ? `${target.isStage ? 'Stage' : target.getName()}.` : '';
    if (opcode === 'data_variable' || opcode === 'data_listcontents') return prefix + (params.VARIABLE || params.LIST);
    const simple = Object.keys(BUILT_IN).find((key) => BUILT_IN[key] === opcode);
    if (simple) return simple;
    for (const table of [OF_SPRITE, OF_STAGE]) {
      const key = Object.keys(table).find((k) => table[k][0] === opcode && (!table[k][1] || (params && table[k][1].NUMBER_NAME === params.NUMBER_NAME)));
      if (key) return (prefix || 'Stage.') + key;
    }
    return id;
  },

  _describeMonitor (record) {
    const isList = record.opcode === 'data_listcontents';
    const size = this.monitorView.size(record.id);
    return {
      name: this._monitorName(record),
      ...(isList ? {list: true} : {}),
      visible: record.visible,
      mode: record.mode,
      x: record.x,
      y: record.y,
      ...(record.visible && size ? {width: size[0], height: size[1]} : (isList && record.width ? {width: record.width, height: record.height} : {})),
      ...(record.mode === 'slider' ? {sliderMin: record.sliderMin, sliderMax: record.sliderMax, decimals: !record.isDiscrete} : {})
    };
  },

  monitors () {
    const {runtime} = this.vm;
    return {
      session: this.session,
      stage: {width: runtime.stageWidth || 480, height: runtime.stageHeight || 360},
      monitors: [...runtime._monitorState.valueSeq()].map((record) => this._describeMonitor(record))
    };
  },

  async _applyMonitor ({id, opcode, target, params}, change) {
    const {runtime} = this.vm;
    const state = runtime._monitorState;
    const blocks = runtime.monitorBlocks;
    let set = {...change};
    if (!blocks.getBlock(id)) {
      const fields = Object.fromEntries(Object.entries(params).map(([key, value]) => [key, {name: key, value}]));
      if (fields.VARIABLE) Object.assign(fields.VARIABLE, {id, variableType: ''});
      if (fields.LIST) Object.assign(fields.LIST, {id, variableType: 'list'});
      blocks.createBlock({id, opcode, inputs: {}, fields, topLevel: true, next: null, parent: null, shadow: false, x: 0, y: 0, isMonitored: false, targetId: target ? target.id : null});
    }
    const block = blocks.getBlock(id);
    if (set.visible !== undefined) {
      block.isMonitored = set.visible;
      block.targetId = target ? target.id : null;
      blocks.resetCache();
    }
    const record = state.get(id);
    if (record && !record.visible && set.visible && set.x === undefined && typeof record.x === 'number') {
      // Left alone, the GUI puts it back where it last saw it, which can be an older place.
      set = {...set, x: record.x, y: record.y};
    }
    if (record && record.visible && set.visible !== false && ['width', 'height'].some((key) => set[key] !== undefined && set[key] !== record[key])) {
      // A list only takes its size when it appears.
      runtime.requestUpdateMonitor({id, visible: false});
      await this.monitorView.settle(id, false);
      set = {...set, visible: true};
    }
    if (record) {
      runtime.requestUpdateMonitor({id, ...set});
    } else {
      runtime.requestAddMonitor({
        id, opcode, params, targetId: target ? target.id : null, spriteName: target ? target.getName() : null, value: '',
        mode: opcode === 'data_listcontents' ? 'list' : 'default', ...set
      });
    }
    if (!state.get(id).visible) {
      await this.monitorView.settle(id, false);
      return;
    }
    await this.monitorView.settle(id, true);
    if (typeof set.x === 'number') {
      // A monitor that was on the stage before comes back where it was.
      this.monitorView.move(id, set.x, set.y);
      runtime.requestUpdateMonitor({id, x: set.x, y: set.y});
    }
  },

  async setMonitors ({changes, label}) {
    const {runtime} = this.vm;
    const state = runtime._monitorState;
    const {stageWidth = 480, stageHeight = 360} = runtime;
    // Everything is checked before anything changes.
    const plan = changes.map((change) => {
      const monitor = this._monitorFor(String(change.name), change.list);
      const isList = monitor.opcode === 'data_listcontents';
      const bad = (message) => { throw new LiveError('bad-monitor', `${change.name}: ${message}`); };
      const modes = isList ? ['list'] : ['default', 'large', ...(monitor.opcode === 'data_variable' ? ['slider'] : [])];
      if (change.mode !== undefined && !modes.includes(change.mode)) bad(`mode has to be ${modes.join(' or ')}`);
      const old = state.get(monitor.id);
      const set = {};
      if (change.visible !== undefined) set.visible = change.visible === true;
      else if (!old) set.visible = true;
      if (change.mode !== undefined) set.mode = change.mode;
      if (change.x !== undefined || change.y !== undefined) {
        set.x = change.x === undefined ? old && old.x : change.x;
        set.y = change.y === undefined ? old && old.y : change.y;
        if (!isNumber(0, stageWidth)(set.x) || !isNumber(0, stageHeight)(set.y)) bad(`x goes from 0 (left) to ${stageWidth}, y from 0 (top) to ${stageHeight}`);
      }
      for (const key of ['width', 'height']) {
        if (change[key] === undefined) continue;
        if (!isList) bad('only lists have a width and height');
        if (!isNumber(40, 4096)(change[key])) bad(`${key} has to be 40 or more`);
        set[key] = change[key];
      }
      if (['sliderMin', 'sliderMax', 'decimals'].some((key) => change[key] !== undefined)) {
        if (monitor.opcode !== 'data_variable') bad('only variables have a slider');
        set.sliderMin = change.sliderMin === undefined ? (old ? old.sliderMin : 0) : change.sliderMin;
        set.sliderMax = change.sliderMax === undefined ? (old ? old.sliderMax : 100) : change.sliderMax;
        if (![set.sliderMin, set.sliderMax].every(Number.isFinite) || set.sliderMin >= set.sliderMax) bad('sliderMin has to be less than sliderMax');
        if (change.decimals !== undefined) set.isDiscrete = change.decimals !== true;
      }
      // Just naming one means: show it.
      if (!Object.keys(set).length) set.visible = true;
      const before = old ? Object.fromEntries(MONITOR_KEYS.filter((key) => has(set, key)).map((key) => [key, old[key]])) : {visible: false};
      return {monitor, before, set};
    });
    for (const {monitor, set} of plan) await this._applyMonitor(monitor, set);
    runtime.emitProjectChanged();
    const stage = this._originals().find((t) => t.isStage);
    const edit = this._pushJournal({
      id: this.nextEntry++, kind: 'monitors', label: label || `Changed ${plan.length === 1 ? `the monitor ${changes[0].name}` : `${plan.length} monitors`}`,
      targetId: stage.id, variables: [], ops: [],
      monitors: plan.map(({monitor, before, set}) => ({...monitor, target: undefined, targetId: monitor.target ? monitor.target.id : null, before, after: set}))
    });
    return {session: this.session, edit, monitors: plan.map(({monitor}) => this._describeMonitor(state.get(monitor.id)))};
  },

  async _undoMonitors (entry, refuse) {
    const {runtime} = this.vm;
    const last = new Map(entry.monitors.map((m) => [m.id, m.after]));
    for (const [id, after] of last) {
      const record = runtime._monitorState.get(id);
      if (!record || Object.keys(after).some((key) => record[key] !== after[key])) refuse();
    }
    for (const {id, opcode, targetId, params, before} of [...entry.monitors].reverse()) {
      const target = targetId ? runtime.getTargetById(targetId) : null;
      if (targetId && !target) refuse();
      await this._applyMonitor({id, opcode, target, params}, before);
    }
    runtime.emitProjectChanged();
  },

  // ---- Settings ----

  _readSettings () {
    const context = {live: this, vm: this.vm, runtime: this.vm.runtime};
    return Object.fromEntries(Object.keys(SETTINGS).map((key) => [key, SETTINGS[key].get(context)]));
  },

  _writeSettings (values) {
    const context = {live: this, vm: this.vm, runtime: this.vm.runtime};
    for (const key of Object.keys(values)) SETTINGS[key].set(context, values[key]);
  },

  _settingsComment () {
    const comment = this.vm.runtime.findProjectOptionsComment();
    if (!comment) return null;
    const {id, text, x, y, width, height, minimized} = comment;
    return {id, value: {blockId: null, text, x, y, width, height, minimized}};
  },

  settings () {
    return {session: this.session, settings: this._readSettings(), savedInProject: this._hasStoredSettings()};
  },

  async setSettings ({changes = {}, save, label}) {
    for (const key of Object.keys(changes)) {
      if (!has(SETTINGS, key)) throw new LiveError('bad-setting', `There is no setting called ${key}. Settings: ${Object.keys(SETTINGS).join(', ')}`);
      const {ok, expects} = SETTINGS[key];
      if (!ok(changes[key])) throw new LiveError('bad-setting', `${key} has to be ${expects || 'true or false'}.`);
    }
    if (save) await this._untilIdle();
    const now = this._readSettings();
    const keys = Object.keys(changes).filter((key) => changes[key] !== now[key]);
    const pick = (values) => Object.fromEntries(keys.map((key) => [key, values[key]]));
    const stage = this._originals().find((t) => t.isStage);
    this._writeSettings(pick(changes));
    const comments = [];
    if (save) {
      const before = this._settingsComment();
      if (before && this._typingComment() === before.id) this._refuseTyping();
      this.vm.runtime.storeProjectOptions();
      const after = this._settingsComment();
      this._setFreeComment(stage, after.id, after.value);
      if (!before || before.value.text !== after.value.text) comments.push({id: after.id, before: before && before.value, after: after.value});
    }
    if (!keys.length && !comments.length) return {session: this.session, edit: null, settings: now, savedInProject: this._hasStoredSettings()};
    const edit = this._pushJournal({
      id: this.nextEntry++, kind: 'settings', label: label || `Changed settings: ${[...keys, ...(comments.length ? ['saved in the project'] : [])].join(', ')}`,
      targetId: stage.id, variables: [], ops: [], before: clone(pick(now)), after: clone(pick(changes)), comments
    });
    return {session: this.session, edit, settings: this._readSettings(), savedInProject: this._hasStoredSettings()};
  },

  _undoSettings (entry, stage, refuse) {
    const now = this._readSettings();
    if (Object.keys(entry.after).some((key) => now[key] !== entry.after[key])) refuse();
    for (const {id, after} of entry.comments) {
      const current = stage.comments[id];
      if (!current || commentRev(current) !== commentRev(after)) refuse();
    }
    this._writeSettings(entry.before);
    for (const {id, before} of entry.comments) this._setFreeComment(stage, id, before);
    this.vm.runtime.emitProjectChanged();
  }
};
