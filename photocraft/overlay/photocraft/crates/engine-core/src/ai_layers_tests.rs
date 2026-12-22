use serde_json::json;

use super::*;

/// A white 16×8 document with its Background.
fn session(depth: u32) -> (Session, DocId) {
    let mut s = crate::session();
    s.execute("file.new", json!({"width": 16, "height": 8, "depth": depth})).unwrap();
    let id = s.active().unwrap().doc.id;
    (s, id)
}

fn red(x: i32, y: i32, width: u32, height: u32) -> Pixels {
    Pixels { x, y, width, height, rgba: [255, 0, 0, 255].repeat((width * height) as usize) }
}

fn select(s: &mut Session, r: Rect) {
    let bytes = vec![255; r.width() as usize * r.height() as usize];
    s.edit("Select", |doc, _| {
        doc.selection = Some(Surface::from_interleaved(PixelFormat::GRAY8, r, &bytes));
        Ok(())
    })
    .unwrap();
}

fn past(s: &Session) -> usize {
    s.active().unwrap().history.past_len()
}

fn alpha(s: &Session, layer: LayerId, x: i32, y: i32) -> f32 {
    match &s.active().unwrap().doc.layer(layer).unwrap().content {
        LayerContent::Raster(surface) => surface.sample_channel(x, y, 3),
        _ => panic!("not a pixel layer"),
    }
}

#[test]
fn an_inserted_image_is_one_undo_step() {
    for depth in [8, 16] {
        let (mut s, id) = session(depth);
        let before = past(&s);
        let layer = insert_layer(&mut s, id, "Generate Image", "Generated", &red(2, 1, 4, 3), false).unwrap();
        assert_eq!(past(&s), before + 1);
        assert_eq!(s.active().unwrap().active_layer, Some(layer));
        assert_eq!((alpha(&s, layer, 2, 1), alpha(&s, layer, 1, 1)), (1.0, 0.0));
        assert!(s.undo());
        assert!(s.active().unwrap().doc.layer(layer).is_none());
        assert!(s.redo());
        assert!(s.active().unwrap().doc.layer(layer).is_some());
    }
}

#[test]
fn a_clipped_image_keeps_only_the_selected_part() {
    let (mut s, id) = session(8);
    select(&mut s, Rect::new(4, 2, 8, 6));
    let layer = insert_layer(&mut s, id, "Edit", "Edited", &red(0, 0, 16, 8), true).unwrap();
    assert_eq!((alpha(&s, layer, 4, 2), alpha(&s, layer, 3, 2), alpha(&s, layer, 8, 5)), (1.0, 0.0, 0.0));
    assert!(s.active().unwrap().doc.selection.is_some(), "the selection stays");
}

#[test]
fn a_cut_out_masks_the_background_in_one_step() {
    let (mut s, id) = session(8);
    let layer = s.active().unwrap().active_layer.unwrap();
    let mut keep = vec![0; 16 * 8];
    keep[0] = 255;
    let before = past(&s);
    mask_layer(&mut s, id, layer, "Remove Background", &keep).unwrap();
    assert_eq!(past(&s), before + 1);
    let doc = &s.active().unwrap().doc;
    assert!(doc.background().is_none());
    let mask = doc.layer(layer).unwrap().mask.as_ref().unwrap();
    assert_eq!((mask.value(0, 0), mask.value(1, 0), mask.value(40, 40)), (1.0, 0.0, 0.0));
    assert!(s.undo());
    let doc = &s.active().unwrap().doc;
    assert!(doc.background().is_some() && doc.layer(layer).unwrap().mask.is_none());
}

#[test]
fn the_selection_is_read_as_bounds_and_coverage() {
    let (mut s, _) = session(8);
    assert_eq!(selection_bounds(&s.active().unwrap().doc), None);
    select(&mut s, Rect::new(3, 1, 6, 4));
    let doc = &s.active().unwrap().doc;
    assert_eq!(selection_bounds(doc), Some(Rect::new(3, 1, 6, 4)));
    let coverage = selection_coverage(doc, doc.bounds()).unwrap();
    assert_eq!(coverage.iter().filter(|&&v| v == 255).count(), 9);
    assert_eq!((coverage[16 + 3], coverage[16 + 2]), (255, 0));
}

#[test]
fn a_layer_alone_leaves_the_rest_out() {
    let (mut s, id) = session(8);
    let layer = insert_layer(&mut s, id, "Generate Image", "Generated", &red(2, 1, 4, 3), false).unwrap();
    let doc = &s.active().unwrap().doc;
    let picture = photocraft_codecs::decode(&layer_png(doc, layer).unwrap()).unwrap();
    let picture = picture.convert(photocraft_codecs::ChannelLayout::Rgba, photocraft_codecs::SampleType::U8);
    assert_eq!((picture.width(), picture.height()), (16, 8));
    assert_eq!(&picture.data()[..4], &[0, 0, 0, 0], "the white Background is not in it");
    let at = (16 + 2) * 4;
    assert_eq!(&picture.data()[at..at + 4], &[255, 0, 0, 255]);
}

#[test]
fn wrong_sizes_and_documents_are_refused() {
    let (mut s, id) = session(8);
    let before = past(&s);
    let short = Pixels { width: 5, ..red(0, 0, 4, 4) };
    assert!(insert_layer(&mut s, id, "x", "x", &short, false).is_err());
    let layer = s.active().unwrap().active_layer.unwrap();
    assert!(mask_layer(&mut s, id, layer, "x", &[0; 3]).is_err());
    s.execute("file.new", json!({"width": 4, "height": 4})).unwrap();
    assert!(insert_layer(&mut s, id, "x", "x", &red(0, 0, 4, 4), false).is_err());
    s.set_active(0);
    assert_eq!(past(&s), before);
}

#[test]
fn a_generated_image_can_open_as_a_document() {
    let mut s = crate::session();
    new_document(&mut s, "Generated image", &red(0, 0, 5, 3)).unwrap();
    let doc = &s.active().unwrap().doc;
    assert_eq!((doc.size.width, doc.size.height, doc.layers.len()), (5, 3, 1));
}
