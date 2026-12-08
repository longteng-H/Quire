/**
 * Sidebar "knowledge" view: cross-file search plus the library registry.
 *
 * The index itself lives in Rust (`index.rs`); this file only owns the query
 * box, the result list and the one place where a result turns into an open
 * document.  Keeping the DOM here rather than in `main.ts` keeps that file from
 * growing another thousand lines of unrelated wiring.
 */

import { api, type Library, type Settings } from "./ipc";

export interface LibraryHooks {
  /** Opens a file and scrolls to a source line (1-based). */
  openAt(path: string, line: number): Promise<void>;
  toast(message: string): void;
  settingsChanged(settings: Settings): void;
}

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

/** Debounce matches the typing rhythm; every query is a round trip that reads
 *  a hundred files in Rust, so firing per keystroke would queue up work. */
const DEBOUNCE_MS = 160;

let hooks: LibraryHooks | null = null;
let libraries: Library[] = [];
let counts = new Map<string, number>();
let filter = "";
let timer: number | null = null;
let sequence = 0;
let prepared = false;
let busy = false;
let rebuildTimer = 0;
let pendingAfterRebuild: (() => void) | null = null;

export function initLibrary(handlers: LibraryHooks): void {
  hooks = handlers;
  syncClearButton();
  $("library-input").addEventListener("input", () => {
    if (timer !== null) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = null;
      void runSearch();
    }, DEBOUNCE_MS);
    syncClearButton();
  });
  $("library-input").addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      ($("library-input") as HTMLInputElement).value = "";
      syncClearButton();
      void runSearch();
    } else if (event.key === "Enter") {
      event.preventDefault();
      const first = $("library-results").querySelector<HTMLElement>(".vel-hit");
      first?.click();
    }
  });
  $("library-clear").addEventListener("click", () => {
    ($("library-input") as HTMLInputElement).value = "";
    syncClearButton();
    void runSearch();
    $("library-input").focus();
  });
  $("library-add").addEventListener("click", () => void addLibrary());
  $("library-rebuild").addEventListener("click", () => void rebuildAll());
  window.addEventListener("vellora://library-changed", () => {
    prepared = false;
    void prepare();
  });
}

export function focusLibrarySearch(): void {
  const input = $("library-input") as HTMLInputElement;
  input.focus();
  input.select();
}

/** Called every time the view becomes visible; the first call loads indexes. */
export async function refreshLibrary(): Promise<void> {
  if (!prepared) {
    await prepare();
    return;
  }
  renderFilters();
}

async function prepare(): Promise<void> {
  if (busy) return;
  busy = true;
  setStatus(libraries.length ? "正在准备索引…" : "");
  try {
    const result = await api.indexStatus();
    if (!result.ok) {
      setStatus("索引不可用");
      return;
    }
    libraries = result.entries.filter((entry) => entry.enabled);
    counts = new Map(
      result.libraries.map((entry) => [entry.library, entry.docs] as [string, number]),
    );
    if (filter && !libraries.some((entry) => entry.id === filter)) filter = "";
    prepared = true;
    renderFilters();
    const total = libraries.reduce((sum, entry) => sum + (counts.get(entry.id) ?? 0), 0);
    setStatus(libraries.length ? `${libraries.length} 个知识库 · ${total} 篇` : "");
    await runSearch();
  } finally {
    busy = false;
  }
}

function syncClearButton(): void {
  const value = ($("library-input") as HTMLInputElement).value.trim();
  $("library-clear").hidden = value.length === 0;
}

function setStatus(text: string): void {
  $("library-status").textContent = text;
}

