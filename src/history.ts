/**
 * Undo/redo for the rendered document.
 *
 * The browser's own undo stack only records what goes through an editing
 * command, so every structural change this app makes (headings, lists,
 * quotes, task boxes, inline marks) used to be invisible to `Ctrl+Z` — the Qt
 * build put all of them on one `QUndoStack`. Rather than fight Chromium's
 * serializer for custom markup, the history is kept here at the same unit the
 * model already uses: the segment. Each entry holds the `innerHTML` of the
 * segments it touched, so undo restores exactly the bytes the user saw and a
 * re-serialization can only ever reproduce the text that was there before.
 *
 * Typing is grouped the way an editor groups it: a run of keystrokes in one
 * segment, without a pause longer than `TYPING_GAP`, collapses into one entry.
 */

const TYPING_GAP = 900;
const LIMIT = 200;

interface CaretSnapshot {
  path: number[];
  offset: number;
}

interface Step {
  seg: number;
  before: string;
  after: string;
}

interface Entry {
  kind: "typing" | "command";
  steps: Step[];
  /** Caret before the change, restored by undo. */
  caret: CaretSnapshot | null;
  /** Caret when the change was undone, restored by redo. */
  caretAfter: CaretSnapshot | null;
}

function captureCaret(seg: HTMLElement | null): CaretSnapshot | null {
  const selection = window.getSelection();
  if (!seg || !selection || selection.rangeCount === 0 || !selection.anchorNode) return null;
  if (!seg.contains(selection.anchorNode)) return null;
  const path: number[] = [];
  let node: Node = selection.anchorNode;
  while (node !== seg) {
    const parent: Node | null = node.parentNode;
    if (!parent) return null;
    path.unshift(Array.prototype.indexOf.call(parent.childNodes, node));
    node = parent;
  }
  return { path, offset: selection.anchorOffset };
}

function restoreCaret(seg: HTMLElement | null, caret: CaretSnapshot | null): void {
  if (!seg) return;
  let node: Node = seg;
  if (caret) {
    for (const index of caret.path) {
      const next = node.childNodes[index];
      if (!next) break;
      node = next;
    }
  }
  const range = document.createRange();
  const limit = node.nodeType === Node.TEXT_NODE ? (node.nodeValue ?? "").length : node.childNodes.length;
  const offset = caret ? Math.min(caret.offset, limit) : limit;
  try {
    range.setStart(node, offset);
    range.collapse(true);
  } catch {
    range.selectNodeContents(seg);
    range.collapse(false);
  }
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

export class History {
  private undoStack: Entry[] = [];
  private redoStack: Entry[] = [];
  private open: { seg: number; time: number } | null = null;

  constructor(
    private readonly segOf: (index: number) => HTMLElement | null,
    private readonly onRestore: (segments: number[]) => void,
  ) {}

  reset(): void {
    this.undoStack = [];
    this.redoStack = [];
    this.open = null;
  }

  /** Called before a keystroke lands, so `before` is still the previous text. */
  beginTyping(seg: number, element: HTMLElement, now = Date.now()): void {
    if (this.open && this.open.seg === seg && now - this.open.time < TYPING_GAP && !this.redoStack.length) {
      this.open.time = now;
      return;
    }
    this.push({ kind: "typing", steps: [{ seg, before: element.innerHTML, after: "" }], caret: captureCaret(element), caretAfter: null });
    this.open = { seg, time: now };
  }

  /** Called before a command mutates the DOM; each call is its own step. */
  beginCommand(segments: { index: number; element: HTMLElement }[]): void {
    const unique = new Map<number, HTMLElement>();
    for (const item of segments) if (!unique.has(item.index)) unique.set(item.index, item.element);
    if (!unique.size) return;
    const steps: Step[] = [];
    for (const [seg, element] of unique) steps.push({ seg, before: element.innerHTML, after: "" });
    const anchor = unique.values().next().value as HTMLElement;
    this.push({ kind: "command", steps, caret: captureCaret(anchor), caretAfter: null });
    this.open = null;
  }

  /** Typing that arrives through `execCommand` from our own code (paste,
   *  replace) has to be recorded here instead of by `beginTyping`. */
  recordCommandEdits(segments: { index: number; element: HTMLElement }[]): void {
    this.beginCommand(segments);
  }

  undo(): boolean {
    const entry = this.undoStack.pop();
    if (!entry) return false;
    this.restore(entry, "before");
    this.redoStack.push(entry);
    this.open = null;
    return true;
  }

  redo(): boolean {
    const entry = this.redoStack.pop();
    if (!entry) return false;
    this.restore(entry, "after");
    this.undoStack.push(entry);
    this.open = null;
    return true;
  }

  private restore(entry: Entry, side: "before" | "after"): void {
    const touched: number[] = [];
    const anchor = this.segOf(entry.steps[0]?.seg ?? -1);
    if (side === "before") entry.caretAfter = captureCaret(anchor);
    for (const step of entry.steps) {
      const element = this.segOf(step.seg);
      if (!element) continue;
      if (side === "before") {
        step.after = element.innerHTML;
        element.innerHTML = step.before;
      } else {
        element.innerHTML = step.after;
      }
      touched.push(step.seg);
    }
    this.onRestore(touched);
    const target = this.segOf(entry.steps[0]?.seg ?? -1);
    restoreCaret(target, side === "before" ? entry.caret : entry.caretAfter);
  }

  private push(entry: Entry): void {
    this.undoStack.push(entry);
    // A new change invalidates everything that was undone before it.
    this.redoStack = [];
    if (this.undoStack.length > LIMIT) this.undoStack.shift();
  }
}
