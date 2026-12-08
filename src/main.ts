import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { api, isOk, type Plan, type Settings } from "./ipc";
import { applyMetrics, highlightCodeBlock, renderPlan, resetCodeHighlights, type RenderedDoc } from "./render";
import { setHighlight } from "./css-highlight";
import { extractSegment } from "./extract";
import { openSettingsDialog } from "./settings-ui";
import { History } from "./history";
import { closeContextMenu, showContextMenu, type MenuEntry } from "./context-menu";
import { COMMANDS, INLINE_COMMANDS, KEYMAP, matches, type CommandGroup } from "./commands";
import { closeColorPicker, normalizeHex, openColorPicker } from "./color-picker";
import { closeTablePicker, openTablePicker } from "./table-picker";
import { openExportDialog } from "./export";
import {
  focusLibrarySearch,
  initLibrary,
  refreshBacklinks,
  refreshLibrary,
  scheduleIndexRefresh,
} from "./library";
import { closeSkillsView, initSkills, openSkillsView, skillsOpen } from "./skills";

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing #${id}`);
  return node as T;
};

const input = (id: string): HTMLInputElement => $<HTMLInputElement>(id);
const sourceArea = (): HTMLTextAreaElement => $<HTMLTextAreaElement>("source-view");

interface DocState {
  path: string;
  name: string;
  text: string;
  savedText: string;
  lineEnding: string;
  plan: Plan;
  dirty: Set<number>;
  rendered: RenderedDoc | null;
  conflictToken: string;
}

interface TreeNodeState {
  expanded: Set<string>;
}

const state = {
  settings: null as Settings | null,
  doc: null as DocState | null,
  mode: "document" as "document" | "source",
  tree: { expanded: new Set<string>() } as TreeNodeState,
  selectedRow: null as HTMLElement | null,
  busy: false,
  composing: false,
  /// Markdown the source box was opened with. Comparing against it on the way
  /// back tells us whether the textarea's own (invisible to us) edits happened.
  sourceEntry: "",
  search: {
    open: false,
    replaceOpen: false,
    ranges: [] as Range[],
    current: -1,
    query: "",
  },
  configPath: "",
  portable: false,
  // The last non-collapsed range inside the document. A press on the floating
  // bar would otherwise leave the command with nothing to format.
  savedRange: null as Range | null,
  // Files the tree created and the user has not renamed yet. The Qt build kept
  // the same list (`freshFiles_`) and removed whatever was still empty on disk
  // once the session moved past it, so a stray 未命名.md never outlives the run.
  freshFiles: [] as string[],
};

const systemDark = window.matchMedia("(prefers-color-scheme: dark)");

// ---------------------------------------------------------------------------
// Undo history
// ---------------------------------------------------------------------------

const history = new History(
  (index) => $("doc-render").querySelector<HTMLElement>(`.vel-seg[data-seg="${index}"]`),
  afterHistoryRestore,
);

/// Set while this code performs an edit of its own; the `beforeinput` that the
/// edit raises must not push a second entry on top of the one just recorded.
let suppressHistory = false;

/// Undo and redo replace whole segments, so the model has to be told that they
/// are dirty again; `reconcileDirty` then decides whether the restored text is
/// still the saved one (undoing back to the last save has to clear the mark).
function afterHistoryRestore(segments: number[]): void {
  const doc = state.doc;
  if (!doc) return;
  for (const index of segments) doc.dirty.add(index);
  resetCodeHighlights($("doc-render"));
  refreshIdentity();
  refreshButtons();
  searchDirty();
  void reconcileDirty();
}

function doUndo(): void {
  closeContextMenu();
  closeColorPicker();
  closeTablePicker();
  $("doc-render").focus();
  if (!history.undo()) return;
  updateFormatBar();
}

function doRedo(): void {
  closeContextMenu();
  closeColorPicker();
  closeTablePicker();
  $("doc-render").focus();
  if (!history.redo()) return;
  updateFormatBar();
}

// ---------------------------------------------------------------------------
// Theme and settings
// ---------------------------------------------------------------------------

function resolvedTheme(scheme: Settings["scheme"]): "light" | "dark" {
  if (scheme === "light") return "light";
  if (scheme === "dark") return "dark";
  return systemDark.matches ? "dark" : "light";
}

function applySettings(settings: Settings): void {
  state.settings = settings;
  const html = document.documentElement;
  html.dataset.theme = resolvedTheme(settings.scheme);
  html.dataset.accent = settings.accent;
  html.dataset.motion = settings.reducedMotion ? "reduced" : "full";
  applyMetrics(settings);
  const app = $("app");
  app.dataset.measure = settings.measure;
  setToolsOpen(settings.tools, false);
  setSidebarOpen(settings.sidebar, false);
  setSidebarTab(settings.sidebarTab);
  syncRail();
}

function persist(): void {
  if (!state.settings) return;
  void api.saveSettings(state.settings);
}

async function boot(): Promise<void> {
  try {
    const loaded = await api.loadSettings();
    if (loaded.ok) {
      state.configPath = loaded.configPath;
      state.portable = loaded.portable;
      applySettings(loaded.settings);
    } else {
      applySettings({
        scheme: "system",
        accent: "indigo",
        bodySize: 16,
        lineHeight: 1750,
        reducedMotion: false,
        measure: "standard",
        tools: true,
        sidebar: false,
        sidebarTab: "files",
        root: null,
        libraries: [],
        librariesMigrated: true,
        skillPaths: [],
        geometry: null,
      });
    }
    systemDark.addEventListener("change", () => {
      if (state.settings?.scheme === "system") applySettings(state.settings);
    });
    bindUi();
    updateLayoutMode();
    await setupWindow();
    await setupDragDrop();
    await listenHandoff();
    if (state.settings?.root) await loadTree(state.settings.root);
    await openInitialPath();
  } catch (error) {
    // A missing permission or an unexpected DOM shape must not keep the window
    // hidden: `finally` still reveals it so the failure is visible.
    console.error(error);
  } finally {
    if (!state.doc) setState("empty");
  }
}

// ---------------------------------------------------------------------------
// Document lifecycle
// ---------------------------------------------------------------------------

function setState(next: "empty" | "document" | "error" | "busy"): void {
  $("app").dataset.state = next;
  const empty = $("empty-state");
  const scroller = $("doc-scroller");
  const source = $("source-view");
  const hasDoc = next === "document";
  empty.hidden = hasDoc;
  scroller.hidden = !hasDoc || state.mode !== "document";
  source.hidden = !hasDoc || state.mode !== "source";
  if (!hasDoc && next === "empty") {
    $("empty-title").textContent = "未打开文件";
    $("empty-hint").textContent = "请选择 .md 或 .markdown 文件。";
    $("empty-button").textContent = "打开";
    $("empty-state").dataset.kind = "empty";
  }
  refreshIdentity();
  refreshButtons();
}

function refreshIdentity(): void {
  const doc = state.doc;
  const name = $("identity-name");
  const status = $("identity-status");
  if (!doc) {
    name.textContent = "Quire";
    name.title = "Quire";
    status.textContent = state.busy ? "正在打开文件" : "未打开文件";
    status.dataset.dirty = "false";
    return;
  }
  name.textContent = doc.name;
  name.title = doc.path;
  const dirty = isDirty();
  status.dataset.dirty = String(dirty);
  if (state.busy) status.textContent = state.mode === "source" ? "正在保存" : "正在打开文件";
  else if (dirty) status.textContent = state.mode === "source" ? "源码模式 · 未保存" : "有未保存的更改";
  else status.textContent = state.mode === "source" ? "源码模式" : "已保存";
}

function isDirty(): boolean {
  const doc = state.doc;
  if (!doc) return false;
  // The box only ever holds `\n`, so the comparison folds the file's own endings
  // first; comparing raw would report every CRLF file as modified on open.
  if (state.mode === "source") {
    return normalizedLines(sourceArea().value) !== normalizedLines(doc.savedText);
  }
  return doc.dirty.size > 0 || doc.text !== doc.savedText;
}

function refreshButtons(): void {
  const hasDoc = Boolean(state.doc);
  const save = $("tb-save");
  save.toggleAttribute("disabled", !hasDoc);
  save.dataset.primary = String(hasDoc && isDirty());
  $("mode-doc").toggleAttribute("disabled", !hasDoc);
  $("mode-source").toggleAttribute("disabled", !hasDoc);
  // Search now has a single entry point, on the rail; the toolbar button that
  // mirrored it was removed so the same command cannot be clicked twice.
  $("rail-search").toggleAttribute("disabled", !hasDoc);
  $("tb-tools").toggleAttribute("disabled", !hasDoc);
  $("tb-export").toggleAttribute("disabled", !hasDoc);
  $("tb-save").setAttribute("aria-disabled", String(!hasDoc));
  for (const id of ["tb-save", "tb-export", "rail-search", "tb-tools", "mode-doc", "mode-source"]) {
    $(id).style.opacity = hasDoc ? "1" : "0.55";
  }
  // The table section follows the caret; every mutation already comes through
  // here, so the row/column readout cannot drift from the document.
  updateTablePanel();
}

async function openPath(path: string, alreadyConfirmed = false): Promise<void> {
  if (!alreadyConfirmed && (await confirmDiscard())) return;
  state.busy = true;
  refreshIdentity();
  const result = await api.open(path);
  state.busy = false;
  if (!isOk(result)) {
    setState("error");
    $("empty-title").textContent = "打开失败";
    $("empty-hint").textContent = result.message;
    $("empty-button").textContent = "重新选择";
    await errorDialog(result.message);
    return;
  }
  await adoptDocument(result);
  // Switching away abandons a created-but-untouched file, so it is removed
  // while still empty; the one just adopted is the current document and stays
  // (main_window.cpp:596 runs the same call at the same point).
  await discardFreshFiles(true);
}

/// Waiting on the tree is part of the contract: `CREATE` hands the new row to
/// the rename box right after this returns, and a fire-and-forget refresh used
/// to empty the tree at exactly that moment, leaving `findRow` with nothing and
/// silently dropping the name prompt./// The skills view is a workspace, not a panel: it takes the whole content area,
/// so the sidebar and tool panel step aside instead of squeezing it.
async function toggleSkills(): Promise<void> {
  if (skillsOpen()) {
    closeSkillsView();
    return;
  }
  setSidebarOpen(false, false);
  setToolsOpen(false, false);
  if (state.search.open) closeSearch();
  await openSkillsView(state.settings?.root ?? null);
}

/// Opens a search hit and brings its source line into view.  Opening first is
/// deliberate: the line is only meaningful once the document that owns it is
/// rendered, and the same file may already be open with unsaved edits.
async function openAtLine(path: string, line: number): Promise<void> {
  // The index stores the path it walked, the core hands back a canonical one
  // (`\\?\C:\…`), so a strict comparison would always open a second copy.
  if (!samePath(state.doc?.path, path)) {
    await openPath(path);
    if (!samePath(state.doc?.path, path)) return;
  }
  scrollToSourceLine(line);
}

/// Maps a 1-based source line onto the segment that contains it.  Blocks carry
/// their own source text, so the mapping is a running line count rather than a
/// second parse of the file.
function scrollToSourceLine(line: number): void {
  const render = $("doc-render");
  const blocks = state.doc?.plan.blocks ?? [];
  let cursor = 1;
  for (const block of blocks) {
    // A segment owns its trailing blank lines, so `"# Title\n\n"` covers two
    // source lines: the heading and the gap after it.  Splitting alone would
    // count the position *after* the final newline as a third line and push
    // every later hit one segment too early.
    const raw = block.source ?? "";
    const count = raw.split("\n").length;
    const height = raw.endsWith("\n") ? Math.max(1, count - 1) : Math.max(1, count);
    if (line < cursor + height) {
      const segment = render.querySelector<HTMLElement>(
        `.vel-seg[data-seg="${block.segment}"]`,
      );
      if (!segment) {
        render.dataset.jump = `missing:${line}`;
        return;
      }
      segment.scrollIntoView({ block: "center", behavior: "smooth" });
      // A short flash marks where the jump landed; the attribute is removed on
      // the next tick so the highlight does not survive the session.
      segment.dataset.flash = "true";
      render.dataset.jump = `hit:${line}:${block.segment}`;
      window.setTimeout(() => {
        delete segment.dataset.flash;
      }, 1400);
      return;
    }
    cursor += height;
  }
  render.dataset.jump = `overflow:${line}:${cursor - 1}`;
}

async function adoptDocument(result: {
  document: { path: string; name: string; content: string };
  plan: Plan;
  lineEnding: string;
}): Promise<void> {
  // The skills view covers the document area; opening a document has to take the
  // screen back, otherwise the file loads invisibly behind the editor.
  if (skillsOpen()) closeSkillsView();
  state.doc = {
    path: result.document.path,
    name: result.document.name,
    text: result.document.content,
    savedText: result.document.content,
    lineEnding: result.lineEnding,
    plan: result.plan,
    dirty: new Set(),
    rendered: null,
    conflictToken: "",
  };
  state.mode = "document";
  renderDocument();
  setState("document");
  markCurrentRow();
  // The Qt build handed the focus to the document view after every successful
  // open, so scrolling, Ctrl+A and typing act on the new document straight away
  // instead of needing a click first.
  $("doc-render").focus();
  if (state.settings?.root) await loadTree(state.settings.root, true);
  void refreshBacklinks(state.doc.path);
}

/// The undo stacks address segments by `data-seg`, so a re-render can keep them
/// only when it produces the same list in the same order. Saving and coming back
/// from source mode both re-render the document the user is already in; wiping
/// the stacks there is what made `Ctrl+Z` do nothing after a save.
function segmentSignature(root: HTMLElement): string {
  return Array.from(root.querySelectorAll<HTMLElement>(".vel-seg"))
    .map((seg) => `${seg.dataset.seg}:${seg.tagName}`)
    .join("|");
}

function renderDocument(options: { preserveHistory?: boolean } = {}): void {
  const doc = state.doc;
  if (!doc) return;
  const root = $("doc-render");
  const before = options.preserveHistory ? segmentSignature(root) : "";
  doc.rendered = renderPlan(doc.plan, root, doc.path);
  root.contentEditable = "true";
  root.dataset.composing = "false";
  // A dropped or inserted block shifts every later index, so the stored entries
  // would restore the wrong paragraphs; only an identical shape is safe.
  if (!before || segmentSignature(root) !== before) history.reset();
  state.savedRange = null;
  renderOutline();
  // Opening another file closes the panel and empties both boxes, so a stale
  // query never sits over a different document (spec 04 §4.4).
  if (state.search.open) closeSearch();
  else clearSearch();
  input("search-input").value = "";
  input("replace-input").value = "";
  state.search.replaceOpen = false;
  $("replace-row").hidden = true;
  $("doc-scroller").scrollTop = 0;
}

async function loadTree(root: string, keepExpanded = false): Promise<void> {
  if (!keepExpanded) state.tree.expanded.clear();
  $("tree-root").textContent = root.split(/[\\/]/).pop() || root;
  $("tree-root").title = root;
  const tree = $("file-tree");
  tree.replaceChildren();
  $("tree-empty").hidden = true;
  await appendDirectory(tree, root, 0);
}

async function appendDirectory(container: HTMLElement, path: string, depth: number): Promise<void> {
  const result = await api.listDirectory(path);
  if (!isOk(result)) {
    if (depth === 0) {
      $("tree-empty").hidden = false;
      $("tree-empty").textContent = result.message;
    }
    return;
  }
  if (depth === 0 && result.entries.length === 0) {
    $("tree-empty").hidden = false;
    $("tree-empty").textContent = "这个文件夹里没有 Markdown 文件";
  }
  for (const entry of result.entries) {
    const row = await treeRow(entry, depth);
    container.appendChild(row);
    // `keepExpanded` only kept the set alive; nothing ever read it back, so a
    // refresh collapsed every folder — and a file created inside one had no row
    // for the rename box to attach to.
    if (entry.isDir && state.tree.expanded.has(entry.path)) {
      row.dataset.expanded = "true";
      const holder = document.createElement("div");
      holder.dataset.depth = String(depth + 1);
      await appendDirectory(holder, entry.path, depth + 1);
      row.after(holder);
    }
  }
}

