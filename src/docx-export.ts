/**
 * Markdown plan → `.docx`, built with the `docx` package so Word gets a real
 * document (styles, tables, links) instead of an HTML file with a `.doc`
 * extension. Everything here works from the same `Plan` the editor renders, so
 * what leaves the app matches what is on screen — colours, alignment and
 * tables included.
 */

import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  ImageRun,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  VerticalAlign,
  WidthType,
  type ILevelsOptions,
} from "docx";

import type { Plan, PlanBlock, Run } from "./ipc";

export interface ExportPage {
  /** Portrait box; `landscape` rotates it. */
  widthMm: number;
  heightMm: number;
  marginMm: number;
  landscape: boolean;
}

export interface DocxOptions {
  plan: Plan;
  page: ExportPage;
  /** Adds the file's name as a first-level title; off by default so the export
   *  does not repeat a heading the document already has. */
  includeTitle: boolean;
  title: string;
  /** `data:image/...` for a relative image reference, or null when unreadable. */
  loadImage: (source: string) => Promise<string | null>;
}

const BODY_FONT = {
  ascii: "Segoe UI",
  eastAsia: "微软雅黑",
  hAnsi: "Segoe UI",
  cs: "Segoe UI",
};
const MONO_FONT = {
  ascii: "Consolas",
  eastAsia: "微软雅黑",
  hAnsi: "Consolas",
  cs: "Consolas",
};

const BODY_SIZE = 21; // half-points: 10.5pt, Word's 五号
const MONO_SIZE = 18;

const HEADING_SIZE: Record<number, number> = { 1: 40, 2: 32, 3: 28, 4: 24, 5: 22, 6: 21 };
const HEADING_LEVEL = {
  1: "Heading1",
  2: "Heading2",
  3: "Heading3",
  4: "Heading4",
  5: "Heading5",
  6: "Heading6",
} as const;

const CONTENT_COLOR = "1B1B1B";
const MUTED_COLOR = "5C6169";

type Child = Paragraph | Table;

function twips(millimetres: number): number {
  return Math.round((millimetres / 25.4) * 1440);
}

/** `Marks.color` holds `#rgb` or `#rrggbb`; Word wants bare uppercase hex. */
function docxColor(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const raw = value.replace(/^#/, "").toLowerCase();
  if (!/^[0-9a-f]{3}$|^[0-9a-f]{6}$/.test(raw)) return undefined;
  const full = raw.length === 3 ? raw.split("").map((ch) => ch + ch).join("") : raw;
  return full.toUpperCase();
}

function alignment(value: string | undefined) {
  switch (value) {
    case "center":
      return AlignmentType.CENTER;
    case "right":
      return AlignmentType.RIGHT;
    case "justify":
      return AlignmentType.JUSTIFIED;
    default:
      return AlignmentType.LEFT;
  }
}

function textRunOptions(run: Run, size = BODY_SIZE) {
  const color = docxColor(run.color);
  return {
    text: run.text ?? "",
    bold: Boolean(run.bold),
    italics: Boolean(run.italic),
    strike: Boolean(run.strike),
    size,
    color: color ?? CONTENT_COLOR,
    font: BODY_FONT,
  };
}

/**
 * Inline runs. Images are skipped here — a picture cannot live inside a
 * `TextRun` — and handed back so the caller can add its own paragraph.
 */
async function inlineRuns(
  runs: Run[] | undefined,
  size: number,
  loadImage: DocxOptions["loadImage"],
  pictures: Paragraph[],
): Promise<(TextRun | ExternalHyperlink)[]> {
  const out: (TextRun | ExternalHyperlink)[] = [];
  for (const run of runs ?? []) {
    if (run.kind === "hardBreak") {
      out.push(new TextRun({ break: 1 }));
      continue;
    }
    if (run.kind === "softBreak") {
      out.push(new TextRun({ text: " ", size, font: BODY_FONT }));
      continue;
    }
    if (run.kind === "image") {
      const picture = await imageParagraph(run, loadImage);
      if (picture) pictures.push(picture);
      continue;
    }
    if (run.kind === "code") {
      out.push(
        new TextRun({
          text: run.text ?? "",
          size: Math.max(size - 1, 16),
          font: MONO_FONT,
          color: "24292F",
          shading: { type: ShadingType.CLEAR, fill: "F1F2F4", color: "auto" },
        }),
      );
      continue;
    }
    const options = textRunOptions(run, size);
    if (run.link?.href) {
      out.push(
        new ExternalHyperlink({
          link: run.link.href,
          children: [
            new TextRun({
              ...options,
              color: "0F62C9",
              underline: { type: "single", color: "0F62C9" },
            }),
          ],
        }),
      );
      continue;
    }
    out.push(new TextRun(options));
  }
  return out;
}

/** Natural size first, then shrunk to the printable width. */
async function imageParagraph(
  run: Run,
  loadImage: DocxOptions["loadImage"],
): Promise<Paragraph | null> {
  const source = run.src ?? "";
  if (!source) return null;
  const dataUrl = await loadImage(source);
  if (!dataUrl) return null;
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return null;
  const header = dataUrl.slice(0, comma);
  const type = /image\/(\w+)/.exec(header)?.[1]?.toLowerCase() ?? "png";
  const kind = type === "jpeg" ? "jpg" : type;
  if (!["png", "jpg", "gif", "bmp"].includes(kind)) return null;
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  const size = await measure(dataUrl);
  return new Paragraph({
    alignment: AlignmentType.CENTER,
    spacing: { before: 120, after: 120 },
    children: [
      new ImageRun({
        type: kind as "png" | "jpg" | "gif" | "bmp",
        data: bytes,
        transformation: size,
      }),
    ],
  });
}

function measure(dataUrl: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => {
      const max = 420;
      const scale = image.naturalWidth > max ? max / image.naturalWidth : 1;
      resolve({
        width: Math.round(image.naturalWidth * scale),
        height: Math.round(image.naturalHeight * scale),
      });
    };
    image.onerror = () => resolve({ width: 400, height: 300 });
    image.src = dataUrl;
  });
}

