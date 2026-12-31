// AgentWarp live editing: what the parts of the live core share. No imports, like the rest of it.

export class LiveError extends Error {
  constructor (code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
export const clone = (value) => JSON.parse(JSON.stringify(value));

/** JSON with sorted keys, so that key order does not count as a change. */
export const canonical = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
};

/** cyrb53: a fast 53-bit hash. Detects edits; not a security boundary. */
export const hash = (text) => {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return ((4294967296 * (2097151 & b)) + (a >>> 0)).toString(36);
};

/** Ids of the serialized blocks that belong to the script starting at `top`. */
export const reachable = (blocks, top) => {
  const seen = new Set();
  const stack = [top];
  while (stack.length) {
    const id = stack.pop();
    if (typeof id !== 'string' || seen.has(id) || !has(blocks, id)) continue;
    seen.add(id);
    const block = blocks[id];
    if (Array.isArray(block)) continue;
    stack.push(block.next);
    for (const input of Object.values(block.inputs || {})) stack.push(input[1], input[2]);
  }
  return seen;
};

export const isTop = (block) => Array.isArray(block) || block.topLevel === true;

/** One script of serialized blocks, with the comments attached to it. */
export const cutScript = (blocks, comments, top) => {
  const script = {top, blocks: {}, comments: {}};
  for (const id of reachable(blocks, top)) script.blocks[id] = clone(blocks[id]);
  for (const id of Object.keys(comments)) {
    if (comments[id].blockId && has(script.blocks, comments[id].blockId)) script.comments[id] = clone(comments[id]);
  }
  return script;
};

/**
 * A block with the numbers in its slots and fields as text. The editor turns 3 into "3" when it draws
 * a script again, which is not an edit.
 */
const sameValues = (block) => {
  const slot = (value) => (Array.isArray(value) ? [value[0], ...value.slice(1).map((v) => (typeof v === 'number' ? String(v) : v))] : value);
  if (Array.isArray(block)) return slot(block);
  const each = (values, change) => Object.fromEntries(Object.keys(values || {}).map((key) => [key, change(values[key])]));
  return {
    ...block,
    inputs: each(block.inputs, (input) => (Array.isArray(input) ? input.map(slot) : input)),
    fields: each(block.fields, (field) => (Array.isArray(field) ? field.map((v) => (typeof v === 'number' ? String(v) : v)) : field))
  };
};

/** Revision of a script. Where it sits on the workspace is not part of it. */
export const scriptRev = (script) => {
  const blocks = {};
  for (const id of Object.keys(script.blocks)) {
    const block = sameValues(script.blocks[id]);
    if (id !== script.top) {
      blocks[id] = block;
    } else if (Array.isArray(block)) {
      blocks[id] = block.slice(0, 3);
    } else {
      blocks[id] = {...block, x: 0, y: 0};
    }
  }
  const comments = Object.keys(script.comments).sort()
    .map((id) => [script.comments[id].blockId, script.comments[id].text, !!script.comments[id].minimized]);
  return hash(canonical([script.top, blocks, comments]));
};

export const topPosition = (block) => (Array.isArray(block) ? [block[3], block[4]] : [block.x, block.y]);
export const setTopPosition = (block, [x, y]) => {
  if (Array.isArray(block)) {
    block[3] = x;
    block[4] = y;
  } else {
    block.x = x;
    block.y = y;
  }
};

/** Revision of a comment: what it says and what it hangs on. Where it sits is not part of it. */
export const commentRev = (comment) => hash(canonical([comment.blockId || null, comment.text]));

export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
