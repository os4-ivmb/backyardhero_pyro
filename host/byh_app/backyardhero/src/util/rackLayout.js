// Both repositories and cloud sync already store the rack's grid as JSON.
// Reserve a non-coordinate key for the grid's sweep, including on empty
// racks. Keep it out of the cell map seen by shell counts and fuse editors.
const parse = value => typeof value === "string" ? JSON.parse(value) : value || {};

export function readRack(row) {
  const { _sweep, ...cells } = parse(row.cells);
  return { ...row, cells, fuses: parse(row.fuses), sweep: _sweep ?? { x: 0, y: 0 } };
}

export function rackFields({ name, x_rows, x_spacing, y_rows, y_spacing, cells, fuses, sweep }) {
  const { x = 0, y = 0 } = sweep ?? {};
  if (![x, y].every(n => Number.isFinite(n) && n >= 0 && n <= 180)) {
    throw new RangeError("Each rack sweep must be between 0° and 180°.");
  }
  const grid = { ...parse(cells) };
  if (x || y) grid._sweep = { x, y };
  else delete grid._sweep;
  return {
    name, x_rows, x_spacing, y_rows, y_spacing,
    cells: JSON.stringify(grid), fuses: JSON.stringify(parse(fuses)),
  };
}
