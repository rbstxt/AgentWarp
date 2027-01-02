// AgentWarp live editing: every slot people type in is really there.
//
// A block can hold a reporter without anything under it. It runs the same, but when somebody pulls
// the reporter out, a hole is left where nothing can be typed. The editor never makes such blocks;
// tools that write project files do, and so did AgentWarp up to 0.4.0. So whatever is about to be
// shown gets its missing slots first, wherever it came from.
//
// The first time a sprite is shown, other things no editor would leave behind are put right as well:
// slots of the wrong kind, leftovers of blocks that are gone, and calls that disagree with their
// definition. None of it is visible in what the scripts do.
import {has} from './live-util.mjs';

const ID_CHARACTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const newId = (taken) => {
  let id;
  do id = Array.from({length: 20}, () => ID_CHARACTERS[Math.floor(Math.random() * ID_CHARACTERS.length)]).join(''); while (has(taken, id));
  return id;
};

/** The field of the slots that are typed in. Menus have fields of their own. */
const FIELDS = {
  math_number: 'NUM', math_positive_number: 'NUM', math_whole_number: 'NUM', math_integer: 'NUM', math_angle: 'NUM',
  text: 'TEXT', colour_picker: 'COLOUR', note: 'NOTE', matrix: 'MATRIX', event_broadcast_menu: 'BROADCAST_OPTION'
};

/** The slots of a custom block call, by the ids of its arguments. Boolean ones have nothing to type in. */
const callSlots = ({mutation}, target) => {
  let ids;
  try {
    ids = JSON.parse(mutation.argumentids);
  } catch (e) {
    return [];
  }
  const types = [...String(mutation.proccode).matchAll(/(?<!\\)%([snb])/g)].map((m) => m[1]);
  const definition = target.blocks.getProcedureParamNamesIdsAndDefaults(mutation.proccode);
  // Without a slot, an argument has the value its definition names for that.
  const fallback = (name) => (definition && definition[2][definition[1].indexOf(name)]) || '';
  return ids.map((name, i) => ({name, shadowOpcode: {s: 'text', n: 'math_number'}[types[i]], default: '', empty: fallback(name)}));
};

const NUMBERS = {math_number: /^-?\d*\.?\d*$/, math_positive_number: /^\d*\.?\d*$/, math_whole_number: /^\d*$/, math_integer: /^-?\d*$/, math_angle: /^-?\d*\.?\d*$/};

/** A slot for numbers where text belongs, or the other way round, as long as its value fits. */
const fixKind = (shadow, opcode) => {
  const from = shadow.opcode;
  if (from === opcode || !(from === 'text' || has(NUMBERS, from)) || !(opcode === 'text' || (from === 'text' && has(NUMBERS, opcode)))) return false;
  const field = shadow.fields[FIELDS[from]];
  if (!field || (opcode !== 'text' && !NUMBERS[opcode].test(String(field.value)))) return false;
  shadow.opcode = opcode;
  shadow.fields = {[FIELDS[opcode]]: {...field, name: FIELDS[opcode], value: String(field.value)}};
  return true;
};

/**
 * Remove reporters that are in no script: their parent has something else in that place, or is gone
 * itself. They can neither be seen nor run. Anything that might be a script somebody lost stays, and
 * so do the argument names that the editor itself leaves behind when a custom block is changed.
 */
const removeLeftovers = (blocks) => {
  const used = new Set();
  const visit = (stack) => {
    while (stack.length) {
      const id = stack.pop();
      if (!id || used.has(id) || !has(blocks, id)) continue;
      used.add(id);
      stack.push(blocks[id].next);
      for (const input of Object.values(blocks[id].inputs)) stack.push(input.block, input.shadow);
    }
  };
  visit(Object.keys(blocks).filter((id) => blocks[id].topLevel));
  const isLeftover = (block) => !!block.parent && !block.next && !Object.keys(block.inputs).some((name) => name.startsWith('SUBSTACK')) &&
    (block.shadow || /^(argument_reporter|operator|sensing|data_(itemoflist|itemnumoflist|lengthoflist|listcontainsitem|variable|listcontents)$)/.test(block.opcode));
  visit(Object.keys(blocks).filter((id) => !used.has(id) && !isLeftover(blocks[id])));
  const inside = (id) => !used.has(id) && has(blocks, id) && (!blocks[id].shadow || inside(blocks[id].parent));
  const gone = Object.keys(blocks).filter(inside);
  for (const id of gone) delete blocks[id];
  return gone.length;
};

