/**
 * Export dialog and the run that follows it: pick a format and a page box, then
 * either pack a `.docx` or hand the window to WebView2's PDF printer.
 *
 * The dialog owns no document state. `collect()` returns the markdown the editor
 * would save, so an export never ships a stale render just because the last
 * keystroke is still only in the DOM.
 *
 * Layout: settings on the left, a live sheet on the right. The sheet is drawn
 * from the same numbers the print call gets, so the ratio and the margin band in
 * the preview are the ones that end up on paper.
 */

import { buildDocx, type ExportPage } from "./docx-export";
import { api, isOk, type Plan } from "./ipc";

export type ExportFormat = "docx" | "pdf";

interface PaperPreset {
  id: string;
  label: string;
  /** Portrait dimensions in millimetres. */
  width: number;
  height: number;
}

interface MarginPreset {
  id: string;
  label: string;
  value: number;
}

/** Page geometry after the preset/custom choice has been resolved. */
interface PageBox {
  name: string;
  width: number;
  height: number;
  margin: number;
}

const CUSTOM = "custom";
const MIN_MM = 20;
const MAX_MM = 1200;

/** ISO A/B, the North American sizes, and the two Chinese 开本 that show up in
 *  print work. Anything else is covered by the custom entry below. */
const PAPERS: PaperPreset[] = [
  { id: "a3", label: "A3 · 297 × 420 毫米", width: 297, height: 420 },
  { id: "a4", label: "A4 · 210 × 297 毫米", width: 210, height: 297 },
  { id: "a5", label: "A5 · 148 × 210 毫米", width: 148, height: 210 },
  { id: "a6", label: "A6 · 105 × 148 毫米", width: 105, height: 148 },
  { id: "b4", label: "B4 · 250 × 353 毫米", width: 250, height: 353 },
  { id: "b5", label: "B5 · 176 × 250 毫米", width: 176, height: 250 },
  { id: "b6", label: "B6 · 125 × 176 毫米", width: 125, height: 176 },
  { id: "letter", label: "Letter · 216 × 279 毫米", width: 215.9, height: 279.4 },
  { id: "legal", label: "Legal · 216 × 356 毫米", width: 215.9, height: 355.6 },
  { id: "tabloid", label: "Tabloid · 279 × 432 毫米", width: 279.4, height: 431.8 },
  { id: "executive", label: "Executive · 184 × 267 毫米", width: 184.15, height: 266.7 },
  { id: "kai16", label: "16 开 · 185 × 260 毫米", width: 185, height: 260 },
  { id: "kai32", label: "32 开 · 130 × 184 毫米", width: 130, height: 184 },
];

const MARGINS: MarginPreset[] = [
  { id: "normal", label: "常规 · 25.4 毫米", value: 25.4 },
  { id: "narrow", label: "窄 · 12.7 毫米", value: 12.7 },
  { id: "wide", label: "宽 · 31.8 毫米", value: 31.8 },
];

const FORMATS: { label: string; value: ExportFormat }[] = [
  { label: "Word (.docx)", value: "docx" },
  { label: "PDF", value: "pdf" },
];

export interface ExportContext {
  /** File name with its extension, used for the default export name. */
  name: string;
  /** Directory holding the document, used as the dialog's starting folder. */
  folder: string;
  /** Markdown as it would be saved, or null when the document cannot be read. */
  collect: () => Promise<string | null>;
  loadImage: (source: string) => Promise<string | null>;
  notify: (message: string) => void;
  /** Puts the editor into the rendered view when the export needs one, and
   *  hands back how to undo that afterwards. */
  prepare?: () => Promise<() => void>;
}

