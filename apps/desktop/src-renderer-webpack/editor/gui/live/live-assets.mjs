// AgentWarp live editing: adding, renaming and deleting many costumes or sounds at once.
//
// All or nothing: new files are checked and loaded before anything changes, and the change itself
// happens in one go. Renaming also renames in the blocks that use the costume or sound, and undo
// puts all of it back.

import {LiveError, scriptRev} from './live-util.mjs';

const FIELDS = {costume: 'COSTUME', backdrop: 'BACKDROP', sound: 'SOUND_MENU'};
/** Files that were checked but never used are forgotten after this long. */
const STAGED_MS = 10 * 60 * 1000;

export const assetMethods = {
  /** Check a file and keep it for editAssets. One call per file, so that many files fit through. */
  async stageAsset ({kind, format, base64, svg, center, bitmapResolution}) {
    const now = Date.now();
    for (const [id, staged] of this.staged) if (now - staged.at > STAGED_MS) this.staged.delete(id);
    let item;
    if (kind === 'sound') {
      await this._checkSound(base64);
      const asset = this._storeAsset('Sound', format, base64);
      item = {asset, assetId: asset.assetId, dataFormat: format, format: '', md5: `${asset.assetId}.${format}`};
    } else if (svg === undefined) {
      item = await this._bitmapCostume('', format, base64);
      if (center) Object.assign(item, {rotationCenterX: center[0], rotationCenterY: center[1], bitmapResolution});
    } else {
      this._checkSvg(svg);
      item = {dataFormat: 'svg', svg, ...(center ? {center} : {})};
    }
    const id = `file${this.nextStaged++}`;
    this.staged.set(id, {kind, item, at: now});
    return {session: this.session, id};
  },

  _assets (target, kind) {
    return kind === 'sound' ? target.getSounds() : target.getCostumes();
  },

  /** A new costume or sound from what is in `source`, sharing its data but nothing else. */
  _copyAsset (kind, source) {
    if (!source.asset || !source.asset.data) throw new LiveError('no-asset', `${JSON.stringify(source.name)} has no data to copy.`);
    const {asset, assetId, dataFormat, bitmapResolution, rotationCenterX, rotationCenterY} = source;
    const md5 = `${assetId}.${dataFormat}`;
    if (kind === 'sound') return {asset, assetId, dataFormat, format: source.format || '', md5};
    if (dataFormat === 'svg') return {dataFormat, svg: new TextDecoder().decode(asset.data), center: [rotationCenterX, rotationCenterY]};
    return {asset, assetId, dataFormat, md5, bitmapResolution, rotationCenterX, rotationCenterY};
  },

  /** Load a costume or sound and put it at the end of the list, without showing it. */
  async _appendAsset (target, kind, item) {
    const {name, broken} = item;
    // Free for now. The VM would number a name that is in use.
    item.name = `agentwarp ${Math.random().toString(36).slice(2)}`;
    if (item.asset) this._keep(item.asset);
    if (kind === 'sound') {
      await this.vm.addSound(item, target.id);
    } else if (item.dataFormat === 'svg' && (item.svg !== undefined || item.asset)) {
      const svg = item.svg === undefined ? new TextDecoder().decode(item.asset.data) : item.svg;
      const center = item.center || (item.rotationCenterX === undefined ? undefined : [item.rotationCenterX, item.rotationCenterY]);
      // A costume that was deleted lost its picture in the renderer.
      item.skinId = undefined;
      delete item.svg;
      delete item.center;
      this._setSvg(target, item, svg, center);
      if (item.rotationCenterX === undefined) item.rotationCenterX = item.rotationCenterY = 0;
      target.addCostume(item);
    } else {
      const {currentCostume} = target;
      await this.vm.addCostume(item.md5 || `${item.assetId}.${item.dataFormat}`, item, target.id);
      // The VM switches to a new costume; the stage should keep showing what it shows.
      target.setCostume(currentCostume);
    }
    item.name = name;
    // It was a "?" before, and the project still knows which file is missing.
    if (broken) item.broken = broken;
  },

  /** Load all of these, or none. */
  async _appendAssets (target, kind, items) {
    const {session} = this;
    const added = [];
    const takeBack = () => {
      for (const item of added) this._dropAsset(target, kind, item);
      this._costumesChanged();
    };
    try {
      for (const item of items) {
        const {name, broken} = item;
        try {
          await this._appendAsset(target, kind, item);
        } finally {
          item.name = name;
        }
        added.push(item);
        if (item.broken && !broken) throw new LiveError('bad-file', `${JSON.stringify(name)} could not be loaded, so nothing was changed.`);
        if (this.session !== session) throw new LiveError('project-changed', 'Another project was opened meanwhile.');
      }
    } catch (error) {
      if (this.session === session) takeBack();
      throw error;
    }
    return takeBack;
  },

  _dropAsset (target, kind, item) {
    const index = this._assets(target, kind).indexOf(item);
    if (index === -1) return;
    if (kind === 'sound') target.deleteSound(index);
    else target.deleteCostume(index);
  },

  /** Which costume the sprite and its clones show. */
  _shown (target, kind) {
    return kind === 'sound' ? [] : target.sprite.clones.map((clone) => [clone, clone.getCurrentCostume()]);
  },

  /** Put the list in this order. Whoever shows a costume that is still there keeps showing it. */
  _arrangeAssets (target, kind, wanted, shown, replaced = new Map()) {
    const list = this._assets(target, kind);
    list.splice(0, list.length, ...wanted);
    // The VM keeps an index of the names.
    if (kind === 'costume' && target.sprite.onCostumesChanged) target.sprite.onCostumesChanged();
    for (const [clone, costume] of shown) {
      const index = list.indexOf(costume);
      if (index !== -1) clone.currentCostume = index;
      else if (replaced.has(costume)) clone.setCostume(list.indexOf(replaced.get(costume)));
    }
  },

  /**
   * Change names in the blocks that use them, in the VM and in the visible workspace.
   * @param {Map<string, string>} names old name -> new name
   * @param {Set<string>} [except] ids of blocks to leave alone
   * @returns {Array<{targetId: string, sprite: string, revs: object}>} the scripts that changed
   */
  _renameInBlocks (target, kind, names, except = new Set()) {
    if (!names.size) return [];
    const field = FIELDS[kind === 'costume' && target.isStage ? 'backdrop' : kind];
    const touched = [];
    let redraw = false;
    for (const t of target.isStage && kind === 'costume' ? this._originals() : [target]) {
      const {_blocks: blocks} = t.blocks;
      const changed = Object.values(blocks).filter((b) => b.fields && b.fields[field] && names.has(b.fields[field].value) && !except.has(b.id));
      if (!changed.length) continue;
      const tops = new Set();
      for (const block of changed) {
        block.fields[field].value = names.get(block.fields[field].value);
        let top = block;
        while (top.parent && blocks[top.parent]) top = blocks[top.parent];
        if (top.topLevel) tops.add(top.id);
      }
      t.blocks.resetCache();
      if (t === this.vm.editingTarget && !this._showFields(changed, field)) redraw = true;
      const revs = {};
      const serialized = this._serialized(t);
      for (const top of tops) {
        const script = this._script(t, top, serialized);
        if (script) revs[top] = scriptRev(script);
      }
      touched.push({targetId: t.id, sprite: t.getName(), revs});
    }
    if (redraw) this._reloadWorkspace();
    return touched;
  },

  _showFields (blocks, field) {
    const Blockly = this.getBlockly();
    const workspace = this.getWorkspace();
    if (!Blockly || !workspace) return true;
    Blockly.Events.disable();
    try {
      for (const {id, fields} of blocks) {
        const block = workspace.getBlockById(id);
        // A menu under another block is not in the workspace.
        if (block && block.getField(field)) block.getField(field).setValue(fields[field].value);
      }
      return true;
    } catch (error) {
      console.error('AgentWarp: could not show the new names', error);
      return false;
    } finally {
      Blockly.Events.enable();
    }
  },

  /** Blocks that name one of these already. */
  _blocksNaming (target, kind, names) {
    const field = FIELDS[kind === 'costume' && target.isStage ? 'backdrop' : kind];
    const ids = new Set();
    for (const t of target.isStage && kind === 'costume' ? this._originals() : [target]) {
      for (const b of Object.values(t.blocks._blocks)) if (b.fields && b.fields[field] && names.has(b.fields[field].value)) ids.add(b.id);
    }
    return ids;
  },

  /**
   * @param {object} params
   * @param {string} params.targetId
   * @param {'costume'|'sound'} params.kind
   * @param {Array} [params.remove] [{index, name, rev}] as the snapshot has them
   * @param {Array} [params.rename] [{index, name, rev, to}]
   * @param {Array} [params.add] [{name, staged}] or [{name, copy: {targetId, index, name, rev}}]
   */
  async editAssets ({targetId, kind, remove = [], rename = [], add = []}) {
    await this._untilIdle();
    const target = this._target({targetId});
    const find = (t, {index, name, rev}, list = this._assets(t, kind)) => {
      const item = list[index];
      if (!item || item.name !== name || item.assetId !== rev) {
        throw new LiveError('conflict', `The ${kind}s of ${t.getName()} changed just now, so nothing was applied. Try again.`);
      }
      return item;
    };
    /** With two of the same name, blocks mean one of them. */
    const leads = (list, {index, name}) => (kind === 'costume' ? target.getCostumeIndexByName(name) : list.findIndex((s) => s.name === name)) === index;
    let items = [];
    const plan = () => {
      const list = this._assets(target, kind).filter((item) => !items.includes(item));
      const removed = remove.map((r) => ({item: find(target, r, list), index: r.index, name: r.name}));
      const renamed = rename.map((r) => ({item: find(target, r, list), from: r.name, to: r.to, leads: leads(list, r)}));
      const gone = new Set(removed.map((r) => r.item));
      const names = new Map(renamed.map((r) => [r.item, r.to]));
      const final = [...list.filter((item) => !gone.has(item)).map((item) => names.get(item) || item.name), ...add.map((a) => a.name)];
      const given = [...rename.map((r) => r.to), ...add.map((a) => a.name)];
      if (given.some((name) => typeof name !== 'string' || !name)) throw new LiveError('bad-name', `Every ${kind} needs a name.`);
      const twice = [...new Set(given.filter((name) => final.filter((n) => n === name).length > 1))];
      if (twice.length) {
        throw new LiveError('exists', `Nothing was changed, because ${twice.length === 1 ? 'this name' : 'these names'} would be in use twice: ${twice.slice(0, 20).map((n) => JSON.stringify(n)).join(', ')}`);
      }
      if (kind === 'costume' && !final.length) throw new LiveError('last-costume', 'A sprite needs at least one costume. Nothing was changed.');
      return {list, removed, renamed};
    };
    plan();
    const loading = add.map(({name, staged, copy}) => {
      if (copy) return {...this._copyAsset(kind, find(this._target({targetId: copy.targetId}), copy)), name};
      const file = this.staged.get(staged);
      if (!file || file.kind !== kind) throw new LiveError('bad-file', 'The file is not there any more. Try again.');
      return {...file.item, name};
    });
    const takeBack = await this._appendAssets(target, kind, loading);
    items = loading;
    // Loading takes a moment, in which the user may have changed something.
    let now;
    try {
      now = plan();
    } catch (error) {
      takeBack();
      throw error;
    }
    for (const {staged} of add) this.staged.delete(staged);

    const {list: before, removed, renamed} = now;
    const shown = this._shown(target, kind);
    const names = new Map(renamed.filter((r) => r.leads).map((r) => [r.from, r.to]));
    // These name something already that is called so only from now on. Undo leaves them as they are.
    const kept = this._blocksNaming(target, kind, new Set([...names.values()].filter((name) => !names.has(name))));
    for (const {item} of removed) this._dropAsset(target, kind, item);
    for (const {item, to} of renamed) item.name = to;
    // What replaces something of the same name also takes its place.
    const replaced = new Map();
    for (const {item, name} of removed) {
      const other = items.find((i) => i.name === name);
      if (other) replaced.set(item, other);
    }
    const gone = new Set(removed.map((r) => r.item));
    const wanted = new Set(before.map((item) => (gone.has(item) ? replaced.get(item) : item)).filter(Boolean));
    for (const item of items) wanted.add(item);
    this._arrangeAssets(target, kind, wanted, shown, replaced);
    const touched = this._renameInBlocks(target, kind, names);

    const parts = [
      renamed.length && `renamed ${renamed.length}`, removed.length && `deleted ${removed.length}`, items.length && `added ${items.length}`
    ].filter(Boolean).join(', ');
    const edit = this._journalAsset({
      kind: 'assets', label: `${target.getName()} ${kind}s: ${parts}`, targetId: target.id, assets: kind,
      removed, renamed, added: items.map((item) => ({item, name: item.name, rev: item.assetId})), kept, touched,
      shown: shown.filter(([clone, costume]) => clone === target && gone.has(costume)).map(([, costume]) => costume)[0] || null
    });
    return {
      session: this.session, edit, running: this._running(), touched,
      added: items.map((i) => ({
        name: i.name, rev: i.assetId,
        ...(kind === 'sound' ? {seconds: i.rate ? Math.round((i.sampleCount / i.rate) * 1000) / 1000 : null} : {shownAs: i.size ? i.size.map((n) => n / (i.bitmapResolution || 1)) : null})
      }))
    };
  },

  async _undoAssets (entry, target, refuse) {
    const {assets: kind, removed, renamed, added, kept, shown} = entry;
    const check = () => {
      const list = this._assets(target, kind);
      const ours = new Set(added.map((a) => a.item));
      if (added.some(({item, name, rev}) => !list.includes(item) || item.name !== name || item.assetId !== rev)) refuse();
      if (renamed.some(({item, to}) => !list.includes(item) || item.name !== to)) refuse();
      const back = new Map(renamed.map((r) => [r.item, r.from]));
      const left = list.filter((item) => !ours.has(item) && !removed.some((r) => r.item === item));
      const others = new Set(left.filter((item) => !back.has(item)).map((item) => item.name));
      if ([...removed.map((r) => r.name), ...back.values()].some((name) => others.has(name))) refuse();
      if (kind === 'costume' && !left.length && !removed.length) refuse();
    };
    check();
    const takeBack = await this._appendAssets(target, kind, removed.map((r) => Object.assign(r.item, {name: r.name})));
    try {
      check();
    } catch (error) {
      takeBack();
      throw error;
    }
    for (const {item} of added) this._dropAsset(target, kind, item);
    for (const {item, from} of renamed) item.name = from;
    const wanted = this._assets(target, kind).filter((item) => !removed.some((r) => r.item === item));
    for (const {item, index} of [...removed].sort((a, b) => a.index - b.index)) wanted.splice(Math.min(index, wanted.length), 0, item);
    this._arrangeAssets(target, kind, wanted, this._shown(target, kind));
    if (shown && !this._running()) target.setCostume(target.getCostumes().indexOf(shown));
    this._renameInBlocks(target, kind, new Map(renamed.filter((r) => r.leads).map((r) => [r.to, r.from])), kept);
    this._costumesChanged();
  }
};