async function treeRow(
  entry: { name: string; path: string; isDir: boolean },
  depth: number,
): Promise<HTMLElement> {
  const row = document.createElement("div");
  row.className = "vel-row";
  row.dataset.path = entry.path;
  row.dataset.dir = String(entry.isDir);
  row.setAttribute("role", "treeitem");
  row.setAttribute("aria-level", String(depth + 1));
  row.style.paddingLeft = `${8 + depth * 12}px`;
  row.tabIndex = 0;
  if (samePath(entry.path, state.doc?.path)) row.dataset.current = "true";

  const branch = document.createElement("span");
  branch.className = "vel-row__branch" + (entry.isDir ? "" : " vel-row__branch--empty");
  branch.innerHTML = '<svg><use href="#i-chevron"/></svg>';
  row.appendChild(branch);

  const icon = document.createElement("span");
  icon.className = "vel-row__icon";
  icon.innerHTML = entry.isDir
    ? '<svg><use href="#i-folder"/></svg>'
    : '<svg><use href="#i-files"/></svg>';
  row.appendChild(icon);

  const name = document.createElement("span");
  name.className = "vel-row__name";
  const dot = entry.name.lastIndexOf(".");
  if (!entry.isDir && dot > 0) {
    const base = document.createElement("span");
    base.textContent = entry.name.slice(0, dot);
    const ext = document.createElement("span");
    ext.className = "vel-row__ext";
    ext.textContent = entry.name.slice(dot);
    name.append(base, ext);
  } else {
    name.textContent = entry.name;
  }
  row.appendChild(name);

  const mark = document.createElement("span");
  mark.className = "vel-row__dot";
  row.appendChild(mark);

  row.addEventListener("click", () => {
    selectRow(row);
    if (entry.isDir) void toggleDirectory(row, entry, depth);
    else void openPath(entry.path);
  });
  row.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    selectRow(row);
    showTreeMenu(event.clientX, event.clientY, entry);
  });
  row.addEventListener("keydown", (event) => {
    if (event.key === "F2") {
      event.preventDefault();
      startRename(row, entry);
    } else if (event.key === "Delete") {
      event.preventDefault();
      void deleteEntry(entry);
    } else if (event.key === "Enter" && entry.isDir) {
      void toggleDirectory(row, entry, depth);
    }
  });
  row.addEventListener("dragover", (event) => {
    if (!entry.isDir) return;
    event.preventDefault();
    row.dataset.drop = "true";
  });
  row.addEventListener("dragleave", () => delete row.dataset.drop);
  row.addEventListener("drop", (event) => {
    if (!entry.isDir) return;
    event.preventDefault();
    delete row.dataset.drop;
    const source = event.dataTransfer?.getData("text/vellora-path");
    if (source && source !== entry.path) void moveEntry(source, entry.path);
  });
  row.draggable = true;
  row.addEventListener("dragstart", (event) => {
    event.dataTransfer?.setData("text/vellora-path", entry.path);
    event.dataTransfer?.setData("text/plain", entry.path);
  });
  return row;
}

async function toggleDirectory(row: HTMLElement, entry: { path: string }, depth: number): Promise<void> {
  const expanded = state.tree.expanded.has(entry.path);
  if (expanded) {
    state.tree.expanded.delete(entry.path);
    row.dataset.expanded = "false";
    let next = row.nextElementSibling as HTMLElement | null;
    while (next && Number(next.dataset.depth ?? "0") > depth) {
      const remove = next;
      next = next.nextElementSibling as HTMLElement | null;
      remove.remove();
    }
    return;
  }
  state.tree.expanded.add(entry.path);
  row.dataset.expanded = "true";
  const holder = document.createElement("div");
  holder.dataset.depth = String(depth + 1);
  await appendDirectory(holder, entry.path, depth + 1);
  row.after(holder);
}

function selectRow(row: HTMLElement): void {
  state.selectedRow?.removeAttribute("data-selected");
  state.selectedRow = row;
  row.dataset.selected = "true";
}

function showTreeMenu(x: number, y: number, entry: { path: string; name: string; isDir: boolean }): void {
  const entries: MenuEntry[] = [];
  if (entry.isDir) {
    entries.push({ label: "新建 Markdown 文件", icon: "i-plus", run: () => void createFile(entry.path) });
  }
  if (!entry.isDir) {
    entries.push({ label: "打开", icon: "i-files", run: () => void openPath(entry.path) });
  }
  entries.push({ label: "重命名", hint: "F2", icon: "i-rename", run: () => startRename(findRow(entry.path), entry) });
  entries.push({ label: "复制路径", icon: "i-copy", run: () => void copyText(entry.path) });
  entries.push("separator");
  entries.push({ label: "删除", hint: "Del", icon: "i-trash", danger: true, run: () => void deleteEntry(entry) });
  showContextMenu(x, y, entries);
}

function findRow(path: string): HTMLElement {
  return (
    (Array.from(document.querySelectorAll<HTMLElement>(".vel-row")).find((row) =>
      samePath(row.dataset.path, path),
    ) as HTMLElement) ?? document.createElement("div")
  );
}

/// The tree marks whichever file is open, so the row stays identifiable after
/// a rename or a move that changed the path.
function markCurrentRow(): void {
  const current = state.doc?.path ?? "";
  for (const row of Array.from(document.querySelectorAll<HTMLElement>(".vel-row"))) {
    if (samePath(row.dataset.path, current)) row.dataset.current = "true";
    else delete row.dataset.current;
  }
}

function startRename(row: HTMLElement, entry: { path: string; name: string }): void {
  const name = row.querySelector<HTMLElement>(".vel-row__name");
  if (!name) return;
  const input = document.createElement("input");
  input.className = "vel-rename";
  input.value = entry.name;
  name.replaceWith(input);
  input.focus();
  // Only the stem is selected, the way Explorer and Word do it: typing a new
  // name must not eat the extension, or the rename comes back as INVALID_NAME.
  const stem = entry.name.replace(/\.[^./\\]+$/, "");
  if (stem) input.setSelectionRange(0, stem.length);
  else input.select();
  let done = false;
  const finish = async (commit: boolean) => {
    if (done) return;
    done = true;
    const typed = input.value.trim();
    // The core refuses a name without a Markdown extension, so a bare name
    // keeps the one the file already had instead of bouncing off the guard.
    const value =
      typed && !/\.[^./\\]+$/.test(typed) && /\.(md|markdown)$/i.test(entry.name)
        ? `${typed}${entry.name.slice(entry.name.lastIndexOf("."))}`
        : typed;
    if (!commit || !value || value === entry.name) {
      input.replaceWith(name);
      return;
    }
    const result = await api.rename(entry.path, value);
    if (!isOk(result)) {
      input.replaceWith(name);
      await errorDialog(result.message);
      return;
    }
    if (result.sessionPath && state.doc) {
      state.doc.path = result.sessionPath;
      state.doc.name = result.name;
      refreshIdentity();
    }
    // A renamed file is one the user means to keep, so it leaves the created
    // list and is never deleted for being empty (main_window.cpp:502-505).
    state.freshFiles = state.freshFiles.filter((path) => path !== entry.path);
    await loadTree(state.settings?.root ?? "", true);
  };
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter") void finish(true);
    if (event.key === "Escape") void finish(false);
  });
  input.addEventListener("blur", () => void finish(true));
}

async function createFile(directory: string): Promise<void> {
  // Asked before the file exists, the way `confirmSwitch()` ran ahead of the
  // create call: cancelling must not leave an empty file behind.
  if (await confirmDiscard()) return;
  const result = await api.createMarkdown(directory);
  if (!isOk(result)) {
    await errorDialog(result.message);
    return;
  }
  state.freshFiles.push(result.path);
  await loadTree(state.settings?.root ?? directory, true);
  // The unsaved-changes question was already answered above, the same order the
  // Qt build used (`confirmSwitch()` then create then open).
  await openPath(result.path, true);
  const row = findRow(result.path);
  if (row.isConnected) startRename(row, result);
}

/// Where a new file goes: the selected folder, the folder holding the selected
/// file, or the workspace root when nothing is selected. The tree's `+` and the
/// toolbar's 「新建」 both ask here so the two never land in different places.
function targetDirectory(): string {
  const root = state.settings?.root ?? "";
  const row = state.selectedRow;
  if (!row) return root;
  const path = row.dataset.path ?? root;
  if (row.dataset.dir === "true") return path;
  return path.replace(/[\\/][^\\/]+$/, "");
}

/// A file created in a collapsed folder would never show up: `loadTree` only
/// walks what is expanded, so the new row stays out of the DOM and the rename
/// box has nothing to attach to. Open every ancestor first.
function expandToDirectory(dir: string): void {
  const root = (state.settings?.root ?? "").replace(/[\\/]+$/, "");
  if (!root || !dir.toLowerCase().startsWith(root.toLowerCase())) return;
  const sep = dir.includes("\\") ? "\\" : "/";
  let cursor = root;
  for (const part of dir.slice(root.length).split(/[\\/]+/)) {
    if (!part) continue;
    cursor = `${cursor}${sep}${part}`;
    state.tree.expanded.add(cursor);
  }
}

/// Word's 「新建」 starts a document with no path; the core always opens a real
/// file, so the toolbar equivalent creates one where the user is standing and
/// hands the tree row straight to the rename box — the same flow as the panel's
/// `+`. Without a root the folder picker runs first, because a file has to live
/// somewhere before it can be opened.
async function createNewFile(): Promise<void> {
  let root = state.settings?.root ?? "";
  if (!root) {
    const picked = await api.pickFolder();
    if (!isOk(picked)) return;
    root = picked.path;
    if (state.settings) {
      state.settings.root = root;
      persist();
    }
    await loadTree(root);
  }
  const dir = targetDirectory() || root;
  expandToDirectory(dir);
  // The name is typed into the tree row, so the pane holding it must be open;
  // otherwise the file would be created as 「未命名」 with nothing to confirm.
  setSidebarTab("files");
  setSidebarOpen(true);
  await createFile(dir);
}

/// Windows path comparison the way `FileTreePanel::samePath` did it: the core
/// hands back a canonical path when it opens a document and the as-typed path
/// when it creates one, so the two sides of a comparison are rarely spelled the
/// same even when they name one file.
function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const norm = (path: string) =>
    path
      .replace(/^\\\\\?\\/, "")
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .toLowerCase();
  return norm(a) === norm(b);
}

/// Drops the created-but-untouched files from disk. Renaming takes a file out
/// of the list (the user clearly means to keep it); the core only deletes a
/// file that is still an empty ordinary file, so a saved one is left alone.
async function discardFreshFiles(keepCurrent: boolean): Promise<void> {
  const pending = state.freshFiles;
  const kept = keepCurrent ? pending.filter((path) => samePath(path, state.doc?.path)) : [];
  state.freshFiles = kept;
  let removed = false;
  for (const path of pending) {
    if (kept.includes(path)) continue;
    const result = await api.removeEmpty(path);
    if (isOk(result)) removed = true;
  }
  // The list still shows the row the core just deleted, so refresh it; the Qt
  // build got this for free from its deferred tree refresh timer. Awaited
  // because the caller may act on the rows right after (a new file is handed to
  // the rename box), and a pending refresh would wipe them again.
  if (removed && state.settings?.root) await loadTree(state.settings.root, true);
}

async function deleteEntry(entry: { path: string; name: string; isDir: boolean }): Promise<void> {
  const target = await api.inspectDelete(entry.path);
  if (!isOk(target)) {
    await errorDialog(target.message);
    return;
  }
  const message = target.containsSession
    ? "删除的文件夹包含当前打开的文档，删除后文档会关闭。"
    : entry.isDir
      ? "删除整个文件夹及其内容？会移到回收站。"
      : "删除这个文件？会移到回收站。";
  const answer = await chooseDialog({
    title: "删除",
    message,
    buttons: [
      { label: "取消", value: "cancel" },
      { label: "删除", value: "delete", kind: "danger" },
    ],
  });
  if (answer !== "delete") return;
  let result = await api.deleteEntry(entry.path, false);
  if (!isOk(result) && result.code === "RECYCLE_UNAVAILABLE") {
    const permanent = await chooseDialog({
      title: "无法移到回收站",
      message: "这个位置不支持回收站，删除后无法恢复。仍要永久删除吗？",
      buttons: [
        { label: "取消", value: "cancel" },
        { label: "永久删除", value: "delete", kind: "danger" },
      ],
    });
    if (permanent !== "delete") return;
    result = await api.deleteEntry(entry.path, true);
  }
  if (!isOk(result)) {
    await errorDialog(result.message);
    return;
  }
  if (result.closedSession) {
    state.doc = null;
    setState("empty");
  }
  // The entry is gone from disk, so it can no longer be an empty leftover.
  state.freshFiles = state.freshFiles.filter((path) => path !== entry.path);
  void loadTree(state.settings?.root ?? "", true);
}

async function moveEntry(source: string, directory: string): Promise<void> {
  const plan = await api.inspectMove(source, directory);
  if (!isOk(plan)) {
    await errorDialog(plan.message);
    return;
  }
  if (plan.sameFolder) return;
  if (plan.containsSession && isDirty()) {
    await errorDialog("请先保存当前文档，再移动它。");
    return;
  }
  const result = await api.move(source, directory);
  if (!isOk(result)) {
    await errorDialog(result.message);
    return;
  }
  if (result.sessionPath && state.doc) {
    state.doc.path = result.sessionPath;
    refreshIdentity();
  }
  void loadTree(state.settings?.root ?? "", true);
}

// ---------------------------------------------------------------------------
// Markdown collection and saving
// ---------------------------------------------------------------------------

/// `\r\n` and a lone `\r` both count as one line break, matching
/// `normalizedLines` in the Qt build.
function normalizedLines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/// What the source box would write to disk. A textarea can only hold `\n`, so an
/// untouched box has to hand back the file exactly as it was read — BOM, CRLF and
/// mixed endings included — otherwise a no-op save would rewrite the whole file.
/// Once the text is edited it is normalised and then written with the ending the
/// document already used, the way `MainWindow::sourceMarkdown` did.
function sourceMarkdown(): string {
  const doc = state.doc;
  const text = normalizedLines(sourceArea().value);
  if (!doc) return text;
  if (text === normalizedLines(doc.savedText)) return doc.savedText;
  return doc.lineEnding === "\r\n" ? text.replace(/\n/g, "\r\n") : text;
}

async function collectDraft(): Promise<string | null> {
  const doc = state.doc;
  if (!doc) return null;
  if (state.mode === "source") return sourceMarkdown();
  if (doc.dirty.size === 0) return doc.text;
  const edits: { index: number; markdown: string }[] = [];
  for (const segment of Array.from(doc.dirty).sort((a, b) => a - b)) {
    const element = doc.rendered?.segments.get(segment);
    if (!element) continue;
    const blocks = extractSegment(element);
    if (!blocks.length) continue;
    const serialized = await api.serializeBlocks(blocks);
    if (!isOk(serialized)) return null;
    edits.push({ index: segment, markdown: serialized.markdown });
  }
  if (!edits.length) return doc.text;
  const spliced = await api.splice(doc.text, edits);
  if (!isOk(spliced)) return null;
  return spliced.content;
}

