//! What Morph.it's AI tools read from and write to a document.
//!
//! The page around the editor runs the models; it asks for pictures of the active document (the
//! composite, one layer, the selection) and hands pixels back. Every write here is one history
//! step, so Undo takes a whole AI result back.

use photocraft_color::{BlendMode, ColorMode, PixelFormat, SampleType};
use photocraft_doc::{DocId, Document, Layer, LayerContent, LayerId, LayerMask, LayerTree};
use photocraft_geom::{Rect, Size};
use photocraft_raster::Surface;

use crate::{EngineError, Result, Session};

/// 8-bit sRGB pixels with straight alpha, placed at `x`, `y` in document pixels.
#[derive(Clone, Debug, Default)]
pub struct Pixels {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

impl Pixels {
    fn rect(&self) -> Result<Rect> {
        checked_rect(self.x, self.y, self.width, self.height, self.rgba.len(), 4)
    }
}

fn other(message: impl Into<String>) -> EngineError {
    EngineError::Other(message.into())
}

fn checked_rect(x: i32, y: i32, width: u32, height: u32, bytes: usize, per_pixel: usize) -> Result<Rect> {
    let expected = (width as usize).checked_mul(height as usize).and_then(|n| n.checked_mul(per_pixel));
    let far = |start: i32, len: u32| i32::try_from(len).ok().and_then(|len| start.checked_add(len));
    match (far(x, width), far(y, height)) {
        (Some(x1), Some(y1)) if width > 0 && height > 0 && expected == Some(bytes) => Ok(Rect::new(x, y, x1, y1)),
        _ => Err(other("the image that came back has an invalid size")),
    }
}

fn srgb_profile() -> std::sync::Arc<Vec<u8>> {
    craft_cms::Builtin::Srgb.profile().to_bytes()
}

/// The part of the canvas the selection touches; `None` without a selection there.
pub fn selection_bounds(doc: &Document) -> Option<Rect> {
    let canvas = doc.bounds();
    let selection = doc.selection.as_ref()?;
    let found = coverage_rows(selection, canvas).fold(None, |found: Option<Rect>, (y, row)| {
        let Some(first) = row.iter().position(|&v| v > 0) else { return found };
        let last = row.iter().rposition(|&v| v > 0).unwrap_or(first);
        let (x0, x1) = (canvas.x0 + first as i32, canvas.x0 + last as i32 + 1);
        Some(found.map_or(Rect::new(x0, y, x1, y + 1), |r| Rect::new(r.x0.min(x0), r.y0, r.x1.max(x1), y + 1)))
    });
    found
}

/// The selection's coverage over `r`, one byte per pixel (255 = selected), row by row.
fn coverage_rows(selection: &Surface, r: Rect) -> impl Iterator<Item = (i32, Vec<u8>)> + '_ {
    let channels = selection.channels().max(1);
    let mut values = Vec::new();
    (r.y0..r.y1).map(move |y| {
        selection.read_region_into(Rect::new(r.x0, y, r.x1, y + 1), &mut values);
        (y, values.chunks_exact(channels).map(|p| (p.first().copied().unwrap_or(0.0).clamp(0.0, 1.0) * 255.0).round() as u8).collect())
    })
}

/// The selection's coverage over `r`, one byte per pixel; `None` without a selection.
pub fn selection_coverage(doc: &Document, r: Rect) -> Option<Vec<u8>> {
    let selection = doc.selection.as_ref()?;
    let mut out = Vec::with_capacity(r.width() as usize * r.height() as usize);
    for (_, row) in coverage_rows(selection, r) {
        out.extend_from_slice(&row);
    }
    Some(out)
}

/// The document as a flat PNG.
pub fn composite_png(doc: &Document) -> Result<Vec<u8>> {
    export(doc, "image.png")
}

/// The document as a layered PSD (a PSB when it is too large for PSD).
pub fn layered_psd(doc: &Document) -> Result<Vec<u8>> {
    export(doc, "image.psd")
}

fn export(doc: &Document, name: &str) -> Result<Vec<u8>> {
    photocraft_io::export(doc, name, &photocraft_io::ExportOptions::default()).map(|r| r.bytes).map_err(|e| other(e.to_string()))
}

