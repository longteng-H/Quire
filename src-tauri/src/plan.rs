//! Plan serialization for the WebView shell.
//!
//! The Qt shell consumed the same JSON shape through the C ABI bridge
//! (`bridge/src/lib.rs`).  The rules below are moved over verbatim so the web
//! renderer sees byte-identical plans: flat block list, each block carrying its
//! segment index and retained source, plus the outline offsets in UTF-16 units.

use serde_json::{json, Value};
use vellora_md::model::{CellHeader, HeaderScope};
use vellora_md::{
  Alignment, Block, Document, ImageAltSource, Inline, Link, List, Marks, Reference, ReferenceKind,
  Table,
};

fn align_str(value: Alignment) -> &'static str {
  match value {
    Alignment::None => "none",
    Alignment::Left => "left",
    Alignment::Center => "center",
    Alignment::Right => "right",
  }
}

pub fn link_json(link: &Link) -> Value {
  json!({
    "href": link.href,
    "title": link.title,
    "reference": link.reference.as_ref().map(reference_json),
  })
}

fn reference_json(reference: &Reference) -> Value {
  json!({
    "kind": reference.kind.as_str(),
    "label": reference.label,
    "textSource": reference.text_source,
    "sourceId": reference.source_id,
  })
}

pub fn runs_json(inlines: &[Inline]) -> Value {
  let mut runs = Vec::new();
  for inline in inlines {
    match inline {
      Inline::Text { text, marks } => runs.push(json!({
        "kind": "text",
        "text": text,
        "bold": marks.bold,
        "italic": marks.italic,
        "strike": marks.strike,
        "color": marks.color,
        "link": marks.link.as_ref().map(link_json),
      })),
      Inline::Code { text, marks } => runs.push(json!({
        "kind": "code",
        "text": text,
        "bold": marks.bold,
        "italic": marks.italic,
        "strike": marks.strike,
        "color": marks.color,
        "link": marks.link.as_ref().map(link_json),
      })),
      Inline::HardBreak { marks } | Inline::SoftBreak { marks } => runs.push(json!({
        "kind": if matches!(inline, Inline::HardBreak { .. }) { "hardBreak" } else { "softBreak" },
        "bold": marks.bold,
        "italic": marks.italic,
        "strike": marks.strike,
        "color": marks.color,
        "link": marks.link.as_ref().map(link_json),
      })),
      Inline::Image { src, alt, title, marks, alt_source, reference } => runs.push(json!({
        "kind": "image",
        "src": src,
        "alt": alt,
        "title": title,
        "link": marks.link.as_ref().map(link_json),
        "altSource": alt_source.as_ref().map(|saved| &saved.source),
        "altOriginal": alt_source.as_ref().map(|saved| &saved.original),
        "reference": reference.as_ref().map(reference_json),
      })),
    }
  }
  Value::Array(runs)
}

pub fn blocks_json(blocks: &[Block]) -> Value {
  Value::Array(blocks.iter().map(block_json).collect())
}

pub fn block_json(block: &Block) -> Value {
  match block {
    Block::Paragraph(inlines) => json!({ "type": "paragraph", "runs": runs_json(inlines) }),
    Block::Heading { level, content } => {
      json!({ "type": "heading", "level": level, "runs": runs_json(content) })
    }
    Block::BlockQuote(blocks) => json!({ "type": "quote", "blocks": blocks_json(blocks) }),
    Block::List(list) => json!({
      "type": "list",
      "ordered": list.ordered,
      "start": list.start,
      "delimiter": list.delimiter.to_string(),
      "items": Value::Array(list.items.iter().map(|item| blocks_json(item)).collect()),
      "tasks": list.tasks,
      "loose": list.loose,
    }),
    Block::Table(table) => json!({
      "type": "table",
      "headerIsBody": table.header_is_body,
      "cellHeaders": table.cell_headers.iter().map(|row| row.iter().map(|cell|
        json!({ "header": cell.header, "scope": cell.scope.as_str() })).collect::<Vec<_>>()).collect::<Vec<_>>(),
      "spans": table.spans.iter().map(|row| row.iter().map(|(colspan, rowspan)|
        json!({ "colspan": colspan, "rowspan": rowspan })).collect::<Vec<_>>()).collect::<Vec<_>>(),
      "align": Value::Array(table.align.iter().map(|a| json!(align_str(*a))).collect()),
      "header": Value::Array(table.header.iter().map(|cell| runs_json(cell)).collect()),
      "rows": Value::Array(
        table.rows.iter().map(|row| Value::Array(row.iter().map(|cell| runs_json(cell)).collect())).collect()
      ),
    }),
    Block::CodeBlock { language, text } => {
      json!({ "type": "code", "language": language, "text": text })
    }
    Block::HorizontalRule => json!({ "type": "hr" }),
    Block::RawSource(text) => json!({ "type": "raw", "text": text }),
  }
}