/// Export reads the live document on purpose: a dirty paragraph exists only in
/// the DOM, so handing over the cached plan would ship the previous save.
async function openExport(): Promise<void> {
  const doc = state.doc;
  if (!doc) return;
  await openExportDialog({
    name: doc.name,
    folder: doc.path.replace(/[\\/][^\\/]+$/, ""),
    collect: collectDraft,
    loadImage: async (source) => {
      const resolved = await api.resolveImage(doc.path, source);
      return isOk(resolved) ? resolved.src : null;
    },
    notify: (message) => showToast(message),
    // A PDF is printed from the rendered view; export from source mode would
    // photograph an empty column, so switch over and restore the view after.
    prepare: async () => {
      if (state.mode !== "source") return () => {};
      await setMode("document");
      return () => void setMode("source");
    },
  });
}

async function saveDoc(token = ""): Promise<boolean> {
  const doc = state.doc;
  if (!doc || state.busy) return false;
  state.busy = true;
  refreshIdentity();
  const draft = await collectDraft();
  if (draft === null) {
    state.busy = false;
    refreshIdentity();
    await errorDialog("文档无法完整序列化，草稿已保留。");
    return false;
  }
  const result = await api.save(doc.path, draft, token);
  state.busy = false;
  if (isOk(result)) {
    doc.savedText = draft;
    doc.text = draft;
    doc.dirty.clear();
    doc.conflictToken = "";
    const planned = await api.plan(draft);
    if (isOk(planned)) {
      doc.plan = planned.plan;
      const top = $("doc-scroller").scrollTop;
      // Saving only refreshes the baseline; the edits that got us here are still
      // undoable afterwards, the same way every other editor behaves.
      renderDocument({ preserveHistory: true });
      $("doc-scroller").scrollTop = top;
    }
    refreshIdentity();
    refreshButtons();
    sourceArea().value = draft;
    // Links inside this document may have changed, so the backlink list and the
    // search index are refreshed once the save burst settles.
    scheduleIndexRefresh(() => void refreshBacklinks(doc.path));
    return true;
  }
  refreshIdentity();
  if (result.code === "FILE_CHANGED") {
    doc.conflictToken = result.conflictToken ?? "";
    const answer = await chooseDialog({
      title: "文件已被修改",
      message: "这个文件已被其他程序修改。要保留当前草稿并覆盖，还是重新加载磁盘上的版本？",
      error: result.message,
      buttons: [
        { label: "取消", value: "cancel" },
        { label: "重新加载", value: "reload" },
        { label: "确认覆盖", value: "overwrite", kind: "primary" },
      ],
    });
    if (answer === "overwrite") return saveDoc(doc.conflictToken);
    if (answer === "reload") {
      doc.dirty.clear();
      await openPath(doc.path);
      return false;
    }
    return false;
  }
  await errorDialog(result.message);
  return false;
}

