/**
 * Skills view: a browser and editor for `SKILL.md` packages.
 *
 * The frontmatter is edited field-by-field but written back as line spans (see
 * `skills.rs`), so a field the user did not touch keeps its original bytes —
 * comments, quoting style and list layout included.  This file only decides
 * *which* fields changed; it never re-serialises the YAML itself.
 *
 * The body is a plain textarea rather than the rich document editor.  A skill is
 * an instruction file read by a model: indentation, code fences and prompt
 * wording matter, and a rich editor rewrites all three.  Reusing the document
 * pipeline would also mean threading a second document through `state.doc`,
 * which is a global singleton the whole editor depends on.
 */

import { api, type SkillEntry, type SkillFile } from "./ipc";
import { showContextMenu } from "./context-menu";
import { renderPlan, resetCodeHighlights } from "./render";

export interface SkillHooks {
  toast(message: string): void;
  /** Folders and `.md` files the user added by hand, from settings. */
  paths(): string[];
  /** Persists a new list of those paths. */
  setPaths(paths: string[]): void;
}

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const field = (id: string): HTMLInputElement | HTMLTextAreaElement =>
  document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement;

/** `description_zh` lives in `#skill-description-zh`; underscores would break
 *  the id lookup otherwise. */
const domId = (key: string): string => `skill-${key.replace(/_/g, "-")}`;

/** Fields the form edits.  Anything else in the file stays exactly where it was. */
const EDITABLE = ["name", "description", "description_zh", "version", "category"] as const;

let hooks: SkillHooks | null = null;
let skills: SkillEntry[] = [];
let current: SkillEntry | null = null;
let baseline: Record<string, string> = {};
let baselineBody = "";
let filter = "";
let loaded = false;
let workspace: string | null = null;
/** `"edit"` shows the Markdown source, `"preview"` the rendered document. */
let bodyMode: "edit" | "preview" = "edit";
/** Guards against a slow preview overwriting a newer one. */
let previewSeq = 0;

export function initSkills(handlers: SkillHooks): void {
  hooks = handlers;
  $("skill-filter").addEventListener("input", () => {
    filter = (field("skill-filter") as HTMLInputElement).value.trim().toLowerCase();
    renderList();
  });
  $("skill-close").addEventListener("click", () => closeSkillsView());
  $("skill-add").addEventListener("click", () => openAddMenu());
  $("skill-mode-edit").addEventListener("click", () => setBodyMode("edit"));
  $("skill-mode-preview").addEventListener("click", () => setBodyMode("preview"));
  $("skill-save").addEventListener("click", () => void save());
  $("skill-revert").addEventListener("click", () => restoreBaseline());
  for (const id of EDITABLE) {
    const node = field(domId(id));
    node.addEventListener("input", () => refreshDirty());
  }
  field("skill-body").addEventListener("input", () => refreshDirty());
  // Ctrl+S inside the skills view saves the skill, not the document behind it.
  document.addEventListener("keydown", (event) => {
    if ($("skill-view").hidden) return;
    if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") return;
    event.preventDefault();
    event.stopPropagation();
    void save();
  }, true);
}

export function skillsOpen(): boolean {
  return !$("skill-view").hidden;
}

export async function openSkillsView(root: string | null): Promise<void> {
  workspace = root;
  $("app").dataset.skill = "true";
  $("skill-view").hidden = false;
  $("rail-skills").dataset.checked = "true";
  $("rail-skills").setAttribute("aria-pressed", "true");
  if (!loaded) {
    await load();
  } else {
    renderList();
  }
}

export function closeSkillsView(): void {
  $("skill-view").hidden = true;
  delete $("app").dataset.skill;
  $("rail-skills").dataset.checked = "false";
  $("rail-skills").setAttribute("aria-pressed", "false");
  // The preview borrows the document renderer, which keeps its highlight ranges
  // in one module-level map; rendering a preview cleared the document's.  Put
  // them back so code blocks behind the view are still coloured when it closes.
  if (bodyMode === "preview") resetCodeHighlights($("doc-render"));
}

