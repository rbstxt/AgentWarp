// Time for background tests. It moves one frame of the project at a time, however long the computer takes for
// that frame, and stands still between the calls of an agent. So a picture "after 1330 ms" shows exactly that
// moment, also while images are drawn for the first time, and a test is over sooner than the same thing would
// take to watch.

/** A loop without an end, in a custom block that runs without screen refresh, gets to see that time passes after this. */
const STUCK = 5000;

/**
 * Replace the clock and the timers of a page (or of Node, in the tests). Nothing may keep a reference to the
 * old ones, so this has to run first.
 * @param {typeof globalThis} scope
 */
export const installVirtualTime = (scope) => {
  const real = {
    now: scope.performance.now.bind(scope.performance),
    setTimeout: scope.setTimeout.bind(scope),
    clearTimeout: scope.clearTimeout.bind(scope),
    setInterval: scope.setInterval.bind(scope),
    clearInterval: scope.clearInterval.bind(scope)
  };
  const RealDate = scope.Date;
  const epoch = RealDate.now();
  /** Milliseconds since this was installed. */
  let time = 0;
  /** While a project is loaded, time passes as usual: when that began, on both clocks. */
  let loading = {at: real.now(), time: 0};
  /** The frame that runs right now. */
  let frame = null;
  const timers = new Map();
  let nextTimer = 1;

  const now = () => {
    if (loading) return loading.time + real.now() - loading.at;
    if (!frame) return time;
    // Scripts that loop until the frame is over have to see it pass.
    const spent = real.now() - frame.at;
    return time + (spent < STUCK ? Math.min(spent, frame.length * 0.95) : spent);
  };

  scope.Date = class Date extends RealDate {
    constructor (...args) {
      super(...(args.length ? args : [Math.round(epoch + now())]));
    }

    static now () {
      return Math.round(epoch + now());
    }
  };
  Object.defineProperty(scope.performance, 'now', {value: now, configurable: true, writable: true});

  const add = (run, delay, args, every) => {
    const id = `virtual ${nextTimer++}`;
    const ms = Math.max(0, Number(delay) || 0);
    timers.set(id, {at: now() + ms, run: () => run(...args), every: every ? Math.max(1, ms) : 0});
    return id;
  };
  const remove = (id) => timers.delete(id);
  scope.setTimeout = (run, delay, ...args) => (loading ? real.setTimeout(run, delay, ...args) : add(run, delay, args, false));
  scope.setInterval = (run, delay, ...args) => (loading ? real.setInterval(run, delay, ...args) : add(run, delay, args, true));
  scope.clearTimeout = (id) => (timers.has(id) ? remove(id) : real.clearTimeout(id));
  scope.clearInterval = (id) => (timers.has(id) ? remove(id) : real.clearInterval(id));

  /** Let everything that is ready happen: promises, decoded images, messages of extensions. */
  const settle = () => new Promise((resolve) => {
    const {port1, port2} = new scope.MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });

  return {
    real,
    now,

    /** Run something with the usual time, and without the timers of the project before it. */
    async load (run) {
      timers.clear();
      loading = {at: real.now(), time};
      try {
        return await run();
      } finally {
        time = now();
        loading = null;
      }
    },

    /**
     * Let time pass until `run` is done.
     * @param {() => Promise<T>} run
     * @param {object} options
     * @param {() => number} options.frameLength In ms
     * @param {() => void} options.step Runs one frame of the project
     * @param {() => Promise<void>|null} [options.ready] What to wait for after a frame, if anything
     * @param {number} [options.limit] Give up after this much real time
     * @returns {Promise<{result: T, frames: number[]}>} with what each frame took, in real ms
     * @template T
     */
    async run (run, {frameLength, step, ready = () => null, limit = Infinity}) {
      // Date.now() is in whole milliseconds. From the same start it is rounded the same way every time.
      time = Math.ceil(time);
      const began = real.now();
      const frames = [];
      let outcome = null;
      run().then((result) => { outcome = {result}; }, (error) => { outcome = {error}; });
      let nextFrame = time + frameLength();
      for (;;) {
        await settle();
        if (outcome) break;
        if (real.now() - began > limit) return {late: true, frames};
        let timer = null;
        for (const [id, t] of timers) if (!timer || t.at < timer[1].at) timer = [id, t];
        if (timer && timer[1].at <= nextFrame) {
          time = Math.max(time, timer[1].at);
          if (timer[1].every) timer[1].at = time + timer[1].every;
          else timers.delete(timer[0]);
          timer[1].run();
          continue;
        }
        time = nextFrame;
        frame = {at: real.now(), length: frameLength()};
        try {
          step();
        } finally {
          frames.push(real.now() - frame.at);
          time = Math.max(time, real.now() - frame.at >= STUCK ? now() : time);
          frame = null;
        }
        nextFrame = time + frameLength();
        const waiting = ready();
        if (waiting) await waiting;
      }
      if (outcome.error) throw outcome.error;
      return {result: outcome.result, frames};
    }
  };
};