async function confirmDiscard(): Promise<boolean> {
  if (!state.doc || !isDirty()) return false;
  const answer = await chooseDialog({
    title: "未保存更改",
    message: "当前文档有未保存的更改。要先保存再继续吗？",
    buttons: [
      { label: "取消", value: "cancel" },
      { label: "不保存", value: "discard" },
      { label: "保存并继续", value: "save", kind: "primary" },
    ],
  });
  if (answer === "cancel") return true;
  if (answer === "save") {
    const saved = await saveDoc();
    if (!saved) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Mode switching
// ---------------------------------------------------------------------------

async function setMode(mode: "document" | "source"): Promise<void> {
  if (!state.doc || state.mode === mode) return;
  if (mode === "source") {
    const draft = await collectDraft();
    if (draft === null) {
      await errorDialog("文档无法完整序列化，草稿已保留。");
      return;
    }
    state.mode = "source";
    sourceArea().value = draft;
    // The stack stays put: `Ctrl+Z` in the source box is the textarea's own, and
    // coming back without editing anything must not cost the user their undo
    // history (that was the old behaviour).
    state.sourceEntry = draft;
    state.savedRange = null;
    closeColorPicker();
    closeTablePicker();
    $("mode-switch").dataset.mode = "source";
    $("mode-doc").setAttribute("aria-checked", "false");
    $("mode-source").setAttribute("aria-checked", "true");
    setState("document");
    sourceArea().focus();
  } else {
    // `sourceMarkdown` keeps the file's original bytes when the box is untouched,
    // so returning to reading mode does not turn a CRLF document into LF.
    const text = sourceMarkdown();
    const planned = await api.plan(text);
    if (!isOk(planned)) {
      await errorDialog(planned.message);
      return;
    }
    state.mode = "document";
    // The textarea's own undo stack is not ours, so an edited source box can no
    // longer be described by the document-mode history; a look-and-leave can.
    const edited = normalizedLines(text) !== normalizedLines(state.sourceEntry);
    state.doc.text = text;
    state.doc.plan = planned.plan;
    state.doc.dirty.clear();
    $("mode-switch").dataset.mode = "document";
    $("mode-doc").setAttribute("aria-checked", "true");
    $("mode-source").setAttribute("aria-checked", "false");
    setState("document");
    renderDocument({ preserveHistory: !edited });
    refreshIdentity();
    refreshButtons();
  }
}

// ---------------------------------------------------------------------------
// Outline, sidebar, tools
// ---------------------------------------------------------------------------

function renderOutline(): void {
  const list = $("outline-list");
  list.replaceChildren();
  const items = state.doc?.plan.outline ?? [];
  $("outline-empty").hidden = items.length > 0;
  items.forEach((item, index) => {
    const row = document.createElement("div");
    row.className = "vel-outline__row";
    row.dataset.level = String(item.level);
    row.textContent = item.text;
    row.title = item.text;
    row.addEventListener("click", () => scrollToNthHeading(index));
    list.appendChild(row);
  });
}

function headingElements(): HTMLElement[] {
  const root = $("doc-render");
  return Array.from(root.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"));
}

function scrollToNthHeading(index: number): void {
  const heading = headingElements()[index];
  if (!heading) return;
  heading.scrollIntoView({ block: "start", behavior: "smooth" });
  const rows = Array.from(document.querySelectorAll(".vel-outline__row"));
  rows.forEach((row) => row.removeAttribute("data-current"));
  rows[index]?.setAttribute("data-current", "true");
  if (isFloatingSidebar()) setSidebarOpen(false, false);
}

function isFloatingSidebar(): boolean {
  return window.innerWidth < 1024;
}

function updateLayoutMode(): void {
  const app = $("app");
  app.dataset.sideMode = isFloatingSidebar() ? "floating" : "docked";
  app.dataset.narrow = String(window.innerWidth < 760);
  // The floating panels no longer overlay the text, so the content has to know
  // which ones are open without relying on `:has()` (CSS would do, but the
  // attributes are also what the test harness reads).
  app.dataset.sideOpen = $("sidebar").dataset.open ?? "false";
  app.dataset.toolsOpen = $("tools").dataset.open ?? "false";
}

function setSidebarOpen(open: boolean, remember = true): void {
  $("sidebar").dataset.open = String(open);
  $("app").dataset.sideOpen = String(open);
  if (remember && state.settings) {
    state.settings.sidebar = open;
    persist();
  }
  syncRail();
}

function setToolsOpen(open: boolean, remember = true): void {
  $("tools").dataset.open = String(open);
  $("app").dataset.toolsOpen = String(open);
  $("tb-tools").dataset.checked = String(open);
  $("tb-tools").setAttribute("aria-pressed", String(open));
  if (remember && state.settings) {
    state.settings.tools = open;
    persist();
  }
}

type SidebarTab = "files" | "outline" | "library";

function setSidebarTab(tab: SidebarTab): void {
  $("sidebar").dataset.tab = tab;
  // The rail buttons are the only view switcher, so the sidebar header just
  // names the view it is showing instead of offering a second set of tabs.
  $("side-title").textContent =
    tab === "files" ? "文件" : tab === "outline" ? "大纲" : "知识库";
  $("pane-files").hidden = tab !== "files";
  $("pane-outline").hidden = tab !== "outline";
  $("pane-library").hidden = tab !== "library";
  if (state.settings) state.settings.sidebarTab = tab;
  persist();
  syncRail();
  if (tab === "library") void refreshLibrary();
}

function showSidebarTab(tab: SidebarTab, focusSearch = false): void {
  const open = $("sidebar").dataset.open === "true";
  const current = $("sidebar").dataset.tab === tab;
  if (open && current && !focusSearch) {
    setSidebarOpen(false);
    return;
  }
  setSidebarTab(tab);
  setSidebarOpen(true);
  if (focusSearch) focusLibrarySearch();
}

function syncRail(): void {
  const open = $("sidebar").dataset.open === "true";
  const tab = $("sidebar").dataset.tab;
  $("rail-files").dataset.checked = String(open && tab === "files");
  $("rail-outline").dataset.checked = String(open && tab === "outline");
  $("rail-library").dataset.checked = String(open && tab === "library");
  $("rail-files").setAttribute("aria-pressed", $("rail-files").dataset.checked ?? "false");
  $("rail-outline").setAttribute("aria-pressed", $("rail-outline").dataset.checked ?? "false");
  $("rail-library").setAttribute("aria-pressed", $("rail-library").dataset.checked ?? "false");
  $("rail-search").dataset.checked = String(state.search.open);
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

function clearSearch(): void {
  state.search.ranges = [];
  state.search.current = -1;
  state.search.query = "";
  $("search-count").textContent = "";
  setHighlight("vel-hit", []);
  setHighlight("vel-current", []);
}

function searchDirty(): void {
  const query = input("search-input").value;
  const root = state.mode === "source" ? null : $("doc-render");
  state.search.ranges = [];
  state.search.current = -1;
  state.search.query = query;
  if (!query || !root || query.length === 0) {
    clearSearch();
    return;
  }
  const needle = query.toLowerCase();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      if (node.parentElement?.closest(".vel-list__marker")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let node = walker.nextNode();
  while (node) {
    const text = node.nodeValue ?? "";
    const hay = text.toLowerCase();
    let from = 0;
    while (from <= hay.length) {
      const at = hay.indexOf(needle, from);
      if (at < 0) break;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + needle.length);
      state.search.ranges.push(range);
      from = at + needle.length;
    }
    node = walker.nextNode();
  }
  const ranges = state.search.ranges;
  if (ranges.length) {
    setHighlight("vel-hit", ranges);
    setHighlight("vel-current", []);
  }
  $("search-count").textContent = ranges.length ? `0/${ranges.length}` : "无结果";
  if (ranges.length) gotoMatch(0);
}

function gotoMatch(index: number): void {
  const ranges = state.search.ranges;
  if (!ranges.length) return;
  const next = (index + ranges.length) % ranges.length;
  state.search.current = next;
  setHighlight("vel-current", [ranges[next]]);
  const rect = ranges[next].getBoundingClientRect();
  const scroller = $("doc-scroller");
  const box = scroller.getBoundingClientRect();
  scroller.scrollTop += rect.top - box.top - box.height / 2;
  $("search-count").textContent = `${next + 1}/${ranges.length}`;
}

/// Where a match lives, captured as plain values. A live `Range` cannot be used
/// across several rewrites: assigning to a text node's `nodeValue` runs the
/// "replace data" algorithm over the whole node, which collapses every range
/// that sits inside it — so a range read after an earlier match was rewritten
/// comes back as an empty span and only the replacement text gets inserted.
interface MatchSpan {
  node: Node;
  start: number;
  end: number;
}

function spanOf(range: Range): MatchSpan | null {
  if (range.startContainer.nodeType !== Node.TEXT_NODE) return null;
  return { node: range.startContainer, start: range.startOffset, end: range.endOffset };
}

function segmentOfNode(node: Node): number | null {
  const element = node.parentElement?.closest(".vel-seg") as HTMLElement | null;
  if (!element) return null;
  const segment = Number(element.dataset.seg);
  return Number.isFinite(segment) ? segment : null;
}

/// Replaces one span in place. The caret is moved onto the span first so the
/// browser performs a real edit that the undo stack records, which is what
/// `QTextCursor` did; writing `nodeValue` directly would be invisible to undo.
function replaceSpan(span: MatchSpan, value: string): boolean {
  const range = document.createRange();
  range.setStart(span.node, span.start);
  range.setEnd(span.node, span.end);
  const selection = window.getSelection();
  if (!selection) return false;
  selection.removeAllRanges();
  selection.addRange(range);
  // The caller has already put its own entry on the stack; the `beforeinput`
  // that `execCommand` may raise must not add a second one.
  suppressHistory = true;
  try {
    if (document.execCommand("insertText", false, value)) return true;
  } finally {
    suppressHistory = false;
  }
  const text = span.node.nodeValue ?? "";
  span.node.nodeValue = text.slice(0, span.start) + value + text.slice(span.end);
  return false;
}

function replaceCurrent(): void {
  const range = state.search.ranges[state.search.current];
  if (!range) return;
  const span = spanOf(range);
  if (!span) return;
  const segment = segmentOfNode(span.node);
  const value = input("replace-input").value;
  // The editor has to hold the selection for `insertText` to apply here; the
  // search box gets the caret back afterwards so the panel stays usable.
  const previous = document.activeElement as HTMLElement | null;
  $("doc-render").focus();
  if (segment !== null) {
    const target = segmentElement(segment);
    if (target) history.beginCommand([target]);
  }
  replaceSpan(span, value);
  previous?.focus();
  if (segment !== null && state.doc) {
    state.doc.dirty.add(segment);
    refreshIdentity();
    refreshButtons();
  }
  searchDirty();
}

function replaceAll(): void {
  const ranges = state.search.ranges;
  if (!ranges.length) return;
  const value = input("replace-input").value;
  const spans = ranges
    .map(spanOf)
    .filter((span): span is MatchSpan => span !== null)
    // Back to front, so rewriting a later match never shifts an earlier offset.
    .reverse();
  if (!spans.length) return;
  const segments = new Set<number>();
  for (const span of spans) {
    const segment = segmentOfNode(span.node);
    if (segment !== null) segments.add(segment);
  }
  const previous = document.activeElement as HTMLElement | null;
  $("doc-render").focus();
  const targets = Array.from(segments)
    .map((index) => segmentElement(index))
    .filter((item): item is { index: number; element: HTMLElement } => item !== null);
  if (targets.length) history.beginCommand(targets);
  for (const span of spans) replaceSpan(span, value);
  previous?.focus();
  if (segments.size && state.doc) {
    for (const segment of segments) state.doc.dirty.add(segment);
    refreshIdentity();
    refreshButtons();
  }
  searchDirty();
}

/// A task marker is real block text in the Qt view, so a click inside the marker
/// rectangle flipped the state and left the marker selected. Here the marker is
/// a non-editable glyph and the block JSON owns the state, so the flip is a data
/// change plus a repaint of that glyph; the wording never enters the text.
function toggleTask(marker: HTMLElement): void {
  const item = marker.closest("li.vel-list__item") as HTMLElement | null;
  if (!item || !state.doc) return;
  const seg = segmentInfo(item);
  if (!seg) return;
  history.beginCommand([seg]);
  const checked = item.dataset.task !== "checked";
  item.dataset.task = checked ? "checked" : "unchecked";
  marker.textContent = checked ? "☑  " : "☐  ";
  markSegmentAt(item);
  const range = document.createRange();
  range.selectNodeContents(marker);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function markSegmentAt(node: Node): void {
  const element = node.parentElement?.closest(".vel-seg") as HTMLElement | null;
  if (!element || !state.doc) return;
  state.doc.dirty.add(Number(element.dataset.seg));
  refreshIdentity();
  refreshButtons();
}

/// Records the text a keystroke is about to replace. Called from `beforeinput`
/// and from the start of an IME session.
function recordTyping(): void {
  if (suppressHistory || !state.doc || state.mode !== "document") return;
  const seg = segmentInfo(window.getSelection()?.anchorNode ?? null);
  if (!seg) return;
  history.beginTyping(seg.index, seg.element);
}

function openSearch(replace: boolean): void {
  if (!state.doc) return;
  state.search.open = true;
  $("search-panel").hidden = false;
  syncRail();
  // Ctrl+H opens with the replace row; Ctrl+F does not expand it again.
  state.search.replaceOpen = replace;
  // A selected run without a line break becomes the query, as the Qt panel did
  // (replace mode deliberately keeps the box as it is).
  if (!replace) {
    const selection = window.getSelection();
    const selected = selection && !selection.isCollapsed ? selection.toString() : "";
    if (selected && !selected.includes("\n")) input("search-input").value = selected;
  }
  $("replace-row").hidden = !state.search.replaceOpen;
  input("search-input").focus();
  input("search-input").select();
  if (input("search-input").value) searchDirty();
}

function closeSearch(): void {
  state.search.open = false;
  $("search-panel").hidden = true;
  // Closing keeps what was typed (spec 04 §4.4: 关闭面板不清空); only switching
  // documents empties the boxes, which `renderDocument` does.
  clearSearch();
  syncRail();
  if (state.doc) {
    if (state.mode === "source") sourceArea().focus();
    else $("doc-render").focus();
  }
}

// ---------------------------------------------------------------------------
// Formatting commands
// ---------------------------------------------------------------------------

/// The `<pre>` of the code block holding the caret, if any.
function currentCodePre(): HTMLElement | null {
  const selection = window.getSelection();
  const node = selection?.anchorNode;
  const element = node instanceof HTMLElement ? node : node?.parentElement ?? null;
  return element?.closest<HTMLElement>(".vel-code__pre") ?? null;
}

function currentBlock(): HTMLElement | null {
  const selection = window.getSelection();
  if (!selection || !selection.anchorNode) return null;
  let node: Node | null = selection.anchorNode;
  while (node && node !== document.body) {
    if (node instanceof HTMLElement && node.dataset.block) return node;
    node = node.parentElement;
  }
  return null;
}

/// The segment a node belongs to, which is the unit the history and the model
/// both work in.
function segmentInfo(node: Node | null): { index: number; element: HTMLElement } | null {
  const element = node instanceof Element ? node : node?.parentElement ?? null;
  const seg = element?.closest<HTMLElement>(".vel-seg");
  if (!seg) return null;
  return { index: Number(seg.dataset.seg), element: seg };
}

/// Looks a segment up after only its index is known (the search panel keeps
/// offsets, not nodes).
function segmentElement(index: number): { index: number; element: HTMLElement } | null {
  const element = $("doc-render").querySelector<HTMLElement>(`.vel-seg[data-seg="${index}"]`);
  return element ? { index, element } : null;
}

function segmentsInRange(range: Range): { index: number; element: HTMLElement }[] {
  const found: { index: number; element: HTMLElement }[] = [];
  for (const seg of Array.from($("doc-render").querySelectorAll<HTMLElement>(".vel-seg"))) {
    if (!range.intersectsNode(seg)) continue;
    found.push({ index: Number(seg.dataset.seg), element: seg });
  }
  return found;
}

/// The range a command should act on. While a button of the floating bar holds
/// the press the live selection can be gone, so the last one is reused; that is
/// what lets a second click take the mark away again.
function activeRange(): Range | null {
  const selection = window.getSelection();
  if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
    const range = selection.getRangeAt(0);
    if ($("doc-render").contains(range.commonAncestorContainer)) return range;
  }
  const saved = state.savedRange;
  if (saved && $("doc-render").contains(saved.commonAncestorContainer)) return saved.cloneRange();
  return null;
}

function markSelector(kind: "bold" | "italic" | "strike" | "code"): string {
  if (kind === "bold") return "strong,b";
  if (kind === "italic") return "em,i";
  if (kind === "strike") return "s,del,strike";
  return "code.vel-inline-code";
}

/// The mark enclosing the whole range, if there is one. Looking at
/// `commonAncestorContainer` is what makes a selection that covers the text of
/// `<strong>` count as bold; the old anchor-parent test missed exactly that and
/// wrapped a second strong instead of removing the first.
function enclosingMark(range: Range, kind: "bold" | "italic" | "strike" | "code"): HTMLElement | null {
  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  const mark = start?.closest<HTMLElement>(markSelector(kind)) ?? null;
  if (!mark) return null;
  if (!mark.contains(range.startContainer) || !mark.contains(range.endContainer)) return null;
  return mark;
}

/// Wraps the range and leaves it selected, so the same button can undo it.
function wrapRange(range: Range, kind: "bold" | "italic" | "strike" | "code"): HTMLElement | null {
  const tag = kind === "code" ? "code" : kind === "bold" ? "strong" : kind === "italic" ? "em" : "s";
  const wrapper = document.createElement(tag);
  if (kind === "code") wrapper.className = "vel-inline-code";
  try {
    wrapper.appendChild(range.extractContents());
    range.insertNode(wrapper);
  } catch {
    /* the selection crossed block boundaries; the Qt view rejected that too */
    return null;
  }
  const next = document.createRange();
  next.selectNodeContents(wrapper);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(next);
  state.savedRange = next.cloneRange();
  return wrapper;
}

/// How much text sits before `target` inside `root`. Used to remember a
/// selection as plain character offsets, which survive the node being replaced.
/// The nearest block that owns a range boundary. Offsets are meaningless across
/// blocks: a table cell and the paragraph above it can both match the same
/// character count, which is how a colour span once landed inside `<tr>`.
const HOST_SELECTOR = "td, th, p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, .vel-seg";

function blockHost(node: Node | null): HTMLElement | null {
  const element = node instanceof Element ? node : node?.parentElement ?? null;
  return element?.closest<HTMLElement>(HOST_SELECTOR) ?? null;
}

function textOf(node: Node): number {
  if (node.nodeType === Node.TEXT_NODE) return (node as Text).data.length;
  let total = 0;
  node.childNodes.forEach((child) => {
    total += textOf(child);
  });
  return total;
}

/**
 * Character offset of a DOM boundary point inside `root`.
 *
 * An offset in a text node is a character index, but an offset in an element
 * counts child nodes (`selectNodeContents` gives the number of children, not
 * their text). Adding the two conventions together is what pushed a selection
 * out of a cell and into the row, so the element case is expanded here.
 */
function offsetIn(root: Node, container: Node, offset: number): number {
  const before = textLengthBefore(root, container);
  if (container.nodeType === Node.TEXT_NODE) return before + offset;
  let extra = 0;
  const children = container.childNodes;
  for (let index = 0; index < Math.min(offset, children.length); index += 1) {
    extra += textOf(children[index]);
  }
  return before + extra;
}

function textLengthBefore(root: Node, target: Node): number {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let total = 0;
  let current = walker.nextNode();
  while (current) {
    // The target itself counts as zero: `compareDocumentPosition` on the same
    // node returns 0, so without this check the target's own text would be
    // added and every offset would land one node too far.
    if (current === target) break;
    // A text node after `target` ends the count; one inside `target` reports
    // DOCUMENT_POSITION_FOLLOWING too, which is also where the count stops.
    if (target.compareDocumentPosition(current) & Node.DOCUMENT_POSITION_FOLLOWING) break;
    total += (current as Text).data.length;
    current = walker.nextNode();
  }
  return total;
}

/// Rebuilds a selection from character offsets, so a mark that was un-wrapped
/// leaves the same text selected and the bar can keep working on it.
function rangeAtOffsets(root: Node, start: number, end: number): Range | null {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let total = 0;
  let startNode: Text | null = null;
  let startOffset = 0;
  let endNode: Text | null = null;
  let endOffset = 0;
  let current = walker.nextNode() as Text | null;
  while (current) {
    const next = total + current.data.length;
    if (!startNode && start <= next) {
      startNode = current;
      startOffset = Math.max(0, start - total);
    }
    if (end <= next) {
      endNode = current;
      endOffset = Math.max(0, end - total);
      break;
    }
    total = next;
    current = walker.nextNode() as Text | null;
  }
  if (!startNode) return null;
  if (!endNode) {
    endNode = startNode;
    endOffset = startNode.data.length;
  }
  const range = document.createRange();
  range.setStart(startNode, Math.min(startOffset, startNode.data.length));
  range.setEnd(endNode, Math.min(endOffset, endNode.data.length));
  return range;
}

/** An unwrap or a partial extract can leave an empty inline element behind,
 *  which would otherwise travel through every save as a no-op run. */
function pruneEmptyMarks(host: HTMLElement): void {
  for (const element of Array.from(host.querySelectorAll("strong, b, em, i, s, del, strike, span"))) {
    if (!element.textContent && !element.querySelector("img")) element.remove();
  }
}

function unwrapMark(mark: HTMLElement): void {
  const parent = mark.parentNode;
  // Offsets must be counted inside the same block the mark lives in; counting
  // them from the segment root would land the restored selection in an
  // earlier block whenever the mark sat inside a table cell.
  const root = blockHost(mark) ?? parent;
  if (!parent || !root || !mark.firstChild) return;
  // The selection has to be stored as offsets: boundary points that live inside
  // `mark` are gone once it is removed, which used to drop the selection and
  // hide the bar right after a second click.
  const start = textLengthBefore(root, mark);
  const end = start + (mark.textContent ?? "").length;
  while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
  parent.removeChild(mark);
  const restored = rangeAtOffsets(root, start, end);
  if (!restored) return;
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(restored);
  state.savedRange = restored.cloneRange();
}

function toggleInline(kind: "bold" | "italic" | "strike" | "code"): void {
  const range = activeRange();
  if (!range || range.collapsed) return;
  // A mark cannot span two blocks: the Qt view dropped such a selection too,
  // and the serializer would have no place for the result.
  const startSeg = segmentInfo(range.startContainer);
  const endSeg = segmentInfo(range.endContainer);
  if (!startSeg || !endSeg || startSeg.element !== endSeg.element) return;
  const existing = enclosingMark(range, kind);
  history.beginCommand([startSeg]);
  if (existing) {
    unwrapMark(existing);
    pruneEmptyMarks(startSeg.element);
  } else if (!wrapRange(range, kind)) return;
  markSegment(startSeg.element);
  updateFormatBar();
}

type BlockKind = "body" | "code" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6";

function markSegment(node: HTMLElement): void {
  // Callers pass a block (a cell, a heading) as often as a whole segment, and a
  // cell has no `data-seg`; reading it directly would mark segment `NaN` and
  // the save would skip the change.
  const seg = node.closest<HTMLElement>(".vel-seg");
  if (state.doc && seg) state.doc.dirty.add(Number(seg.dataset.seg));
  refreshIdentity();
  refreshButtons();
}

/** Puts the caret at the end of a block that was just rebuilt, so typing
 *  continues where the conversion left the text. */
function caretToEnd(element: HTMLElement): void {
  const range = document.createRange();
  range.selectNodeContents(element);
  range.collapse(false);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function setBlockKind(kind: BlockKind, record = true): void {
  const block = currentBlock();
  if (!block) return;
  const seg = block.closest(".vel-seg") as HTMLElement | null;
  if (!seg) return;
  // `record: false` is used when the caller already opened one step (clear
  // formatting turns a heading into body text and strips marks in one undo).
  const snapshot = () => {
    if (record) history.beginCommand([{ index: Number(seg.dataset.seg), element: seg }]);
  };
  if (kind === "code") {
    // A code block holds text only. The Qt view turned an inline image into its
    // Markdown literal; there is no writer on this side, so the conversion is
    // refused instead of dropping the picture.
    if (block.querySelector("img")) {
      void errorDialog("这段里有图片，代码块只保存文字。请先在源码模式里改成代码块。");
      return;
    }
    snapshot();
    const wrapper = document.createElement("div");
    wrapper.className = "vel-code";
    wrapper.dataset.block = "code";
    wrapper.dataset.lang = "";
    const clip = document.createElement("div");
    clip.className = "vel-code__clip";
    const pre = document.createElement("pre");
    pre.className = "vel-code__pre";
    pre.textContent = block.textContent ?? "";
    clip.appendChild(pre);
    wrapper.appendChild(clip);
    block.replaceWith(wrapper);
    highlightCodeBlock(pre);
    markSegment(seg);
    return;
  }
  if (block.classList.contains("vel-code")) {
    // Back out of a code block: its text becomes one paragraph, line breaks
    // included, the way `Ctrl+Alt+C` turned it back into body text.
    snapshot();
    const text = block.querySelector("pre")?.textContent ?? "";
    const lines = text.split("\n");
    const paragraph = document.createElement("p");
    paragraph.className = "vel-p";
    paragraph.dataset.block = "paragraph";
    lines.forEach((line, index) => {
      if (index) paragraph.appendChild(document.createElement("br"));
      paragraph.appendChild(document.createTextNode(line));
    });
    block.replaceWith(paragraph);
    caretToEnd(paragraph);
    markSegment(seg);
    return;
  }
  const tag = kind === "body" ? "p" : kind;
  snapshot();
  const next = document.createElement(tag);
  next.className = kind === "body" ? "vel-p" : `vel-h vel-h--${kind.slice(1)}`;
  next.dataset.block = kind === "body" ? "paragraph" : "heading";
  if (kind !== "body") next.dataset.level = kind.slice(1);
  // Alignment and inline marks stay put; only the block role changes.
  if (block.dataset.align) next.dataset.align = block.dataset.align;
  for (const name of ["data-header-is-body"]) {
    if (block.hasAttribute(name)) next.setAttribute(name, block.getAttribute(name) ?? "");
  }
  next.innerHTML = block.innerHTML;
  block.replaceWith(next);
  caretToEnd(next);
  markSegment(seg);
}

/** `Ctrl+Alt+0…6`: the level a heading already has turns it back into body. */
function toggleHeading(level: number): void {
  const block = currentBlock();
  if (!block) return;
  if (block.closest("li.vel-list__item")) return;
  const current = block.dataset.block === "heading" ? Number(block.dataset.level ?? 0) : 0;
  setBlockKind(current === level ? "body" : (`h${level}` as BlockKind));
}

/** `Ctrl+Alt+C`: body text becomes an empty-language code block and back. */
function toggleCodeBlock(): void {
  const block = currentBlock();
  if (!block) return;
  if (block.closest(".vel-tablewrap")) return;
  setBlockKind(block.classList.contains("vel-code") ? "body" : "code");
}

/** Marker spans are display-only: the model owns the numbering, so a rebuilt
 *  list has to be relabelled after the kind changes. */
function relabelList(list: HTMLElement): void {
  const ordered = list.dataset.ordered === "true";
  const start = Number(list.dataset.start ?? 1) || 1;
  Array.from(list.children).forEach((child, index) => {
    const item = child as HTMLElement;
    const marker = item.querySelector(":scope > .vel-list__marker");
    if (!marker) return;
    const task = item.dataset.task;
    marker.className = "vel-list__marker";
    if (task === "checked" || task === "unchecked") {
      marker.classList.add("vel-list__marker--task");
      marker.textContent = task === "checked" ? "☑  " : "☐  ";
    } else if (ordered) {
      marker.classList.add("vel-list__marker--ordered");
      marker.textContent = `${start + index}.`;
    } else {
      marker.classList.add("vel-list__marker--bullet");
      marker.textContent = "";
    }
  });
}

/** `Ctrl+Shift+7` / `Ctrl+Shift+8`. The marker kind belongs to the list rather
 *  than the item, so a mismatch retypes the whole list; a match lifts the item
 *  out of it, which is how the Qt view "left" a list. */
function toggleList(ordered: boolean, record = true): void {
  const block = currentBlock();
  if (!block) return;
  const seg = block.closest(".vel-seg") as HTMLElement | null;
  if (!seg) return;
  const item = block.closest("li.vel-list__item") as HTMLElement | null;
  const list = item?.parentElement as HTMLElement | null;
  if (item && list) {
    if (record) history.beginCommand([{ index: Number(seg.dataset.seg), element: seg }]);
    if ((list.dataset.ordered === "true") === ordered) {
      const blocks = Array.from(item.children).filter(
        (child) => !(child as HTMLElement).classList.contains("vel-list__marker"),
      ) as HTMLElement[];
      let anchor: Element = list;
      for (const child of blocks) {
        anchor.after(child);
        anchor = child;
      }
      item.remove();
      if (!list.children.length) list.remove();
      const first = blocks[0];
      if (first) caretToEnd(first);
    } else {
      list.dataset.ordered = String(ordered);
      list.dataset.start = ordered ? String(Number(list.dataset.start ?? 1) || 1) : "1";
      relabelList(list);
    }
    markSegment(seg);
    return;
  }
  if (block.closest(".vel-code, .vel-tablewrap, .vel-quote")) return;
  if (record) history.beginCommand([{ index: Number(seg.dataset.seg), element: seg }]);
  // A list item is body-text role in the model, so a heading sheds its level
  // instead of producing `- # heading`.
  let inner = block;
  if (block.dataset.block === "heading") {
    const plain = document.createElement("p");
    plain.className = "vel-p";
    plain.dataset.block = "paragraph";
    if (block.dataset.align) plain.dataset.align = block.dataset.align;
    plain.innerHTML = block.innerHTML;
    block.replaceWith(plain);
    inner = plain;
  }
  const fresh = document.createElement("ul");
  fresh.className = "vel-list";
  fresh.dataset.block = "list";
  fresh.dataset.ordered = String(ordered);
  fresh.dataset.start = "1";
  fresh.dataset.delimiter = ".";
  fresh.dataset.loose = "false";
  const li = document.createElement("li");
  li.className = "vel-list__item";
  li.dataset.block = "list-item";
  li.dataset.task = "none";
  li.dataset.index = "0";
  const marker = document.createElement("span");
  marker.className = ordered ? "vel-list__marker vel-list__marker--ordered" : "vel-list__marker vel-list__marker--bullet";
  marker.setAttribute("contenteditable", "false");
  marker.setAttribute("aria-hidden", "true");
  if (ordered) marker.textContent = "1.";
  li.appendChild(marker);
  inner.replaceWith(fresh);
  li.appendChild(inner);
  fresh.appendChild(li);
  caretToEnd(inner);
  markSegment(seg);
}

/**
 * `Ctrl+Shift+9`. A task item is a list item that owns a checkbox, so one
 * command covers all three states instead of needing a separate "make this a
 * task" gesture: leave the task list, retype an ordinary list, or wrap body
 * text into an unchecked item. `relabelList` rebuilds the marker, which keeps
 * the markup identical to what `render.ts` emits and `extract.ts` reads back.
 */
function toggleTaskList(): void {
  const block = currentBlock();
  if (!block) return;
  const seg = block.closest(".vel-seg") as HTMLElement | null;
  if (!seg) return;
  const item = block.closest("li.vel-list__item") as HTMLElement | null;
  const list = item?.parentElement as HTMLElement | null;
  if (item && list) {
    history.beginCommand([{ index: Number(seg.dataset.seg), element: seg }]);
    const items = Array.from(list.children) as HTMLElement[];
    const alreadyTasks = items.some((child) => (child.dataset.task ?? "none") !== "none");
    for (const child of items) child.dataset.task = alreadyTasks ? "none" : "unchecked";
    relabelList(list);
    markSegment(seg);
    return;
  }
  if (block.closest(".vel-code, .vel-tablewrap, .vel-quote")) return;
  history.beginCommand([{ index: Number(seg.dataset.seg), element: seg }]);
  // Reuse the list builder, without its own history step, so the marker
  // element and caret placement stay identical to the bullet command.
  toggleList(false, false);
  const fresh =
    ((currentBlock() ?? block).closest("li.vel-list__item") as HTMLElement | null) ??
    seg.querySelector<HTMLElement>("li.vel-list__item");
  const owner = fresh?.parentElement as HTMLElement | null;
  if (!fresh || !owner) return;
  fresh.dataset.task = "unchecked";
  relabelList(owner);
  markSegment(seg);
}

/** Tool panel alignment. GitHub honours `align` on `p` and headings, so this
 *  stays inside the HTML whitelist instead of inventing an attribute. */
function setAlign(value: "" | "left" | "center" | "right"): void {
  const block = currentBlock();
  if (!block) return;
  const seg = block.closest(".vel-seg") as HTMLElement | null;
  if (!seg) return;
  if (block.closest(".vel-tablewrap")) return;
  history.beginCommand([{ index: Number(seg.dataset.seg), element: seg }]);
  if (value) block.dataset.align = value;
  else delete block.dataset.align;
  markSegment(seg);
}

/** `Ctrl+Shift+B`: one level of quoting in, one level out. */
function toggleQuote(): void {
  const block = currentBlock();
  if (!block) return;
  const seg = block.closest(".vel-seg") as HTMLElement | null;
  if (!seg) return;
  if (block.closest(".vel-code, .vel-tablewrap")) return;
  history.beginCommand([{ index: Number(seg.dataset.seg), element: seg }]);
  const quote = block.closest(".vel-quote") as HTMLElement | null;
  if (quote) {
    // The innermost quote loses this block: the quote itself goes away when it
    // held nothing else, otherwise the block steps out behind it.
    const others = Array.from(quote.children).filter((child) => child !== block);
    if (others.length === 0) quote.replaceWith(block);
    else quote.after(block);
    caretToEnd(block);
  } else {
    const fresh = document.createElement("blockquote");
    fresh.className = "vel-quote";
    fresh.dataset.block = "quote";
    block.replaceWith(fresh);
    fresh.appendChild(block);
    caretToEnd(block);
  }
  markSegment(seg);
}

/** The link the caret sits in, for `Alt+Enter`. */
function linkAtCaret(): string | null {
  const selection = window.getSelection();
  if (!selection || !selection.anchorNode) return null;
  const node = selection.anchorNode;
  const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement);
  const anchor = element?.closest("a.vel-link") as HTMLAnchorElement | null;
  return anchor?.dataset.href ?? null;
}

/** Lifts an element's children into its parent, keeping the text in place. */
function unwrapElement(element: HTMLElement): void {
  const parent = element.parentNode;
  if (!parent) return;
  while (element.firstChild) parent.insertBefore(element.firstChild, element);
  parent.removeChild(element);
}

/**
 * Strips every mark and presentational detail the model can express, leaving
 * the text where it was. A heading drops to body text; a list, quote or code
 * block keeps its structure, because "clear formatting" must not delete a
 * construct the user built.
 */
function clearFormat(): void {
  const block = currentBlock();
  const seg = block?.closest(".vel-seg") as HTMLElement | null;
  if (!block || !seg) return;
  if (block.dataset.block === "code" || block.closest(".vel-tablewrap")) return;
  history.beginCommand([{ index: Number(seg.dataset.seg), element: seg }]);
  if (block.dataset.block === "heading") setBlockKind("body", false);
  const host = currentBlock() ?? block;
  delete host.dataset.align;
  const marks = "strong, b, em, i, s, del, strike, code.vel-inline-code, a.vel-link, span[style]";
  for (const element of Array.from(host.querySelectorAll<HTMLElement>(marks))) unwrapElement(element);
  markSegment(seg);
  updateFormatBar();
}

/** Opens the picker next to the selection, which also keeps the range alive:
 *  the popup is outside the document, so `activeRange()` still resolves it. */
function openColorForSelection(): void {
  const range = activeRange();
  if (!range) return;
  const rect = range.getBoundingClientRect();
  const box = $("content").getBoundingClientRect();
  const x = rect.width ? rect.left + rect.width / 2 : box.left + box.width / 2;
  const y = Math.max(rect.top, box.top + 64);
  const anchor = range.startContainer.parentElement?.closest<HTMLElement>("span[style]");
  const current = anchor ? rgbToHex(anchor.style.color) : null;
  openColorPicker({ x, y, current, onPick: (picked) => applyColor(picked ?? "") });
}

function rgbToHex(value: string): string | null {
  const match = value.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (match) {
    const hex = (part: string) => Number(part).toString(16).padStart(2, "0");
    return `#${hex(match[1])}${hex(match[2])}${hex(match[3])}`;
  }
  return normalizeHex(value);
}

function applyColor(color: string): void {
  const range = activeRange();
  if (!range || range.collapsed) return;
  // Colour lives inside one block. A range that starts in a cell and ends in a
  // paragraph cannot be expressed, so the two ends must agree on their host.
  const host = blockHost(range.startContainer);
  const endHost = blockHost(range.endContainer);
  if (!host || host !== endHost) return;
  // The kernel keeps `#rrggbb` and drops `rgb()` or colour names on save, so a
  // value it cannot carry is refused here instead of disappearing quietly.
  const value = color ? normalizeHex(color) : "";
  if (color && !value) return;
  const start = offsetIn(host, range.startContainer, range.startOffset);
  const end = offsetIn(host, range.endContainer, range.endOffset);
  if (start >= end) return;
  const startSeg = segmentInfo(host);
  if (!startSeg) return;
  history.beginCommand([startSeg]);
  // One span per colour run: a second colour replaces the first rather than
  // nesting a span inside it, which the exporter would read as two colours.
  // Runs that only overlap part of the selection are remembered instead of
  // dropped: recolouring one word must not strip the colour off its neighbours.
  const orphans: { color: string; start: number; end: number }[] = [];
  const overlapping = Array.from(host.querySelectorAll<HTMLElement>("span[style]")).filter((element) =>
    range.intersectsNode(element),
  );
  for (const element of overlapping) {
    const runStart = offsetIn(host, element, 0);
    const runEnd = runStart + textOf(element);
    const runColor = rgbToHex(element.style.color);
    unwrapElement(element);
    if (runColor && runEnd > runStart) orphans.push({ color: runColor, start: runStart, end: runEnd });
  }
  const paint = (from: number, to: number, hex: string): HTMLElement | null => {
    if (to - from < 1) return null;
    const target = rangeAtOffsets(host, from, to);
    if (!target) return null;
    const span = document.createElement("span");
    span.style.color = hex;
    span.appendChild(target.extractContents());
    target.insertNode(span);
    return span;
  };
  // Whatever the old runs covered outside the new range keeps its own colour.
  const repaint = (): void => {
    for (const run of orphans) {
      paint(run.start, Math.min(run.end, start), run.color);
      paint(Math.max(run.start, end), run.end, run.color);
    }
  };
  const restore = (target: Range | null): void => {
    if (!target) return;
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(target);
    state.savedRange = target.cloneRange();
  };
  if (!value) {
    repaint();
    restore(rangeAtOffsets(host, start, end));
    pruneEmptyMarks(host);
    markSegment(host);
    updateFormatBar();
    return;
  }
  const span = paint(start, end, value);
  if (!span) return;
  repaint();
  const next = document.createRange();
  next.selectNodeContents(span);
  restore(next);
  pruneEmptyMarks(host);
  markSegment(host);
  updateFormatBar();
}

function insertRule(): void {
  const block = currentBlock();
  const seg = block?.closest(".vel-seg") as HTMLElement | null;
  if (!seg || !block || !state.doc) return;
  const rule = document.createElement("hr");
  rule.className = "vel-rule";
  rule.dataset.block = "hr";
  history.beginCommand([{ index: Number(seg.dataset.seg), element: seg }]);
  // The rule joins the current segment: it is serialized together with the
  // block it follows, so the segment count stays stable.
  block.after(rule);
  state.doc.dirty.add(Number(seg.dataset.seg));
  refreshIdentity();
  refreshButtons();
}

// ---------------------------------------------------------------------------
// Table insertion
// ---------------------------------------------------------------------------

/**
 * Builds the same markup `render.ts` emits for a Markdown table: a header row
 * plus body rows, with the empty cells left truly empty. A `<br>` filler would
 * be readable by the caret but serializes as a hard break, and a line break
 * inside a GFM cell is not valid — it would corrupt the row.
 */
function buildTable(cols: number, rows: number): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "vel-tablewrap";
  wrap.dataset.block = "table";
  const table = document.createElement("table");
  table.className = "vel-table";
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (let col = 0; col < cols; col += 1) {
    const th = document.createElement("th");
    th.dataset.cell = "header";
    th.dataset.col = String(col);
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);
  const tbody = document.createElement("tbody");
  for (let row = 0; row < rows; row += 1) {
    const tr = document.createElement("tr");
    for (let col = 0; col < cols; col += 1) {
      const td = document.createElement("td");
      td.dataset.cell = "body";
      td.dataset.row = String(row);
      td.dataset.col = String(col);
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
  return wrap;
}

/** `Ctrl+Alt+T`: pick a size, then the table joins the current segment so the
 *  plan keeps its segment count and the save path needs no special case. */
function insertTable(): void {
  if (!state.doc || state.mode !== "document") return;
  const block = currentBlock();
  const seg = block?.closest(".vel-seg") as HTMLElement | null;
  if (!block || !seg) return;
  const rect = block.getBoundingClientRect();
  openTablePicker({
    x: rect.left + Math.min(rect.width / 2, 220),
    y: rect.bottom,
    onPick: (cols, rows) => {
      const wrap = buildTable(cols, rows);
      history.beginCommand([{ index: Number(seg.dataset.seg), element: seg }]);
      // A table cannot sit inside a list item or a quote level, so those get it
      // after the whole segment instead of splitting the container open.
      if (block.closest("li.vel-list__item, blockquote")) seg.appendChild(wrap);
      else block.after(wrap);
      state.doc?.dirty.add(Number(seg.dataset.seg));
      refreshIdentity();
      refreshButtons();
      const first = wrap.querySelector<HTMLElement>("th, td");
      if (!first) return;
      const caret = document.createRange();
      caret.selectNodeContents(first);
      caret.collapse(true);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(caret);
    },
  });
}

// ---------------------------------------------------------------------------
// Table editing
// ---------------------------------------------------------------------------

/** The caret's place in a table, counted the way the serializer counts. */
interface TableContext {
  wrap: HTMLElement;
  table: HTMLTableElement;
  cell: HTMLTableCellElement;
  /** 0 is the header row; body rows follow. */
  row: number;
  col: number;
}

function tableContext(): TableContext | null {
  const cell = cellAtCaret();
  const wrap = cell?.closest<HTMLElement>(".vel-tablewrap") ?? null;
  const table = wrap?.querySelector("table") ?? null;
  const tr = cell?.parentElement as HTMLTableRowElement | null;
  if (!cell || !wrap || !table || !tr) return null;
  // `rowIndex`/`cellIndex` include the header row, which is index 0 in the
  // model too, so no offset has to be remembered anywhere else.
  return { wrap, table, cell, row: tr.rowIndex, col: cell.cellIndex };
}

/** A table rendered from HTML that carried merged cells. Its `spans` are
 *  preview-only, so writing it back would drop them: editing is refused
 *  instead of quietly losing the layout. */
function isComplexTable(wrap: HTMLElement): boolean {
  return wrap.dataset.complex === "true" || wrap.getAttribute("contenteditable") === "false";
}

/** Guard shared by every table command; speaks up when it says no. */
function editableTable(): TableContext | null {
  const context = tableContext();
  if (!context) {
    showToast("光标不在表格内");
    return null;
  }
  if (isComplexTable(context.wrap)) {
    showToast("这张表有合并单元格，Markdown 存不下，只能查看");
    return null;
  }
  return context;
}

/** Keeps `data-row` / `data-col` honest after rows or columns moved. Nothing
 *  reads them yet, but the markup should still match what `render.ts` emits. */
function renumberTable(table: HTMLTableElement): void {
  Array.from(table.rows).forEach((tr, row) => {
    Array.from(tr.cells).forEach((cell, col) => {
      cell.dataset.col = String(col);
      if (cell.tagName === "TD") cell.dataset.row = String(Math.max(0, row - 1));
    });
  });
}

function tableCell(kind: "th" | "td", col: number): HTMLTableCellElement {
  const cell = document.createElement(kind);
  cell.dataset.cell = kind === "th" ? "header" : "body";
  cell.dataset.col = String(col);
  if (kind === "td") cell.dataset.row = "0";
  return cell;
}

function tableBody(table: HTMLTableElement): HTMLTableSectionElement {
  const existing = table.tBodies[0];
  if (existing) return existing;
  const fresh = document.createElement("tbody");
  table.appendChild(fresh);
  return fresh;
}

/** Runs one structure change as a single undo step and parks the caret in the
 *  cell the command produced, so a run of them continues where it left off. */
function editTable(mutate: (context: TableContext) => HTMLElement | null): void {
  const context = editableTable();
  if (!context) return;
  const seg = segmentInfo(context.wrap);
  if (!seg) return;
  history.beginCommand([seg]);
  const target = mutate(context);
  renumberTable(context.table);
  // The table is one block inside a segment, so the segment is what the save
  // path re-extracts; marking it is the only bookkeeping the change needs.
  markSegment(seg.element);
  if (target) caretToEnd(target);
  updateTablePanel();
}

/** A new row is always a body row: GFM has exactly one header row and it comes
 *  first, so "above" on the header means the first body row. */
function insertTableRow(below: boolean): void {
  editTable((context) => {
    const tr = context.cell.parentElement as HTMLTableRowElement;
    const head = context.table.rows[0];
    const width = head?.cells.length ?? 1;
    const fresh = document.createElement("tr");
    for (let col = 0; col < width; col += 1) {
      const cell = tableCell("td", col);
      // Alignment belongs to the column, so the new row has to show the same
      // one; without it the editor paints the row left-aligned while a reopened
      // file (which reads alignment off the header) centres it.
      const inherit = head?.cells[col]?.getAttribute("data-align");
      if (inherit) cell.dataset.align = inherit;
      fresh.appendChild(cell);
    }
    const inHeader = tr.parentElement?.tagName === "THEAD";
    const body = tableBody(context.table);
    if (inHeader) body.insertBefore(fresh, body.rows[0] ?? null);
    else if (below) tr.after(fresh);
    else tr.before(fresh);
    return fresh.cells[Math.min(context.col, width - 1)] ?? null;
  });
}

function deleteTableRow(): void {
  const context = editableTable();
  if (!context) return;
  if (context.row === 0) {
    showToast("表头行不能删除，要删就删整张表");
    return;
  }
  if ((context.table.tBodies[0]?.rows.length ?? 0) <= 1) {
    showToast("表格至少保留一行");
    return;
  }
  editTable((live) => {
    const tr = live.cell.parentElement as HTMLTableRowElement;
    const neighbour = (tr.nextElementSibling ?? tr.previousElementSibling) as HTMLTableRowElement | null;
    tr.remove();
    const fallback = neighbour ?? (live.table.tBodies[0]?.rows[0] as HTMLTableRowElement | undefined) ?? null;
    if (!fallback) return null;
    return (fallback.cells[Math.min(live.col, fallback.cells.length - 1)] as HTMLElement | undefined) ?? null;
  });
}

/** Alignment travels with the cell, so a column keeps its `:---:` when its
 *  neighbours are inserted around it; the new column starts unaligned. */
function insertTableColumn(left: boolean): void {
  editTable((context) => {
    const at = left ? context.col : context.col + 1;
    for (const tr of Array.from(context.table.rows)) {
      const kind = tr.parentElement?.tagName === "THEAD" ? "th" : "td";
      tr.insertBefore(tableCell(kind, at), tr.cells[at] ?? null);
    }
    const cell = context.table.rows[context.row]?.cells[at] ?? null;
    return (cell as HTMLElement | null) ?? null;
  });
}

function deleteTableColumn(): void {
  const context = editableTable();
  if (!context) return;
  const width = context.table.rows[0]?.cells.length ?? 0;
  if (width <= 1) {
    showToast("表格至少保留一列");
    return;
  }
  editTable((live) => {
    for (const tr of Array.from(live.table.rows)) tr.cells[live.col]?.remove();
    const target = Math.min(live.col, width - 2);
    return (live.table.rows[live.row]?.cells[target] as HTMLElement | null) ?? null;
  });
}

/** Row order is just the order of `rows` in the model, and column order is the
 *  order of cells, so both moves survive a save without any extra notation.
 *  The move is checked before the undo step opens: a refused command must not
 *  leave an empty entry for `Ctrl+Z` to eat. */
function moveTableRow(down: boolean): void {
  const context = editableTable();
  if (!context) return;
  const tr = context.cell.parentElement as HTMLTableRowElement;
  if (tr.parentElement?.tagName === "THEAD") {
    showToast("表头行不能移动");
    return;
  }
  if (!(down ? tr.nextElementSibling : tr.previousElementSibling)) {
    showToast(down ? "已经是最后一行" : "已经是第一行");
    return;
  }
  editTable((live) => {
    const row = live.cell.parentElement as HTMLTableRowElement;
    const other = down ? row.nextElementSibling : row.previousElementSibling;
    if (!other) return null;
    if (down) other.after(row);
    else other.before(row);
    return (row.cells[live.col] as HTMLElement | undefined) ?? null;
  });
}

function moveTableColumn(right: boolean): void {
  const context = editableTable();
  if (!context) return;
  const width = context.table.rows[0]?.cells.length ?? 0;
  if (right ? context.col + 1 >= width : context.col - 1 < 0) {
    showToast(right ? "已经是最后一列" : "已经是第一列");
    return;
  }
  editTable((live) => {
    const at = right ? live.col + 1 : live.col - 1;
    for (const tr of Array.from(live.table.rows)) {
      const cell = tr.cells[live.col];
      const other = tr.cells[at];
      if (!cell || !other) continue;
      if (right) other.after(cell);
      else other.before(cell);
    }
    return (live.table.rows[live.row]?.cells[at] as HTMLElement | undefined) ?? null;
  });
}

/** Sets the whole column, because the model stores one alignment per column and
 *  reads it back off the header cell. */
function alignTableColumn(value: "" | "left" | "center" | "right"): void {
  editTable((context) => {
    for (const tr of Array.from(context.table.rows)) {
      const cell = tr.cells[context.col];
      if (!cell) continue;
      if (value) cell.dataset.align = value;
      else delete cell.dataset.align;
    }
    return context.cell;
  });
}

function deleteTable(): void {
  const context = tableContext();
  if (!context) {
    showToast("光标不在表格内");
    return;
  }
  const seg = segmentInfo(context.wrap);
  if (!seg) return;
  history.beginCommand([seg]);
  context.wrap.remove();
  // A segment whose only block was the table would serialize to nothing and
  // leave the plan a block short, so it keeps an empty paragraph to stand on.
  if (!seg.element.querySelector("[data-block]")) seg.element.appendChild(emptyParagraph());
  markSegment(seg.element);
  caretToEnd(seg.element);
  updateTablePanel();
}

/** The placeholder `splitBlock` uses, kept in one place. */
function emptyParagraph(): HTMLElement {
  const paragraph = document.createElement("p");
  paragraph.className = "vel-p";
  paragraph.dataset.block = "paragraph";
  paragraph.appendChild(document.createElement("br"));
  return paragraph;
}

/** `Tab` / `Shift+Tab` between cells: what a table actually wants, and what an
 *  indent command can never express inside a cell. */
function moveCellFocus(from: HTMLTableCellElement, step: number): void {
  const wrap = from.closest(".vel-tablewrap");
  const cells = wrap ? Array.from(wrap.querySelectorAll<HTMLTableCellElement>("th, td")) : [];
  const index = cells.indexOf(from);
  if (index < 0) return;
  const next = cells[index + step];
  if (!next) {
    showToast(step > 0 ? "已经是最后一格" : "已经是第一格");
    return;
  }
  const range = document.createRange();
  range.selectNodeContents(next);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  updateTablePanel();
}

/** The "表格" section only makes sense with the caret in a table, so its
 *  buttons follow the selection and the status line says where the caret is. */
let tablePanelInView = false;
function updateTablePanel(): void {
  const panel = document.getElementById("table-tools");
  const status = document.getElementById("table-status");
  if (!panel || !status) return;
  const context = state.mode === "document" ? tableContext() : null;
  const complex = Boolean(context && isComplexTable(context.wrap));
  const editable = Boolean(context) && !complex;
  for (const button of Array.from(panel.querySelectorAll<HTMLButtonElement>("[data-cmd]"))) {
    button.disabled = !editable;
  }
  const remove = document.getElementById("table-delete") as HTMLButtonElement | null;
  if (remove) remove.disabled = !context;
  // Entering a cell is the one moment the section is needed, and with four
  // groups above it the card starts below the fold on a short window. The panel
  // scrolls itself rather than calling `scrollIntoView`, which would also move
  // any scrolling ancestor, and the shift happens once per entry so a panel the
  // user positioned stays put while the caret moves between cells.
  if (context && !tablePanelInView) {
    const tools = document.getElementById("tools");
    const heading = document.getElementById("table-heading");
    if (tools && heading) {
      tools.scrollTop += heading.getBoundingClientRect().top - tools.getBoundingClientRect().top;
    }
  }
  tablePanelInView = Boolean(context);
  if (!context) {
    status.textContent = "光标不在表格内";
  } else {
    const rows = context.table.rows.length;
    const cols = context.table.rows[0]?.cells.length ?? 0;
    // "行 2/3 · 列 1/3" reads as "row 2 of 3"; spelling out both totals made the
    // line wrap in the 137px the card gives it.
    status.textContent = complex
      ? `行 ${context.row + 1}/${rows} · 列 ${context.col + 1}/${cols} · 只读`
      : `行 ${context.row + 1}/${rows} · 列 ${context.col + 1}/${cols}`;
  }
  const current = context && !complex ? context.table.rows[0]?.cells[context.col]?.getAttribute("data-align") ?? "" : "";
  for (const button of Array.from(document.querySelectorAll<HTMLElement>("[data-table-align]"))) {
    if (button.dataset.tableAlign === current) button.dataset.active = "true";
    else delete button.dataset.active;
  }
}

// ---------------------------------------------------------------------------
// Link editor
// ---------------------------------------------------------------------------

function openLinkEditor(): void {
  if (!state.doc) return;
  const range = activeRange();
  const text = range ? range.toString() : "";
  state.savedRange = range ? range.cloneRange() : state.savedRange;
  input("link-text").value = text;
  input("link-href").value = "";
  const rect = range?.getBoundingClientRect() ?? null;
  const editor = $("link-editor");
  editor.hidden = false;
  const box = $("content").getBoundingClientRect();
  editor.style.left = `${Math.max(8, (rect?.left ?? box.left + 40) - box.left)}px`;
  editor.style.top = `${Math.max(8, (rect?.bottom ?? box.top + 40) - box.top + 8)}px`;
  input("link-text").focus();
}

function applyLink(): void {
  const href = ($("link-href") as HTMLInputElement).value.trim();
  const text = ($("link-text") as HTMLInputElement).value;
  $("link-editor").hidden = true;
  if (!href) return;
  // The caret sits in the dialog by now, so the range it was opened with is
  // the only one that still describes where the link belongs.
  let range = activeRange();
  if (!range) return;
  const seg = segmentInfo(range.startContainer);
  if (!seg) return;
  history.beginCommand([seg]);
  if (range.collapsed) {
    const block = currentBlock() ?? seg.element;
    const node = document.createTextNode(text || href);
    block.appendChild(node);
    range = document.createRange();
    range.selectNodeContents(node);
  }
  const anchor = document.createElement("a");
  anchor.className = "vel-link";
  anchor.dataset.href = href;
  anchor.appendChild(range.extractContents());
  range.insertNode(anchor);
  markSegment(seg.element);
}

// ---------------------------------------------------------------------------
// Context menus
// ---------------------------------------------------------------------------

/// The plain text a copy from the rendered view should put on the clipboard.
/// Markers and the hidden part of a raw block are display-only, so they are
/// dropped instead of travelling with the selection.
function selectionText(): string {
  const range = activeRange();
  if (!range || range.collapsed) return "";
  const holder = document.createElement("div");
  holder.appendChild(range.cloneContents());
  for (const node of Array.from(holder.querySelectorAll(".vel-list__marker, [contenteditable='false'], .vel-raw[hidden]"))) {
    node.remove();
  }
  return holder.textContent ?? "";
}

async function copyText(text: string): Promise<void> {
  const written = await api.writeClipboard(text);
  if (!isOk(written)) await errorDialog(written.message);
}

/// Cuts or copies the current selection. The system clipboard is written by the
/// native side, so the text never depends on the browser's own copy behaviour
/// (which would take the list markers with it).
async function copySelection(cut: boolean): Promise<void> {
  const text = selectionText();
  if (!text) return;
  const written = await api.writeClipboard(text);
  if (!isOk(written)) {
    await errorDialog(written.message);
    return;
  }
  if (!cut) return;
  const range = activeRange();
  const segments = range ? segmentsInRange(range) : [];
  if (!segments.length) return;
  history.beginCommand(segments);
  document.execCommand("delete");
  onDocumentInput();
}

async function pasteClipboard(): Promise<void> {
  const read = await api.readClipboard();
  if (!isOk(read)) {
    await errorDialog(read.message);
    return;
  }
  if (!read.text) return;
  const editor = $("doc-render");
  editor.focus();
  if (!window.getSelection()?.rangeCount) return;
  const text = read.text.replace(/\r\n?/g, "\n");
  recordEdit(() => document.execCommand("insertText", false, text));
  onDocumentInput();
}

function selectAllDocument(): void {
  const range = document.createRange();
  range.selectNodeContents($("doc-render"));
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  updateFormatBar();
}

/// A right click inside the selection keeps it, one outside moves the caret
/// there first — the same rule the browser applies before showing its menu.
function placeCaretAtPoint(x: number, y: number): void {
  const selection = window.getSelection();
  if (selection && selection.rangeCount && !selection.isCollapsed) {
    const inside = Array.from(selection.getRangeAt(0).getClientRects()).some(
      (rect) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom,
    );
    if (inside) return;
  }
  const fallback = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
  const range = fallback.caretRangeFromPoint?.(x, y) ?? null;
  if (!range || !$("doc-render").contains(range.startContainer)) return;
  selection?.removeAllRanges();
  selection?.addRange(range);
}

/** Commands that need a non-empty selection, so the menu greys them out. */
const NEEDS_SELECTION = new Set([...INLINE_COMMANDS, "color"]);

function documentMenuEntries(): MenuEntry[] {
  const hasSelection = Boolean(selectionText());
  const entries: MenuEntry[] = [
    { label: "剪切", hint: "Ctrl+X", icon: "i-cut", disabled: !hasSelection, run: () => void copySelection(true) },
    { label: "复制", hint: "Ctrl+C", icon: "i-copy", disabled: !hasSelection, run: () => void copySelection(false) },
    { label: "粘贴", hint: "Ctrl+V", icon: "i-paste", run: () => void pasteClipboard() },
    { label: "全选", hint: "Ctrl+A", icon: "i-selectall", run: selectAllDocument },
    "separator",
  ];
  // The rest is generated from the same table the buttons use, so a command
  // cannot exist in one place and be missing from the other.
  const groups: CommandGroup[] = ["inline", "block", "list", "insert"];
  groups.forEach((group, index) => {
    if (index) entries.push("separator");
    for (const command of COMMANDS) {
      if (command.group !== group || !command.menu) continue;
      entries.push({
        label: command.label,
        hint: command.hint,
        icon: command.icon,
        glyph: command.glyph,
        disabled: NEEDS_SELECTION.has(command.id) ? !hasSelection : false,
        run: () => runCommand(command.id),
      });
    }
  });
  return entries;
}

function onDocumentContextMenu(event: MouseEvent): void {
  if (!state.doc || state.mode !== "document") return;
  event.preventDefault();
  event.stopPropagation();
  placeCaretAtPoint(event.clientX, event.clientY);
  showContextMenu(event.clientX, event.clientY, documentMenuEntries());
}

/// Text fields keep cut / copy / paste, with the selection handled explicitly
/// because a custom menu cannot reuse the browser's own commands.
function onFieldContextMenu(event: MouseEvent, field: HTMLInputElement | HTMLTextAreaElement): void {
  event.preventDefault();
  event.stopPropagation();
  const start = field.selectionStart ?? 0;
  const end = field.selectionEnd ?? 0;
  const selected = field.value.slice(start, end);
  const replace = (text: string) => {
    field.setRangeText(text, field.selectionStart ?? 0, field.selectionEnd ?? 0, "end");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };
  showContextMenu(event.clientX, event.clientY, [
    {
      label: "剪切",
      hint: "Ctrl+X",
      icon: "i-cut",
      disabled: !selected,
      run: () => {
        void copyText(selected).then(() => replace(""));
      },
    },
    {
      label: "复制",
      hint: "Ctrl+C",
      icon: "i-copy",
      disabled: !selected,
      run: () => void copyText(selected),
    },
    {
      label: "粘贴",
      hint: "Ctrl+V",
      icon: "i-paste",
      run: () => {
        void api.readClipboard().then((read) => {
          if (isOk(read) && read.text) replace(read.text.replace(/\r\n?/g, "\n"));
        });
      },
    },
    "separator",
    { label: "全选", hint: "Ctrl+A", icon: "i-selectall", run: () => field.select() },
  ]);
}

/// Right-clicking anywhere else must not raise the WebView's own menu, which
/// is unstyled and offers commands this app does not have.
function onGlobalContextMenu(event: MouseEvent): void {
  const target = event.target as HTMLElement | null;
  if (!target) return;
  if (target.closest(".vel-row, #doc-render, .vel-menu")) return;
  event.preventDefault();
  const field = target.closest<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
  if (field) onFieldContextMenu(event, field);
}

// ---------------------------------------------------------------------------
// Keyboard and window behaviour
// ---------------------------------------------------------------------------

function bindUi(): void {
  $("tb-new").addEventListener("click", () => void createNewFile());
  $("tb-open").addEventListener("click", () => void pickAndOpen());
  $("empty-button").addEventListener("click", () => void pickAndOpen());
  $("empty-state").addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      void pickAndOpen();
    }
  });
  $("tb-save").addEventListener("click", () => void saveDoc());
  $("tb-export").addEventListener("click", () => void openExport());
  $("sidebar-close").addEventListener("click", () => setSidebarOpen(false));
  $("rail-sidebar").addEventListener("click", () => setSidebarOpen($("sidebar").dataset.open !== "true"));
  $("rail-files").addEventListener("click", () => showSidebarTab("files"));
  $("rail-outline").addEventListener("click", () => showSidebarTab("outline"));
  $("rail-library").addEventListener("click", () => showSidebarTab("library"));
  $("rail-skills").addEventListener("click", () => void toggleSkills());
  $("rail-search").addEventListener("click", () => (state.search.open ? closeSearch() : openSearch(false)));
  $("rail-settings").addEventListener("click", () => void openSettings());
  initLibrary({
    openAt: (path, line) => openAtLine(path, line),
    toast: (message) => showToast(message),
    // Only the registry changed; re-applying every appearance setting here would
    // run the theme and geometry path on an unrelated action.
    settingsChanged: (settings) => {
      if (state.settings) state.settings.libraries = settings.libraries;
    },
  });
  initSkills({
    toast: (message) => showToast(message),
    paths: () => state.settings?.skillPaths ?? [],
    setPaths: (paths) => {
      if (!state.settings) return;
      state.settings.skillPaths = paths;
      persist();
    },
  });

  $("tb-tools").addEventListener("click", () => setToolsOpen($("tools").dataset.open !== "true"));
  $("mode-doc").addEventListener("click", () => void setMode("document"));
  $("mode-source").addEventListener("click", () => void setMode("source"));
  $("tree-open").addEventListener("click", () => void pickFolder());
  $("tree-new").addEventListener("click", () => {
    const root = state.settings?.root;
    if (!root) {
      void pickFolder();
      return;
    }
    // With nothing selected the root itself is the target; a file row means the
    // folder that holds it. Stripping a segment off the root fallback would put
    // the new file next to the workspace instead of inside it.
    void createFile(targetDirectory() || root);
  });
  $("tree-collapse").addEventListener("click", () => {
    state.tree.expanded.clear();
    void loadTree(state.settings?.root ?? "", true);
  });
  $("search-input").addEventListener("input", () => searchDirty());
  $("search-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      gotoMatch(state.search.current + (event.shiftKey ? -1 : 1));
    }
    if (event.key === "Escape") {
      event.preventDefault();
      closeSearch();
    }
  });
  $("search-next").addEventListener("click", () => gotoMatch(state.search.current + 1));
  $("search-prev").addEventListener("click", () => gotoMatch(state.search.current - 1));
  $("search-close").addEventListener("click", () => closeSearch());
  $("search-toggle-replace").addEventListener("click", () => {
    state.search.replaceOpen = !state.search.replaceOpen;
    $("replace-row").hidden = !state.search.replaceOpen;
  });
  $("replace-one").addEventListener("click", () => replaceCurrent());
  $("replace-all").addEventListener("click", () => replaceAll());
  $("doc-render").addEventListener("input", onDocumentInput);
  $("doc-render").addEventListener("paste", onPaste);
  $("doc-render").addEventListener("beforeinput", (event) => {
    // The snapshot has to be taken before the keystroke lands; `beginTyping`
    // merges a run of them into one undo step.
    if (state.composing || event.isComposing) return;
    recordTyping();
  });
  $("doc-render").addEventListener("compositionstart", () => {
    // An IME session is one edit: snapshot once, before the first character.
    recordTyping();
    state.composing = true;
    $("doc-render").dataset.composing = "true";
    $("doc-render").focus();
  });
  $("doc-render").addEventListener("compositionend", () => {
    state.composing = false;
    $("doc-render").dataset.composing = "false";
  });
  $("source-view").addEventListener("input", () => {
    refreshIdentity();
    refreshButtons();
  });
  $("doc-render").addEventListener("keydown", onEditorKey);
  $("doc-render").addEventListener("contextmenu", onDocumentContextMenu);
  document.addEventListener("contextmenu", onGlobalContextMenu, true);
  // The floating bar must not take the selection away: a press that is
  // prevented here leaves the range (and the focus) in the document, which is
  // what lets the same button toggle the mark off again.
  $("format-bar").addEventListener("mousedown", (event) => event.preventDefault());
  // Same reason for the tool panel: a command reads the selection and the block
  // the caret is in, so a press that moves focus to the button would run it
  // against nothing.
  $("tools").addEventListener("mousedown", (event) => {
    if ((event.target as HTMLElement | null)?.closest("button")) event.preventDefault();
  });
  $("source-view").addEventListener("keydown", (event) => {
    if (event.ctrlKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void saveDoc();
    }
  });
  $("doc-render").addEventListener("click", (event) => {
    const task = (event.target as HTMLElement).closest(".vel-list__marker--task");
    if (task) {
      toggleTask(task as HTMLElement);
      return;
    }
    const anchor = (event.target as HTMLElement).closest("a.vel-link") as HTMLAnchorElement | null;
    if (anchor) void followLink(anchor.dataset.href ?? "");
  });
  $("link-apply").addEventListener("click", () => applyLink());
  $("link-cancel").addEventListener("click", () => ($("link-editor").hidden = true));
  for (const button of Array.from(document.querySelectorAll<HTMLElement>("[data-cmd]"))) {
    button.addEventListener("click", () => runToolCommand(button.dataset.cmd ?? ""));
  }
  for (const swatch of Array.from(document.querySelectorAll<HTMLElement>(".vel-swatch"))) {
    swatch.addEventListener("click", () => applyColor(swatch.dataset.color ?? ""));
  }
  window.addEventListener("keydown", onWindowKey);
  window.addEventListener("resize", () => {
    updateLayoutMode();
    updateFormatBar();
  });
  document.addEventListener("mousedown", (event) => {
    if (!state.search.open) return;
    const target = event.target as Node;
    if ($("search-panel").contains(target) || $("rail-search").contains(target)) return;
    if (isFloatingSidebar() && $("doc-scroller").contains(target)) closeSearch();
  });
}

