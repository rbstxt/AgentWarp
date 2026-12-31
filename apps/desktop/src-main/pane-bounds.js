// Where the native T3 view goes in the window. No Electron in here, so the tests can load it.
//
// The page reports the box it measured, but that report is always a little old: while the window is
// being resized it describes a size the window no longer has. The pane under the stage keeps its
// distance to the right and bottom edges of the window, so the report is turned into those distances and applied to
// the size the window has now. The view then moves together with the window, not after it.

/**
 * @param {{x: number, y: number, width: number, height: number, viewportWidth: number, viewportHeight: number, wide?: boolean, leading?: boolean}} layout
 *   What the page measured, in CSS pixels
 * @param {number} zoom
 * @param {number} windowWidth
 * @param {number} windowHeight
 * @returns {{x: number, y: number, width: number, height: number}}
 */
const paneBounds = (layout, zoom, windowWidth, windowHeight) => {
  let left = layout.x * zoom;
  let right = (layout.x + layout.width) * zoom;
  let bottom = (layout.y + layout.height) * zoom;
  // A page wider or higher than the window is pinned to the top left instead.
  // A pane left of the code keeps its place and its width.
  if (!layout.leading && layout.x + layout.width <= layout.viewportWidth) {
    const moved = windowWidth - (layout.viewportWidth * zoom);
    // A large pane also keeps its distance to the left edge, and grows with the window.
    if (!layout.wide) left += moved;
    right += moved;
  }
  if (layout.y + layout.height <= layout.viewportHeight) bottom += windowHeight - (layout.viewportHeight * zoom);
  // Round the edges, not the size: a rounded size makes the far edge wobble by a pixel.
  const clamp = (value, max) => Math.max(0, Math.min(Math.round(value), max));
  const x = clamp(left, windowWidth);
  const y = clamp(layout.y * zoom, windowHeight);
  return {
    x,
    y,
    width: Math.max(0, clamp(right, windowWidth) - x),
    height: Math.max(0, clamp(bottom, windowHeight) - y)
  };
};

module.exports = {paneBounds};
