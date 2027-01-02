// AgentWarp live editing: a copy of the open project for background tests (see ../../tester).

/** Sounds are not played there. */
const isSound = (name) => /\.(wav|mp3)$/i.test(name);

export const copyMethods = {
  _watchChanges () {
    this.changes = 0;
    this.vm.runtime.on('PROJECT_CHANGED', () => { this.changes++; });
  },

  /**
   * @param {object} known What the other side has: the version it got last, and the names of its files
   * @returns {object} {same: true}, or the project with the files that are new there
   */
  copy ({version, files = []} = {}) {
    const {vm, session} = this;
    const {runtime, renderer} = vm;
    const now = `${session} ${this.changes}`;
    if (now === version) return {session, same: true};
    const has = new Set(files);
    const assets = {};
    const names = [];
    for (const {fileName, fileContent} of vm.serializeAssets()) {
      if (isSound(fileName)) continue;
      names.push(fileName);
      if (!has.has(fileName)) assets[fileName] = fileContent;
    }
    return {
      session,
      version: now,
      // Saved projects get shorter block ids, but a test should name the blocks that are in the editor.
      json: vm.toJSON(undefined, {allowOptimization: false}),
      files: names,
      assets,
      settings: {
        width: runtime.stageWidth || 480,
        height: runtime.stageHeight || 360,
        framerate: runtime.frameLoop && runtime.frameLoop.framerate,
        turbo: !!runtime.turboMode,
        runtimeOptions: {...runtime.runtimeOptions},
        username: String(this.username.get() || ''),
        highQualityPen: !!(renderer && renderer.useHighQualityRender)
      }
    };
  }
};
