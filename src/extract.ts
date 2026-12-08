import type { Run } from "./ipc";

/**
 * DOM -> plan block.  Only dirty segments take this path, so an untouched
 * segment keeps its original bytes; a dirty one is rebuilt from what the user
 * sees and then serialized by the Rust exporter, not by this file.
 */

interface Marks {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  color?: string | null;
  link?: { href: string; title?: string | null } | null;
}

function isMarker(node: Element): boolean {
  return node.classList.contains("vel-list__marker") || node.getAttribute("contenteditable") === "false";
}

function colorOf(element: HTMLElement): string | null {
  const value = element.style.color;
  if (!value) return null;
  const probe = document.createElement("span");
  probe.style.color = value;
  document.body.appendChild(probe);
  const computed = getComputedStyle(probe).color;
  probe.remove();
  const match = computed.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!match) return null;
  const hex = (part: string) => Number(part).toString(16).padStart(2, "0");
  return `#${hex(match[1])}${hex(match[2])}${hex(match[3])}`;
}

function walk(node: Node, marks: Marks, runs: Run[]): void {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.nodeValue ?? "";
    if (!text) return;
    runs.push({ kind: "text", text, ...marks });
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  const element = node as HTMLElement;
  if (isMarker(element)) return;
  const tag = element.tagName.toLowerCase();
  if (tag === "br") {
    runs.push({ kind: "hardBreak", ...marks });
    return;
  }
  if (tag === "img") {
    runs.push({
      kind: "image",
      src: element.dataset.src ?? element.getAttribute("src") ?? "",
      alt: element.dataset.alt ?? element.getAttribute("alt") ?? "",
      title: element.getAttribute("title"),
      link: marks.link ?? null,
    });
    return;
  }
  if (element.classList.contains("vel-inline-code")) {
    const text = element.textContent ?? "";
    if (text) runs.push({ kind: "code", text, ...marks });
    return;
  }
  if (element.classList.contains("vel-image-missing")) {
    return;
  }
  const next: Marks = { ...marks };
  if (tag === "strong" || tag === "b") next.bold = true;
  if (tag === "em" || tag === "i") next.italic = true;
  if (tag === "s" || tag === "del" || tag === "strike") next.strike = true;
  if (tag === "a") {
    next.link = {
      href: element.dataset.href ?? element.getAttribute("href") ?? "",
      title: element.getAttribute("title"),
    };
  }
  if (tag === "span" && element.style.color) {
    const color = colorOf(element);
    if (color) next.color = color;
  }
  if (tag === "div") {
    runs.push({ kind: "hardBreak", ...marks });
  }
  element.childNodes.forEach((child) => walk(child, next, runs));
}

function runsOf(element: Element | null): Run[] {
  const runs: Run[] = [];
  if (!element) return runs;
  element.childNodes.forEach((child) => walk(child, {}, runs));
  return merge(runs);
}

function merge(runs: Run[]): Run[] {
  const result: Run[] = [];
  for (const run of runs) {
    const last = result[result.length - 1];
    if (
      last &&
      run.kind === "text" &&
      last.kind === "text" &&
      last.bold === run.bold &&
      last.italic === run.italic &&
      last.strike === run.strike &&
      (last.color ?? null) === (run.color ?? null) &&
      (last.link?.href ?? "") === (run.link?.href ?? "")
    ) {
      last.text = (last.text ?? "") + (run.text ?? "");
      continue;
    }
    result.push({ ...run });
  }
  return result;
}

function alignmentOf(element: Element): string | undefined {
  const value = element.getAttribute("data-align");
  return value && value !== "none" ? value : undefined;
}

function blockChildren(element: Element): any[] {
  const blocks: any[] = [];
  element.childNodes.forEach((child) => {
    if (child.nodeType !== Node.ELEMENT_NODE) return;
    const block = extractBlock(child as Element);
    if (block) blocks.push(block);
  });
  return blocks;
}

