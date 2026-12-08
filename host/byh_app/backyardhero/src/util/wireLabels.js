// Printable fold-over wire labels for the show loadout.
//
// Each label is 2" x 0.375": left half = receiver:cue, a dashed fold line, right
// half = what's connected. Labels tile edge-to-edge on US Letter (4 x 27 = 108
// per sheet) with shared solid borders as cut lines.

export const LABEL_WIDTH_IN = 2;
export const LABEL_HEIGHT_IN = 0.375;
const PAGE_MARGIN_IN = 0.25;
const COLS = 4; // 4 * 2" = 8" of the 8" usable width
const ROWS_PER_PAGE = 27; // 27 * 0.375" = 10.125" (of 10.5" usable; slack keeps borders from spilling a row)

const escapeHtml = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** Short "what's connected" text for one show item on a cue. */
export function describeCueItem(item, segText) {
  if (!item) return "";
  const parts = [item.name || "(unnamed)"];
  if (Number.isFinite(item.multiple) && item.multiple > 1) parts.push(`x${item.multiple}`);
  if (segText) parts.push(`(${segText})`);
  return parts.join(" ");
}

/**
 * @param {Array<{rx: string, cue: string|number, desc: string, rxLabel?: string}>} labels
 *   rxLabel: the receiver's friendly name, printed small under receiver:cue
 * @param {string} title  shown only in the browser tab / print header
 */
export function buildWireLabelsHtml(labels, title = "Wire Labels") {
  const pages = [];
  const perPage = COLS * ROWS_PER_PAGE;
  for (let i = 0; i < Math.max(labels.length, 1); i += perPage) {
    pages.push(labels.slice(i, i + perPage));
  }

  const cell = (l) =>
    l
      ? `<td><div class="lbl"><div class="id"><span class="rc">${escapeHtml(l.rx)}<span class="sep">:</span>${escapeHtml(l.cue)}</span>${l.rxLabel ? `<span class="rname">${escapeHtml(l.rxLabel)}</span>` : ""}</div><div class="desc"><span>${escapeHtml(l.desc)}</span></div></div></td>`
      : `<td class="empty"></td>`;

  const pageHtml = pages
    .map((pageLabels) => {
      const rows = [];
      for (let r = 0; r < Math.ceil(pageLabels.length / COLS); r++) {
        const cells = [];
        for (let c = 0; c < COLS; c++) cells.push(cell(pageLabels[r * COLS + c]));
        rows.push(`<tr>${cells.join("")}</tr>`);
      }
      return `<table class="sheet">${rows.join("")}</table>`;
    })
    .join("");

  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
  @page { size: letter portrait; margin: ${PAGE_MARGIN_IN}in; }
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  html, body { margin: 0; padding: 0; background: #fff; color: #000; }
  body { font-family: -apple-system, "Helvetica Neue", Arial, sans-serif; }
  table.sheet {
    border-collapse: collapse;
    table-layout: fixed;
    width: ${COLS * LABEL_WIDTH_IN}in;
    break-after: page;
    page-break-after: always;
  }
  table.sheet:last-of-type { break-after: auto; page-break-after: auto; }
  td {
    width: ${LABEL_WIDTH_IN}in;
    height: ${LABEL_HEIGHT_IN}in;
    padding: 0;
    border: 1px solid #000;
    overflow: hidden;
  }
  td.empty { border-color: #ccc; }
  .lbl { display: flex; width: 100%; height: ${LABEL_HEIGHT_IN}in; }
  .lbl > div {
    width: 50%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    text-align: center;
    overflow: hidden;
    padding: 0 0.04in;
  }
  /* Fold line: where the label wraps around the wire. */
  .id {
    border-right: 1px dashed #000;
    flex-direction: column;
  }
  .id > span { display: block; width: 100%; overflow: hidden; white-space: nowrap; }
  .rc {
    font-family: ui-monospace, Menlo, Consolas, monospace;
    font-weight: 700;
    font-size: 10pt;
    line-height: 1.1;
    letter-spacing: -0.02em;
  }
  .rc .sep { margin: 0 0.01in; }
  .rname { font-size: 5.5pt; line-height: 1.1; text-overflow: ellipsis; }
  .desc { font-size: 6.5pt; line-height: 1.15; }
  .desc span {
    display: -webkit-box;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
    word-break: break-word;
  }
</style></head>
<body>
${pageHtml}
<script>
  // Shrink receiver:cue text until it fits its half.
  document.querySelectorAll('.rc').forEach(function (el) {
    var size = 10;
    while (el.scrollWidth > el.clientWidth && size > 5) { size -= 0.5; el.style.fontSize = size + 'pt'; }
  });
  window.addEventListener('load', function () { setTimeout(function () { window.print(); }, 150); });
</script>
</body></html>`;
}