/// True when the caret sits in a plain text control. Those carry their own undo
/// stack, so the document's undo must not hijack the shortcut.
function isTextControl(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  return active.tagName === "INPUT" || active.tagName === "TEXTAREA";
}

function onWindowKey(event: KeyboardEvent): void {
  if (event.defaultPrevented) return;
  if (state.composing) return;
  const mod = event.ctrlKey || event.metaKey;
  if (mod && event.key.toLowerCase() === "s") {
    event.preventDefault();
    void saveDoc();
  } else if (mod && event.key.toLowerCase() === "o") {
    event.preventDefault();
    void pickAndOpen();
  } else if (mod && event.key.toLowerCase() === "n") {
    // Same as the toolbar button: a real file is created, so this is 「新建」 in
    // the Word sense rather than a blank buffer that has no path yet.
    event.preventDefault();
    void createNewFile();
  } else if (mod && event.shiftKey && event.key.toLowerCase() === "f") {
    // Global search sits next to the in-document find, the same way VS Code
    // splits Ctrl+F and Ctrl+Shift+F.  Checked before plain Ctrl+F because the
    // shifted key still lowercases to "f".
    event.preventDefault();
    showSidebarTab("library", true);
  } else if (mod && event.key.toLowerCase() === "f") {
    event.preventDefault();
    openSearch(false);
  } else if (mod && event.key.toLowerCase() === "h") {
    event.preventDefault();
    openSearch(true);
  } else if (mod && state.mode === "document" && event.key.toLowerCase() === "z" && !isTextControl()) {
    // Every change — typing, formatting, block structure — is on the app's own
    // stack (see history.ts), so the shortcut never reaches the browser's.
    event.preventDefault();
    if (event.shiftKey) doRedo();
    else doUndo();
  } else if (mod && state.mode === "document" && event.key.toLowerCase() === "y" && !isTextControl()) {
    event.preventDefault();
    doRedo();
  } else if (mod && event.key === ",") {
    event.preventDefault();
    void openSettings();
  } else if (mod && event.key === "\\") {
    event.preventDefault();
    setSidebarOpen($("sidebar").dataset.open !== "true");
  } else if (mod && event.shiftKey && event.key.toLowerCase() === "e") {
    event.preventDefault();
    showSidebarTab("files");
    setSidebarOpen(true);
  } else if (mod && event.shiftKey && event.key.toLowerCase() === "k") {
    // The skills view replaces the document area, so this is a toggle rather
    // than "open a panel" — same key closes it again.
    event.preventDefault();
    void toggleSkills();
  } else if (event.key === "F6") {
    event.preventDefault();
    void setMode(state.mode === "document" ? "source" : "document");
  } else if (event.key === "Escape") {
    if (skillsOpen()) {
      closeSkillsView();
      event.preventDefault();
    } else if (!$("link-editor").hidden) {
      $("link-editor").hidden = true;
      event.preventDefault();
    } else if (state.search.open) {
      closeSearch();
      event.preventDefault();
    } else if (isFloatingSidebar() && $("sidebar").dataset.open === "true") {
      setSidebarOpen(false, false);
      event.preventDefault();
    }
  }
}

