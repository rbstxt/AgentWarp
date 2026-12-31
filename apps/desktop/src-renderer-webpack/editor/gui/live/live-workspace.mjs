// AgentWarp live editing: where scripts sit in the code area, and the comments between and on them.
import {LiveError, clone, commentRev, cutScript, has, scriptRev, topPosition} from './live-util.mjs';

/** What TurboWarp's own comment with the stored settings contains. */
const SETTINGS_MARK = '_twconfig_';
const MAX_COMMENT = 8000;
const FAR = 1e6;

const isPlace = (x, y) => [x, y].every((n) => Number.isFinite(n) && Math.abs(n) <= FAR);

export const workspaceMethods = {
  /** The id of the comment the user is typing in, or null. What they typed is only in the text box yet. */
  _typingComment () {
    const workspace = this.getWorkspace();
    if (typeof document === 'undefined' || !workspace || !workspace.getTopComments) return null;
    const element = document.activeElement;
    if (!element || element.tagName !== 'TEXTAREA') return null;
    const comment = workspace.getTopComments(false).find((c) => c.textarea_ === element);
    return comment ? comment.id : null;
  },

  _refuseTyping () {
    throw new LiveError('busy', 'The user is typing in this comment right now. Nothing was changed; try again in a moment.');
  },

  /** Put the comments of a drawn script where the project says: moving a script on the screen drags them along. */
  _placeComments (target, topBlock) {
    const workspace = this.getWorkspace();
    for (const child of topBlock.getDescendants(false)) {
      const comment = child.comment && target.comments[child.comment.id];
      if (!comment || !child.comment.moveTo || typeof comment.x !== 'number') continue;
      const left = workspace.RTL ? workspace.getWidth() - comment.x - child.comment.getBubbleSize().width : comment.x;
      child.comment.moveTo(left, comment.y);
    }
  },

  _moveScript (target, top, [x, y], serialized) {
    const block = target.blocks._blocks[top];
    const [dx, dy] = [x - (Number(block.x) || 0), y - (Number(block.y) || 0)];
    block.x = x;
    block.y = y;
    for (const id of Object.keys(cutScript(serialized.blocks, serialized.comments, top).comments)) {
      const comment = target.comments[id];
      if (!comment || typeof comment.x !== 'number') continue;
      comment.x += dx;
      comment.y += dy;
    }
    const Blockly = this.getBlockly();
    const workspace = this.getWorkspace();
    const drawn = Blockly && workspace && this.vm.editingTarget === target && workspace.getBlockById(top);
    if (!drawn) return;
    Blockly.Events.disable();
    try {
      drawn.moveBy(workspace.RTL ? -dx : dx, dy);
      this._placeComments(target, drawn);
    } finally {
      Blockly.Events.enable();
    }
  },

  /** Add, replace or (with null) delete a comment that is not attached to a block. */
  _setFreeComment (target, id, value) {
    delete target.comments[id];
    if (value) target.createComment(id, null, value.text, value.x, value.y, value.width, value.height, value.minimized);
    const Blockly = this.getBlockly();
    const workspace = this.getWorkspace();
    if (!Blockly || !workspace || this.vm.editingTarget !== target) return;
    Blockly.Events.disable();
    try {
      const old = workspace.getCommentById(id);
      if (old) old.dispose();
      if (value) {
        const dom = Blockly.Xml.textToDom(`<xml xmlns="http://www.w3.org/1999/xhtml">${target.comments[id].toXML()}</xml>`);
        Blockly.WorkspaceCommentSvg.fromXml(dom.firstElementChild, workspace);
      }
    } finally {
      Blockly.Events.enable();
    }
  },

  /**
   * Move scripts, and add, change or delete comments of one sprite. All or nothing, and one step to undo.
   * @param {object} params
   * @param {string} params.targetId
   * @param {Array} [params.moves] [{top, x, y}]
   * @param {Array} [params.comments] [{id, rev, value}]: rev null adds; value null deletes, otherwise it has what changes
   */
  async arrange ({targetId, moves = [], comments = [], label}) {
    await this._untilIdle();
    const target = this._target({targetId});
    const before = this._serialized(target);
    const typing = this._typingComment();
    const scripts = new Map();
    const free = [];

    for (const {id, rev, value} of comments) {
      const old = has(before.comments, id) ? before.comments[id] : null;
      if (rev ? !old || commentRev(old) !== rev : old) {
        throw new LiveError('conflict', `The user ${old ? 'changed' : 'deleted'} this comment after you read it, so nothing was applied. Read it again and redo your edit on top of their version.`);
      }
      if (old && typing === id) this._refuseTyping();
      const next = value && {blockId: null, width: 200, height: 200, minimized: false, x: null, y: null, ...old, ...value};
      if (next) {
        if (typeof next.text !== 'string' || next.text.length > MAX_COMMENT) throw new LiveError('bad-comment', `A comment needs a text of at most ${MAX_COMMENT} characters.`);
        if (![next.width, next.height].every((n) => Number.isFinite(n) && n >= 20 && n <= 5000)) throw new LiveError('bad-comment', 'width and height have to be between 20 and 5000.');
        if ((next.x !== null || next.y !== null || !next.blockId) && !isPlace(next.x, next.y)) throw new LiveError('bad-comment', 'x and y have to be numbers.');
      }
      if ((old && old.text.includes(SETTINGS_MARK) && value && value.text !== undefined && value.text !== old.text) || (!old && next && next.text.includes(SETTINGS_MARK))) {
        throw new LiveError('bad-comment', 'TurboWarp stores the project settings in this comment. Change them with settings and save.');
      }
      const {blockId} = old || next;
      if (!blockId) {
        free.push({id, before: old, after: next});
        continue;
      }
      let top = blockId;
      while (has(before.blocks, top) && before.blocks[top].parent) top = before.blocks[top].parent;
      if (!has(before.blocks, blockId) || !has(before.blocks, top)) throw new LiveError('conflict', 'The user deleted the block of this comment, so nothing was applied.');
      if (Array.isArray(before.blocks[blockId])) throw new LiveError('bad-comment', 'A variable on its own cannot have a comment.');
      if (!scripts.has(top)) scripts.set(top, cutScript(before.blocks, before.comments, top));
      const script = scripts.get(top);
      const block = script.blocks[blockId];
      if (!old && block.comment) throw new LiveError('bad-comment', 'This block already has a comment. Change that one instead.');
      if (next) {
        script.comments[id] = next;
        block.comment = id;
      } else {
        delete script.comments[id];
        delete block.comment;
      }
    }
    for (const {top, x, y} of moves) {
      if (!has(before.blocks, top) || !target.blocks._scripts.includes(top)) throw new LiveError('conflict', 'The user deleted or joined one of these scripts after you read them, so nothing was moved. Read them again.');
      if (!isPlace(x, y)) throw new LiveError('bad-place', 'x and y have to be numbers.');
    }

    const ops = [...scripts].map(([top, add]) => ({remove: this._script(target, top, before), add}));
    if (ops.length) this._commit(target, ops);
    for (const {id, after} of free) this._setFreeComment(target, id, after);
    const now = this._serialized(target);
    const moved = moves.map(({top, x, y}) => {
      const from = topPosition(before.blocks[top]);
      this._moveScript(target, top, [x, y], now);
      return {top, from, to: [x, y]};
    });
    this.vm.runtime.emitProjectChanged();
    const after = this._serialized(target);
    const entry = {
      id: this.nextEntry++,
      kind: 'scripts',
      label: label || (comments.length ? `Edited comments in ${target.getName()}` : `Arranged ${target.getName()}`),
      targetId: target.id,
      variables: [],
      ops: ops.map((op) => ({before: op.remove, after: {top: op.add.top, rev: scriptRev(this._script(target, op.add.top, after))}})),
      moves: moved,
      comments: free
    };
    this._pushJournal(entry);
    return {session: this.session, edit: entry.id};
  },

  /** Check that moves and comments of a journal entry can be undone; returns the function that does it. */
  _planArrangeUndo (target, {moves = [], comments = [], ops}, now, refuse) {
    const free = comments.map(({id, before, after}) => {
      const current = has(now.comments, id) ? now.comments[id] : null;
      if (after ? !current || commentRev(current) !== commentRev(after) : current) refuse();
      const value = before && clone(before);
      // The user may have moved it since: it stays there.
      if (value && after && (current.x !== after.x || current.y !== after.y)) Object.assign(value, {x: current.x, y: current.y});
      return {id, value};
    });
    // Scripts the user has moved since stay where the user put them.
    const back = moves.filter(({top, to}) => {
      if (!has(now.blocks, top) || !target.blocks._scripts.includes(top)) return false;
      const [x, y] = topPosition(now.blocks[top]);
      return x === to[0] && y === to[1];
    });
    if (moves.length && !back.length && !free.length && !ops.length) refuse();
    return () => {
      for (const {id, value} of free) this._setFreeComment(target, id, value);
      const serialized = this._serialized(target);
      for (const {top, from} of back) this._moveScript(target, top, from, serialized);
    };
  }
};