function renderFilters(): void {
  const host = $("library-filters");
  host.replaceChildren();
  const empty = $("library-empty");
  const add = host.appendChild(document.createElement("button"));
  add.className = "vel-library__chip";
  add.dataset.id = "";
  add.dataset.checked = String(filter === "");
  add.textContent = "全部";
  add.addEventListener("click", () => {
    filter = "";
    renderFilters();
    void runSearch();
  });
  for (const entry of libraries) {
    const chip = document.createElement("button");
    chip.className = "vel-library__chip";
    chip.dataset.id = entry.id;
    chip.dataset.checked = String(filter === entry.id);
    chip.textContent = entry.name;
    chip.title = entry.root;
    chip.addEventListener("click", () => {
      filter = filter === entry.id ? "" : entry.id;
      renderFilters();
      void runSearch();
    });
    host.appendChild(chip);
  }
  const more = host.appendChild(document.createElement("button"));
  more.className = "vel-library__chip vel-library__chip--add";
  more.title = "添加知识库文件夹";
  more.setAttribute("aria-label", "添加知识库文件夹");
  more.textContent = "＋";
  more.addEventListener("click", () => void addLibrary());
  empty.hidden = libraries.length > 0;
  $("library-input").hidden = libraries.length === 0;
}

async function addLibrary(): Promise<void> {
  const picked = await api.pickFolder();
  if (!picked.ok) return;
  const added = await api.addLibrary(picked.path);
  if (!added.ok) {
    hooks?.toast(added.message);
    return;
  }
  hooks?.settingsChanged(added.settings);
  libraries = added.settings.libraries.filter((entry) => entry.enabled);
  prepared = false;
  // A brand new library has no index yet; building it now means the first
  // search does not have to wait for the whole folder to be read.
  await rebuildAll(true);
}

async function rebuildAll(silent = false): Promise<void> {
  if (busy) return;
  busy = true;
  const button = $("library-rebuild");
  button.setAttribute("disabled", "true");
  setStatus("正在重建索引…");
  try {
    const result = await api.indexRebuild();
    if (!result.ok) {
      hooks?.toast(result.message);
      return;
    }
    prepared = false;
    await prepare();
    if (!silent) {
      const docs = result.rebuilt.reduce((sum, entry) => sum + entry.docs, 0);
      const ms = result.rebuilt.reduce((sum, entry) => sum + entry.ms, 0);
      hooks?.toast(`索引已更新：${docs} 篇，用时 ${ms} 毫秒`);
    }
    await runSearch();
  } finally {
    button.removeAttribute("disabled");
    busy = false;
  }
}

async function runSearch(): Promise<void> {
  const input = $("library-input") as HTMLInputElement;
  const query = input.value.trim();
  const results = $("library-results");
  const empty = $("library-empty");
  if (libraries.length === 0) {
    showEmpty("还没有登记知识库", "把笔记所在的文件夹加进来，就能跨文件搜索。");
    results.replaceChildren();
    setStatus("");
    return;
  }
  if (!query) {
    results.replaceChildren();
    showEmpty("搜索所有笔记", "输入关键词，中文两个字以上更快。");
    setStatus(`${libraries.length} 个知识库 · ${totalDocs()} 篇`);
    return;
  }
  const ticket = ++sequence;
  setStatus("搜索中…");
  const reply = await api.indexSearch(query, filter ? [filter] : undefined, 30);
  // A slower earlier query must not overwrite the newest results.
  if (ticket !== sequence) return;
  if (!reply.ok) {
    showEmpty("搜索失败", reply.message);
    results.replaceChildren();
    setStatus("");
    return;
  }
  renderResults(reply.hits, query);
  const terms = query.split(/\s+/).filter(Boolean);
  if (reply.hits.length === 0) {
    showEmpty("没有匹配", terms.length === 1 && terms[0].length === 1
      ? "单个汉字查不到时，试试两个字以上的词。"
      : "换个说法，或者把文件加进知识库。");
  } else {
    empty.hidden = true;
  }
  setStatus(`${reply.hits.length} 条 · ${reply.ms} 毫秒`);
}

function totalDocs(): number {
  return libraries.reduce((sum, entry) => sum + (counts.get(entry.id) ?? 0), 0);
}