function onEditorKey(event: KeyboardEvent): void {
  const mod = event.ctrlKey || event.metaKey;
  // Block-structure shortcuts key off `code`, not `key`: the same physical key
  // produces `&` or `7` depending on the layout, and Ctrl+Alt+digit can arrive
  // as an AltGr character.
  if (event.altKey && !mod && event.key === "Enter") {
    const href = linkAtCaret();
    if (href) {
      event.preventDefault();
      void followLink(href);
      return;
    }
  }
  // Every formatting shortcut comes from one table, so a key a button
  // advertises is the key that runs it (see commands.ts). Headings toggle, so
  // the same combination on the same line gives body text back.
  for (const binding of KEYMAP) {
    if (!matches(event, binding)) continue;
    event.preventDefault();
    runCommand(binding.id);
    return;
  }
  if (event.key === "Enter" && state.mode === "document") {
    const pre = currentCodePre();
    if (pre) {
      // A code block keeps its line breaks in the text itself. The browser's
      // default would insert a `<br>`, which `textContent` cannot see, so the
      // newline would vanish on save.
      event.preventDefault();
      recordEdit(() => document.execCommand("insertText", false, "\n"));
      onDocumentInput();
      return;
    }
    const block = currentBlock();
    if (block?.closest(".vel-list__item")) {
      event.preventDefault();
      splitListItem(block.closest(".vel-list__item") as HTMLElement);
      return;
    }
    if (block?.dataset.block === "paragraph" || block?.dataset.block === "heading") {
      event.preventDefault();
      splitBlock(block);
      return;
    }
    if (block?.closest(".vel-tablewrap")) {
      // A GFM row is one line, so a `<br>` in a cell exports as a backslash
      // plus a newline and splits the row in two on the next save. Enter is
      // refused rather than silently corrupting the table; Tab moves between
      // cells instead.
      event.preventDefault();
      showToast("单元格里不能换行，用 Tab 换格，用右侧「表格」加行");
      return;
    }
  }
  if (event.key === "Tab") {
    const cell = state.mode === "document" ? cellAtCaret() : null;
    if (cell) {
      event.preventDefault();
      moveCellFocus(cell, event.shiftKey ? -1 : 1);
      return;
    }
    const block = currentBlock();
    if (block?.closest(".vel-list, .vel-code")) {
      event.preventDefault();
      recordEdit(() => document.execCommand(event.shiftKey ? "outdent" : "indent"));
      onDocumentInput();
    }
  }
}

