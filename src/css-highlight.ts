/**
 * Thin wrapper over the CSS Custom Highlight API.
 *
 * Highlighting is painted by the browser from `Range` objects, so the document's
 * text, markup, selection and undo stack stay untouched — the same property that
 * made the Qt build colour code blocks at paint time instead of editing the text.
 */

interface HighlightRegistry {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}

type HighlightCtor = new (...ranges: Range[]) => unknown;

function registry(): HighlightRegistry | null {
  return (CSS as unknown as { highlights?: HighlightRegistry }).highlights ?? null;
}

function ctor(): HighlightCtor | null {
  return (window as unknown as { Highlight?: HighlightCtor }).Highlight ?? null;
}

/** True when the WebView can paint highlights; callers fall back to plain text. */
export function supportsHighlights(): boolean {
  return Boolean(registry() && ctor());
}

export function setHighlight(name: string, ranges: Range[]): void {
  const store = registry();
  const Highlight = ctor();
  if (!store || !Highlight) return;
  if (!ranges.length) {
    store.delete(name);
    return;
  }
  store.set(name, new Highlight(...ranges));
}
