use vellora_md::{parse, to_markdown, Block, Inline};

#[test]
fn image_alt_keeps_emphasis_code_breaks_and_original_spelling_after_neighbor_edit() {
  for (source, expected) in [
    ("before ![plain **bold** tail](missing.png) after\n", "plain bold tail"),
    ("before ![前缀 *重点* **重要** `code` 后缀](missing.png) after\n", "前缀 重点 重要 code 后缀"),
    ("before ![first\nsecond](missing.png) after\n", "first second"),
  ] {
    let mut doc = parse(source);
    let Block::Paragraph(runs) = &mut doc.segments[0].block else {
      panic!("ordinary editable paragraph: {source}");
    };
    let alt = runs
      .iter()
      .find_map(|run| match run {
        Inline::Image { alt, .. } => Some(alt.clone()),
        _ => None,
      })
      .unwrap();
    assert_eq!(alt, expected);
    let Inline::Text { text, .. } = &mut runs[0] else {
      panic!();
    };
    text.insert_str(0, "EDIT ");
    assert_eq!(to_markdown(&doc, "\n"), format!("EDIT {}", source.trim_end()));
  }
}

#[test]
fn reference_links_are_structured_and_keep_definition_after_neighbor_edit() {
  for spelling in ["[shown][Ref]", "[Ref][]", "[Ref]", "[**bold** and *italic*][Ref]"] {
    let source = format!("before {spelling} after\n\n[Ref]: https://example.com/ \"title\"\n");
    let mut doc = parse(&source);
    let Block::Paragraph(runs) = &mut doc.segments[0].block else {
      panic!("reference paragraph must be editable: {spelling}");
    };
    assert!(runs.iter().any(|run| run
      .marks()
      .link
      .as_ref()
      .is_some_and(|l| l.href == "https://example.com/")));
    let Inline::Text { text, .. } = &mut runs[0] else {
      panic!();
    };
    text.insert_str(0, "EDIT ");
    let output = to_markdown(&doc, "\n");
    assert!(output.contains(spelling), "{output}");
    assert!(output.ends_with("[Ref]: https://example.com/ \"title\"\n"));
  }
}

#[test]
fn reference_images_keep_reference_and_formatted_alt() {
  let source = "before ![**picture**][image] after\n\n[image]: sample.png \"title\"\n";
  let mut doc = parse(source);
  let Block::Paragraph(runs) = &mut doc.segments[0].block else {
    panic!("reference image paragraph must be editable");
  };
  assert!(runs.iter().any(|run| matches!(run, Inline::Image { alt, .. } if alt == "picture")));
  let Inline::Text { text, .. } = &mut runs[0] else {
    panic!();
  };
  text.insert_str(0, "EDIT ");
  assert!(to_markdown(&doc, "\n").contains("![**picture**][image]"));
}

#[test]
fn editing_shortcut_and_collapsed_labels_keeps_original_reference_target() {
  for spelling in ["[Ref]", "[Ref][]"] {
    let source = format!("{spelling}\n\n[Ref]: https://example.com/\n");
    let mut doc = parse(&source);
    let Block::Paragraph(runs) = &mut doc.segments[0].block else {
      panic!();
    };
    let Inline::Text { text, .. } = &mut runs[0] else {
      panic!();
    };
    *text = "Renamed".into();
    let output = to_markdown(&doc, "\n");
    assert!(output.starts_with("[Renamed][Ref]"), "{output}");
    let mut reparsed = parse(&output);
    // Canonical separation before a verbatim definition may add a blank line;
    // compare the edited paragraph semantics, and retain definition bytes below.
    doc.segments.truncate(1);
    reparsed.segments.truncate(1);
    assert!(doc.content_eq(&reparsed), "{output}");
    assert!(output.ends_with("[Ref]: https://example.com/\n"));
  }
}

