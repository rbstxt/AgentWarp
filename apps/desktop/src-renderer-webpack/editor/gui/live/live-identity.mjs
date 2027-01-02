// AgentWarp live editing: which project this is, also after it was renamed, copied or sent around.
//
// The id is a random word in the comment on the Stage where TurboWarp keeps the settings of the project, as one
// more setting. TurboWarp leaves settings it does not know alone, and shows that comment like any other. The id
// says nothing about the user or the computer.

const MAGIC = ' // _twconfig_';
const KEY = 'agentwarp';
const ID = /^[a-z0-9]{12,40}$/;
const TEXT = 'Configuration for https://turbowarp.org/\nYou can move, resize, and minimize this comment, but don\'t edit it by hand. This comment can be deleted to remove the stored settings.\n';

const configLine = (text) => text.split('\n').find((line) => line.endsWith(MAGIC));

/** The id in the text of a comment, or null. */
export const readId = (text) => {
  const line = typeof text === 'string' && configLine(text);
  const match = line && new RegExp(`[{,]\\s*"${KEY}"\\s*:\\s*"([^"]*)"`).exec(line);
  return match && ID.test(match[1]) ? match[1] : null;
};

/** The same text with this id. The settings stay as they are, letter by letter. */
export const writeId = (text, id) => {
  const line = configLine(text);
  if (!line) return text;
  const old = new RegExp(`("${KEY}"\\s*:\\s*")[^"]*(")`);
  const now = old.test(line) ? line.replace(old, `$1${id}$2`) : line.replace(/^\s*\{\s*(\}?)/, (_, end) => `{"${KEY}":"${id}"${end || ','}`);
  return text.replace(line, () => now);
};

const makeId = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return [...bytes].map((b) => (b % 36).toString(36)).join('');
};

export const identityMethods = {
  _watchIdentity () {
    const {runtime} = this.vm;
    const read = () => {
      const comment = this._configComment();
      this.projectId = comment ? readId(comment.text) : null;
    };
    read();
    runtime.on('PROJECT_LOADED', read);
    // TurboWarp writes that comment anew when the user stores settings.
    if (!runtime.storeProjectOptions) return;
    const store = runtime.storeProjectOptions.bind(runtime);
    runtime.storeProjectOptions = () => {
      store();
      const comment = this._configComment();
      if (comment && this.projectId) comment.text = writeId(comment.text, this.projectId);
    };
  },

  _configComment () {
    const stage = this.vm.runtime.getTargetForStage();
    return stage ? Object.values(stage.comments).find((c) => configLine(c.text)) || null : null;
  },

  /** Whether the comment has more in it than the id. */
  _hasStoredSettings () {
    const comment = this._configComment();
    return !!comment && /"[^"]+"\s*:/.test(configLine(comment.text).replace(new RegExp(`"${KEY}"\\s*:\\s*"[^"]*"`), ''));
  },

  /** Give the project an id, if it has none. Done before the first edit of an agent. */
  _identify () {
    const comment = this._configComment();
    const known = comment && readId(comment.text);
    if (known) {
      this.projectId = known;
      return;
    }
    if (comment && this._typingComment() === comment.id) return;
    this.projectId = this.projectId || makeId();
    const stage = this.vm.runtime.getTargetForStage();
    if (!stage) return;
    const value = comment ?
      {text: writeId(comment.text, this.projectId), x: comment.x, y: comment.y, width: comment.width, height: comment.height, minimized: comment.minimized} :
      {text: `${TEXT}{"${KEY}":"${this.projectId}"}${MAGIC}`, x: 50, y: 50, width: 350, height: 170, minimized: true};
    this._setFreeComment(stage, comment ? comment.id : `agentwarp-${this.projectId}`, value);
    this.vm.runtime.emitProjectChanged();
  },

  /** The user said that this is another work, not a copy of the one it came from. */
  newIdentity () {
    this.projectId = makeId();
    const comment = this._configComment();
    if (comment) this._setFreeComment(this.vm.runtime.getTargetForStage(), comment.id, {text: writeId(comment.text, this.projectId), x: comment.x, y: comment.y, width: comment.width, height: comment.height, minimized: comment.minimized});
    else this._identify();
    this.vm.runtime.emitProjectChanged();
    return {session: this.session, id: this.projectId};
  },

  identity () {
    return {session: this.session, title: this.getTitle(), id: this.projectId, ready: this.isReady()};
  }
};