function codeBlock(block: PlanBlock): Paragraph[] {
  const lines = (block.text ?? "").replace(/\n$/, "").split("\n");
  return lines.map(
    (line, index) =>
      new Paragraph({
        spacing: { before: index === 0 ? 100 : 0, after: index === lines.length - 1 ? 140 : 0, line: 260 },
        shading: { type: ShadingType.CLEAR, fill: "F6F7F9", color: "auto" },
        indent: { left: 120, right: 120 },
        children: [
          new TextRun({
            text: line || " ",
            font: MONO_FONT,
            size: MONO_SIZE,
            color: "24292F",
          }),
        ],
      }),
  );
}

function taskPrefix(state: boolean | null | undefined): string {
  if (state === true) return "☑ ";
  if (state === false) return "☐ ";
  return "";
}

interface BuildState {
  /** Restarts are per list: one `instance` per ordered list keeps a second
   *  list counting from 1 instead of continuing the first. */
  ordered: number;
}

async function listParagraphs(
  block: PlanBlock,
  level: number,
  loadImage: DocxOptions["loadImage"],
  state: BuildState,
): Promise<Child[]> {
  const out: Child[] = [];
  const items = block.items ?? [];
  const tasks = block.tasks ?? [];
  const instance = block.ordered ? state.ordered : 0;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const pictures: Paragraph[] = [];
    // The first paragraph carries the bullet/numbering; a nested list or a
    // second paragraph of the same item must not repeat it.
    let first = true;
    for (const child of item) {
      if (child.type === "list") {
        if (child.ordered && level + 1 === 0) state.ordered += 1;
        out.push(...(await listParagraphs(child, level + 1, loadImage, state)));
        continue;
      }
      if (child.type === "table") {
        out.push(...(await tableParagraphs(child, loadImage)));
        continue;
      }
      if (child.type === "code") {
        out.push(...codeBlock(child));
        continue;
      }
      const runs = await inlineRuns(child.runs, BODY_SIZE, loadImage, pictures);
      if (first) runs.unshift(new TextRun({ text: taskPrefix(tasks[index]), font: BODY_FONT, size: BODY_SIZE }));
      out.push(
        new Paragraph({
          children: runs.length ? runs : [new TextRun({ text: "", size: BODY_SIZE })],
          ...(block.ordered
            ? { numbering: { reference: "vel-ordered", level, instance } }
            : { bullet: { level } }),
          ...(first ? {} : { indent: { left: 420 * (level + 1) } }),
          spacing: { after: 60, line: 300 },
        }),
      );
      out.push(...pictures.splice(0));
      first = false;
    }
    if (first) {
      // An item with no text at all still needs a bullet line.
      out.push(
        new Paragraph({
          children: [new TextRun({ text: taskPrefix(tasks[index]) || " ", size: BODY_SIZE })],
          ...(block.ordered
            ? { numbering: { reference: "vel-ordered", level, instance } }
            : { bullet: { level } }),
          spacing: { after: 60 },
        }),
      );
    }
  }
  return out;
}

