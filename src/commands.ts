/**
 * One table for every formatting command the editor offers.
 *
 * The tool panel, the floating bar, the context menu and the keyboard all read
 * from here, so a shortcut can never be advertised on a button that no longer
 * runs, and a new effect only has to be declared once.
 *
 * Every id in this file maps to a case in `runners` (main.ts). Adding an effect
 * that Markdown cannot express is a mistake: see the kernel boundary in README
 * — GFM tables / strikethrough / task lists plus the inline HTML whitelist
 * (`<br>`, `<span style="color:#rrggbb">`, `<p align>`).
 */

export type CommandGroup = "inline" | "block" | "list" | "insert" | "table";

export interface CommandSpec {
  id: string;
  label: string;
  /** Advertised shortcut, e.g. `Ctrl+B`. Must match a `KEYMAP` entry. */
  hint?: string;
  /** Letter or symbol shown in the menu's icon column. */
  glyph?: string;
  /** Sprite id (`i-*`) when a drawn icon beats type. */
  icon?: string;
  group: CommandGroup;
  /** Listed in the context menu. The tool panel lays itself out in HTML, so a
   *  command can be reachable there without bloating the menu. */
  menu?: boolean;
}

export const COMMANDS: CommandSpec[] = [
  // Inline ------------------------------------------------------------------
  { id: "bold", label: "加粗", hint: "Ctrl+B", glyph: "B", group: "inline", menu: true },
  { id: "italic", label: "斜体", hint: "Ctrl+I", glyph: "I", group: "inline", menu: true },
  { id: "strike", label: "删除线", hint: "Ctrl+Shift+X", glyph: "S", group: "inline", menu: true },
  { id: "code", label: "行内代码", hint: "Ctrl+E", glyph: "</>", group: "inline", menu: true },
  { id: "color", label: "文字颜色…", hint: "Ctrl+Shift+K", glyph: "A", group: "inline", menu: true },
  { id: "clear-format", label: "清除格式", hint: "Ctrl+Shift+0", glyph: "⌫", group: "inline", menu: true },

  // Block -------------------------------------------------------------------
  // Levels 3–6 stay on the panel and the keyboard; putting all six in a
  // context menu made it taller than the window.
  { id: "h1", label: "标题 1", hint: "Ctrl+Alt+1", glyph: "H1", group: "block", menu: true },
  { id: "h2", label: "标题 2", hint: "Ctrl+Alt+2", glyph: "H2", group: "block", menu: true },
  { id: "h3", label: "标题 3", hint: "Ctrl+Alt+3", glyph: "H3", group: "block" },
  { id: "h4", label: "标题 4", hint: "Ctrl+Alt+4", glyph: "H4", group: "block" },
  { id: "h5", label: "标题 5", hint: "Ctrl+Alt+5", glyph: "H5", group: "block" },
  { id: "h6", label: "标题 6", hint: "Ctrl+Alt+6", glyph: "H6", group: "block" },
  { id: "body", label: "正文", hint: "Ctrl+Alt+0", glyph: "¶", group: "block", menu: true },
  { id: "codeblock", label: "代码块", hint: "Ctrl+Alt+C", glyph: "{}", group: "block", menu: true },
  { id: "rule", label: "分隔线", glyph: "—", group: "block", menu: true },

  // Lists -------------------------------------------------------------------
  { id: "ul", label: "项目列表", hint: "Ctrl+Shift+8", glyph: "•", group: "list", menu: true },
  { id: "ol", label: "编号列表", hint: "Ctrl+Shift+7", glyph: "1.", group: "list", menu: true },
  { id: "task", label: "任务列表", hint: "Ctrl+Shift+9", glyph: "☐", group: "list", menu: true },
  { id: "quote", label: "引用", hint: "Ctrl+Shift+B", glyph: "❝", group: "list", menu: true },

  // Insert ------------------------------------------------------------------
  { id: "link", label: "链接…", hint: "Ctrl+K", icon: "i-link", group: "insert", menu: true },
  { id: "image", label: "图片…", hint: "Ctrl+Shift+I", icon: "i-image", group: "insert", menu: true },
  { id: "table", label: "表格…", hint: "Ctrl+Alt+T", glyph: "▦", group: "insert", menu: true },

  // Table -------------------------------------------------------------------
  // Every entry is one structure change GFM can spell: rows, columns and the
  // per-column alignment. Merged cells have no Markdown form, so a table that
  // carries them stays read-only. These live on the tool panel's own "表格"
  // section instead of the context menu, which was already 22 rows tall.
  { id: "table-delete", label: "删除表格", glyph: "▦", group: "table" },
  { id: "row-above", label: "上方插入行", glyph: "＋上", group: "table" },
  { id: "row-below", label: "下方插入行", glyph: "＋下", group: "table" },
  { id: "row-delete", label: "删除行", glyph: "删行", group: "table" },
  { id: "col-left", label: "左侧插入列", glyph: "＋左", group: "table" },
  { id: "col-right", label: "右侧插入列", glyph: "＋右", group: "table" },
  { id: "col-delete", label: "删除列", glyph: "删列", group: "table" },
  { id: "row-up", label: "上移本行", glyph: "行↑", group: "table" },
  { id: "row-down", label: "下移本行", glyph: "行↓", group: "table" },
  { id: "col-move-left", label: "左移本列", glyph: "列←", group: "table" },
  { id: "col-move-right", label: "右移本列", glyph: "列→", group: "table" },
  // Column alignment is the `align` array in the table model, so it round-trips
  // as the `:---:` row rather than as an attribute on the cells.
  { id: "cell-align-left", label: "本列居左", glyph: "左", group: "table" },
  { id: "cell-align-center", label: "本列居中", glyph: "中", group: "table" },
  { id: "cell-align-right", label: "本列居右", glyph: "右", group: "table" },
  { id: "cell-align-none", label: "本列默认对齐", glyph: "默认", group: "table" },
];

