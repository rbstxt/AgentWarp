/**
 * After a drop, Blockly looks for connections near each of the moved ones, in a list that is sorted by their height.
 * It forgets to stop below the connection, so it looks at the whole rest of the list every time.
 * @param {object} Blockly ScratchBlocks
 */
export const fixNeighbours = (Blockly) => {
  Blockly.ConnectionDB.prototype.getNeighbours = function (connection, radius) {
    const list = this.connections_;
    const {x_: x, y_: y} = connection;
    let low = 0;
    let high = list.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (list[middle].y_ < y - radius) low = middle + 1;
      else high = middle;
    }
    const neighbours = [];
    for (; low < list.length && list[low].y_ <= y + radius; low++) {
      const other = list[low];
      if (Math.hypot(x - other.x_, y - other.y_) <= radius) neighbours.push(other);
    }
    return neighbours;
  };
};