async function tableParagraphs(
  block: PlanBlock,
  loadImage: DocxOptions["loadImage"],
): Promise<Child[]> {
  const header = block.header ?? [];
  const rows = block.rows ?? [];
  const align = Array.isArray(block.align) ? block.align : [];
  const columns = Math.max(header.length, ...rows.map((row) => row.length), 1);

  const cell = async (runs: Run[], column: number, head: boolean): Promise<TableCell> => {
    const pictures: Paragraph[] = [];
    const content = await inlineRuns(runs, 20, loadImage, pictures);
    const paragraphs = [
      new Paragraph({
        alignment: alignment(align[column]),
        spacing: { before: 40, after: 40, line: 260 },
        children: content.length ? content : [new TextRun({ text: "", size: 20 })],
      }),
      ...pictures,
    ];
    return new TableCell({
      children: paragraphs,
      verticalAlign: VerticalAlign.CENTER,
      shading: head ? { type: ShadingType.CLEAR, fill: "F3F4F6", color: "auto" } : undefined,
      margins: { top: 60, bottom: 60, left: 100, right: 100 },
      width: { size: 100 / columns, type: WidthType.PERCENTAGE },
    });
  };

  const tableRows: TableRow[] = [];
  if (header.length) {
    const cells: TableCell[] = [];
    for (let column = 0; column < columns; column += 1) {
      cells.push(await cell(header[column] ?? [], column, true));
    }
    tableRows.push(new TableRow({ tableHeader: true, children: cells }));
  }
  for (const row of rows) {
    const cells: TableCell[] = [];
    for (let column = 0; column < columns; column += 1) {
      cells.push(await cell(row[column] ?? [], column, false));
    }
    tableRows.push(new TableRow({ children: cells }));
  }
  return [
    new Table({
      rows: tableRows,
      width: { size: 100, type: WidthType.PERCENTAGE },
      borders: {
        top: { style: BorderStyle.SINGLE, size: 4, color: "D8DBE0" },
        bottom: { style: BorderStyle.SINGLE, size: 4, color: "D8DBE0" },
        left: { style: BorderStyle.SINGLE, size: 4, color: "D8DBE0" },
        right: { style: BorderStyle.SINGLE, size: 4, color: "D8DBE0" },
        insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: "E3E5E9" },
        insideVertical: { style: BorderStyle.SINGLE, size: 4, color: "E3E5E9" },
      },
    }),
    new Paragraph({ spacing: { after: 120 }, children: [] }),
  ];
}

async function quoteParagraphs(
  block: PlanBlock,
  loadImage: DocxOptions["loadImage"],
  state: BuildState,
): Promise<Child[]> {
  const out: Child[] = [];
  for (const child of block.blocks ?? []) {
    if (child.type !== "paragraph") {
      // A list or a code block inside a quote keeps its own shape; only plain
      // paragraphs get the indent-and-rule treatment.
      out.push(...(await blockParagraphs(child, loadImage, state)));
      continue;
    }
    const pictures: Paragraph[] = [];
    const runs = await inlineRuns(child.runs, BODY_SIZE, loadImage, pictures);
    if (!runs.length) continue;
    out.push(
      new Paragraph({
        children: runs,
        indent: { left: 360 },
        spacing: { after: 80, line: 300 },
        border: {
          left: { style: BorderStyle.SINGLE, size: 12, color: "D7DAE0", space: 10 },
        },
      }),
    );
    out.push(...pictures);
  }
  if (!out.length) {
    // Keep the block's vertical rhythm even when it only held formatting.
    out.push(new Paragraph({ children: [], spacing: { after: 80 } }));
  }
  return out;
}