#[test]
fn alt_changes_do_not_restore_stale_original_alt_source() {
  let mut doc = parse("![**old**](sample.png)\n");
  let Block::Paragraph(runs) = &mut doc.segments[0].block else {
    panic!();
  };
  let Inline::Image { alt, .. } = &mut runs[0] else {
    panic!();
  };
  *alt = "new [label]".into();
  assert_eq!(to_markdown(&doc, "\n"), "![new \\[label\\]](sample.png)");
}

#[test]
fn escaped_nested_and_code_brackets_in_image_alt_remain_exact() {
  for alt in [r"a \] b", "`[code]` and **bold**", "a [bracket] b", "outer ![inner](other.png)"] {
    let source = format!("before ![{alt}](sample.png) after\n");
    let mut doc = parse(&source);
    let Block::Paragraph(runs) = &mut doc.segments[0].block else {
      panic!("{source}");
    };
    let Inline::Text { text, .. } = &mut runs[0] else {
      panic!();
    };
    text.insert_str(0, "EDIT ");
    assert_eq!(to_markdown(&doc, "\n"), format!("EDIT {}", source.trim_end()));
  }
}

#[test]
fn reference_metadata_preserves_occurrences_and_not_semantic_position() {
  let source =
    "[**one** two][MiXeD label] [three][MiXeD label]\r\n\r\n[MiXeD label]: https://example.com/ \"t\"\r\n";
  let mut doc = parse(source);
  assert_eq!(to_markdown(&doc, "\r\n"), source);
  let Block::Paragraph(runs) = &mut doc.segments[0].block else {
    panic!();
  };
  let ids: Vec<_> = runs
    .iter()
    .filter_map(|run| run.marks().link.as_ref()?.reference.as_ref().map(|r| r.source_id))
    .collect();
  assert_eq!(ids[0], ids[1]);
  assert_ne!(ids[0], *ids.last().unwrap());
  let Inline::Text { text, .. } = &mut runs[0] else {
    panic!();
  };
  text.push('!');
  let output = to_markdown(&doc, "\r\n");
  assert!(output.contains("[three][MiXeD label]"));
  assert!(output.ends_with("[MiXeD label]: https://example.com/ \"t\"\r\n"));
  let mut reparsed = parse(&output);
  doc.segments.truncate(1);
  reparsed.segments.truncate(1);
  assert!(doc.content_eq(&reparsed), "{output}");
}

#[test]
fn inline_color_spans_are_structured_editable_and_round_trip() {
  let source = "before <span style=\"color:#c0392b\">红色 **重点**</span> after\n";
  let mut doc = parse(source);
  let Block::Paragraph(runs) = &mut doc.segments[0].block else {
    panic!("coloured paragraph must be editable");
  };
  let coloured: Vec<_> = runs
    .iter()
    .filter(|run| run.marks().color.as_deref() == Some("#c0392b"))
    .collect();
  assert!(!coloured.is_empty(), "colour must reach the block model");
  assert!(coloured.iter().any(|run| run.marks().bold), "nested marks survive the span");
  let Inline::Text { text, .. } = &mut runs[0] else { panic!() };
  text.insert_str(0, "EDIT ");
  let output = to_markdown(&doc, "\n");
  assert!(output.contains("<span style=\"color:#c0392b\">红色 **重点**</span>"), "{output}");
  assert!(output.starts_with("EDIT before "), "{output}");
}

#[test]
fn unrelated_inline_html_still_falls_back_to_raw() {
  // Only the editor's own colour span is representable; every other inline tag
  // must keep the block raw instead of being silently swallowed.
  let source = "before <mark>highlight</mark> after\n";
  let doc = parse(source);
  assert!(matches!(doc.segments[0].block, Block::RawSource { .. }), "{:?}", doc.segments[0].block);
}

