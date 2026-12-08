/**
 * Code block highlighting, matching `code_highlight.cpp`.
 *
 * The Qt build knew exactly three token classes — no rainbow palette:
 *
 *   normal   strings, numbers, values, builtins      muted()
 *   strong   keywords, tags, function names          text(), DemiBold
 *   comment  comments                                muted(), italic
 *
 * Anything else keeps the default text colour. Only recognised language tags are
 * coloured; `text`, `plaintext` and unknown tags stay plain.
 *
 * Tokens come out as offsets, not as elements. The Qt view coloured the block at
 * paint time and kept the text plain, so typing inside a code block re-coloured
 * it on the next layout. Emitting spans instead would nest the caret inside a
 * coloured element and the next typed character would inherit its weight; offsets
 * let the renderer paint with the CSS Custom Highlight API, which never touches
 * the text and therefore never disturbs editing, `extract.ts` or undo.
 */

export type TokenKind = "strong" | "comment" | "emphasis";

export interface TokenRange {
  start: number;
  end: number;
  kind: TokenKind;
}

type Lang = "js" | "json" | "bash" | "css" | "markdown" | "xml";

const ALIASES: Record<string, Lang> = {
  javascript: "js",
  js: "js",
  typescript: "js",
  ts: "js",
  jsx: "js",
  tsx: "js",
  mjs: "js",
  cjs: "js",
  mts: "js",
  cts: "js",
  json: "json",
  jsonc: "json",
  bash: "bash",
  sh: "bash",
  zsh: "bash",
  css: "css",
  markdown: "markdown",
  md: "markdown",
  mkd: "markdown",
  mkdown: "markdown",
  xml: "xml",
  html: "xml",
  xhtml: "xml",
  rss: "xml",
  atom: "xml",
  xjb: "xml",
  xsd: "xml",
  xsl: "xml",
  plist: "xml",
  wsf: "xml",
  svg: "xml",
};

const KEYWORDS: Record<Lang, string[]> = {
  js: [
    "abstract", "any", "as", "async", "await", "boolean", "break", "case", "catch", "class",
    "const", "continue", "debugger", "declare", "default", "delete", "do", "else", "enum",
    "export", "extends", "false", "finally", "for", "from", "function", "get", "if", "implements",
    "import", "in", "instanceof", "interface", "let", "new", "null", "number", "of", "private",
    "protected", "public", "readonly", "return", "set", "static", "string", "super", "switch",
    "this", "throw", "true", "try", "type", "typeof", "undefined", "var", "void", "while",
    "with", "yield",
  ],
  json: ["true", "false", "null"],
  bash: [
    "case", "do", "done", "elif", "else", "esac", "fi", "for", "function", "if", "in", "return",
    "select", "then", "until", "while", "export", "local", "readonly", "shift", "source", "set",
  ],
  css: ["important", "media", "supports", "keyframes", "import", "font-face", "root", "charset"],
  markdown: [],
  xml: [],
};

function languageOf(tag: string | null | undefined): Lang | null {
  if (!tag) return null;
  const name = tag.trim().toLowerCase().replace(/^language-/, "");
  return ALIASES[name] ?? null;
}

function isWordChar(char: string): boolean {
  return /[A-Za-z0-9_$]/.test(char);
}

/** Comments and strings are recognised first so a keyword inside a string stays
 *  a string, the same precedence the Qt scanner used. */
function scanCode(text: string, lang: Lang): TokenRange[] {
  const tokens: TokenRange[] = [];
  const keywords = new Set(KEYWORDS[lang]);
  const lineComment = lang === "js" || lang === "json" || lang === "css" ? "//" : "#";
  const blockComment =
    lang === "css" || lang === "js" || lang === "json"
      ? ["/*", "*/"]
      : lang === "xml"
        ? ["<!--", "-->"]
        : null;
  const quotes = "\"'`";
  let index = 0;

  while (index < text.length) {
    const rest = text.slice(index);

    if (blockComment && rest.startsWith(blockComment[0])) {
      const end = text.indexOf(blockComment[1], index + blockComment[0].length);
      const stop = end === -1 ? text.length : end + blockComment[1].length;
      tokens.push({ start: index, end: stop, kind: "comment" });
      index = stop;
      continue;
    }

    if (rest.startsWith(lineComment) || (lang === "bash" && rest.startsWith("#!"))) {
      const end = text.indexOf("\n", index);
      const stop = end === -1 ? text.length : end;
      tokens.push({ start: index, end: stop, kind: "comment" });
      index = stop;
      continue;
    }

    const char = text[index];
    if (quotes.includes(char)) {
      let stop = index + 1;
      while (stop < text.length) {
        if (text[stop] === "\\") {
          stop += 2;
          continue;
        }
        if (text[stop] === char) {
          stop += 1;
          break;
        }
        stop += 1;
      }
      // Strings keep the default colour, so they are not a token.
      index = stop;
      continue;
    }

    if (lang === "xml" && char === "<") {
      // A tag name is "strong"; the brackets and the attributes stay normal.
      const match = /^<\/?([A-Za-z_][\w:.-]*)/.exec(rest);
      if (match) {
        const nameStart = index + match[0].length - match[1].length;
        tokens.push({ start: nameStart, end: index + match[0].length, kind: "strong" });
        index += match[0].length;
        continue;
      }
    }

    if (isWordChar(char)) {
      let stop = index + 1;
      while (stop < text.length && isWordChar(text[stop])) stop += 1;
      if (keywords.has(text.slice(index, stop))) {
        tokens.push({ start: index, end: stop, kind: "strong" });
      }
      index = stop;
      continue;
    }

    index += 1;
  }
  return tokens;
}

/** Markdown headings and setext underlines are strong; `*emphasis*` is italic;
 *  HTML comments are comments. Everything else is left alone. */
function scanMarkdown(text: string): TokenRange[] {
  const tokens: TokenRange[] = [];
  let offset = 0;
  for (const line of text.split("\n")) {
    const start = offset;
    const end = offset + line.length;
    offset = end + 1;
    if (/^\s{0,3}#{1,6}\s/.test(line) || /^\s{0,3}(=+|-{2,})\s*$/.test(line)) {
      tokens.push({ start, end, kind: "strong" });
      continue;
    }
    if (/^\s{0,3}<!--.*-->\s*$/.test(line)) {
      tokens.push({ start, end, kind: "comment" });
      continue;
    }
    const emphasis = /\*([^*\n]+)\*|_([^_\n]+)_/g;
    let match: RegExpExecArray | null = emphasis.exec(line);
    while (match) {
      // The delimiters stay normal; only the run between them is italic.
      const inner = start + match.index + 1;
      tokens.push({ start: inner, end: inner + (match[1] ?? match[2] ?? "").length, kind: "emphasis" });
      match = emphasis.exec(line);
    }
  }
  return tokens;
}

/** Returns the coloured spans of `text`, or `null` when the tag is not
 *  recognised so the caller can leave the block entirely plain. */
export function codeTokens(text: string, tag: string | null | undefined): TokenRange[] | null {
  const lang = languageOf(tag);
  if (!lang) return null;
  if (lang === "markdown") return scanMarkdown(text);
  return scanCode(text, lang);
}