export const COMMAND_BY_ID = new Map(COMMANDS.map((command) => [command.id, command]));

/** Commands whose pressed state can be read off the selection. */
export const INLINE_COMMANDS = new Set(["bold", "italic", "strike", "code"]);

export interface KeyBinding {
  id: string;
  /** Ctrl on Windows/Linux, Cmd on macOS. */
  mod: boolean;
  shift?: boolean;
  alt?: boolean;
  /**
   * Physical key names (`event.code`) and the characters a layout may produce
   * (`event.key`). Both are accepted: a remapped or injected key sometimes
   * carries only one of them.
   */
  codes?: string[];
  keys?: string[];
}

/**
 * Formatting shortcuts. Application shortcuts (open, save, find, undo) stay in
 * `onWindowKey`, because they act on the window rather than on the selection.
 */
export const KEYMAP: KeyBinding[] = [
  { id: "bold", mod: true, codes: ["KeyB"], keys: ["b"] },
  { id: "italic", mod: true, codes: ["KeyI"], keys: ["i"] },
  { id: "code", mod: true, codes: ["KeyE"], keys: ["e"] },
  { id: "strike", mod: true, shift: true, codes: ["KeyX"], keys: ["x"] },
  { id: "clear-format", mod: true, shift: true, codes: ["Digit0"], keys: ["0", ")"] },
  { id: "color", mod: true, shift: true, codes: ["KeyK"], keys: ["k"] },
  { id: "link", mod: true, codes: ["KeyK"], keys: ["k"] },
  { id: "image", mod: true, shift: true, codes: ["KeyI"], keys: ["i"] },
  { id: "table", mod: true, alt: true, codes: ["KeyT"], keys: ["t"] },
  { id: "ul", mod: true, shift: true, codes: ["Digit8"], keys: ["8", "*"] },
  { id: "ol", mod: true, shift: true, codes: ["Digit7"], keys: ["7", "&"] },
  { id: "task", mod: true, shift: true, codes: ["Digit9"], keys: ["9", "("] },
  { id: "quote", mod: true, shift: true, codes: ["KeyB"], keys: ["b"] },
  { id: "codeblock", mod: true, alt: true, codes: ["KeyC"], keys: ["c"] },
  // A heading shortcut toggles: the same combination on the same line gives
  // body text back, which is what `Ctrl+Alt+1` has always done. The tool panel
  // button instead sets the level outright, so clicking twice is harmless.
  ...[0, 1, 2, 3, 4, 5, 6].map((level) => ({
    id: level === 0 ? "body" : `heading-${level}`,
    mod: true,
    alt: true,
    codes: [`Digit${level}`],
    keys: [String(level)],
  })),
];

/** True when `event` matches this binding's modifiers and key. */
export function matches(event: KeyboardEvent, binding: KeyBinding): boolean {
  if ((event.ctrlKey || event.metaKey) !== binding.mod) return false;
  if (event.shiftKey !== Boolean(binding.shift)) return false;
  if (event.altKey !== Boolean(binding.alt)) return false;
  if (binding.codes?.includes(event.code)) return true;
  const key = event.key.toLowerCase();
  return binding.keys?.some((candidate) => candidate.toLowerCase() === key) ?? false;
}
