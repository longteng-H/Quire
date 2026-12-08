/**
 * Column/row chooser for inserting a table.
 *
 * A GFM table needs a header row, so the grid asks for data rows and adds the
 * header on top: a 3 × 2 pick produces three columns and one header plus two
 * body rows.
 */

const MAX = 8;

let panel: HTMLElement | null = null;
let dismiss: ((event: Event) => void) | null = null;

export function closeTablePicker(): void {
  if (dismiss) {
    window.removeEventListener("mousedown", dismiss, true);
    window.removeEventListener("keydown", dismiss, true);
    dismiss = null;
  }
  panel?.remove();
  panel = null;
}

export function openTablePicker(options: {
  x: number;
  y: number;
  onPick: (cols: number, rows: number) => void;
}): void {
  closeTablePicker();

  const root = document.createElement("div");
  root.className = "vel-gridpicker";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-label", "插入表格");

  const caption = document.createElement("div");
  caption.className = "vel-gridpicker__caption";
  caption.textContent = "插入表格";

  const grid = document.createElement("div");
  grid.className = "vel-gridpicker__grid";

  let cols = 0;
  let rows = 0;
  const cells: HTMLElement[] = [];

  const highlight = (nextCols: number, nextRows: number): void => {
    cols = nextCols;
    rows = nextRows;
    for (const cell of cells) {
      const on = Number(cell.dataset.col) <= cols && Number(cell.dataset.row) <= rows;
      cell.dataset.on = String(on);
    }
    // The grid counts body rows; the header is added on top, so the caption
    // names the row count the user will actually see.
    caption.textContent = cols && rows ? `插入 ${cols} × ${rows + 1} 表格` : "插入表格";
  };

  for (let row = 1; row <= MAX; row += 1) {
    for (let col = 1; col <= MAX; col += 1) {
      const cell = document.createElement("button");
      cell.type = "button";
      cell.className = "vel-gridpicker__cell";
      cell.dataset.col = String(col);
      cell.dataset.row = String(row);
      cell.setAttribute("aria-label", `${col} 列 ${row} 行`);
      cell.addEventListener("pointerenter", () => highlight(col, row));
      cell.addEventListener("click", () => {
        closeTablePicker();
        options.onPick(col, row);
      });
      cells.push(cell);
      grid.appendChild(cell);
    }
  }

  root.append(caption, grid);
  document.body.appendChild(root);
  panel = root;

  const box = root.getBoundingClientRect();
  const left = Math.min(Math.max(8, options.x - box.width / 2), window.innerWidth - box.width - 8);
  const top =
    options.y - box.height - 10 < 8
      ? Math.min(options.y + 22, window.innerHeight - box.height - 8)
      : options.y - box.height - 10;
  root.style.left = `${Math.max(8, left)}px`;
  root.style.top = `${Math.max(8, top)}px`;

  dismiss = (event: Event) => {
    if (event instanceof KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeTablePicker();
      }
      return;
    }
    if (panel && event.target instanceof Node && panel.contains(event.target)) return;
    closeTablePicker();
  };
  window.addEventListener("mousedown", dismiss, true);
  window.addEventListener("keydown", dismiss, true);
}