/** Splits the list item at the caret into a new item of the same list. */
function splitListItem(item: HTMLElement): void {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return;
  const seg = segmentInfo(item);
  if (!seg) return;
  history.beginCommand([seg]);
  const range = selection.getRangeAt(0);
  const next = item.cloneNode(false) as HTMLElement;
  const trailing = document.createRange();
  trailing.selectNodeContents(item);
  trailing.setStart(range.endContainer, range.endOffset);
  const fragment = trailing.extractContents();
  const paragraph = document.createElement("p");
  paragraph.className = "vel-p";
  paragraph.dataset.block = "paragraph";
  paragraph.appendChild(fragment);
  if (!paragraph.textContent) paragraph.appendChild(document.createElement("br"));
  next.appendChild(paragraph);
  item.after(next);
  const caret = document.createRange();
  caret.setStart(paragraph, 0);
  caret.collapse(true);
  selection.removeAllRanges();
  selection.addRange(caret);
  markSegmentAt(next);
}

function splitBlock(block: HTMLElement): void {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return;
  const seg = segmentInfo(block);
  if (!seg) return;
  history.beginCommand([seg]);
  const range = selection.getRangeAt(0);
  const after = range.cloneRange();
  after.selectNodeContents(block);
  after.setStart(range.endContainer, range.endOffset);
  const fragment = after.extractContents();
  const next = document.createElement(block.tagName.toLowerCase());
  next.className = block.className;
  for (const attr of Array.from(block.attributes)) {
    if (attr.name.startsWith("data-")) next.setAttribute(attr.name, attr.value);
  }
  next.appendChild(fragment);
  if (!next.textContent) next.appendChild(document.createElement("br"));
  block.after(next);
  const caret = document.createRange();
  caret.setStart(next, 0);
  caret.collapse(true);
  selection.removeAllRanges();
  selection.addRange(caret);
  markSegmentAt(next);
}

async function pickAndOpen(): Promise<void> {
  const picked = await api.pickMarkdown();
  if (!isOk(picked)) return;
  await openPath(picked.path);
}

