import { invoke } from "@tauri-apps/api/core";

export interface Run {
  kind: "text" | "code" | "hardBreak" | "softBreak" | "image";
  text?: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  color?: string | null;
  link?: { href: string; title?: string | null } | null;
  src?: string;
  alt?: string;
  title?: string | null;
  altSource?: string | null;
  altOriginal?: string | null;
}

export interface PlanBlock {
  type: "paragraph" | "heading" | "quote" | "list" | "table" | "code" | "hr" | "raw";
  segment: number;
  source: string;
  /** A string for paragraphs/headings, an array of column values for tables. */
  align?: string | string[];
  runs?: Run[];
  level?: number;
  blocks?: PlanBlock[];
  ordered?: boolean;
  start?: number;
  delimiter?: string;
  items?: PlanBlock[][];
  tasks?: (boolean | null)[];
  loose?: boolean;
  language?: string | null;
  text?: string;
  hidden?: boolean;
  preview?: { blocks: PlanBlock[]; limited: boolean };
  headerIsBody?: boolean;
  align2?: string[];
  header?: Run[][];
  rows?: Run[][][];
  cellHeaders?: { header: boolean; scope: string }[][];
  spans?: { colspan: number; rowspan: number }[][];
}

export interface Plan {
  blocks: PlanBlock[];
  outline: { level: number; text: string; sourceOffset: number }[];
}

export interface DocPayload {
  ok: true;
  document: { path: string; name: string; content: string; modifiedAt: number; size: number };
  plan: Plan;
  lineEnding: string;
}

export type Fail = { ok: false; code: string; message: string; conflictToken?: string };

export const isOk = <T extends { ok: boolean }>(value: T | Fail): value is T => value.ok;

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T | Fail> {
  try {
    return (await invoke(command, args)) as T | Fail;
  } catch (error) {
    return { ok: false, code: "BRIDGE", message: String(error) };
  }
}