async function load(): Promise<void> {
  $("skill-placeholder").hidden = false;
  $("skill-placeholder").textContent = "正在读取技能…";
  $("skill-editor").hidden = true;
  const extra = hooks?.paths() ?? [];
  const reply = await api.listSkills(workspace, extra);
  if (!reply.ok) {
    $("skill-placeholder").textContent = reply.message;
    return;
  }
  skills = reply.skills;
  loaded = true;
  renderList();
  if (skills.length) {
    // Keep the selection across a reload of the source list.
    const selected = (current && skills.find((entry) => entry.path === current?.path)) ?? skills[0];
    await select(selected);
  } else {
    $("skill-placeholder").hidden = false;
    $("skill-placeholder").textContent =
      "没有找到技能。用户级放在 ~/.workbuddy/skills，项目级放在工作区的 .workbuddy/skills，也可以点右上角「＋」添加任意文件夹或 Markdown 文件。";
  }
}

function openAddMenu(): void {
  const button = $("skill-add");
  const box = button.getBoundingClientRect();
  showContextMenu(box.left, box.bottom + 4, [
    { label: "添加文件夹…", icon: "i-folder", run: () => void addFolder() },
    { label: "添加 Markdown 文件…", icon: "i-file-plus", run: () => void addFile() },
  ]);
}

/** Windows path comparison: a picker returns `C:/…`, a directory walk returns
 *  `C:\…`, and the same folder has to read as the same source either way. */
const samePath = (a: string, b: string): boolean =>
  a.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() ===
  b.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** Adds a path to the persisted list, then reloads the list in place. */
async function addPath(path: string): Promise<void> {
  const existing = hooks?.paths() ?? [];
  if (existing.some((value) => samePath(value, path))) {
    hooks?.toast("这个位置已经在列表里了");
    return;
  }
  hooks?.setPaths([...existing, path]);
  loaded = true;
  await load();
}

async function addFolder(): Promise<void> {
  const reply = await api.pickFolder();
  if (!reply.ok || !reply.path) return;
  await addPath(reply.path);
}

async function addFile(): Promise<void> {
  const reply = await api.pickMarkdown();
  if (!reply.ok || !reply.path) return;
  await addPath(reply.path);
}

async function removeManual(path: string): Promise<void> {
  const existing = hooks?.paths() ?? [];
  hooks?.setPaths(existing.filter((value) => !samePath(value, path)));
  if (current && samePath(current.root, path)) current = null;
  await load();
}

const GROUPS: { key: SkillEntry["source"]; label: string }[] = [
  { key: "project", label: "项目技能" },
  { key: "user", label: "用户技能" },
  { key: "manual", label: "手动添加" },
];

function renderList(): void {
  const host = $("skill-list");
  host.replaceChildren();
  const visible = skills.filter((entry) => {
    if (!filter) return true;
    return (
      entry.name.toLowerCase().includes(filter) ||
      entry.description.toLowerCase().includes(filter)
    );
  });
  if (visible.length === 0) {
    const empty = document.createElement("p");
    empty.className = "vel-skills__empty";
    empty.textContent = skills.length ? "没有匹配的技能" : "没有找到技能";
    host.appendChild(empty);
    return;
  }
  for (const group of GROUPS) {
    const items = visible.filter((entry) => entry.source === group.key);
    if (!items.length) continue;
    const heading = document.createElement("p");
    heading.className = "vel-skills__group";
    heading.textContent = group.label;
    host.appendChild(heading);
    for (const entry of items) {
      const row = document.createElement("div");
      row.className = "vel-skills__item";
      row.dataset.id = entry.id;
      row.dataset.path = entry.path;
      row.dataset.root = entry.root;
      row.dataset.kind = entry.kind;
      if (current?.id === entry.id) row.dataset.current = "true";
      const open = document.createElement("button");
      open.type = "button";
      open.className = "vel-skills__open";
      open.title = entry.file;
      const name = document.createElement("span");
      name.className = "vel-skills__item-name";
      name.textContent = entry.name;
      const desc = document.createElement("span");
      desc.className = "vel-skills__item-desc";
      // A loose file usually has no description; repeating 「Markdown 文件」 on
      // every row is noise.  Show the part of the path below the folder the user
      // registered instead — it is what tells two same-named notes apart.
      const rel =
        entry.kind === "file" && entry.file.toLowerCase().startsWith(entry.root.toLowerCase())
          ? entry.file.slice(entry.root.length).replace(/^[\\/]/, "")
          : "";
      const nested = rel.includes("\\") || rel.includes("/");
      desc.textContent =
        entry.description || (entry.kind === "dir" ? "（没有描述）" : nested ? rel : "");
      open.append(name);
      if (desc.textContent) open.append(desc);
      open.addEventListener("click", () => void select(entry));
      row.appendChild(open);
      if (entry.source === "manual") {
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "vel-skills__remove";
        remove.setAttribute("aria-label", `移除「${entry.name}」`);
        remove.title = "从这个列表移除（不会删除文件）";
        remove.innerHTML = '<svg><use href="#i-close" /></svg>';
        // `root` is the folder or file the user added, which is what settings
        // holds; `path` is this entry, which may be a file inside that folder.
        remove.addEventListener("click", () => void removeManual(entry.root));
        row.appendChild(remove);
      }
      host.appendChild(row);
    }
  }
}