async function pickFolder(): Promise<void> {
  const picked = await api.pickFolder();
  if (!isOk(picked)) return;
  if (state.settings) {
    state.settings.root = picked.path;
    persist();
  }
  await loadTree(picked.path);
  setSidebarTab("files");
  setSidebarOpen(true);
}

async function followLink(href: string): Promise<void> {
  const doc = state.doc;
  if (!doc || !href) return;
  const inspected = await api.inspectLink(doc.path, href);
  if (!isOk(inspected)) {
    await errorDialog(inspected.message);
    return;
  }
  if (inspected.action === "external") {
    const answer = await chooseDialog({
      title: "打开外部链接",
      message: `将在浏览器中打开：\n${inspected.url}`,
      buttons: [
        { label: "取消", value: "cancel" },
        { label: "继续访问", value: "open", kind: "primary" },
      ],
    });
    if (answer === "open") await api.openExternal(inspected.url);
    return;
  }
  if (await confirmDiscard()) return;
  await openPath(inspected.document.path);
}

/**
 * Effect implementations, keyed by the ids declared in `commands.ts`. One table
 * for the tool panel, the floating bar, the context menu and the keyboard means
 * a button can never advertise a shortcut that no longer runs.
 */
const runners: Record<string, () => void> = {
  bold: () => toggleInline("bold"),
  italic: () => toggleInline("italic"),
  strike: () => toggleInline("strike"),
  code: () => toggleInline("code"),
  color: () => openColorForSelection(),
  "clear-format": () => clearFormat(),
  h1: () => setBlockKind("h1"),
  h2: () => setBlockKind("h2"),
  h3: () => setBlockKind("h3"),
  h4: () => setBlockKind("h4"),
  h5: () => setBlockKind("h5"),
  h6: () => setBlockKind("h6"),
  "heading-1": () => toggleHeading(1),
  "heading-2": () => toggleHeading(2),
  "heading-3": () => toggleHeading(3),
  "heading-4": () => toggleHeading(4),
  "heading-5": () => toggleHeading(5),
  "heading-6": () => toggleHeading(6),
  body: () => setBlockKind("body"),
  codeblock: () => toggleCodeBlock(),
  rule: () => insertRule(),
  "align-left": () => setAlign("left"),
  "align-center": () => setAlign("center"),
  "align-right": () => setAlign("right"),
  "align-none": () => setAlign(""),
  ul: () => toggleList(false),
  ol: () => toggleList(true),
  task: () => toggleTaskList(),
  quote: () => toggleQuote(),
  link: () => openLinkEditor(),
  image: () => void insertImage(),
  table: () => void insertTable(),
  "table-delete": () => deleteTable(),
  "row-above": () => insertTableRow(false),
  "row-below": () => insertTableRow(true),
  "row-delete": () => deleteTableRow(),
  "col-left": () => insertTableColumn(true),
  "col-right": () => insertTableColumn(false),
  "col-delete": () => deleteTableColumn(),
  "row-up": () => moveTableRow(false),
  "row-down": () => moveTableRow(true),
  "col-move-left": () => moveTableColumn(false),
  "col-move-right": () => moveTableColumn(true),
  "cell-align-left": () => alignTableColumn("left"),
  "cell-align-center": () => alignTableColumn("center"),
  "cell-align-right": () => alignTableColumn("right"),
  "cell-align-none": () => alignTableColumn(""),
};

function runCommand(id: string): void {
  runners[id]?.();
}

function runToolCommand(command: string): void {
  runCommand(command);
}

async function insertImage(): Promise<void> {
  const doc = state.doc;
  if (!doc) return;
  const picked = await api.pickImage();
  if (!isOk(picked)) return;
  const imported = await api.importImage(doc.path, picked.path);
  if (!isOk(imported)) {
    await errorDialog(imported.message);
    return;
  }
  const block = currentBlock() ?? $("doc-render");
  const seg = segmentInfo(block);
  if (seg) history.beginCommand([seg]);
  const img = document.createElement("img");
  img.className = "vel-image";
  img.dataset.src = imported.src;
  img.dataset.alt = imported.name;
  img.alt = imported.name;
  const resolved = await api.resolveImage(doc.path, imported.src);
  if (isOk(resolved)) img.src = resolved.src;
  const selection = window.getSelection();
  if (selection && selection.rangeCount > 0 && block.contains(selection.anchorNode)) {
    const range = selection.getRangeAt(0);
    range.collapse(false);
    range.insertNode(img);
  } else {
    block.appendChild(img);
  }
  markSegmentAt(img);
}

/// Which inline marks the range sits in. The bar lights those buttons up, and
/// their state is what tells the user a second press removes the mark instead
/// of adding another one.
function activeMarks(range: Range): Set<string> {
  const marks = new Set<string>();
  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  let node: Element | null = start;
  while (node && !node.classList.contains("vel-seg")) {
    const tag = node.tagName.toLowerCase();
    if (tag === "strong" || tag === "b") marks.add("bold");
    else if (tag === "em" || tag === "i") marks.add("italic");
    else if (tag === "s" || tag === "del" || tag === "strike") marks.add("strike");
    else if (node.classList.contains("vel-inline-code")) marks.add("code");
    node = node.parentElement;
  }
  return marks;
}

function updateFormatBar(): void {
  const bar = $("format-bar");
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount || state.mode !== "document") {
    bar.hidden = true;
    return;
  }
  const range = selection.getRangeAt(0);
  if (!$("doc-render").contains(range.commonAncestorContainer)) {
    bar.hidden = true;
    return;
  }
  const rect = range.getBoundingClientRect();
  const box = $("content").getBoundingClientRect();
  bar.hidden = false;
  bar.style.left = `${Math.min(Math.max(8, rect.left - box.left + rect.width / 2 - 110), box.width - 230)}px`;
  bar.style.top = `${Math.max(8, rect.top - box.top - 46)}px`;
  const marks = activeMarks(range);
  for (const button of Array.from(bar.querySelectorAll<HTMLElement>("[data-cmd]"))) {
    const id = button.dataset.cmd ?? "";
    const on = INLINE_COMMANDS.has(id) && marks.has(id);
    if (on) button.dataset.active = "true";
    else delete button.dataset.active;
    button.setAttribute("aria-pressed", String(on));
  }
}

/// Keeps the range a command can fall back on. Pressing the bar keeps the
/// selection alive, so this is only needed when the focus has moved away (the
/// link dialog) and the command runs on the remembered range.
function onSelectionChange(): void {
  const selection = window.getSelection();
  if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
    const range = selection.getRangeAt(0);
    if ($("doc-render").contains(range.commonAncestorContainer)) state.savedRange = range.cloneRange();
  }
  updateFormatBar();
  updateTablePanel();
}

/// The caret's cell, if it is inside a table. `data-align` on the cell is the
/// column's alignment, so this only ever answers "am I in a cell".
function cellAtCaret(): HTMLTableCellElement | null {
  const node = window.getSelection()?.anchorNode ?? null;
  const element = node instanceof Element ? node : node?.parentElement ?? null;
  const cell = element?.closest("th, td") ?? null;
  return $("doc-render").contains(cell) ? (cell as HTMLTableCellElement) : null;
}

/// A short-lived note in the corner. `#toast` had a style but no code behind
/// it, which is why the cell/pipe rule below had nowhere to speak.
let toastTimer = 0;
function showToast(message: string): void {
  const toast = $("toast") as HTMLElement;
  toast.textContent = message;
  toast.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.hidden = true;
  }, 2600);
}

function onDocumentInput(): void {
  const selection = window.getSelection();
  const node = selection?.anchorNode;
  if (node) markSegmentAt(node);
  // The Qt view re-coloured a code block on the next layout after every
  // keystroke; painting the ranges again here is the equivalent.
  const pre = currentCodePre();
  if (pre) highlightCodeBlock(pre);
  updateFormatBar();
}

/// Re-serialises the dirty segments and drops the dirty marks when the draft
/// turns out to equal the saved text. Only undo/redo can walk the document back
/// to that state, so this never runs on ordinary typing.
async function reconcileDirty(): Promise<void> {
  const doc = state.doc;
  if (!doc || state.mode !== "document" || state.busy || doc.dirty.size === 0) return;
  const draft = await collectDraft();
  if (draft === null || state.doc !== doc) return;
  doc.text = draft;
  if (draft === doc.savedText) doc.dirty.clear();
  refreshIdentity();
  refreshButtons();
  searchDirty();
}

/// Paste takes the clipboard's plain text only, with `CRLF`/`CR` folded to `LF`,
/// exactly like `DocumentView` did. Letting the default paste through would drag
/// in the source application's fonts, colours and nested markup.
function onPaste(event: ClipboardEvent): void {
  const editor = $("doc-render");
  if (!editor.contains(document.activeElement) && document.activeElement !== editor) return;
  if (editor.closest("[contenteditable]") !== editor || editor.contentEditable !== "true") return;
  const text = event.clipboardData?.getData("text/plain");
  if (text == null) return;
  event.preventDefault();
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized) return;
  recordEdit(() => document.execCommand("insertText", false, normalized));
  onDocumentInput();
}

/// Runs a programmatic edit as one undo step. The caret has to be in the
/// document already; the snapshot is taken here because the `beforeinput` the
/// edit may raise is suppressed.
function recordEdit(run: () => void): void {
  const seg = segmentInfo(window.getSelection()?.anchorNode ?? null);
  if (seg) history.beginCommand([seg]);
  suppressHistory = true;
  try {
    run();
  } finally {
    suppressHistory = false;
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

async function openSettings(): Promise<void> {
  if (!state.settings) return;
  await openSettingsDialog({
    settings: state.settings,
    configPath: state.configPath,
    portable: state.portable,
    onChange: (next) => {
      applySettings(next);
      persist();
    },
  });
}

// ---------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------

interface ChoiceButton {
  label: string;
  value: string;
  kind?: "primary" | "danger" | "secondary";
}

function chooseDialog(options: {
  title: string;
  message: string;
  error?: string;
  buttons: ChoiceButton[];
}): Promise<string> {
  return new Promise((resolve) => {
    const scrim = $("scrim");
    scrim.replaceChildren();
    scrim.hidden = false;
    const card = document.createElement("section");
    card.className = "vel-modal";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    const title = document.createElement("h2");
    title.className = "vel-modal__title";
    title.textContent = options.title;
    const message = document.createElement("p");
    message.className = "vel-modal__message";
    message.textContent = options.message;
    card.append(title, message);
    if (options.error) {
      const error = document.createElement("p");
      error.className = "vel-modal__error";
      error.textContent = options.error;
      card.appendChild(error);
    }
    const actions = document.createElement("div");
    actions.className = "vel-modal__actions";
    const close = (value: string) => {
      scrim.hidden = true;
      scrim.replaceChildren();
      document.removeEventListener("keydown", onKey, true);
      resolve(value);
    };
    for (const button of options.buttons) {
      const node = document.createElement("button");
      node.className = `vel-btn vel-btn--${button.kind ?? "secondary"}`;
      if (button.kind === "danger") node.classList.add("vel-btn--danger");
      node.textContent = button.label;
      node.addEventListener("click", () => close(button.value));
      actions.appendChild(node);
    }
    card.appendChild(actions);
    scrim.appendChild(card);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close("cancel");
      }
    };
    document.addEventListener("keydown", onKey, true);
    const cancel = options.buttons.find((button) => button.value === "cancel");
    const preferred = options.buttons.find((button) => button.value !== "cancel") ?? cancel;
    (Array.from(actions.children) as HTMLElement[])
      .find((node) => node.textContent === preferred?.label)
      ?.focus();
  });
}

async function errorDialog(message: string): Promise<void> {
  await chooseDialog({ title: "Quire", message, buttons: [{ label: "知道了", value: "ok", kind: "primary" }] });
}

// ---------------------------------------------------------------------------
// Window: geometry restore, close handshake
// ---------------------------------------------------------------------------

async function saveWorkspace(): Promise<void> {
  if (!state.settings) return;
  const win = getCurrentWindow();
  try {
    const maximized = await win.isMaximized();
    // A maximised frame reports the screen rectangle, not the size the window
    // would return to, so the last normal frame is kept — the same split
    // `restoreGeometry` made between the frame and the state flag.
    if (!maximized) {
      const factor = await win.scaleFactor();
      const size = await win.innerSize();
      const position = await win.outerPosition();
      state.settings.geometry = {
        width: Math.round(size.width / factor),
        height: Math.round(size.height / factor),
        x: Math.round(position.x / factor),
        y: Math.round(position.y / factor),
        maximized: false,
      };
    } else {
      state.settings.geometry = {
        ...(state.settings.geometry ?? { width: 820, height: 900, x: 0, y: 0 }),
        maximized: true,
      };
    }
  } catch {
    /* the window may already be gone; keep the previous geometry */
  }
  persist();
}

async function setupWindow(): Promise<void> {
  const win = getCurrentWindow();
  await win.onCloseRequested(async (event) => {
    if (state.busy) {
      event.preventDefault();
      return;
    }
    if (isDirty()) {
      event.preventDefault();
      const answer = await chooseDialog({
        title: "未保存更改",
        message: "当前文档有未保存更改。",
        buttons: [
          { label: "继续编辑", value: "cancel" },
          { label: "不保存并退出", value: "discard" },
          { label: "保存并退出", value: "save", kind: "primary" },
        ],
      });
      if (answer === "save") {
        if (!(await saveDoc())) return;
      } else if (answer !== "discard") {
        return;
      }
    }
    await discardFreshFiles(false);
    await saveWorkspace();
    await win.destroy();
  });
}

/// Opens the path the process was launched with, before falling back to the
/// remembered workspace. This is what makes "Open with Quire" work.
/// A second launch forwards its command line to this instance instead of opening
/// a window of its own. Raising the window already happened in the shell, so an
/// empty request is complete; a path still has to go through the normal open,
/// which may first ask about unsaved changes.
async function listenHandoff(): Promise<void> {
  await listen<{ path: string | null; source: boolean }>("vellora://handoff", (event) => {
    const path = event.payload.path;
    if (!path) return;
    void openRequested(path, event.payload.source);
  });
}

async function openInitialPath(): Promise<void> {
  const initial = await api.initialPath();
  if (!isOk(initial) || !initial.path) return;
  await openRequested(initial.path, initial.source);
}

/// Shared entry for anything that arrives from outside the window: the command
/// line, a drag-and-drop of a folder or the hand-off from a second launch. A
/// markdown path becomes the document, a folder becomes the tree root.
async function openRequested(path: string, source = false): Promise<void> {
  const kind = await api.pathKind(path);
  if (!isOk(kind)) return;
  if (kind.kind === "markdown") {
    await openPath(path);
    if (source && state.doc) await setMode("source");
    return;
  }
  if (kind.kind === "dir") {
    if (state.settings) {
      state.settings.root = path;
      persist();
    }
    await loadTree(path);
    setSidebarTab("files");
    setSidebarOpen(true);
  }
}

/// A dropped folder becomes the workspace root, a dropped Markdown file opens.
/// This mirrors `MainWindow::dropEvent`, including the "first item wins" rule.
async function setupDragDrop(): Promise<void> {
  await getCurrentWebview().onDragDropEvent(async (event) => {
    if (event.payload.type !== "drop") return;
    for (const path of event.payload.paths) {
      const kind = await api.pathKind(path);
      if (!isOk(kind)) continue;
      if (kind.kind === "dir") {
        if (state.settings) {
          state.settings.root = path;
          persist();
        }
        await loadTree(path);
        setSidebarTab("files");
        setSidebarOpen(true);
        return;
      }
      if (kind.kind === "markdown") {
        await openPath(path);
        return;
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

void boot();
setInterval(updateFormatBar, 250);
document.addEventListener("selectionchange", onSelectionChange);