function showEmpty(title: string, hint: string): void {
  const empty = $("library-empty");
  empty.hidden = false;
  $("library-empty-title").textContent = title;
  $("library-empty-hint").textContent = hint;
  $("library-add").hidden = libraries.length > 0;
}

type Hit = {
  library: string;
  libraryName: string;
  path: string;
  rel: string;
  title: string;
  line: number;
  snippet: string;
};

function renderResults(hits: Hit[], query: string): void {
  const host = $("library-results");
  host.replaceChildren();
  const terms = query.split(/\s+/).filter(Boolean);
  for (const hit of hits) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "vel-hit";
    row.dataset.path = hit.path;
    row.title = hit.path;

    const title = document.createElement("span");
    title.className = "vel-hit__title";
    title.textContent = hit.title || hit.rel;

    const meta = document.createElement("span");
    meta.className = "vel-hit__meta";
    meta.textContent = hit.libraryName
      ? `${hit.libraryName} · ${hit.rel}`
      : hit.rel;

    const snippet = document.createElement("span");
    snippet.className = "vel-hit__snippet";
    appendHighlighted(snippet, hit.snippet, terms);

    row.append(title, meta, snippet);
    row.addEventListener("click", () => void hooks?.openAt(hit.path, hit.line));
    host.appendChild(row);
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Builds the snippet as text nodes so a note containing `<script>` cannot
 *  inject anything: only the matched spans become elements. */
function appendHighlighted(host: HTMLElement, text: string, terms: string[]): void {
  if (!text) {
    host.textContent = "";
    return;
  }
  const usable = terms.filter((term) => term.length > 0);
  if (!usable.length) {
    host.textContent = text;
    return;
  }
  const pattern = new RegExp(`(${usable.map(escapeRegExp).join("|")})`, "gi");
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const at = match.index ?? 0;
    if (at > cursor) host.appendChild(document.createTextNode(text.slice(cursor, at)));
    const mark = document.createElement("mark");
    mark.className = "vel-hit__mark";
    mark.textContent = match[0];
    host.appendChild(mark);
    cursor = at + match[0].length;
  }
  if (cursor < text.length) host.appendChild(document.createTextNode(text.slice(cursor)));
}

export function libraryState(): { count: number } {
  return { count: libraries.length };
}

/**
 * Rebuilds the index after an edit, coalescing bursts of Ctrl+S into one pass.
 * A typing session saves repeatedly and a full rebuild reads every file, so the
 * delay is the difference between "index stays current" and "the fan never
 * stops".
 */
export function scheduleIndexRefresh(then?: () => void): void {
  if (then) pendingAfterRebuild = then;
  if (rebuildTimer) return;
  rebuildTimer = window.setTimeout(() => {
    rebuildTimer = 0;
    const follow = pendingAfterRebuild;
    pendingAfterRebuild = null;
    void api.indexRebuild().then(() => {
      prepared = false;
      follow?.();
    });
  }, 2500);
}

/**
 * Lists documents that link to the open one.  Reads whatever index is already
 * built: rebuilding here would stall every document open, so an unbuilt library
 * simply reports nothing until the knowledge view has run once.
 */
export async function refreshBacklinks(path: string | null): Promise<void> {
  const host = $("backlinks");
  const status = $("backlink-status");
  host.replaceChildren();
  if (!path) {
    status.textContent = "打开文档后显示";
    return;
  }
  const reply = await api.indexBacklinks(path);
  if (!reply.ok) {
    status.textContent = "索引不可用";
    return;
  }
  if (reply.backlinks.length === 0) {
    status.textContent = "没有其他文档链接到这一页";
    return;
  }
  status.textContent = `${reply.backlinks.length} 篇`;
  for (const item of reply.backlinks) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "vel-backlink__row";
    row.title = item.path;
    row.textContent = item.title || item.path;
    row.addEventListener("click", () => void hooks?.openAt(item.path, 1));
    host.appendChild(row);
  }
}