async function select(entry: SkillEntry): Promise<void> {
  const reply = await api.readSkill(entry.path);
  if (!reply.ok) {
    hooks?.toast(reply.message);
    return;
  }
  current = entry;
  baseline = {};
  for (const key of EDITABLE) {
    baseline[key] = reply.fields[key] ?? "";
  }
  // The textarea normalises CRLF to LF, so a CRLF file would look dirty the
  // moment it opened.  Compare against what the widget actually holds.
  baselineBody = reply.body.replace(/\r\n/g, "\n");
  const nameField = field("skill-name") as HTMLInputElement;
  // A skill's name is its folder name, so it is not editable; a loose Markdown
  // file has no such rule and can be named freely.  The folder name is also the
  // baseline: heading the field with a fallback the file never contained would
  // make an untouched file read as dirty.
  nameField.value = reply.fields.name || entry.name;
  baseline.name = nameField.value;
  nameField.readOnly = reply.nameLocked;
  nameField.title = reply.nameLocked
    ? "名称由文件夹名决定，加载器按它识别"
    : "这个文件不属于技能目录，名称可以随意改";
  (field("skill-description") as HTMLTextAreaElement).value = reply.fields.description ?? "";
  (field("skill-description-zh") as HTMLTextAreaElement).value = reply.fields.description_zh ?? "";
  (field("skill-version") as HTMLInputElement).value = reply.fields.version ?? "";
  (field("skill-category") as HTMLInputElement).value = reply.fields.category ?? "";
  field("skill-body").value = baselineBody;
  const base = entry.file.split(/[\\/]/).pop() ?? "SKILL.md";
  $("skill-body-hint").textContent = `${base} 的正文`;
  $("skill-source").textContent =
    entry.source === "project" ? "项目" : entry.source === "user" ? "用户" : "手动";
  $("skill-source").dataset.source = entry.source;

  // Unknown keys are shown read-only: they are preserved by the save path, and
  // hiding them would make the editor look like it had dropped them.
  const extra = $("skill-extra");
  extra.replaceChildren();
  const known = new Set<string>(EDITABLE);
  for (const span of reply.spans) {
    if (known.has(span.key)) continue;
    const line = document.createElement("p");
    line.className = "vel-skills__extra-line";
    const key = document.createElement("span");
    key.className = "vel-skills__extra-key";
    key.textContent = span.key;
    const value = document.createElement("span");
    value.className = "vel-skills__extra-value";
    value.textContent = span.value || "—";
    line.append(key, value);
    extra.appendChild(line);
  }
  extra.hidden = extra.children.length === 0;

  $("skill-placeholder").hidden = true;
  $("skill-editor").hidden = false;
  $("skill-status").textContent = reply.hasFrontmatter
    ? `${reply.spans.length} 个字段`
    : "没有 frontmatter，保存时会补上";
  if (bodyMode === "preview") await renderPreview(reply.body);
  await renderFiles(entry);
  renderList();
  refreshDirty();
}