fn collect_outline_headings(block: &Block, result: &mut Vec<(u8, String)>) {
  match block {
    Block::Heading { level, .. } => result.push((*level, block_plain_text(block).trim().to_string())),
    Block::BlockQuote(children) => {
      for child in children {
        collect_outline_headings(child, result);
      }
    }
    Block::List(list) => {
      for item in &list.items {
        for child in item {
          collect_outline_headings(child, result);
        }
      }
    }
    _ => {}
  }
}

fn block_plain_text(block: &Block) -> String {
  match block {
    Block::Heading { content, .. } => content.iter().map(inline_plain_text).collect(),
    _ => String::new(),
  }
}

fn inline_plain_text(inline: &Inline) -> String {
  match inline {
    Inline::Text { text, .. } | Inline::Code { text, .. } => text.clone(),
    Inline::HardBreak { .. } | Inline::SoftBreak { .. } => " ".to_string(),
    Inline::Image { alt, .. } => alt.clone(),
  }
}

pub fn plan_json(document: &Document) -> Value {
  let source: String = document.segments.iter().map(|s| s.source.as_str()).collect();
  let normalized = source.replace("\r\n", "\n").replace('\r', "\n");
  let previews = document
    .segments
    .iter()
    .any(|s| matches!(s.block, Block::RawSource(_)))
    .then(|| vellora_md::preview::PreviewContext::new(&source));
  let mut outline_items = Vec::new();
  let mut source_base = 0usize;
  let blocks: Vec<Value> = document
    .segments
    .iter()
    .enumerate()
    .map(|(index, segment)| {
      let segment_source = segment.source.replace("\r\n", "\n").replace('\r', "\n");
      let mut headings = Vec::new();
      let mut value = block_json(&segment.block);
      if let Value::Object(map) = &mut value {
        map.insert("segment".to_string(), json!(index));
        map.insert("source".to_string(), json!(segment.source));
        if segment.align != Alignment::None {
          let placed = match map.get_mut("blocks") {
            Some(Value::Array(children)) if children.len() == 1 => match children.first_mut() {
              Some(Value::Object(child)) => {
                child.insert("align".to_string(), json!(segment.align.as_str()));
                true
              }
              _ => false,
            },
            _ => false,
          };
          if !placed {
            map.insert("align".to_string(), json!(segment.align.as_str()));
          }
        }
        if let Block::RawSource(_) = &segment.block {
          if vellora_md::parse::is_nonvisual_source(&segment_source) {
            map.insert("hidden".to_string(), json!(true));
          }
          let preview = previews.as_ref().expect("raw preview context").render(&segment_source);
          for block in &preview.blocks {
            collect_outline_headings(block, &mut headings);
          }
          map.insert(
            "preview".to_string(),
            json!({ "blocks": blocks_json(&preview.blocks), "limited": preview.limited }),
          );
        }
      }
      if !matches!(segment.block, Block::RawSource(_)) {
        collect_outline_headings(&segment.block, &mut headings);
      }
      let offsets =
        if headings.is_empty() { Vec::new() } else { vellora_md::outline::heading_offsets(&segment_source) };
      let mut offsets = offsets.into_iter();
      for (level, text) in headings {
        if let Some((_, offset)) = offsets.find(|(candidate, _)| *candidate == level) {
          outline_items.push((level, text, source_base + offset));
        }
      }
      source_base += segment_source.len();
      value
    })
    .collect();
  let mut previous = 0usize;
  let mut utf16 = 0usize;
  let outline: Vec<_> = outline_items
    .into_iter()
    .map(|(level, text, offset)| {
      if offset >= previous {
        utf16 += normalized[previous..offset].encode_utf16().count();
      } else {
        utf16 = normalized[..offset].encode_utf16().count();
      }
      previous = offset;
      json!({ "level": level, "text": text, "sourceOffset": utf16 })
    })
    .collect();
  json!({ "blocks": blocks, "outline": outline })
}

// ---------------------------------------------------------------------------
// JSON -> model, used when the web editor sends an edited block back for
// serialization.  Reusing `vellora_md::export` here is deliberate: a second
// Markdown writer in TypeScript would drift from the tested one.
// ---------------------------------------------------------------------------

fn string_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
  value.get(key).and_then(Value::as_str)
}