/// `layer` alone on a canvas-sized transparent PNG: its own pixels and masks at full opacity,
/// without effects, blending or the layers around it.
pub fn layer_png(doc: &Document, layer: LayerId) -> Result<Vec<u8>> {
    let mut alone = doc.layer(layer).cloned().ok_or_else(|| other("the layer is gone"))?;
    alone.visible = true;
    alone.clipped = false;
    alone.opacity = 1.0;
    alone.fill_opacity = 1.0;
    alone.blend = BlendMode::Normal;
    alone.effects = Default::default();
    alone.blend_if = Default::default();
    alone.advanced = Default::default();
    alone.excluded_channels = 0;
    let mut scratch = doc.clone();
    scratch.layers = LayerTree::from(vec![alone]);
    scratch.quick_mask = None;
    scratch.channels.clear();
    composite_png(&scratch)
}

/// `pixels` as a pixel layer in the colours and depth of `dest`.
fn new_layer(s: &Session, dest: &Document, name: &str, pixels: &Pixels, clip: bool) -> Result<Layer> {
    let r = pixels.rect()?;
    let mut rgba = std::borrow::Cow::Borrowed(pixels.rgba.as_slice());
    if clip && let Some(selection) = dest.selection.as_ref() {
        let width = r.width() as usize * 4;
        let mut clipped = rgba.into_owned();
        for ((_, coverage), row) in coverage_rows(selection, r).zip(clipped.chunks_exact_mut(width)) {
            for (cover, pixel) in coverage.iter().zip(row.chunks_exact_mut(4)) {
                if let Some(alpha) = pixel.last_mut() {
                    *alpha = ((u32::from(*alpha) * u32::from(*cover) + 127) / 255) as u8;
                }
            }
        }
        rgba = clipped.into();
    }
    let mut surface = Surface::new(PixelFormat::RGBA8);
    surface.try_write_interleaved(r, &rgba)?;
    let mut copies = Document::new(name, dest.size, ColorMode::Rgb, SampleType::U8);
    copies.icc_profile = Some(srgb_profile());
    copies.resolution_dpi = dest.resolution_dpi;
    copies.layers.push(Layer::new(name, LayerContent::Raster(surface)));
    crate::layer_copy_cmds::adapt_copies(s, &mut copies, dest)?;
    copies.layers.pop().ok_or_else(|| other("the image could not be converted"))
}

fn dest<'a>(s: &'a Session, id: DocId) -> Result<&'a Document> {
    match s.active() {
        Some(st) if st.doc.id == id => Ok(&st.doc),
        _ => Err(other("the document this was for is no longer open in front")),
    }
}

/// Adds `pixels` as a new layer above the active one, in one history step called `label`. With
/// `clip` only the selected part is kept, and the selection stays.
pub fn insert_layer(s: &mut Session, id: DocId, label: &str, name: &str, pixels: &Pixels, clip: bool) -> Result<LayerId> {
    let layer = new_layer(s, dest(s, id)?, name, pixels, clip)?;
    s.edit(label, |doc, active| {
        let id = crate::layer_place::insert_new(doc, *active, layer, crate::layer_place::Place::AutoEditable);
        *active = Some(id);
        Ok(id)
    })
}

/// Gives `layer` a layer mask that shows what `coverage` (one byte per canvas pixel) keeps, in one
/// history step called `label`. A mask the layer already had is replaced.
pub fn mask_layer(s: &mut Session, id: DocId, layer: LayerId, label: &str, coverage: &[u8]) -> Result<()> {
    let doc = dest(s, id)?;
    let r = checked_rect(0, 0, doc.size.width, doc.size.height, coverage.len(), 1)?;
    let mut surface = Surface::with_default(PixelFormat::GRAY8, &[0.0]);
    surface.try_write_interleaved(r, coverage)?;
    let mask = crate::cmd::mask_at_depth(LayerMask { surface, ..LayerMask::reveal_all() }, doc.depth)?;
    s.edit(label, |doc, _| {
        crate::extra_cmds::background_to_layer_for_mask(doc, layer);
        doc.layer_mut(layer).ok_or_else(|| other("the layer is gone"))?.mask = Some(mask);
        Ok(())
    })
}

/// Opens `pixels` as a new document called `name`.
pub fn new_document(s: &mut Session, name: &str, pixels: &Pixels) -> Result<()> {
    let r = pixels.rect()?;
    let mut doc = Document::new(name, Size::new(pixels.width, pixels.height), ColorMode::Rgb, SampleType::U8);
    doc.icc_profile = Some(srgb_profile());
    let mut surface = Surface::new(PixelFormat::RGBA8);
    surface.try_write_interleaved(Rect::new(0, 0, r.width() as i32, r.height() as i32), &pixels.rgba)?;
    doc.layers.push(Layer::new(name, LayerContent::Raster(surface)));
    s.add_document(doc, None);
    Ok(())
}

#[cfg(test)]
#[path = "ai_layers_tests.rs"]
mod tests;
