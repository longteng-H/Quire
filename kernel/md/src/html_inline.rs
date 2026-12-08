//! The HTML inline subset used by aligned paragraphs.
//!
//! Markdown has no paragraph alignment. The editor therefore writes GitHub's
//! `<p align="center">…</p>` form (and `<h2 align="center">` for headings). In
//! CommonMark an HTML block is *not* parsed as Markdown, so the runs inside are
//! written as HTML too, and read back here. Only tags this editor can author are
//! accepted; anything else makes the caller fall back to `RawSource` instead of
//! dropping content on the floor.

use crate::model::{Inline, Link, Marks};

/// Parses the inner HTML of an aligned paragraph into ordinary inlines.
///
/// Returns `None` when the fragment uses a tag or an attribute this subset does
/// not model, or when the tags do not nest cleanly.
pub fn parse(html: &str) -> Option<Vec<Inline>> {
  let mut out: Vec<Inline> = Vec::new();
  let mut stack: Vec<Marks> = vec![Marks::default()];
  let mut text = String::new();
  let mut cursor = 0usize;
  while cursor < html.len() {
    if html[cursor..].starts_with('<') {
      let close = html[cursor..].find('>').map(|offset| offset + cursor)?;
      let tag = &html[cursor..=close];
      flush(&mut out, &mut text, stack.last()?.clone());
      if let Some(name) = tag.strip_prefix("</") {
        let name = name.trim_end_matches('>').trim().to_ascii_lowercase();
        if !closes(&name) || stack.len() < 2 {
          return None;
        }
        stack.pop();
        cursor = close + 1;
        continue;
      }
      let body = tag[1..tag.len() - 1].trim_end_matches('/').trim();
      let (name, rest) = split_name(body);
      let current = stack.last()?.clone();
      match name.as_str() {
        "br" => out.push(Inline::HardBreak { marks: current }),
        "strong" | "b" => {
          let mut marks = current;
          marks.bold = true;
          stack.push(marks);
        }
        "em" | "i" => {
          let mut marks = current;
          marks.italic = true;
          stack.push(marks);
        }
        "del" | "s" | "strike" => {
          let mut marks = current;
          marks.strike = true;
          stack.push(marks);
        }
        "code" => {
          // A code span is literal text: no nested tags are honoured inside it.
          let inner_start = close + 1;
          let inner_end = html[inner_start..].find("</code>").map(|offset| offset + inner_start)?;
          out.push(Inline::Code {
            text: decode_entities(&html[inner_start..inner_end]),
            marks: current,
          });
          cursor = inner_end + "</code>".len();
          continue;
        }
        "a" => {
          let href = attribute(rest, "href")?;
          let mut marks = current;
          marks.link = Some(Link { href, title: attribute(rest, "title"), reference: None });
          stack.push(marks);
        }
        "span" => {
          let color = color_attribute(rest)?;
          let mut marks = current;
          marks.color = Some(color);
          stack.push(marks);
        }
        _ => return None,
      }
      cursor = close + 1;
      continue;
    }
    let next = html[cursor..].find('<').map(|offset| offset + cursor).unwrap_or(html.len());
    text.push_str(&decode_entities(&html[cursor..next]));
    cursor = next;
  }
  if stack.len() != 1 {
    return None;
  }
  flush(&mut out, &mut text, stack.last()?.clone());
  Some(out)
}

/// Writes inlines as the HTML that [`parse`] reads back and every Markdown
/// reader renders (GitHub included).
pub fn serialize(inlines: &[Inline]) -> String {
  let mut out = String::new();
  for inline in inlines {
    let marks = inline.marks();
    let mut piece = match inline {
      Inline::Text { text, .. } => escape(text),
      Inline::Code { text, .. } => format!("<code>{}</code>", escape(text)),
      Inline::HardBreak { .. } => "<br>".to_string(),
      Inline::SoftBreak { .. } => "\n".to_string(),
      Inline::Image { src, alt, title, .. } => {
        let mut tag = format!("<img src=\"{}\" alt=\"{}\"", escape_attr(src), escape_attr(alt));
        if let Some(title) = title {
          tag.push_str(&format!(" title=\"{}\"", escape_attr(title)));
        }
        tag.push('>');
        tag
      }
    };
    // Innermost first, so the outermost tag mirrors the author's broadest mark.
    if marks.bold {
      piece = format!("<strong>{piece}</strong>");
    }
    if marks.italic {
      piece = format!("<em>{piece}</em>");
    }
    if marks.strike {
      piece = format!("<del>{piece}</del>");
    }
    if let Some(color) = &marks.color {
      piece = format!("<span style=\"color:{color}\">{piece}</span>");
    }
    if let Some(link) = &marks.link {
      let mut open = format!("<a href=\"{}\"", escape_attr(&link.href));
      if let Some(title) = &link.title {
        open.push_str(&format!(" title=\"{}\"", escape_attr(title)));
      }
      open.push('>');
      piece = format!("{open}{piece}</a>");
    }
    out.push_str(&piece);
  }
  out
}

