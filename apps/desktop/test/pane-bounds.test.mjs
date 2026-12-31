import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {paneBounds} = createRequire(import.meta.url)('../src-main/pane-bounds.js');

const layout = {x: 949, y: 496, width: 482, height: 395, viewportWidth: 1440, viewportHeight: 900};

test('at the size it was measured, the view is exactly on the box', () => {
  assert.deepEqual(paneBounds(layout, 1, 1440, 900), {x: 949, y: 496, width: 482, height: 395});
});

test('an old report lands where the box is in the window as it is now', () => {
  assert.deepEqual(paneBounds(layout, 1, 1600, 1000), {x: 1109, y: 496, width: 482, height: 495});
  assert.deepEqual(paneBounds(layout, 1, 1200, 800), {x: 709, y: 496, width: 482, height: 295});
});

test('the edges stay put at fractional zoom', () => {
  for (let width = 1500; width < 1560; width++) {
    const b = paneBounds({...layout, viewportWidth: 1440.5}, 1.1, width, 990);
    assert.ok(Math.abs((width - b.x - b.width) - (9.5 * 1.1)) <= 0.5 + 1e-9, String(width));
  }
});

test('a page wider than the window stays pinned to the left; nothing goes negative', () => {
  const wide = {...layout, viewportWidth: 1000};
  assert.equal(paneBounds(wide, 1, 980, 900).x, 949);
  assert.deepEqual(paneBounds(layout, 1, 1440, 300), {x: 949, y: 300, width: 482, height: 0});
});

test('a large pane grows with the window on both sides', () => {
  const wide = {x: 8, y: 86, width: 1424, height: 806, viewportWidth: 1440, viewportHeight: 900, wide: true};
  assert.deepEqual(paneBounds(wide, 1, 1440, 900), {x: 8, y: 86, width: 1424, height: 806});
  assert.deepEqual(paneBounds(wide, 1, 1600, 1000), {x: 8, y: 86, width: 1584, height: 906});
  assert.deepEqual(paneBounds(wide, 1, 1100, 700), {x: 8, y: 86, width: 1084, height: 606});
});

test('a pane left of the code keeps its width, and its height follows the window', () => {
  const leading = {x: 1, y: 126, width: 371, height: 760, viewportWidth: 1440, viewportHeight: 900, leading: true};
  assert.deepEqual(paneBounds(leading, 1, 1600, 1000), {x: 1, y: 126, width: 371, height: 860});
  assert.deepEqual(paneBounds(leading, 1, 1100, 700), {x: 1, y: 126, width: 371, height: 560});
});
