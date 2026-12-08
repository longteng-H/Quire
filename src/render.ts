import { codeTokens, type TokenKind } from "./highlight";
import { setHighlight, supportsHighlights } from "./css-highlight";
import { api, type Plan, type PlanBlock, type Run } from "./ipc";

const HAN = /\p{Script=Han}/u;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  attrs?: Record<string, string>,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (attrs) for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

function inlineText(runs: Run[] | undefined): string {
  if (!runs) return "";
  return runs
    .map((run) => {
      if (run.kind === "image") return run.alt ?? "";
      if (run.kind === "hardBreak" || run.kind === "softBreak") return "\n";
      return run.text ?? "";
    })
    .join("");
}

function needsHanIndent(block: PlanBlock): boolean {
  if (block.type !== "paragraph") return false;
  const text = inlineText(block.runs);
  if (!text || /^\s/.test(text)) return false;
  return HAN.test(text);
}

/** Wraps a run in the same DOM the extraction pass understands. */
export function appendRuns(parent: Node, runs: Run[] | undefined): void {
  if (!runs) return;
  for (const run of runs) {
    if (run.kind === "hardBreak") {
      parent.appendChild(document.createElement("br"));
      continue;
    }
    if (run.kind === "softBreak") {
      parent.appendChild(document.createTextNode("\n"));
      continue;
    }
    if (run.kind === "image") {
      const img = el("img", "vel-image", { "data-src": run.src ?? "", alt: run.alt ?? "" });
      img.dataset.alt = run.alt ?? "";
      if (run.title) img.title = run.title;
      img.loading = "eager";
      parent.appendChild(img);
      continue;
    }
    let node: Node = document.createTextNode(run.text ?? "");
    if (run.kind === "code") {
      const code = el("code", "vel-inline-code");
      code.textContent = run.text ?? "";
      node = code;
    }
    if (run.strike) {
      const wrap = el("s");
      wrap.appendChild(node);
      node = wrap;
    }
    if (run.italic) {
      const wrap = el("em");
      wrap.appendChild(node);
      node = wrap;
    }
    if (run.bold) {
      const wrap = el("strong");
      wrap.appendChild(node);
      node = wrap;
    }
    if (run.color) {
      const wrap = el("span");
      (wrap as HTMLElement).style.color = run.color;
      wrap.appendChild(node);
      node = wrap;
    }
    if (run.link) {
      const anchor = el("a", "vel-link");
      anchor.dataset.href = run.link.href;
      if (run.link.title) anchor.title = run.link.title;
      anchor.appendChild(node);
      node = anchor;
    }
    parent.appendChild(node);
  }
}

function blockAttrs(block: PlanBlock, extra: Record<string, string> = {}): Record<string, string> {
  const attrs: Record<string, string> = { "data-block": block.type, ...extra };
  if (typeof block.align === "string" && block.align !== "none") attrs["data-align"] = block.align;
  return attrs;
}