#[test]
fn aligned_paragraph_keeps_its_wrapper_and_byte_exact_source() {
  let source = "<p align=\"center\"><strong>居中粗体</strong> 与 <span style=\"color:#c0392b\">红字</span></p>\n";
  let mut doc = parse(source);
  assert_eq!(doc.segments.len(), 1);
  assert_eq!(doc.segments[0].align, vellora_md::Alignment::Center);
  let Block::Paragraph(runs) = &doc.segments[0].block else {
    panic!("aligned paragraph: {:?}", doc.segments[0].block);
  };
  assert!(matches!(&runs[0], Inline::Text { text, marks } if marks.bold && text == "居中粗体"));
  assert!(runs.iter().any(|run| matches!(run, Inline::Text { marks, .. } if marks.color.as_deref() == Some("#c0392b"))));
  // Untouched: the original bytes come back verbatim.
  assert_eq!(to_markdown(&doc, "\n"), source);

  // An edit re-serializes through the same wrapper, still as HTML runs.
  let Block::Paragraph(runs) = &mut doc.segments[0].block else { panic!() };
  let Inline::Text { text, .. } = &mut runs[0] else { panic!() };
  text.push('！');
  doc.segments[0].mark_dirty();
  // A dirty segment is emitted without the trailing separation the original
  // bytes carried; the wrapper itself is what must survive.
  assert_eq!(
    to_markdown(&doc, "\n").trim_end(),
    "<p align=\"center\"><strong>居中粗体！</strong> 与 <span style=\"color:#c0392b\">红字</span></p>"
  );
  // And it parses back to the same shape.
  let again = parse(&to_markdown(&doc, "\n"));
  assert_eq!(again.segments[0].align, vellora_md::Alignment::Center);
  assert_eq!(again.segments[0].block, doc.segments[0].block);
}

#[test]
fn aligned_heading_uses_the_matching_tag_and_level() {
  let source = "<h3 align=\"right\"><em>右对齐标题</em></h3>\n";
  let mut doc = parse(source);
  let Block::Heading { level, content } = &doc.segments[0].block else {
    panic!("heading: {:?}", doc.segments[0].block);
  };
  assert_eq!(*level, 3);
  assert!(matches!(&content[0], Inline::Text { marks, .. } if marks.italic));
  assert_eq!(doc.segments[0].align, vellora_md::Alignment::Right);
  assert_eq!(to_markdown(&doc, "\n"), source);

  doc.segments[0].mark_dirty();
  assert_eq!(
    to_markdown(&doc, "\n").trim_end(),
    "<h3 align=\"right\"><em>右对齐标题</em></h3>"
  );
}

#[test]
fn unsupported_alignment_and_tags_stay_raw() {
  // `justify` is not one of the three authored values; rewriting it would change
  // the author's meaning, so the block keeps its bytes.
  for source in [
    "<p align=\"justify\">两端对齐</p>\n",
    "<p style=\"color:red\">没有 align</p>\n",
    "<p align=\"center\"><div>不支持的标签</div></p>\n",
  ] {
    let doc = parse(source);
    assert!(matches!(doc.segments[0].block, Block::RawSource(_)), "{source}: {:?}", doc.segments[0].block);
    assert_eq!(doc.segments[0].align, vellora_md::Alignment::None);
    assert_eq!(to_markdown(&doc, "\n"), source);
  }
}

#[test]
fn aligned_paragraph_inside_a_quote_keeps_the_marker_outside_the_wrapper() {
  let source = "> <p align=\"center\">引用里的居中</p>\n";
  let doc = parse(source);
  let Block::BlockQuote(children) = &doc.segments[0].block else {
    panic!("quote: {:?}", doc.segments[0].block);
  };
  assert_eq!(children.len(), 1);
  assert_eq!(doc.segments[0].align, vellora_md::Alignment::Center);
  assert_eq!(to_markdown(&doc, "\n"), source);

  // Editing re-serializes through the same shape: marker first, wrapper second.
  let mut doc = doc;
  doc.segments[0].mark_dirty();
  assert_eq!(to_markdown(&doc, "\n").trim_end(), "> <p align=\"center\">引用里的居中</p>");
}