interface Choice {
  format: ExportFormat;
  paper: string;
  customWidth: number;
  customHeight: number;
  margin: string;
  customMargin: number;
  landscape: boolean;
  includeTitle: boolean;
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function caption(text: string): HTMLDivElement {
  const node = element("div", "vel-choice__caption");
  node.textContent = text;
  return node;
}

function unit(text: string): HTMLSpanElement {
  const node = element("span", "vel-choice__unit");
  node.textContent = text;
  return node;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function format(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/** Preset or typed size, with a margin that always leaves a printable core. */
function resolvePage(choice: Choice): PageBox {
  const preset = PAPERS.find((paper) => paper.id === choice.paper);
  const width = preset ? preset.width : clamp(choice.customWidth, MIN_MM, MAX_MM);
  const height = preset ? preset.height : clamp(choice.customHeight, MIN_MM, MAX_MM);
  const typed = choice.margin === CUSTOM
    ? clamp(choice.customMargin, 0, Math.min(width, height) / 2 - 1)
    : MARGINS.find((margin) => margin.id === choice.margin)?.value ?? 25.4;
  const margin = Math.max(0, Math.min(typed, Math.min(width, height) / 2 - 1));
  return {
    name: preset ? preset.label.split(" · ")[0] : "自定义",
    width,
    height,
    margin,
  };
}

export function openExportDialog(context: ExportContext): Promise<void> {
  return new Promise((resolve) => {
    const scrim = document.getElementById("scrim");
    const doc = document.getElementById("doc-render");
    if (!scrim) {
      resolve();
      return;
    }
    const base = context.name.replace(/\.[^.]+$/, "");
    const choice: Choice = {
      format: "docx",
      paper: "a4",
      customWidth: 210,
      customHeight: 297,
      margin: "normal",
      customMargin: 25.4,
      landscape: false,
      includeTitle: false,
    };

    scrim.replaceChildren();
    scrim.hidden = false;

    const card = element("section", "vel-export");
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-labelledby", "export-title");

    const header = element("header", "vel-settings__header");
    const titles = element("div");
    const title = element("h2");
    title.id = "export-title";
    title.textContent = "导出";
    const subtitle = element("p", "vel-settings__subtitle");
    subtitle.textContent = base;
    titles.append(title, subtitle);
    const close = element("button", "vel-settings__close");
    close.type = "button";
    close.textContent = "×";
    close.title = "关闭 (Esc)";
    close.setAttribute("aria-label", "关闭导出");
    header.append(titles, close);

    const body = element("div", "vel-export__body");
    const form = element("div", "vel-export__form");

    // Controls that have to follow the model when one row changes another (a
    // preset switching to custom, for instance) register here.
    const pillRows: { row: HTMLElement; current: () => string }[] = [];
    const selectRows: { select: HTMLSelectElement; current: () => string }[] = [];

    const pillRow = (
      label: string,
      options: { label: string; value: string }[],
      current: () => string,
      pick: (value: string) => void,
    ) => {
      const row = element("div", "vel-choice");
      row.setAttribute("role", "radiogroup");
      row.setAttribute("aria-label", label);
      row.appendChild(caption(label));
      for (const option of options) {
        const pill = element("button", "vel-pill");
        pill.type = "button";
        pill.textContent = option.label;
        pill.dataset.value = option.value;
        pill.setAttribute("role", "radio");
        pill.addEventListener("click", () => {
          pick(option.value);
          paint();
        });
        row.appendChild(pill);
      }
      pillRows.push({ row, current });
      return row;
    };

    const selectRow = (
      label: string,
      options: { label: string; value: string }[],
      current: () => string,
      pick: (value: string) => void,
    ) => {
      const row = element("div", "vel-choice");
      row.appendChild(caption(label));
      const wrap = element("div", "vel-select");
      const select = element("select");
      select.setAttribute("aria-label", label);
      for (const option of options) {
        const item = element("option");
        item.value = option.value;
        item.textContent = option.label;
        select.appendChild(item);
      }
      select.value = current();
      select.addEventListener("change", () => {
        pick(select.value);
        paint();
      });
      wrap.append(select, element("span", "vel-select__chevron"));
      row.appendChild(wrap);
      selectRows.push({ select, current });
      return row;
    };

    const numberField = (
      get: () => number,
      min: number,
      max: number,
      apply: (value: number) => void,
    ): HTMLInputElement => {
      const field = element("input", "vel-input--num");
      field.type = "number";
      field.inputMode = "decimal";
      field.min = String(min);
      field.max = String(max);
      field.step = "0.1";
      field.value = format(get());
      field.addEventListener("input", () => {
        const parsed = Number.parseFloat(field.value);
        if (!Number.isFinite(parsed)) return;
        // Clamp the model, not the text: typing "1" on the way to "10" would
        // otherwise be rewritten under the caret.
        apply(clamp(parsed, min, max));
        paint();
      });
      // Losing focus is when an out-of-range or half-typed value snaps back.
      // `change` is a backstop: it also fires on commit, and focus/blur events
      // are not always delivered when the window itself is in the background.
      const settle = () => {
        const parsed = Number.parseFloat(field.value);
        const settled = Number.isFinite(parsed) ? clamp(parsed, min, max) : get();
        field.value = format(settled);
        apply(settled);
        paint();
      };
      field.addEventListener("blur", settle);
      field.addEventListener("change", settle);
      return field;
    };

    form.appendChild(
      pillRow(
        "格式",
        FORMATS,
        () => choice.format,
        (value) => {
          choice.format = value as ExportFormat;
        },
      ),
    );

    form.appendChild(
      selectRow(
        "纸张",
        [
          ...PAPERS.map((paper) => ({ label: paper.label, value: paper.id })),
          { label: "自定义尺寸…", value: CUSTOM },
        ],
        () => choice.paper,
        (value) => {
          // Switching to custom starts from whatever is on screen, so the sheet
          // does not jump to a placeholder size.
          if (value === CUSTOM) {
            const current = resolvePage(choice);
            choice.customWidth = current.width;
            choice.customHeight = current.height;
          }
          choice.paper = value;
        },
      ),
    );

    const widthField = numberField(
      () => choice.customWidth,
      MIN_MM,
      MAX_MM,
      (value) => {
        choice.customWidth = value;
      },
    );
    const heightField = numberField(
      () => choice.customHeight,
      MIN_MM,
      MAX_MM,
      (value) => {
        choice.customHeight = value;
      },
    );
    const sizeRow = element("div", "vel-choice__sub");
    sizeRow.append(
      unit("宽"),
      widthField,
      unit("×"),
      unit("高"),
      heightField,
      unit("毫米"),
    );
    form.appendChild(sizeRow);

    form.appendChild(
      pillRow(
        "方向",
        [
          { label: "纵向", value: "portrait" },
          { label: "横向", value: "landscape" },
        ],
        () => (choice.landscape ? "landscape" : "portrait"),
        (value) => {
          choice.landscape = value === "landscape";
        },
      ),
    );

    form.appendChild(
      selectRow(
        "页边距",
        [
          ...MARGINS.map((margin) => ({ label: margin.label, value: margin.id })),
          { label: "自定义…", value: CUSTOM },
        ],
        () => choice.margin,
        (value) => {
          if (value === CUSTOM) choice.customMargin = resolvePage(choice).margin;
          choice.margin = value;
        },
      ),
    );

    const marginField = numberField(
      () => choice.customMargin,
      0,
      100,
      (value) => {
        choice.customMargin = value;
      },
    );
    const marginRow = element("div", "vel-choice__sub");
    marginRow.append(marginField, unit("毫米"));
    form.appendChild(marginRow);

    const titleRow = element("div", "vel-choice vel-choice--switch");
    titleRow.appendChild(caption("文档标题"));
    const toggle = element("button", "vel-switch");
    toggle.type = "button";
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-label", "在开头加上文档标题");
    toggle.appendChild(element("span", "vel-switch__knob"));
    toggle.addEventListener("click", () => {
      choice.includeTitle = !choice.includeTitle;
      toggle.setAttribute("aria-checked", String(choice.includeTitle));
    });
    toggle.setAttribute("aria-checked", "false");
    titleRow.appendChild(toggle);
    form.appendChild(titleRow);

    const errorLine = element("p", "vel-export__error");
    errorLine.hidden = true;
    form.appendChild(errorLine);

    // ---------------------------------------------------------------- preview

    const preview = element("aside", "vel-export__preview");
    const previewLabel = element("div", "vel-preview__label");
    previewLabel.textContent = "预览";
    const stage = element("div", "vel-preview__stage");
    const sheet = element("div", "vel-preview__sheet");
    const area = element("div", "vel-preview__area");
    area.append(
      element("div", "vel-preview__line vel-preview__line--title"),
      element("div", "vel-preview__text"),
    );
    sheet.appendChild(area);
    stage.appendChild(sheet);
    const meta = element("p", "vel-preview__meta");
    const hint = element("p", "vel-preview__hint");
    preview.append(previewLabel, stage, meta, hint);

    const paintPreview = () => {
      const page = resolvePage(choice);
      const paperWidth = choice.landscape ? page.height : page.width;
      const paperHeight = choice.landscape ? page.width : page.height;
      const availableWidth = stage.clientWidth - 12;
      const availableHeight = stage.clientHeight - 12;
      let width = availableWidth;
      let height = width / (paperWidth / paperHeight);
      if (availableWidth > 0 && availableHeight > 0) {
        if (height > availableHeight) {
          height = availableHeight;
          width = height * (paperWidth / paperHeight);
        }
        sheet.style.width = `${Math.round(width)}px`;
        sheet.style.height = `${Math.round(height)}px`;
      }
      // Percentage padding resolves against the *containing block*, so it would
      // be measured off the stage rather than the sheet; the band is converted
      // to pixels from the sheet's own width here.
      const band = (page.margin / paperWidth) * width;
      sheet.style.padding = `${Math.max(0, Math.round(band))}px`;
      meta.textContent = `${format(paperWidth)} × ${format(paperHeight)} 毫米 · 页边距 ${format(page.margin)} 毫米`;
      hint.textContent = choice.format === "docx"
        ? "Word 中可继续编辑，标题、表格与文字颜色都会保留。"
        : `文字保持可选，约 ${estimatePages(doc, paperWidth - page.margin * 2, paperHeight - page.margin * 2)} 页。`;
    };

    const paint = () => {
      for (const { select, current } of selectRows) select.value = current();
      for (const { row, current } of pillRows) {
        for (const pill of row.querySelectorAll<HTMLButtonElement>(".vel-pill")) {
          pill.setAttribute("aria-checked", String(pill.dataset.value === current()));
        }
      }
      sizeRow.hidden = choice.paper !== CUSTOM;
      marginRow.hidden = choice.margin !== CUSTOM;
      // Only echo the model into a field the user is not typing in.
      if (document.activeElement !== widthField) widthField.value = format(choice.customWidth);
      if (document.activeElement !== heightField) heightField.value = format(choice.customHeight);
      if (document.activeElement !== marginField) marginField.value = format(choice.customMargin);
      paintPreview();
    };

    body.append(form, preview);

    const footer = element("footer", "vel-settings__footer");
    const cancel = element("button", "vel-btn vel-btn--tertiary");
    cancel.type = "button";
    cancel.textContent = "取消";
    const confirm = element("button", "vel-btn vel-btn--primary");
    confirm.type = "button";
    confirm.textContent = "导出";
    footer.append(cancel, confirm);

    let busy = false;
    const closeDialog = () => {
      scrim.hidden = true;
      scrim.replaceChildren();
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", paintPreview);
    };
    const dismiss = () => {
      if (busy) return;
      closeDialog();
      resolve();
    };

    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      }
      // Only the primary button answers Enter; anywhere else the key belongs
      // to whichever control has focus.
      if (event.key === "Enter" && !busy && document.activeElement === confirm) {
        event.preventDefault();
        void run();
      }
    };
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", paintPreview);
    cancel.addEventListener("click", dismiss);
    close.addEventListener("click", dismiss);

    const run = async () => {
      if (busy) return;
      busy = true;
      // The fields may still hold a half-typed number; the payload comes from
      // the model, so bring the display back in line first.
      paint();
      confirm.disabled = true;
      cancel.disabled = true;
      confirm.textContent = "导出中…";
      errorLine.hidden = true;
      try {
        const message = await exportNow(choice, context);
        if (message) {
          closeDialog();
          context.notify(message);
          resolve();
          return;
        }
      } catch (error) {
        // Staying open is the point: the dialog still holds the chosen paper,
        // so a cancelled file dialog or a failed write costs one click, not the
        // whole setup.
        errorLine.textContent = error instanceof Error ? error.message : String(error);
        errorLine.hidden = false;
      }
      busy = false;
      confirm.disabled = false;
      cancel.disabled = false;
      confirm.textContent = "导出";
    };
    confirm.addEventListener("click", () => void run());

    card.append(header, body, footer);
    scrim.appendChild(card);
    paint();
    // The stage has no size until the dialog is in the document; measure again
    // once the browser has laid it out.
    requestAnimationFrame(paintPreview);
    confirm.focus();
  });
}

/**
 * Rough page count: the document's rendered height, scaled by how much the
 * narrower printable width reflows it, against the printable height. The real
 * pagination happens in the printer; this only makes the paper choice concrete.
 */
function estimatePages(
  doc: HTMLElement | null,
  printableWidthMm: number,
  printableHeightMm: number,
): number {
  if (!doc || printableWidthMm <= 0 || printableHeightMm <= 0) return 1;
  const rect = doc.getBoundingClientRect();
  const usable = printableHeightMm * (96 / 25.4);
  const target = printableWidthMm * (96 / 25.4);
  const current = rect.width || target;
  const reflowed = rect.height * Math.max(1, current / Math.max(target, 1));
  return Math.max(1, Math.round(reflowed / Math.max(usable, 1)));
}

async function exportNow(choice: Choice, context: ExportContext): Promise<string | null> {
  const extension = choice.format === "pdf" ? "pdf" : "docx";
  const base = context.name.replace(/\.[^.]+$/, "");
  const picked = await api.pickExportPath(`${base}.${extension}`, extension, context.folder);
  if (!isOk(picked)) {
    if (picked.code === "CANCELLED") return null;
    throw new Error(picked.message);
  }
  const markdown = await context.collect();
  if (markdown === null) throw new Error("无法读取当前文档内容。");
  const planned = await api.plan(markdown);
  if (!isOk(planned)) throw new Error(planned.message);
  const resolved = resolvePage(choice);
  const page: ExportPage = {
    widthMm: resolved.width,
    heightMm: resolved.height,
    marginMm: resolved.margin,
    landscape: choice.landscape,
  };

  if (choice.format === "docx") {
    const data = await buildDocx({
      plan: planned.plan as Plan,
      page,
      includeTitle: choice.includeTitle,
      title: base,
      loadImage: context.loadImage,
    });
    const written = await api.exportDocx(picked.path, data);
    if (!isOk(written)) throw new Error(written.message);
    return `已导出 ${extension.toUpperCase()}：${picked.path}`;
  }

  // The print stylesheet only applies under `@media print`, which is the media
  // type WebView2 renders for the PDF.
  // The printer photographs what is on screen, so a source-mode editor would
  // come out blank; switch to the rendered view and put it back afterwards.
  const restore = (await context.prepare?.()) ?? (() => {});
  try {
    // Two frames: one for the view switch to render, one for the layout to
    // settle before the printer reads it.
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    const printed = await api.exportPdf(picked.path, page);
    if (!isOk(printed)) throw new Error(printed.message);
  } finally {
    restore();
  }
  return `已导出 PDF：${picked.path}`;
}