export function extractBlock(node: Element): any | null {
  const tag = node.tagName.toLowerCase();
  if (node.tagName === "P" || node.classList.contains("vel-p")) {
    return { type: "paragraph", runs: runsOf(node), align: alignmentOf(node) };
  }
  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag.slice(1));
    return { type: "heading", level, runs: runsOf(node), align: alignmentOf(node) };
  }
  if (tag === "blockquote") {
    return { type: "quote", blocks: blockChildren(node), align: alignmentOf(node) };
  }
  if (tag === "ul" || tag === "ol") {
    const items: any[][] = [];
    const tasks: (boolean | null)[] = [];
    node.querySelectorAll(":scope > li").forEach((li) => {
      const blocks: any[] = [];
      li.childNodes.forEach((child) => {
        if (child.nodeType !== Node.ELEMENT_NODE) return;
        const element = child as Element;
        if (isMarker(element)) return;
        const block = extractBlock(element);
        if (block) blocks.push(block);
      });
      if (blocks.length === 0) blocks.push({ type: "paragraph", runs: [] });
      items.push(blocks);
      const task = (li as HTMLElement).dataset.task;
      tasks.push(task === "checked" ? true : task === "unchecked" ? false : null);
    });
    return {
      type: "list",
      ordered: node.getAttribute("data-ordered") === "true",
      start: Number(node.getAttribute("data-start") ?? 1) || 1,
      delimiter: node.getAttribute("data-delimiter") ?? ".",
      items,
      tasks,
      loose: node.getAttribute("data-loose") === "true",
      align: alignmentOf(node),
    };
  }
  if (node.classList.contains("vel-tablewrap")) {
    const table = node.querySelector("table");
    if (!table) return null;
    const headerCells = Array.from(table.querySelectorAll("thead th"));
    const header = headerCells.map((cell) => runsOf(cell));
    const rows: any[][] = [];
    table.querySelectorAll("tbody tr").forEach((tr) => {
      rows.push(Array.from(tr.querySelectorAll("td")).map((cell) => runsOf(cell)));
    });
    const align = (headerCells.length ? headerCells : Array.from(table.querySelectorAll("tbody tr:first-child td")))
      .map((cell) => (cell as HTMLElement).dataset.align ?? "none");
    return {
      type: "table",
      header,
      rows,
      align,
      headerIsBody: node.getAttribute("data-header-is-body") === "true",
      spans: [],
      cellHeaders: [],
    };
  }
  if (node.classList.contains("vel-code")) {
    const pre = node.querySelector("pre");
    return {
      type: "code",
      language: (node as HTMLElement).dataset.lang || null,
      text: pre ? codeText(pre) : "",
    };
  }
  if (tag === "hr") return { type: "hr" };
  if (node.classList.contains("vel-raw")) {
    const preview = node.classList.contains("vel-raw--preview");
    if (preview) {
      // A previewed raw block cannot be edited in place; serializing its DOM
      // would invent Markdown.  Return the original source untouched.
      return { type: "raw", text: node.getAttribute("data-source") ?? "" };
    }
    return { type: "raw", text: node.textContent ?? "" };
  }
  return null;
}

export function extractSegment(segment: Element): any[] {
  const blocks: any[] = [];
  segment.childNodes.forEach((child) => {
    if (child.nodeType !== Node.ELEMENT_NODE) return;
    const element = child as Element;
    if (element.hasAttribute("hidden")) return;
    const block = extractBlock(element);
    if (block) blocks.push(block);
  });
  return blocks;
}

/** Detects whether a segment is still one block, so untouched structure can be
 *  serialized through the plan instead of the DOM. */
export function segmentBlockCount(segment: Element): number {
  return Array.from(segment.children).filter((child) => !child.hasAttribute("hidden")).length;
}

/** Reads a code block's text. `textContent` alone would silently drop line
 *  breaks that the browser stored as `<br>` or as a new `<div>`, which is one of
 *  the ways a block can be edited by a keystroke this code does not control. */
function codeText(pre: Element): string {
  let out = "";
  const walk = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        out += child.nodeValue ?? "";
      } else if (child instanceof HTMLBRElement) {
        out += "\n";
      } else if (child instanceof HTMLElement) {
        const block = child.tagName === "DIV" || child.tagName === "P";
        if (block && out && !out.endsWith("\n")) out += "\n";
        walk(child);
      }
    }
  };
  walk(pre);
  return out;
}
