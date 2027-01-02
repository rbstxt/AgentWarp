// Sound for a project nobody listens to: nothing is decoded or played, but "play sound until done" takes as
// long as the sound does, so that scripts timed by sounds behave as they do in the editor.

/** Whatever is asked of it, it does nothing. For extensions that build their own sounds. */
const nothing = new Proxy(function () {}, {
  get: (_, key) => (key === 'then' ? undefined : key === Symbol.toPrimitive ? () => 0 : nothing),
  set: () => true,
  apply: () => nothing,
  construct: () => nothing
});

class SilentBank {
  constructor () {
    this.players = new Map();
    /** By target and sound: what ends the wait for it. */
    this.playing = new Map();
  }

  addSoundPlayer (player) {
    this.players.set(player.id, player);
  }

  removeSoundPlayer (id) {
    this.players.delete(id);
  }

  getSoundPlayer (id) {
    return this.players.get(id);
  }

  playSound (target, id) {
    this.stop(target, id);
    const {buffer} = this.players.get(id) || {buffer: {length: 0, sampleRate: 1}};
    const state = target.getCustomState && target.getCustomState('Scratch.sound');
    const pitch = (state && state.effects && Number(state.effects.pitch)) || 0;
    const ms = buffer.length / (buffer.sampleRate || 1) * 1000 / 2 ** (pitch / 120);
    return new Promise((resolve) => {
      const end = () => {
        clearTimeout(timer);
        this.playing.delete(key);
        resolve();
      };
      const key = `${target.id} ${id}`;
      const timer = setTimeout(end, ms);
      this.playing.set(key, {target, end});
    });
  }

  stop (target, id) {
    const sound = this.playing.get(`${target.id} ${id}`);
    if (sound) sound.end();
  }

  stopAllSounds (target = '*') {
    for (const sound of [...this.playing.values()]) if (target === '*' || sound.target === target) sound.end();
  }

  setEffects () {}

  dispose () {
    this.stopAllSounds();
    this.players.clear();
  }
}

export class SilentAudio {
  constructor () {
    this.nextPlayer = 1;
    this.audioContext = nothing;
    this.inputNode = nothing;
  }

  createBank () {
    return new SilentBank();
  }

  decodeSoundPlayer ({rate, sampleCount}) {
    return Promise.resolve({id: `silent${this.nextPlayer++}`, buffer: {sampleRate: Number(rate) || 48000, length: Number(sampleCount) || 0}});
  }

  getLoudness () {
    return 0;
  }
}