async function renderFiles(entry: SkillEntry): Promise<void> {
  const host = $("skill-files");
  host.replaceChildren();
  const reply = await api.listSkillFiles(entry.path);
  if (!reply.ok) return;
  const files: SkillFile[] = reply.files;
  const summary = document.createElement("span");
  summary.className = "vel-skills__files-summary";
  summary.textContent = `${files.length} 个文件`;
  summary.title = files.map((file) => file.rel).join("\n");
  host.appendChild(summary);
}

/// Renders the body with the document renderer, so the preview is the same
/// typography the document view uses — same headings, lists, tables and code
/// blocks, no second Markdown implementation to keep in sync.
async function renderPreview(markdown: string): Promise<void> {
  const host = $("skill-body-preview");
  const sequence = ++previewSeq;
  const reply = await api.plan(markdown);
  if (sequence !== previewSeq) return;
  if (!reply.ok) return;
  renderPlan(reply.plan, host, current?.file ?? "");
}

function setBodyMode(mode: "edit" | "preview"): void {
  bodyMode = mode;
  $("skill-mode-edit").dataset.checked = String(mode === "edit");
  $("skill-mode-preview").dataset.checked = String(mode === "preview");
  field("skill-body").hidden = mode !== "edit";
  $("skill-body-preview").hidden = mode !== "preview";
  if (mode === "preview") void renderPreview(field("skill-body").value);
}

function changedFields(): Record<string, string> {
  const changed: Record<string, string> = {};
  for (const key of EDITABLE) {
    const value = field(domId(key)).value.trim();
    if (value !== (baseline[key] ?? "").trim()) {
      changed[key] = value;
    }
  }
  return changed;
}

function refreshDirty(): void {
  const dirty = Object.keys(changedFields()).length > 0 || field("skill-body").value !== baselineBody;
  $("skill-save").dataset.primary = String(dirty);
  if (dirty) {
    $("skill-status").textContent = "有未保存的更改";
  } else if (current) {
    $("skill-status").textContent = "已保存";
  }
}

function restoreBaseline(): void {
  for (const key of EDITABLE) {
    field(domId(key)).value = baseline[key] ?? "";
  }
  field("skill-body").value = baselineBody;
  refreshDirty();
}

async function save(): Promise<void> {
  if (!current) return;
  const changes = changedFields();
  const bodyChanged = field("skill-body").value !== baselineBody;
  if (Object.keys(changes).length === 0 && !bodyChanged) {
    $("skill-status").textContent = "没有改动";
    return;
  }
  // An empty description is the one field the loader cannot work without; the
  // Rust side rejects it too, but catching it here keeps the error next to the
  // field instead of in a toast.
  if ("description" in changes && changes.description.length === 0) {
    $("skill-status").textContent = "描述不能为空";
    $("skill-description").focus();
    return;
  }
  $("skill-save").setAttribute("disabled", "true");
  const reply = await api.saveSkill(
    current.path,
    changes,
    bodyChanged ? field("skill-body").value : null,
  );
  $("skill-save").removeAttribute("disabled");
  if (!reply.ok) {
    $("skill-status").textContent = reply.message;
    hooks?.toast(reply.message);
    return;
  }
  for (const key of Object.keys(changes)) {
    baseline[key] = (reply.fields[key] ?? changes[key]).trim();
    field(domId(key)).value = baseline[key];
  }
  if (bodyChanged) baselineBody = field("skill-body").value;
  $("skill-status").textContent = "已保存";
  refreshDirty();
  if (bodyMode === "preview") void renderPreview(baselineBody);
  hooks?.toast("已保存");
  // The list shows the description, which may have just changed.
  const updated = skills.find((entry) => entry.id === current?.id);
  if (updated) updated.description = reply.fields.description ?? updated.description;
  renderList();
}

export function resetSkills(): void {
  loaded = false;
  skills = [];
  current = null;
  baseline = {};
  baselineBody = "";
  filter = "";
  // The mode survives a workspace change; the preview content does not.
  previewSeq += 1;
  $("skill-body-preview").replaceChildren();
}