async function blockParagraphs(
  block: PlanBlock,
  loadImage: DocxOptions["loadImage"],
  state: BuildState,
): Promise<Child[]> {
  switch (block.type) {
    case "heading": {
      const level = Math.min(Math.max(block.level ?? 1, 1), 6);
      const pictures: Paragraph[] = [];
      const runs = await inlineRuns(block.runs, HEADING_SIZE[level], loadImage, pictures);
      const paragraph = new Paragraph({
        heading: HEADING_LEVEL[level as 1],
        alignment: alignment(typeof block.align === "string" ? block.align : undefined),
        spacing: { before: level <= 2 ? 320 : 240, after: 120, line: 300 },
        keepNext: true,
        children: runs,
      });
      return [paragraph, ...pictures];
    }
    case "paragraph": {
      const pictures: Paragraph[] = [];
      const runs = await inlineRuns(block.runs, BODY_SIZE, loadImage, pictures);
      const paragraph = new Paragraph({
        alignment: alignment(typeof block.align === "string" ? block.align : undefined),
        spacing: { after: 140, line: 320 },
        children: runs,
      });
      return [paragraph, ...pictures];
    }
    case "quote":
      return quoteParagraphs(block, loadImage, state);
    case "list":
      if (block.ordered) state.ordered += 1;
      return listParagraphs(block, 0, loadImage, state);
    case "table":
      return tableParagraphs(block, loadImage);
    case "code":
      return codeBlock(block);
    case "hr":
      return [
        new Paragraph({
          spacing: { before: 160, after: 160 },
          border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: "DDE0E5", space: 1 } },
          children: [],
        }),
      ];
    case "raw": {
      if (block.hidden) return [];
      if (block.preview?.blocks.length) {
        const out: Child[] = [];
        for (const child of block.preview.blocks) {
          out.push(...(await blockParagraphs(child, loadImage, state)));
        }
        return out;
      }
      return codeBlock(block);
    }
    default:
      return [];
  }
}

function orderedNumbering() {
  // Word reads the level's text as `%1.` — one placeholder per level — so the
  // indentation and the hanging indent have to be spelled out for all nine.
  const levels: ILevelsOptions[] = Array.from({ length: 9 }, (_, level) => ({
    level,
    format: "decimal",
    text: `%${level + 1}.`,
    alignment: AlignmentType.START,
    style: {
      paragraph: {
        indent: { left: 420 * (level + 1), hanging: 300 },
      },
    },
  }));
  return { config: [{ reference: "vel-ordered", levels }] };
}

export async function buildDocx(options: DocxOptions): Promise<string> {
  const children: Child[] = [];
  if (options.includeTitle && options.title) {
    children.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 360 },
        children: [
          new TextRun({
            text: options.title,
            bold: true,
            size: 44,
            color: CONTENT_COLOR,
            font: BODY_FONT,
          }),
        ],
      }),
    );
  }
  const state: BuildState = { ordered: 0 };
  for (const block of options.plan.blocks) {
    children.push(...(await blockParagraphs(block, options.loadImage, state)));
  }
  const width = twips(options.page.widthMm);
  const height = twips(options.page.heightMm);
  const margin = twips(options.page.marginMm);
  const document = new Document({
    creator: "Quire",
    title: options.title || "Quire 文档",
    numbering: orderedNumbering(),
    styles: {
      default: {
        document: {
          run: { font: BODY_FONT, size: BODY_SIZE, color: CONTENT_COLOR },
          paragraph: { spacing: { line: 320, after: 140 } },
        },
        heading1: {
          run: { font: BODY_FONT, size: HEADING_SIZE[1], bold: true, color: "111214" },
          paragraph: { spacing: { before: 320, after: 140 } },
        },
        heading2: {
          run: { font: BODY_FONT, size: HEADING_SIZE[2], bold: true, color: "111214" },
          paragraph: { spacing: { before: 300, after: 120 } },
        },
        heading3: {
          run: { font: BODY_FONT, size: HEADING_SIZE[3], bold: true, color: "17191C" },
          paragraph: { spacing: { before: 260, after: 100 } },
        },
        heading4: {
          run: { font: BODY_FONT, size: HEADING_SIZE[4], bold: true, color: MUTED_COLOR },
        },
        heading5: {
          run: { font: BODY_FONT, size: HEADING_SIZE[5], bold: true, color: MUTED_COLOR },
        },
        heading6: {
          run: { font: BODY_FONT, size: HEADING_SIZE[6], bold: true, color: MUTED_COLOR },
        },
      },
    },
    sections: [
      {
        properties: {
          page: {
            size: {
              width,
              height,
              orientation: options.page.landscape ? "landscape" : "portrait",
            },
            margin: { top: margin, bottom: margin, left: margin, right: margin },
          },
        },
        children,
      },
    ],
  });
  return Packer.toBase64String(document);
}