export const slotMethods = {
  /** Every kind of block that has slots: the catalog's, and those of the extensions in this project. */
  _slotSpecs () {
    const specs = Object.create(null);
    for (const spec of this._extensionBlocks()) specs[spec.opcode] = spec;
    return Object.assign(specs, this.blockSpecs);
  },

  /** What a menu shows before anybody chose something. */
  _menuDefault (target, opcode, menu) {
    const first = (list) => (list && list[0] ? list[0].name : '');
    if (opcode === 'looks_costume') return first(target.getCostumes());
    if (opcode === 'looks_backdrops') return first(this._originals().find((t) => t.isStage).getCostumes());
    if (opcode === 'sound_sounds_menu') return first(target.getSounds());
    if (opcode === 'sensing_of_object_menu') return '_stage_';
    const options = menu && menu.fields[0] && menu.fields[0].options;
    return options && options[0] ? options[0][1] : '';
  },

  _slotField (target, slot, specs, empty) {
    const opcode = slot.shadowOpcode;
    if (opcode === 'event_broadcast_menu') {
      const stage = this._originals().find((t) => t.isStage);
      const messages = Object.values(stage.variables).filter((v) => v.type === 'broadcast_msg');
      let message = empty ? null : messages[0];
      if (!message) {
        // One that nobody receives.
        let n = 1;
        while (messages.some((v) => v.name.toLowerCase() === `message${n}`)) n++;
        message = this._createVariable({targetId: stage.id, id: newId(stage.variables), name: `message${n}`, type: 'broadcast_msg'});
      }
      return {name: FIELDS[opcode], id: message.id, value: message.name, variableType: 'broadcast_msg'};
    }
    const menu = specs[opcode];
    const typed = has(FIELDS, opcode);
    const name = slot.shadowField || FIELDS[opcode] || (menu && menu.fields[0] && menu.fields[0].name);
    if (!name) return null;
    // An empty slot stays empty: what the palette has there would change what the block does.
    if (empty && opcode !== 'colour_picker' && opcode !== 'matrix') return {name, value: String(slot.empty || '')};
    return {name, value: String(slot.default === undefined ? (typed ? '' : this._menuDefault(target, opcode, menu)) : slot.default)};
  },

  /**
   * Give blocks the slots they lack. Nothing that is there changes, nor what the blocks do.
   * @param {object} target The sprite they are in, or will be in
   * @param {object} blocks Blocks by id, as the VM keeps them
   * @returns {number} How many slots were missing
   */
  _fillSlots (target, blocks, specs = this._slotSpecs()) {
    let count = 0;
    for (const id of Object.keys(blocks)) {
      const block = blocks[id];
      if (block.shadow) continue;
      const spec = specs[block.opcode];
      const slots = block.opcode === 'procedures_call' ? (block.mutation ? callSlots(block, target) : []) : (spec ? spec.inputs : []);
      for (const slot of slots) {
        if (!slot.shadowOpcode) continue;
        const input = has(block.inputs, slot.name) ? block.inputs[slot.name] : null;
        const isSlot = (ref) => !!ref && has(blocks, ref) && blocks[ref].shadow;
        if (input && isSlot(input.shadow)) continue;
        const inside = input && input.block && has(blocks, input.block) ? input.block : null;
        if (isSlot(inside)) {
          input.shadow = inside;
          continue;
        }
        const field = this._slotField(target, slot, specs, !inside);
        if (!field) continue;
        const shadow = newId(blocks);
        blocks[shadow] = {id: shadow, opcode: slot.shadowOpcode, inputs: {}, fields: {[field.name]: field}, next: null, topLevel: false, parent: id, shadow: true};
        block.inputs[slot.name] = {name: slot.name, block: inside || shadow, shadow};
        count++;
      }
    }
    return count;
  },

  /** What else is odd about blocks that were not made in an editor. Returns how much was. */
  _tidy (target, specs) {
    const {blocks} = target;
    const all = blocks._blocks;
    let count = removeLeftovers(all);
    const warps = new Map();
    for (const {opcode, mutation} of Object.values(all)) {
      if (opcode === 'procedures_prototype' && mutation && !warps.has(mutation.proccode)) warps.set(mutation.proccode, mutation.warp);
    }
    for (const block of Object.values(all)) {
      const call = block.opcode === 'procedures_call' && block.mutation ? block.mutation : null;
      if (call && warps.has(call.proccode) && call.warp !== undefined && String(call.warp) !== String(warps.get(call.proccode))) {
        call.warp = warps.get(call.proccode);
        count++;
      }
      const slots = call ? callSlots(block, target) : (specs[block.opcode] ? specs[block.opcode].inputs : []);
      for (const {name, shadowOpcode} of slots) {
        const input = shadowOpcode && has(block.inputs, name) ? block.inputs[name] : null;
        const shadow = input && input.shadow && has(all, input.shadow) ? all[input.shadow] : null;
        if (shadow && shadow.shadow && fixKind(shadow, shadowOpcode)) count++;
      }
    }
    return count;
  },

  /** The same for the whole project. */
  _fillAllSlots () {
    const specs = this._slotSpecs();
    let count = 0;
    for (const target of this._originals()) {
      let added = this._fillSlots(target, target.blocks._blocks, specs);
      // Once: later it would change scripts that an agent has read in the meantime.
      if (!this.tidied.has(target)) {
        this.tidied.add(target);
        added += this._tidy(target, specs);
      }
      if (added) target.blocks.resetCache();
      count += added;
    }
    return count;
  },

  /** Projects, sprites and the backpack all reach the screen through this one event of the VM. */
  _watchSlots () {
    const {vm} = this;
    const {emitWorkspaceUpdate} = vm;
    this.tidied = new WeakSet();
    vm.emitWorkspaceUpdate = (...args) => {
      try {
        // The file does not have them yet.
        if (this._fillAllSlots()) setTimeout(() => vm.runtime.emitProjectChanged());
      } catch (error) {
        // Never keep a project from opening.
        console.error('AgentWarp: could not add missing slots', error);
      }
      return emitWorkspaceUpdate.apply(vm, args);
    };
    // In case a project was there first.
    if (vm.editingTarget && this._fillAllSlots()) vm.emitWorkspaceUpdate();
  }
};
