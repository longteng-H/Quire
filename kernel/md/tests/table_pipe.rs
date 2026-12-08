use vellora_md::{parse, serialize_block, Block, Inline};

fn cells(source: &str) -> Vec<Vec<String>> {
  let doc = parse(source);
  for segment in &doc.segments {
    if let Block::Table(table) = &segment.block {
      let mut out = vec![table.header.iter().map(|cell| text(cell)).collect::<Vec<_>>()];
      for row in &table.rows {
        out.push(row.iter().map(|cell| text(cell)).collect());
      }
      return out;
    }
  }
  panic!("no table parsed from {source:?}");
}

fn text(inlines: &[Inline]) -> String {
  inlines
    .iter()
    .map(|inline| match inline {
      Inline::Text { text, .. } => text.clone(),
      Inline::Code { text, .. } => format!("`{text}`"),
      Inline::HardBreak { .. } => "\\".into(),
      Inline::SoftBreak { .. } => "\n".into(),
      Inline::Image { alt, .. } => format!("!{alt}"),
    })
    .collect()
}

#[test]
fn escaped_pipe_in_text() {
  let parsed = cells("| a\\|b | c |\n| --- | --- |\n");
  assert_eq!(parsed[0], vec!["a|b".to_string(), "c".to_string()]);
}

#[test]
fn escaped_pipe_in_code() {
  let parsed = cells("| `a\\|b` | c |\n| --- | --- |\n");
  assert_eq!(parsed[0], vec!["`a|b`".to_string(), "c".to_string()]);
}

#[test]
fn round_trip_with_pipe() {
  let doc = parse("| a |\n| ---: |\n| x\\|y |\n");
  let block = doc
    .segments
    .iter()
    .map(|segment| &segment.block)
    .find(|block| matches!(block, Block::Table(_)))
    .expect("table");
  let written = serialize_block(block);
  println!("written: {written:?}");
  assert!(written.contains("x\\|y"), "pipe must be escaped: {written:?}");
  let again = cells(&written);
  assert_eq!(again[1], vec!["x|y".to_string()]);
}

#[test]
fn pipe_in_code_round_trips() {
  let doc = parse("| `a\\|b` |\n| --- |\n");
  let block = doc
    .segments
    .iter()
    .map(|segment| &segment.block)
    .find(|block| matches!(block, Block::Table(_)))
    .expect("table");
  let written = serialize_block(block);
  println!("code written: {written:?}");
  assert_eq!(cells(&written)[0], vec!["`a|b`".to_string()]);
}

#[test]
fn backslash_before_pipe_round_trips() {
  // Cell text is the two characters `\|`; escaping must not merge the backslash
  // escape with the pipe escape.
  let doc = parse("| a\\\\\\|b |\n| --- |\n");
  assert_eq!(cells("| a\\\\\\|b |\n| --- |\n")[0], vec!["a\\|b".to_string()]);
  let block = doc
    .segments
    .iter()
    .map(|segment| &segment.block)
    .find(|block| matches!(block, Block::Table(_)))
    .expect("table");
  let written = serialize_block(block);
  println!("backslash written: {written:?}");
  assert_eq!(cells(&written)[0], vec!["a\\|b".to_string()]);
}

#[test]
fn pipe_in_coloured_text_round_trips() {
  let source = "| <span style=\"color:#ff0000\">a\\|b</span> |\n| --- |\n";
  let doc = parse(source);
  assert_eq!(cells(source)[0], vec!["a|b".to_string()]);
  let block = doc
    .segments
    .iter()
    .map(|segment| &segment.block)
    .find(|block| matches!(block, Block::Table(_)))
    .expect("table");
  let written = serialize_block(block);
  println!("colour written: {written:?}");
  assert_eq!(cells(&written)[0], vec!["a|b".to_string()]);
}