function renderBlock(block: PlanBlock): HTMLElement {
  switch (block.type) {
    case "paragraph": {
      const p = el("p", "vel-p", blockAttrs(block));
      if (needsHanIndent(block)) p.classList.add("vel-p--han");
      appendRuns(p, block.runs);
      return p;
    }
    case "heading": {
      const level = Math.min(Math.max(block.level ?? 1, 1), 6);
      const h = el(`h${level}` as "h1", `vel-h vel-h--${level}`, blockAttrs(block, { "data-level": String(level) }));
      appendRuns(h, block.runs);
      return h;
    }
    case "quote": {
      const quote = el("blockquote", "vel-quote", blockAttrs(block));
      for (const child of block.blocks ?? []) quote.appendChild(renderBlock(child));
      return quote;
    }
    case "list": {
      const list = el("ul", "vel-list", blockAttrs(block, {
        "data-ordered": String(Boolean(block.ordered)),
        "data-start": String(block.start ?? 1),
        "data-delimiter": block.delimiter ?? ".",
        "data-loose": String(Boolean(block.loose)),
      }));
      const items = block.items ?? [];
      const tasks = block.tasks ?? [];
      items.forEach((item, index) => {
        const task = tasks[index];
        const li = el("li", "vel-list__item", {
          "data-block": "list-item",
          "data-task": task === true ? "checked" : task === false ? "unchecked" : "none",
          "data-index": String(index),
        });
        const marker = el("span", "vel-list__marker", { contenteditable: "false", "aria-hidden": "true" });
        if (task === true || task === false) {
          marker.classList.add("vel-list__marker--task");
          marker.textContent = task ? "☑  " : "☐  ";
        } else if (block.ordered) {
          marker.classList.add("vel-list__marker--ordered");
          marker.textContent = `${(block.start ?? 1) + index}.`;
        } else {
          marker.classList.add("vel-list__marker--bullet");
        }
        li.appendChild(marker);
        for (const child of item) li.appendChild(renderBlock(child));
        list.appendChild(li);
      });
      return list;
    }
    case "table": {
      const spans = block.spans ?? [];
      const complex = spans.some((row) => row.some((cell) => cell.colspan > 1 || cell.rowspan > 1));
      const wrap = el("div", "vel-tablewrap", blockAttrs(block, {
        "data-header-is-body": String(Boolean(block.headerIsBody)),
        // A merged cell cannot be represented by the plain grid below, and
        // serializing the grid back would drop the spans. Such a table stays
        // read-only so its original bytes survive.
        ...(complex ? { contenteditable: "false", "data-complex": "true" } : {}),
      }));
      const table = el("table", "vel-table");
      const align = Array.isArray(block.align) ? block.align : [];
      const header = block.header ?? [];
      const rows = block.rows ?? [];
      if (header.length) {
        const thead = el("thead");
        const tr = el("tr");
        header.forEach((cell, index) => {
          const th = el("th", "", { "data-cell": "header", "data-col": String(index) });
          if (align[index] && align[index] !== "none") th.dataset.align = align[index];
          appendRuns(th, cell);
          tr.appendChild(th);
        });
        thead.appendChild(tr);
        table.appendChild(thead);
      }
      const tbody = el("tbody");
      rows.forEach((row, rowIndex) => {
        const tr = el("tr");
        row.forEach((cell, colIndex) => {
          const td = el("td", "", {
            "data-cell": "body",
            "data-row": String(rowIndex),
            "data-col": String(colIndex),
          });
          if (align[colIndex] && align[colIndex] !== "none") td.dataset.align = align[colIndex];
          appendRuns(td, cell);
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      wrap.appendChild(table);
      return wrap;
    }
    case "code": {
      const wrap = el("div", "vel-code", blockAttrs(block, { "data-lang": block.language ?? "" }));
      const clip = el("div", "vel-code__clip");
      const pre = el("pre", "vel-code__pre");
      // Plain text on purpose: the colouring is painted as highlights, so a
      // keystroke inside the block never lands inside a coloured element.
      pre.textContent = block.text ?? "";
      clip.appendChild(pre);
      wrap.appendChild(clip);
      // Copy button: 28 x 28 at the block's top-right, only while the pointer is
      // over the block or the caret sits inside it. Feedback stays 2500 ms on
      // success and until the next attempt on failure (spec 05 §3.7).
      const copy = el("button", "vel-code__copy", {
        contenteditable: "false",
        type: "button",
        "aria-label": "复制代码",
        title: "复制",
      });
      const icon = (kind: "copy" | "done" | "fail") =>
        kind === "copy"
          ? '<svg viewBox="0 0 20 20"><rect x="6.5" y="3.5" width="9" height="11" rx="1.5"/><path d="M12.5 14.5v1a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5V7A1.5 1.5 0 0 1 5 5.5h1"/></svg>'
          : kind === "done"
            ? '<svg viewBox="0 0 20 20"><path d="m4.5 10.5 4 4 7-8"/></svg>'
            : '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="6.4"/><path d="M10 6.6v4.2"/><path d="M10 13.6v.4"/></svg>';
      const label = el("span", "vel-code__label");
      label.hidden = true;
      copy.innerHTML = icon("copy");
      let resetTimer = 0;
      copy.addEventListener("click", async () => {
        window.clearTimeout(resetTimer);
        try {
          await navigator.clipboard.writeText(block.text ?? "");
          copy.innerHTML = icon("done");
          label.textContent = "已复制";
          label.hidden = false;
          resetTimer = window.setTimeout(() => {
            label.hidden = true;
            copy.innerHTML = icon("copy");
          }, 2500);
        } catch {
          copy.innerHTML = icon("fail");
          label.textContent = "复制失败，请重试或手动复制";
          label.hidden = false;
        }
      });
      wrap.appendChild(copy);
      wrap.appendChild(label);
      return wrap;
    }
    case "hr":
      return el("hr", "vel-rule", blockAttrs(block));
    case "raw": {
      if (block.hidden) return el("div", "", { "data-block": "raw", hidden: "true" });
      const preview = block.preview;
      if (preview && preview.blocks.length) {
        const host = el("div", "vel-raw vel-raw--preview", blockAttrs(block));
        for (const child of preview.blocks) host.appendChild(renderBlock(child));
        return host;
      }
      const pre = el("pre", "vel-raw", blockAttrs(block));
      pre.textContent = block.text ?? "";
      return pre;
    }
    default: {
      const p = el("p", "vel-p", { "data-block": "paragraph" });
      p.textContent = "";
      return p;
    }
  }
}

export interface RenderedDoc {
  root: HTMLElement;
  segments: Map<number, HTMLElement>;
  headingCount: number;
}

/** Renders a plan into the editable surface.  Each Markdown segment becomes one
 *  `.vel-seg` wrapper so a save can serialize exactly the segments that changed
 *  and leave every other byte untouched. */
export function renderPlan(plan: Plan, root: HTMLElement, documentPath: string): RenderedDoc {
  root.replaceChildren();
  codeRanges.clear();
  const segments = new Map<number, HTMLElement>();
  let headingCount = 0;
  for (const block of plan.blocks) {
    if (block.type === "raw" && block.hidden) continue;
    const wrapper = el("div", "vel-seg", { "data-seg": String(block.segment) });
    wrapper.appendChild(renderBlock(block));
    root.appendChild(wrapper);
    segments.set(block.segment, wrapper);
    headingCount += countHeadings(block);
  }
  for (const pre of Array.from(root.querySelectorAll<HTMLElement>(".vel-code__pre"))) {
    highlightCodeBlock(pre);
  }
  // A document without code blocks leaves the registry untouched otherwise, and
  // the previous document's ranges would stay registered against detached nodes.
  if (!codeRanges.size) syncCodeHighlights();
  loadImages(root, documentPath);
  return { root, segments, headingCount };
}

// ---------------------------------------------------------------------------
// Code block colouring
// ---------------------------------------------------------------------------

/// Ranges per code block, kept so a single edited block can be re-coloured without
/// rescanning the whole document.
const codeRanges = new Map<HTMLElement, Partial<Record<TokenKind, Range[]>>>();

const HIGHLIGHT_NAMES: Record<TokenKind, string> = {
  strong: "vel-code-strong",
  comment: "vel-code-comment",
  emphasis: "vel-code-emphasis",
};

/// Re-colours one code block from its current text. Called on every render and
/// again on each keystroke inside a block, which is what makes the colours follow
/// the text instead of waiting for the next save.
export function highlightCodeBlock(pre: HTMLElement): void {
  const wrap = pre.closest<HTMLElement>(".vel-code");
  const lang = wrap?.dataset.lang ?? "";
  const node = pre.firstChild;
  if (!supportsHighlights() || !node || node.nodeType !== Node.TEXT_NODE) {
    codeRanges.delete(pre);
    syncCodeHighlights();
    return;
  }
  const tokens = codeTokens(node.nodeValue ?? "", lang);
  if (!tokens || !tokens.length) {
    codeRanges.delete(pre);
    if (wrap) delete wrap.dataset.highlight;
    syncCodeHighlights();
    return;
  }
  const buckets: Partial<Record<TokenKind, Range[]>> = {};
  for (const token of tokens) {
    const range = document.createRange();
    range.setStart(node, token.start);
    range.setEnd(node, token.end);
    (buckets[token.kind] ??= []).push(range);
  }
  codeRanges.set(pre, buckets);
  if (wrap) wrap.dataset.highlight = "true";
  syncCodeHighlights();
}

function syncCodeHighlights(): void {
  const all: Record<TokenKind, Range[]> = { strong: [], comment: [], emphasis: [] };
  for (const buckets of codeRanges.values()) {
    for (const kind of Object.keys(all) as TokenKind[]) {
      const list = buckets[kind];
      if (list) all[kind].push(...list);
    }
  }
  for (const kind of Object.keys(all) as TokenKind[]) setHighlight(HIGHLIGHT_NAMES[kind], all[kind]);
}

/** Undo replaces the markup of a segment, which invalidates every range that
 *  was registered for it; the blocks are coloured again from their new text. */
export function resetCodeHighlights(root: HTMLElement): void {
  codeRanges.clear();
  for (const pre of Array.from(root.querySelectorAll<HTMLElement>(".vel-code__pre"))) highlightCodeBlock(pre);
}

function countHeadings(block: PlanBlock): number {
  if (block.type === "heading") return 1;
  if (block.type === "quote") return (block.blocks ?? []).reduce((sum, child) => sum + countHeadings(child), 0);
  if (block.type === "list")
    return (block.items ?? []).reduce(
      (sum, item) => sum + item.reduce((inner, child) => inner + countHeadings(child), 0),
      0,
    );
  if (block.type === "raw") return (block.preview?.blocks ?? []).reduce((sum, child) => sum + countHeadings(child), 0);
  return 0;
}

/** Images are read through the core, never by the renderer: `src` inside the
 *  Markdown is untrusted and the core enforces the document-directory boundary. */
function loadImages(root: HTMLElement, documentPath: string): void {
  const images = Array.from(root.querySelectorAll<HTMLImageElement>("img[data-src]"));
  for (const img of images) {
    const source = img.dataset.src ?? "";
    if (!documentPath || !source) continue;
    void api.resolveImage(documentPath, source).then((result) => {
      if (result.ok) {
        img.src = result.src;
      } else {
        const missing = el("span", "vel-image-missing");
        missing.textContent = result.code === "IMAGE_TOO_LARGE" ? "图片超过 10 MB" : "图片无法显示";
        missing.title = result.message;
        img.replaceWith(missing);
      }
    });
  }
}

/** Applies the reading metrics exactly the way theme.h computes them. */
export function applyMetrics(settings: {
  bodySize: number;
  lineHeight: number;
  measure: string;
}): void {
  const body = settings.bodySize;
  const lineHeight = Math.round((body * settings.lineHeight + 500) / 1000);
  const code = Math.max(11, body - 2);
  const root = document.documentElement;
  root.style.setProperty("--vel-body-size", `${body}px`);
  root.style.setProperty("--vel-body-line-height", `${lineHeight}px`);
  root.style.setProperty("--vel-code-size", `${code}px`);
  root.style.setProperty("--vel-code-line-height", `${(code * 25.6) / 14}px`);
  const scale = (base: number) => Math.round((base * body + 8) / 16);
  root.style.setProperty("--vel-h1", `${scale(30)}px`);
  root.style.setProperty("--vel-h2", `${scale(24)}px`);
  root.style.setProperty("--vel-h3", `${scale(20)}px`);
  root.style.setProperty("--vel-h4", `${scale(18)}px`);
  root.style.setProperty("--vel-h5", `${scale(16)}px`);
  root.style.setProperty("--vel-h6", `${scale(16)}px`);
  const widths: Record<string, string> = { narrow: "680px", standard: "800px", wide: "960px", fill: "none" };
  root.style.setProperty("--vel-document-max-width", widths[settings.measure] ?? "800px");
}