export const api = {
  version: () => call<{ ok: true; version: string }>("version"),
  open: (path: string) => call<DocPayload>("open_document", { path }),
  plan: (markdown: string) => call<{ ok: true; plan: Plan }>("plan_for", { markdown }),
  save: (path: string, content: string, conflictToken: string) =>
    call<{ ok: true; document: { path: string; name: string; content: string } }>("save_document", {
      path,
      content,
      conflictToken,
    }),
  splice: (content: string, edits: { index: number; markdown: string }[]) =>
    call<{ ok: true; content: string; applied: number }>("splice_segments", { content, edits }),
  serializeBlocks: (blocks: unknown[]) =>
    call<{ ok: true; markdown: string }>("serialize_blocks", { blocks }),
  resolveImage: (documentPath: string, source: string) =>
    call<{ ok: true; src: string; mime: string; modifiedAt: string }>("resolve_image", {
      documentPath,
      source,
    }),
  statImage: (documentPath: string, source: string) =>
    call<{ ok: true; size: number; modifiedAt: string }>("stat_image", { documentPath, source }),
  importImage: (documentPath: string, sourcePath: string) =>
    call<{ ok: true; src: string; name: string; size: number }>("import_image", {
      documentPath,
      sourcePath,
    }),
  inspectLink: (documentPath: string, href: string) =>
    call<
      | { ok: true; action: "markdown"; document: { path: string; name: string; content: string } }
      | { ok: true; action: "external"; url: string }
    >("inspect_link", { documentPath, href }),
  openLink: (documentPath: string, href: string) =>
    call<DocPayload>("open_link", { documentPath, href }),
  openExternal: (url: string) => call<{ ok: true }>("open_external", { url }),
  rename: (path: string, newName: string) =>
    call<{ ok: true; path: string; name: string; isDir: boolean; sessionPath: string | null }>(
      "rename_entry",
      { path, newName },
    ),
  createMarkdown: (directory: string, name = "") =>
    call<{ ok: true; path: string; name: string; realPath: string }>("create_markdown", {
      directory,
      name,
    }),
  removeEmpty: (path: string) => call<{ ok: true }>("remove_empty_markdown", { path }),
  inspectMove: (path: string, directory: string) =>
    call<{
      ok: true;
      path: string;
      name: string;
      isDir: boolean;
      target: string;
      sameFolder: boolean;
      containsSession: boolean;
    }>("inspect_move", { path, directory }),
  move: (path: string, directory: string) =>
    call<{ ok: true; path: string; name: string; isDir: boolean; sessionPath: string | null }>(
      "move_entry",
      { path, directory },
    ),
  inspectDelete: (path: string) =>
    call<{ ok: true; path: string; name: string; isDir: boolean; containsSession: boolean }>(
      "inspect_delete",
      { path },
    ),
  deleteEntry: (path: string, permanent: boolean) =>
    call<{ ok: true; path: string; isDir: boolean; permanent: boolean; closedSession: boolean }>(
      "delete_entry",
      { path, permanent },
    ),
  listDirectory: (path: string) =>
    call<{
      ok: true;
      path: string;
      entries: { name: string; path: string; isDir: boolean; isMarkdown: boolean }[];
    }>("list_directory", { path }),
  pickMarkdown: () => call<{ ok: true; path: string }>("pick_markdown_file"),
  pickExportPath: (fileName: string, extension: string, directory: string) =>
    call<{ ok: true; path: string }>("pick_export_path", { fileName, extension, directory }),
  exportDocx: (path: string, data: string) =>
    call<{ ok: true; path: string; bytes: number }>("export_docx", { path, data }),
  exportPdf: (
    path: string,
    page: { widthMm: number; heightMm: number; marginMm: number; landscape: boolean },
  ) => call<{ ok: true; path: string }>("export_pdf", { path, page }),
  pickFolder: () => call<{ ok: true; path: string }>("pick_folder"),
  pickImage: () => call<{ ok: true; path: string }>("pick_image"),
  loadSettings: () =>
    call<{ ok: true; settings: Settings; portable: boolean; configPath: string }>("load_settings"),
  saveSettings: (settingsValue: Settings) => call<{ ok: true }>("save_settings", { settingsValue }),
  initialPath: () => call<{ ok: true; path: string | null; source: boolean }>("initial_path"),
  pathKind: (path: string) =>
    call<{ ok: true; kind: "dir" | "markdown" | "other" }>("path_kind", { path }),
  readClipboard: () => call<{ ok: true; text: string }>("read_clipboard"),
  writeClipboard: (text: string) => call<{ ok: true }>("write_clipboard", { text }),

  indexStatus: () =>
    call<{
      ok: true;
      libraries: { library: string; root: string; docs: number; builtAt: number; tokens: number }[];
      entries: Library[];
    }>("index_status"),
  indexRebuild: (library?: string) =>
    call<{ ok: true; rebuilt: { library: string; root: string; docs: number; ms: number; stored: boolean }[] }>(
      "index_rebuild",
      { library: library ?? null },
    ),
  indexSearch: (query: string, libraries?: string[], limit?: number) =>
    call<{
      ok: true;
      hits: {
        library: string;
        libraryName: string;
        path: string;
        rel: string;
        title: string;
        line: number;
        snippet: string;
        score: number;
      }[];
      ms: number;
    }>("index_search", { query, libraries: libraries ?? null, limit: limit ?? 30 }),
  indexBacklinks: (path: string) =>
    call<{
      ok: true;
      backlinks: { library: string; libraryName: string; path: string; title: string }[];
    }>("index_backlinks", { path }),
  addLibrary: (root: string) => call<{ ok: true; settings: Settings }>("add_library", { root }),
  removeLibrary: (id: string) => call<{ ok: true; settings: Settings }>("remove_library", { id }),
  renameLibrary: (id: string, name: string) =>
    call<{ ok: true; settings: Settings }>("rename_library", { id, name }),

  listSkills: (workspace?: string | null, extra?: string[]) =>
    call<{ ok: true; skills: SkillEntry[] }>("list_skills", {
      workspace: workspace ?? null,
      extra: extra ?? [],
    }),
  listSkillFiles: (path: string) =>
    call<{ ok: true; files: SkillFile[] }>("list_skill_files", { path }),
  readSkill: (path: string) =>
    call<{
      ok: true;
      path: string;
      kind: "dir" | "file";
      nameLocked: boolean;
      hasFrontmatter: boolean;
      frontmatter: string;
      body: string;
      spans: { key: string; start: number; end: number; value: string }[];
      fields: Record<string, string>;
    }>("read_skill", { path }),
  saveSkill: (path: string, fields: Record<string, string>, body: string | null) =>
    call<{ ok: true; path: string; fields: Record<string, string>; bytes: number }>("save_skill", {
      path,
      fields,
      body,
    }),
};

export interface SkillEntry {
  id: string;
  name: string;
  description: string;
  source: "user" | "project" | "manual";
  kind: "dir" | "file";
  root: string;
  /** The folder or file the user pointed at; the list key. */
  path: string;
  /** The Markdown file the editor reads and writes. */
  file: string;
  mtime: number;
  files: number;
}

export interface SkillFile {
  rel: string;
  path: string;
  size: number;
  editable: boolean;
}

export interface Library {
  id: string;
  name: string;
  root: string;
  enabled: boolean;
}

export interface Settings {
  scheme: "system" | "light" | "dark";
  accent: "indigo" | "teal" | "violet" | "amber" | "rose";
  bodySize: number;
  lineHeight: number;
  reducedMotion: boolean;
  measure: "narrow" | "standard" | "wide" | "fill";
  tools: boolean;
  sidebar: boolean;
  sidebarTab: "files" | "outline" | "library";
  root: string | null;
  libraries: Library[];
  librariesMigrated?: boolean;
  /** Folders and `.md` files added to the skills view by hand. */
  skillPaths: string[];
  geometry: {
    width: number;
    height: number;
    x: number;
    y: number;
    maximized?: boolean;
  } | null;
}