fn flush(out: &mut Vec<Inline>, text: &mut String, marks: Marks) {
  if text.is_empty() {
    return;
  }
  out.push(Inline::Text { text: std::mem::take(text), marks });
}

fn closes(name: &str) -> bool {
  matches!(
    name,
    "strong" | "b" | "em" | "i" | "del" | "s" | "strike" | "a" | "span"
  )
}

fn split_name(body: &str) -> (String, &str) {
  let trimmed = body.trim_start();
  let end = trimmed.find(|c: char| c.is_whitespace()).unwrap_or(trimmed.len());
  (trimmed[..end].to_ascii_lowercase(), &trimmed[end..])
}

/// Whole-word, quote-delimited attribute lookup — `data-href` must not answer
/// for `href`.
pub(crate) fn attribute(rest: &str, name: &str) -> Option<String> {
  let lowered = rest.to_ascii_lowercase();
  let mut from = 0usize;
  while let Some(found) = lowered[from..].find(name) {
    let start = from + found;
    let before_ok = start == 0
      || lowered.as_bytes()[start - 1].is_ascii_whitespace()
      || lowered.as_bytes()[start - 1] == b'"';
    let after = start + name.len();
    let after_char = lowered[after..].chars().next();
    let after_ok = matches!(after_char, Some(c) if c == '=' || c.is_whitespace());
    if before_ok && after_ok {
      let mut value_at = after;
      while matches!(lowered.as_bytes().get(value_at), Some(b' ') | Some(b'\t')) {
        value_at += 1;
      }
      if lowered.as_bytes().get(value_at) == Some(&b'=') {
        value_at += 1;
        while matches!(lowered.as_bytes().get(value_at), Some(b' ') | Some(b'\t')) {
          value_at += 1;
        }
        let rest_value = &rest[value_at..];
        let mut chars = rest_value.chars();
        if let Some(quote) = chars.next() {
          if quote == '"' || quote == '\'' {
            let inner = &rest_value[1..];
            if let Some(end) = inner.find(quote) {
              return Some(decode_entities(&inner[..end]));
            }
            return None;
          }
        }
      }
    }
    from = start + name.len();
  }
  None
}

/// `style="color:#rrggbb"` -> `#rrggbb`, normalized to lowercase.
fn color_attribute(rest: &str) -> Option<String> {
  let style = attribute(rest, "style")?;
  let lowered = style.to_ascii_lowercase();
  let at = lowered.find("color:")? + "color:".len();
  let value = style[at..].trim_start();
  let value = value.split([';', '"']).next()?.trim();
  normalize_hex(value)
}

fn normalize_hex(value: &str) -> Option<String> {
  let hex = value.strip_prefix('#').unwrap_or(value);
  if !hex.chars().all(|c| c.is_ascii_hexdigit()) {
    return None;
  }
  let expanded = match hex.len() {
    3 => hex.chars().flat_map(|c| [c, c]).collect::<String>(),
    6 => hex.to_string(),
    _ => return None,
  };
  Some(format!("#{}", expanded.to_ascii_lowercase()))
}

fn escape(text: &str) -> String {
  text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn escape_attr(text: &str) -> String {
  escape(text).replace('"', "&quot;")
}

fn decode_entities(text: &str) -> String {
  if !text.contains('&') {
    return text.to_string();
  }
  let mut out = String::with_capacity(text.len());
  let mut rest = text;
  while let Some(at) = rest.find('&') {
    out.push_str(&rest[..at]);
    let tail = &rest[at..];
    let semicolon = tail.find(';');
    let decoded = semicolon.and_then(|end| {
      let entity = &tail[1..end];
      match entity {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" | "#39" => Some('\''),
        "nbsp" => Some('\u{a0}'),
        _ => None,
      }
      .map(|c| (c, end + 1))
    });
    match decoded {
      Some((c, consumed)) => {
        out.push(c);
        rest = &tail[consumed..];
      }
      None => {
        out.push('&');
        rest = &tail[1..];
      }
    }
  }
  out.push_str(rest);
  out
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn round_trips_marks_links_and_colors() {
    let html = "<strong>粗</strong> <em>斜</em> <span style=\"color:#c0392b\">红</span> \
                <a href=\"https://example.com\" title=\"t\">链</a> <code>a&lt;b</code><br>尾";
    let inlines = parse(html).expect("parsed");
    assert_eq!(serialize(&inlines), html.replace("a&lt;b", "a&lt;b"));
    let restored = parse(&serialize(&inlines)).expect("re-parsed");
    assert_eq!(inlines, restored);
  }

  #[test]
  fn nested_marks_keep_one_color_span() {
    let inlines = parse("<span style=\"color:#C0392B\"><strong>粗体红字</strong></span>").unwrap();
    assert_eq!(inlines.len(), 1);
    let marks = inlines[0].marks();
    assert!(marks.bold);
    assert_eq!(marks.color.as_deref(), Some("#c0392b"));
  }

  #[test]
  fn unknown_tags_are_refused() {
    assert!(parse("<div>块</div>").is_none());
    assert!(parse("<strong>未闭合").is_none());
    assert!(parse("<a>没有地址</a>").is_none());
  }
}
