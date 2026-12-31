// AgentWarp live editing: TurboWarp's debugger, for agents.
//
// The debugger addon owns the blocks (log, warn, error, breakpoint, start and stop timer), the pause
// button and its window. This only listens to those blocks as well, so the user's debugger window
// shows everything as always.
import {LiveError, wait} from './live-util.mjs';

const MARK = '\u200B\u200B';
const LOGS = {[`${MARK}log${MARK} %s`]: 'log', [`${MARK}warn${MARK} %s`]: 'warn', [`${MARK}error${MARK} %s`]: 'error'};
const BREAKPOINT = `${MARK}breakpoint${MARK}`;
const START_TIMER = `${MARK}start timer${MARK} %s`;
const STOP_TIMER = `${MARK}stop timer${MARK} %s`;
const MAX_LOGS = 1000;
const STATUS = ['running', 'waiting', 'running', 'running', 'done'];

export const debugMethods = {
  _watchDebugger () {
    this.logs = [];
    this.nextLog = 1;
    const timers = new Map();
    const {runtime} = this.vm;
    const watch = (procedureCode) => {
      const block = runtime.addonBlocks[procedureCode];
      const type = LOGS[procedureCode];
      if (!block || (!type && ![BREAKPOINT, START_TIMER, STOP_TIMER].includes(procedureCode))) return;
      const {callback} = block;
      block.callback = (args, util) => {
        try {
          if (type) this._log(type, args.content, util);
          else if (procedureCode === BREAKPOINT) this._log('breakpoint', '', util);
          else if (procedureCode === START_TIMER) timers.set(String(args.label), performance.now());
          else if (timers.has(String(args.label))) {
            this._log('timer', `${args.label}: ${Math.round((performance.now() - timers.get(String(args.label))) * 1000) / 1000} ms`, util);
            timers.delete(String(args.label));
          }
        } catch (error) {
          console.error('AgentWarp: could not record a debugger block', error);
        }
        return callback(args, util);
      };
    };
    for (const procedureCode of Object.keys(runtime.addonBlocks)) watch(procedureCode);
    // Addons can start after this.
    const addAddonBlock = runtime.addAddonBlock.bind(runtime);
    runtime.addAddonBlock = (options) => {
      addAddonBlock(options);
      watch(options.procedureCode);
    };
  },

  _log (type, content, util) {
    const thread = util && util.thread;
    const target = thread && thread.target;
    const text = String(content).slice(0, 2000);
    const sprite = target ? target.getName() : null;
    const blockId = (thread && thread.peekStack()) || null;
    const last = this.logs[this.logs.length - 1];
    if (last && last.type === type && last.text === text && last.sprite === sprite && last.blockId === blockId) {
      last.count++;
      last.id = this.nextLog++;
      return;
    }
    this.logs.push({id: this.nextLog++, type, text, sprite, ...(target && !target.isOriginal ? {clone: true} : {}), blockId, timer: this._timer(), count: 1});
    if (this.logs.length > MAX_LOGS) this.logs.shift();
  },

  /** Blocks of addons, which scripts call like custom blocks without a definition. */
  _addonBlocks () {
    const {addonBlocks} = this.vm.runtime;
    return Object.keys(addonBlocks).map((proccode) => ({proccode, args: addonBlocks[proccode].namesIdsDefaults[0]}));
  },

  _threads () {
    const paused = this._paused();
    return this.vm.runtime.threads.filter((t) => !t.updateMonitor && t.target).map((t) => ({
      sprite: t.target.getName(),
      ...(t.target.isOriginal ? {} : {clone: true}),
      scriptId: t.topBlock,
      blockId: t.peekStack() || null,
      status: paused ? 'paused' : STATUS[t.status],
      compiled: !!t.isCompiled
    }));
  },

  _hasDebugger () {
    return [...Object.keys(LOGS), BREAKPOINT, START_TIMER, STOP_TIMER].every((code) => !!this.vm.runtime.getAddonBlock(code));
  },

  async debug ({action, since = 0, count = 1}) {
    const {runtime} = this.vm;
    if (action === 'on' && !this._hasDebugger()) {
      if (!this.pauser || !this.pauser.enableDebugger) throw new LiveError('no-debugger', 'The debugger addon is not available here.');
      await this._untilIdle();
      this.pauser.enableDebugger();
      const end = Date.now() + 10000;
      while (!this._hasDebugger() && Date.now() < end) await wait(50);
      if (!this._hasDebugger()) throw new LiveError('no-debugger', 'The debugger addon did not start. The user can turn it on under Addons.');
    }
    const ttw = !!(this.vm.ttw && this.vm.ttw.session);
    if (action === 'step') {
      if (!this.pauser || !this.pauser.singleStep) throw new LiveError('no-debugger', 'The debugger is not available here.');
      if (!this._paused()) throw new LiveError('not-paused', 'Pause the project first (control, or a breakpoint block).');
      if (ttw || (runtime.threads.length && runtime.threads.every((t) => t.updateMonitor || t.isCompiled))) {
        throw new LiveError('compiled', 'Compiled scripts cannot be stepped through. Set disableCompiler to true with settings, start the project again, pause it, and step then. Set it back when you are done.');
      }
      const steps = Math.max(1, Math.min(Number(count) || 1, 200));
      for (let i = 0; i < steps; i++) this.pauser.singleStep();
    } else if (action === 'clear') {
      this.logs = [];
    } else if (!['on', 'logs', 'threads'].includes(action)) {
      throw new LiveError('bad-action', 'action must be "on", "logs", "clear", "threads" or "step"');
    }
    const stepping = action === 'step' && this.pauser.getRunningThread && this.pauser.getRunningThread();
    return {
      session: this.session,
      running: this._running(),
      paused: this._paused(),
      available: this._hasDebugger(),
      logs: action === 'threads' ? [] : this.logs.filter((l) => l.id > since),
      next: this.nextLog - 1,
      ...(action === 'threads' || action === 'step' ? {threads: ttw ? [] : this._threads()} : {}),
      ...(ttw && action === 'threads' ? {note: `The fast engine runs ${this.vm.ttw.session.rt.thread_count()} scripts and cannot show them one by one. Set disableCompiler to true with settings and start again to see them.`} : {}),
      ...(stepping ? {at: {sprite: stepping.target.getName(), scriptId: stepping.topBlock, blockId: stepping.peekStack() || null}} : {})
    };
  }
};
