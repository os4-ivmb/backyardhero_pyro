import { jsPDF } from "jspdf";
import { address, connectionLabel, position, rowConnections, shellLabel, totalUnits } from "./loadout.js";

// All measurements in points, independent of window width, zoom and theme.
// Rows are measured before placing their heading. A very long row continues
// with its identifier and the group heading on the next page.
export function loadoutPdf(name, plan, format = "letter") {
  const doc = new jsPDF({ unit: "pt", format, compress: true, putOnlyUsedFonts: true });
  const { width, height } = doc.internal.pageSize;
  const left = 32, right = width - left, span = right - left, top = 59, end = height - 42;
  const ink = 25, dim = 72, rule = 178;
  let y = top;
  doc.setProperties({ title: name + " - Loadout" });
  const font = (size, bold = false) => doc.setFont("helvetica", bold ? "bold" : "normal").setFontSize(size);
  const clean = value => String(value ?? "").replace(/″/g, '"').replace(/[→➜]/g, ">").replace(/\s+/g, " ").trim();
  function text(value, x, baseline, size = 10, bold = false, color = ink, align = "left") {
    font(size, bold).setTextColor(color).text(clean(value), x, baseline, { align });
  }
  function wrap(value, w, size, bold = false) {
    return font(size, bold).splitTextToSize(clean(value), w - 3);
  }
  function box(x, yy) {
    doc.setLineWidth(0.85).setDrawColor(60).rect(x, yy, 10, 10);
  }
  function page() {
    doc.addPage();
    y = top;
  }
  function heading(label, continued) {
    const lines = wrap(label + (continued ? "  (continued)" : ""), span - 18, 11, true);
    return { lines, h: 12 + lines.length * 13 };
  }
  function drawHeading({ lines, h }) {
    if (y > top) y += 9;
    doc.setFillColor(236).rect(left, y, span, h, "F");
    doc.setFillColor(52).rect(left, y, 3, h, "F");
    lines.forEach((line, i) => text(line, left + 10, y + 16 + 13 * i, 11, true));
    y += h;
  }
  // Lists read across, then down. Measure the taller entry in each pair
  // before printing either half so both columns share the same baselines.
  function table(label, rows, keep = true) {
    const rowHeight = n => Math.max(20, 6 + n * 11);
    if (!rows.length) return;
    const col = span / 2;
    const layout = [];
    for (let i = 0; i < rows.length; i += 2) {
      const pair = rows.slice(i, i + 2).map(({ title, detail, count, check = true, prefix }) => {
        const w = col - 16 - (check ? 18 : 0) - (count ? 43 : 0);
        const lines = [
          ...wrap(title, w, 10.5, true).map(t => ({ t, bold: true })),
          ...(detail ? wrap(detail, w, 9.5).map(t => ({ t })) : []),
        ];
        return { lines, count, check, prefix };
      });
      const lines = Math.max(...pair.map(row => row.lines.length));
      layout.push({ pair, lines, h: rowHeight(lines) });
    }
    const whole = layout.reduce((sum, row) => sum + row.h, heading(label).h);
    if (keep && y > top && whole <= end - top && y + 9 + whole > end) page();
    let needsHeader = true;
    for (const [i, { pair, lines }] of layout.entries()) {
      let offset = 0;
      while (offset < lines) {
        const head = heading(label, !!(i || offset));
        const extra = offset ? 11 : 0;
        const space = (needsHeader ? head.h + 9 : 0) + extra + rowHeight(lines - offset);
        if (y > top && y + space > end) {
          page();
          needsHeader = true;
        }
        if (needsHeader) {
          drawHeading(head);
          needsHeader = false;
        }
        const n = Math.min(lines - offset, Math.floor((end - y - extra - 7) / 11));
        if (n < 1 || y + extra + rowHeight(n) > end) throw new Error("Loadout heading is too long for a page.");
        pair.forEach((row, c) => {
          if (row.lines.length <= offset) return;
          const x = left + c * col;
          const tx = x + (row.check ? 26 : 8);
          if (offset) text((row.prefix || "Item") + " (continued)", tx, y + 14, 9.5, true);
          else if (row.check) box(x + 8, y + 4.5);
          if (row.count) text("×" + row.count, x + col - 8, y + 13, 11, true, ink, "right");
          row.lines.slice(offset, offset + n).forEach(({ t, bold }, j) =>
            text(t, tx, y + extra + 12.5 + 11 * j, bold ? 10.5 : 9.5, !!bold, bold ? ink : dim));
        });
        offset += n;
        const h = extra + rowHeight(n);
        doc.setLineWidth(0.5).setDrawColor(rule).line(left + col, y, left + col, y + h);
        y += h;
        doc.line(left, y, right, y);
      }
    }
  }
  if (plan.warnings.length) table("Review assignments", plan.warnings.map(title => ({ title, check: false })));
  table("01   Inventory   /   " + plan.inventory.length + " items", plan.inventory.length
    ? plan.inventory.map(row => ({ title: row.name, detail: row.detail, count: row.qty }))
    : [{ title: "No items to pack", check: false }], false);

  for (const kit of plan.kits) {
    table("02   Shell inventory   /   " + kit.name + "   /   " + totalUnits(kit.shells) + " shells",
      kit.shells.map(row => ({ title: shellLabel(row.number) + (row.description ? "  ·  " + row.description : ""), count: row.qty })));
  }
  // Draw each connection in the diagram. Every row reserves a strip for
  // the fuse and a caption shared by adjacent shells on the same run.
  for (const rack of plan.racks) {
    if (!rack.cells.length) continue;
    const grid = new Map(rack.cells.map(cell => [cell.pos, cell]));
    const kits = new Map(plan.kits.map(kit => [kit.id, kit]));
    const base = "02   Rack   /   " + rack.name + "   /   " + rack.cols + " × " + rack.rows;
    const x0 = left + 19;
    const maxCols = 5;
    const bands = Math.ceil(rack.cols / maxCols);
    const perBand = Math.ceil(rack.cols / bands);
    for (let start = 0; start < rack.cols; start += perBand) {
      const cols = Math.min(perBand, rack.cols - start);
      const w = (right - x0) / cols;
      const band = bands > 1 ? "   /   Columns " + (start + 1) + "-" + (start + cols) : "";
      const label = base + band;
      const rows = Array.from({ length: rack.rows }, (_, r) => {
        const cells = Array.from({ length: cols }, (_, c) => {
          const pos = (start + c) + "_" + r;
          const cell = grid.get(pos);
          if (!cell) return { pos, lines: [] };
          const name = kits.get(cell.kit).name + (cell.number == null ? " (any)" : "  " + shellLabel(cell.number));
          return { pos, lines: wrap(name, w - 29, 9.5, true) };
        });
        const track = 11 + Math.max(1, ...cells.map(cell => cell.lines.length)) * 10.5;
        // A repeated assignment on a cell needs an additional caption lane.
        const ends = [];
        const captions = rowConnections(rack, r, start, start + cols).map(group => {
          const { first, last, link, origin } = group;
          let lane = ends.findIndex(x => x < first);
          if (lane < 0) lane = ends.length;
          ends[lane] = last;
          const lines = wrap(connectionLabel(link), (last - first + 1) * w - (origin ? 30 : 15), 9, true);
          return { ...group, lines, lane };
        });
        const heights = ends.map((_, lane) => 6 + Math.max(...captions.filter(c => c.lane === lane).map(c => c.lines.length)) * 10);
        const h = track + 4 + heights.reduce((a, b) => a + b, 0);
        return { r, cells, track, captions, heights, h };
      });
      const whole = rows.reduce((sum, row) => sum + row.h, heading(label).h + 16);
      if (whole <= end - top && y > top && y + 9 + whole > end) page();
      let i = 0;
      while (i < rows.length) {
        const head = heading(label, i > 0);
        if (y > top && y + 9 + head.h + 16 + rows[i].h > end) page();
        drawHeading(head);
        for (let c = 0; c < cols; c++) {
          text(position((start + c) + "_0").slice(0, -1), x0 + (c + .5) * w, y + 11, 9, true, dim, "center");
        }
        y += 16;
        const firstRow = i, gridTop = y;
        const points = new Map();
        while (i < rows.length && y + rows[i].h <= end) {
          const { r, cells, track, h, captions, heights } = rows[i++];
          text(r + 1, x0 - 5, y + 13, 9, true, dim, "right");
          doc.setDrawColor(rule).setLineWidth(.6).rect(x0, y, w * cols, h);
          cells.forEach(({ pos, lines }, c) => {
            const x = x0 + w * c;
            if (c) doc.setDrawColor(rule).setLineWidth(.5).line(x, y, x, y + track);
            if (!lines.length) return;
            points.set(pos, { x: x + w / 2, y: y + track, edge: x + 4 });
            box(x + 10, y + 4);
            lines.forEach((t, j) => text(t, x + 24, y + 13 + j * 10.5, 9.5, true));
          });
          captions.forEach(({ first, last, lane, origin, lines }) => {
            const x = x0 + (first - start) * w;
            const ww = (last - first + 1) * w;
            const baseline = y + track + 15 + heights.slice(0, lane).reduce((a, b) => a + b, 0);
            if (first > start) doc.setDrawColor(rule).setLineWidth(.5).line(x, y + track, x, y + h);
            const widest = Math.max(...lines.map(t => font(9, true).getTextWidth(t)));
            const tx = x + (ww - widest + (origin ? 14 : 0)) / 2;
            if (origin) box(tx - 15, baseline - 8.5);
            lines.forEach((t, j) => text(t, tx, baseline + j * 10, 9, true, dim));
          });
          y += h;
        }
        if (i === firstRow) throw new Error("Rack row is too tall for this paper size.");
        // Route turns through the reserved gutter, never across a kit name.
        // At page or column boundaries the stroke continues to the grid edge.
        for (const link of rack.links) {
          if (link.positions.length < 2) continue;
          const rgb = (link.color || "#484848").slice(1).match(/../g).map(v => Math.round(parseInt(v, 16) * .63));
          doc.setDrawColor(...rgb).setLineWidth(1.9);
          const path = link.positions;
          for (let j = 1; j < path.length; j++) {
            const a = points.get(path[j - 1]), b = points.get(path[j]);
            if (a && b) {
              if (a.y === b.y) doc.line(a.x, a.y, b.x, b.y);
              else doc.line(a.x, a.y, b.edge, a.y).line(b.edge, a.y, b.edge, b.y).line(b.edge, b.y, b.x, b.y);
            } else if (a || b) {
              const p = a || b;
              const [cx, cy] = path[a ? j : j - 1].split("_").map(Number);
              if (cx < start || cx >= start + cols) doc.line(p.x, p.y, cx < start ? x0 : right, p.y);
              else doc.line(p.x, p.y, p.edge, p.y).line(p.edge, p.y, p.edge, cy < firstRow ? gridTop : y);
            }
          }
          path.forEach((pos, n) => {
            const p = points.get(pos);
            if (!p) return;
            if (n === 0) doc.setFillColor(...rgb).circle(p.x, p.y, 3.4, "F");
            else doc.setFillColor(255).setLineWidth(1.4).circle(p.x, p.y, 2.5, "FD");
          });
        }
        if (i < rows.length) page();
      }
    }
  }
  if (!plan.kits.length && !plan.racks.some(r => r.cells.length)) {
    table("02   Racks", [{ title: "No assigned rack positions or shells", check: false }]);
  }
  for (const receiver of plan.receivers) {
    const label = [receiver.id, receiver.label].filter(Boolean).join("   /   ");
    const lights = (receiver.lights || []).map(light => ({
      prefix: "Address " + light.address, title: "Address " + light.address + "    |    " + light.name, detail: light.detail,
    }));
    table("03   Receivers   /   " + label, [...receiver.cues.map(cue => {
      const prefix = cue.zone === receiver.id ? "Cue " + cue.target : address(cue);
      return {
        prefix,
        title: prefix + "    |    " + cue.items.map(item => item.name + (item.qty > 1 ? " ×" + item.qty : "")).join("   +   "),
        detail: cue.items.map(item => item.detail).filter(Boolean).join("   /   "),
      };
    }), ...lights]);
  }
  if (!plan.receivers.length) table("03   Receivers", [{ title: "No assigned cues or lights", check: false }]);
  const pages = doc.getNumberOfPages();
  const date = new Date().toLocaleDateString("en-CA");
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    text("BACKYARD HERO    /    LOADOUT", left, 23, 9, true, dim);
    text(date, right, 23, 9, false, dim, "right");
    let title = clean(name);
    if (font(15, true).getTextWidth(title) > span) title = wrap(title, span - 16, 15, true)[0] + "...";
    text(title, left, 44, 15, true);
    doc.setLineWidth(0.65).setDrawColor(rule).line(left, end + 9, right, end + 9);
    text("Inventory   /   Racks   /   Receivers", left, end + 23, 9, false, dim);
    text("Page " + i + " of " + pages, right, end + 23, 9, true, ink, "right");
  }
  return doc;
}
