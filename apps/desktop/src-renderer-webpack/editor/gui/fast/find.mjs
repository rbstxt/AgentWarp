// Parts of the editor have class names with a hash at the end, so they can only be found by the start of the name.
// The blocks of one sprite can be 70000 elements, and document.querySelector() would look at all of them.

/**
 * @param {string} name start of a class name
 * @returns {function(): Element|null} finds the first element with it in the editor, except in the blocks
 */
export const finder = (name) => {
  let last = null;
  const has = (element) => {
    for (const other of element.classList) if (other.startsWith(name)) return true;
    return false;
  };
  const filter = (element) => {
    if (element.localName === 'svg') return NodeFilter.FILTER_REJECT;
    return has(element) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
  };
  return () => {
    if (last && last.isConnected && has(last)) return last;
    last = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, filter).nextNode();
    return last;
  };
};