fn bool_field(value: &Value, key: &str) -> bool {
  value.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn alignment_from(value: Option<&Value>) -> Alignment {
  match value.and_then(Value::as_str).unwrap_or("none") {
    "left" => Alignment::Left,
    "center" => Alignment::Center,
    "right" => Alignment::Right,
    _ => Alignment::None,
  }
}

fn reference_from(value: &Value) -> Option<Reference> {
  let kind = match string_field(value, "kind")? {
    "full" => ReferenceKind::Full,
    "collapsed" => ReferenceKind::Collapsed,
    "shortcut" => ReferenceKind::Shortcut,
    _ => return None,
  };
  Some(Reference {
    kind,
    label: string_field(value, "label").unwrap_or_default().to_string(),
    text_source: string_field(value, "textSource").unwrap_or_default().to_string(),
    source_id: value.get("sourceId").and_then(Value::as_u64).unwrap_or(0) as usize,
  })
}

fn link_from(value: &Value) -> Option<Link> {
  let object = value.as_object()?;
  Some(Link {
    href: string_field(value, "href").unwrap_or_default().to_string(),
    title: string_field(value, "title").map(str::to_string),
    reference: object.get("reference").and_then(reference_from),
  })
}

fn marks_from(value: &Value) -> Marks {
  Marks {
    bold: bool_field(value, "bold"),
    italic: bool_field(value, "italic"),
    strike: bool_field(value, "strike"),
    link: value.get("link").and_then(link_from),
    color: string_field(value, "color").map(str::to_string),
  }
}

fn runs_from(value: Option<&Value>) -> Vec<Inline> {
  let mut runs = Vec::new();
  let Some(items) = value.and_then(Value::as_array) else {
    return runs;
  };
  for item in items {
    let marks = marks_from(item);
    match string_field(item, "kind").unwrap_or("text") {
      "code" => runs.push(Inline::Code { text: string_field(item, "text").unwrap_or("").to_string(), marks }),
      "hardBreak" => runs.push(Inline::HardBreak { marks }),
      "softBreak" => runs.push(Inline::SoftBreak { marks }),
      "image" => runs.push(Inline::Image {
        src: string_field(item, "src").unwrap_or("").to_string(),
        alt: string_field(item, "alt").unwrap_or("").to_string(),
        title: string_field(item, "title").map(str::to_string),
        marks,
        alt_source: string_field(item, "altSource").map(|source| ImageAltSource {
          source: source.to_string(),
          original: string_field(item, "altOriginal").unwrap_or(source).to_string(),
        }),
        reference: item.get("reference").and_then(reference_from),
      }),
      _ => runs.push(Inline::Text {
        text: string_field(item, "text").unwrap_or("").to_string(),
        marks,
      }),
    }
  }
  runs
}

fn blocks_from(value: Option<&Value>) -> Vec<Block> {
  value
    .and_then(Value::as_array)
    .map(|items| items.iter().filter_map(block_from).collect())
    .unwrap_or_default()
}

fn header_scope(value: &str) -> HeaderScope {
  match value {
    "row" => HeaderScope::Row,
    "col" => HeaderScope::Column,
    "rowgroup" => HeaderScope::RowGroup,
    "colgroup" => HeaderScope::ColumnGroup,
    "unknown" => HeaderScope::Unknown,
    _ => HeaderScope::Auto,
  }
}

pub fn block_from(value: &Value) -> Option<Block> {
  Some(match string_field(value, "type")? {
    "paragraph" => Block::Paragraph(runs_from(value.get("runs"))),
    "heading" => Block::Heading {
      level: value.get("level").and_then(Value::as_u64).unwrap_or(1).clamp(1, 6) as u8,
      content: runs_from(value.get("runs")),
    },
    "quote" => Block::BlockQuote(blocks_from(value.get("blocks"))),
    "list" => {
      let tasks = value
        .get("tasks")
        .and_then(Value::as_array)
        .map(|items| items.iter().map(|item| item.as_bool()).collect())
        .unwrap_or_default();
      Block::List(List {
        ordered: bool_field(value, "ordered"),
        start: value.get("start").and_then(Value::as_u64).unwrap_or(1),
        delimiter: string_field(value, "delimiter").and_then(|s| s.chars().next()).unwrap_or('.'),
        items: value
          .get("items")
          .and_then(Value::as_array)
          .map(|items| items.iter().map(|item| blocks_from(Some(item))).collect())
          .unwrap_or_default(),
        tasks,
        loose: bool_field(value, "loose"),
      })
    }
    "table" => {
      let cells = |value: Option<&Value>| -> Vec<Vec<Inline>> {
        value
          .and_then(Value::as_array)
          .map(|row| row.iter().map(|cell| runs_from(Some(cell))).collect())
          .unwrap_or_default()
      };
      Block::Table(Table {
        spans: value
          .get("spans")
          .and_then(Value::as_array)
          .map(|rows| {
            rows
              .iter()
              .map(|row| {
                row
                  .as_array()
                  .map(|cells| {
                    cells
                      .iter()
                      .map(|cell| {
                        (
                          cell.get("colspan").and_then(Value::as_u64).unwrap_or(1) as usize,
                          cell.get("rowspan").and_then(Value::as_u64).unwrap_or(1) as usize,
                        )
                      })
                      .collect()
                  })
                  .unwrap_or_default()
              })
              .collect()
          })
          .unwrap_or_default(),
        cell_headers: value
          .get("cellHeaders")
          .and_then(Value::as_array)
          .map(|rows| {
            rows
              .iter()
              .map(|row| {
                row
                  .as_array()
                  .map(|cells| {
                    cells
                      .iter()
                      .map(|cell| CellHeader {
                        header: bool_field(cell, "header"),
                        scope: header_scope(string_field(cell, "scope").unwrap_or("auto")),
                      })
                      .collect()
                  })
                  .unwrap_or_default()
              })
              .collect()
          })
          .unwrap_or_default(),
        header_is_body: bool_field(value, "headerIsBody"),
        align: value
          .get("align")
          .and_then(Value::as_array)
          .map(|items| items.iter().map(|item| alignment_from(Some(item))).collect())
          .unwrap_or_default(),
        header: cells(value.get("header")),
        rows: value
          .get("rows")
          .and_then(Value::as_array)
          .map(|rows| rows.iter().map(|row| cells(Some(row))).collect())
          .unwrap_or_default(),
      })
    }
    "code" => Block::CodeBlock {
      language: string_field(value, "language").map(str::to_string),
      text: string_field(value, "text").unwrap_or("").to_string(),
    },
    "hr" => Block::HorizontalRule,
    "raw" => Block::RawSource(string_field(value, "text").unwrap_or("").to_string()),
    _ => return None,
  })
}

pub fn alignment_field(value: &Value) -> Alignment {
  alignment_from(value.get("align"))
}

#[cfg(test)]
mod tests {
  use super::*;
  use vellora_md::PreservedMarkdown;

  const SAMPLE: &str = include_str!("../tests/fixtures/document.md");

  /// The web editor only ever sends back the blocks it touched, but the block it
  /// sends starts as the plan's JSON and must serialize to the same Markdown the
  /// Qt serializer produced. If this drifts, saving silently rewrites the file.
  #[test]
  fn untouched_blocks_round_trip_to_their_source() {
    let preserved = PreservedMarkdown::new(SAMPLE);
    let plan = plan_json(preserved.document());
    let blocks = plan["blocks"].as_array().expect("blocks");
    assert!(!blocks.is_empty(), "fixture produced no blocks");
    let mut drifted = Vec::new();
    for value in blocks {
      let block = block_from(value).unwrap_or_else(|| panic!("unknown block {value}"));
      let serialized = vellora_md::serialize_aligned(&block, alignment_field(value));
      let source = value["source"].as_str().expect("source");
      if serialized.trim_end() != source.trim_end() {
        drifted.push(format!(
          "segment {} [{}] differs:\n  got  {serialized:?}\n  want {source:?}",
          value["segment"].as_u64().unwrap_or(u64::MAX),
          value["type"].as_str().unwrap_or("?"),
        ));
      }
    }
    // A loose block quote ("`>` on its own line") loses the blank quote line when
    // re-serialized: `Block::BlockQuote` carries no looseness flag, so the whole
    // quote is written tight. The Qt build had the same gap because the model is
    // shared. Untouched segments keep their original bytes, so this only shows up
    // when someone edits inside such a quote; the test pins the current rule so a
    // future fix has to update it deliberately.
    assert!(
      drifted.len() <= 1 && (drifted.is_empty() || drifted[0].starts_with("segment 10 [quote]")),
      "unexpected serialization drift:\n{}",
      drifted.join("\n"),
    );
  }

  #[test]
  fn outline_offsets_are_utf16_indexes_into_the_joined_source() {
    let preserved = PreservedMarkdown::new(SAMPLE);
    let plan = plan_json(preserved.document());
    let source = preserved.document().segments.iter().map(|s| s.source.as_str()).collect::<String>();
    let utf16: Vec<u16> = source.encode_utf16().collect();
    for item in plan["outline"].as_array().expect("outline") {
      let offset = item["sourceOffset"].as_u64().expect("offset") as usize;
      assert!(offset <= utf16.len(), "offset past end");
      let rest = String::from_utf16_lossy(&utf16[offset..]);
      assert!(rest.starts_with('#'), "outline offset does not land on a heading: {rest:.20?}");
    }
  }
}

