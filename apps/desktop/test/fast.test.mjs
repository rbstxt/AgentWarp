import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fixNeighbours} from '../src-renderer-webpack/editor/gui/fast/blockly.mjs';
import {renameIds} from '../src-renderer-webpack/editor/gui/fast/svg-sheets.mjs';

test('finds the same connections as looking at all of them', () => {
  class ConnectionDB {}
  fixNeighbours({ConnectionDB});
  let seed = 1;
  const random = (size) => {
    seed = (seed * 16807) % 2147483647;
    return seed % size;
  };
  const list = new ConnectionDB();
  list.connections_ = Array.from({length: 2000}, () => ({x_: random(300), y_: random(900)})).sort((a, b) => a.y_ - b.y_);
  for (let i = 0; i < 300; i++) {
    const near = {x_: random(340) - 20, y_: random(960) - 30};
    const all = list.connections_.filter((c) => Math.sqrt((near.x_ - c.x_) ** 2 + (near.y_ - c.y_) ** 2) <= 48);
    assert.deepEqual(list.getNeighbours(near, 48), all);
  }
  list.connections_ = [];
  assert.deepEqual(list.getNeighbours({x_: 0, y_: 0}, 48), []);
});

test('IDs in an SVG get a name of their own, text that looks like one does not', () => {
  const svg = '<svg id="a"><g style="fill:url(&quot;#b&quot;)"><path fill="url(#b)" clip-path="url(\'#b\')"/><use xlink:href="#b" href="#b"/><title>url(#b) id=</title></g><image href="data:x"/></svg>';
  assert.equal(
    renameIds(svg, 's1_'),
    '<svg id="s1_a"><g style="fill:url(&quot;#s1_b&quot;)"><path fill="url(#s1_b)" clip-path="url(\'#s1_b\')"/><use xlink:href="#s1_b" href="#s1_b"/><title>url(#b) id=</title></g><image href="data:x"/></svg>'
  );
  assert.equal(renameIds('<svg><path fill="url(#b)"/></svg>', 's1_'), '<svg><path fill="url(#b)"/></svg>');
});
