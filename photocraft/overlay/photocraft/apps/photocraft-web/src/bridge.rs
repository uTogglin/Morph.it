//! The link between the editor, running in an `<iframe>`, and the Morph.it page around it.
//!
//! Both sides post plain objects with a `type` that starts with `editor:`. A message counts only
//! when it comes from this page's own parent window and origin, and is posted only to that origin.
//!
//! Page → editor: `hello {models, model}`, `open {id, name, bytes}`, `export {id, kind}`,
//! `insert {id, name, width, height, x, y, rgba, clip}`, `run {id, command, params}`,
//! `ai-progress {id, text, fraction}`, `ai-image {id, width, height, x, y, rgba}`,
//! `ai-mask {id, mask}`, `ai-error {id, message}`, `fonts {families | error}`,
//! `font {family, weight, italic, bytes | error}`.
//!
//! Editor → page: `ready`, `state {dirty, documents, name, width, height}`,
//! `done {id, error?, …}` for `open`, `export`, `insert` and `run`,
//! `ai {id, tool, params, image, canvas, area, coverage}`, `ai-cancel {id}`, `fonts-wanted`,
//! `font-wanted {family, weight, italic}`.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};

use js_sys::{Array, Object, Reflect, Uint8Array};
use photocraft_doc::DocId;
use photocraft_engine::ai_layers::{self, Pixels};
use photocraft_ui_egui::ai_tools::{self, Model};
use photocraft_ui_egui::i18n;
use photocraft_ui_egui::served_fonts::{self, webfonts};
use photocraft_ui_egui::{PhotocraftApp, notices};
use wasm_bindgen::{JsCast as _, JsValue};

/// Set when a file was handed to the browser as a download.
static DOWNLOADED: AtomicBool = AtomicBool::new(false);

/// After a failed font list the next try waits this long, in milliseconds.
const LIST_RETRY_MS: f64 = 5000.0;

pub fn note_download() {
    DOWNLOADED.store(true, Ordering::Relaxed);
}

/// What the page was last told about the open documents.
#[derive(Clone, Default, PartialEq)]
struct Told {
    dirty: bool,
    documents: usize,
    name: String,
    size: (u32, u32),
}

struct Page {
    window: web_sys::Window,
    origin: String,
    inbox: Rc<RefCell<Vec<JsValue>>>,
}

pub struct Bridge {
    /// `None` when the editor is not in a page of ours.
    page: Option<Page>,
    told: Option<Told>,
    /// The revision of each document when it was last downloaded.
    saved: HashMap<DocId, u64>,
    menu_open: bool,
    list_failed_at: Option<f64>,
}

fn text(message: &JsValue, key: &str) -> Option<String> {
    Reflect::get(message, &key.into()).ok()?.as_string()
}

fn number(message: &JsValue, key: &str) -> Option<f64> {
    Reflect::get(message, &key.into()).ok()?.as_f64().filter(|n| n.is_finite())
}

fn flag(message: &JsValue, key: &str) -> bool {
    Reflect::get(message, &key.into()).is_ok_and(|v| v.is_truthy())
}

fn bytes(message: &JsValue, key: &str) -> Option<Vec<u8>> {
    let value = Reflect::get(message, &key.into()).ok()?;
    (value.is_instance_of::<js_sys::ArrayBuffer>() || value.is_instance_of::<Uint8Array>()).then(|| Uint8Array::new(&value).to_vec())
}

fn list(message: &JsValue, key: &str) -> Vec<JsValue> {
    Reflect::get(message, &key.into()).ok().filter(Array::is_array).map(|v| Array::from(&v).to_vec()).unwrap_or_default()
}

fn id(message: &JsValue) -> u64 {
    number(message, "id").unwrap_or(0.0) as u64
}

fn pixels(message: &JsValue) -> Option<Pixels> {
    let whole = |key| number(message, key).map(|n| n as i32);
    Some(Pixels {
        x: whole("x").unwrap_or(0),
        y: whole("y").unwrap_or(0),
        width: u32::try_from(whole("width")?).ok()?,
        height: u32::try_from(whole("height")?).ok()?,
        rgba: bytes(message, "rgba")?,
    })
}

/// A message to the page, with the buffers it hands over instead of copying.
struct Outgoing {
    body: Object,
    buffers: Array,
}

impl Outgoing {
    fn new(kind: &str) -> Self {
        Self { body: Object::new(), buffers: Array::new() }.with("type", format!("editor:{kind}"))
    }

    fn with(self, key: &str, value: impl Into<JsValue>) -> Self {
        let _ = Reflect::set(&self.body, &key.into(), &value.into());
        self
    }

    fn with_bytes(self, key: &str, bytes: &[u8]) -> Self {
        let buffer = Uint8Array::from(bytes).buffer();
        self.buffers.push(&buffer);
        self.with(key, buffer)
    }
}

impl Page {
    fn find(ctx: &egui::Context) -> Option<Self> {
        let own = web_sys::window()?;
        let window = own.parent().ok().flatten()?;
        if Object::is(window.as_ref(), own.as_ref()) {
            return None;
        }
        let origin = own.location().origin().ok()?;
        let inbox: Rc<RefCell<Vec<JsValue>>> = Rc::default();
        let (from, allowed, queue, ctx) = (window.clone(), origin.clone(), inbox.clone(), ctx.clone());
        let listener = wasm_bindgen::closure::Closure::<dyn FnMut(web_sys::MessageEvent)>::new(move |e: web_sys::MessageEvent| {
            let known = e.origin() == allowed && Reflect::get(&e, &"source".into()).is_ok_and(|source| Object::is(&source, from.as_ref()));
            let data = e.data();
            if known && text(&data, "type").is_some_and(|t| t.starts_with("editor:")) {
                if let Ok(mut queue) = queue.try_borrow_mut() {
                    queue.push(data);
                }
                ctx.request_repaint();
            }
        });
        own.add_event_listener_with_callback("message", listener.as_ref().unchecked_ref()).ok()?;
        listener.forget();
        Some(Self { window, origin, inbox })
    }

    fn post(&self, message: &Outgoing) {
        if let Err(e) = self.window.post_message_with_transfer(&message.body, &self.origin, &message.buffers) {
            log::error!("could not reach the page: {e:?}");
        }
    }
}

impl Bridge {
    pub fn new(ctx: &egui::Context) -> Self {
        Self { page: Page::find(ctx), told: None, saved: HashMap::new(), menu_open: false, list_failed_at: None }
    }

    /// Whether a document has changes that were neither saved nor downloaded.
    pub fn unsaved(&mut self, app: &PhotocraftApp) -> bool {
        if DOWNLOADED.swap(false, Ordering::Relaxed)
            && let Some(st) = app.session.active()
        {
            self.saved.insert(st.doc.id, st.revision);
        }
        app.has_unsaved_work() && app.session.documents().iter().any(|st| st.is_dirty() && self.saved.get(&st.doc.id) != Some(&st.revision))
    }

    /// Handles what the page sent, before the frame is drawn.
    pub fn receive(&mut self, app: &mut PhotocraftApp, ctx: &egui::Context) {
        let Some(page) = &self.page else { return };
        let messages = page.inbox.try_borrow_mut().map(|mut q| std::mem::take(&mut *q)).unwrap_or_default();
        let (mut fonts, mut replies) = (Vec::new(), Vec::new());
        for message in messages {
            let kind = text(&message, "type").unwrap_or_default();
            match kind.trim_start_matches("editor:") {
                "hello" => ai_tools::connect(
                    list(&message, "models")
                        .iter()
                        .filter_map(|m| Some(Model { id: text(m, "id")?, label: text(m, "label")?, edits: flag(m, "edits") }))
                        .collect(),
                    text(&message, "model").unwrap_or_default(),
                ),
                "ai-progress" => {
                    ai_tools::progress(id(&message), &text(&message, "text").unwrap_or_default(), number(&message, "fraction").map(|f| f as f32));
                }
                "ai-error" => ai_tools::fail(app, id(&message), &text(&message, "message").unwrap_or_default()),
                "ai-mask" => ai_tools::finish_mask(app, id(&message), &bytes(&message, "mask").unwrap_or_default()),
                "ai-image" => match pixels(&message) {
                    Some(image) => ai_tools::finish_image(app, id(&message), &image),
                    None => ai_tools::fail(app, id(&message), "the answer has no image"),
                },
                "fonts" => self.fonts_arrived(app, &message),
                "font" => {
                    let face = webfonts::Face {
                        family: text(&message, "family").unwrap_or_default(),
                        weight: number(&message, "weight").unwrap_or(400.0) as u16,
                        italic: flag(&message, "italic"),
                    };
                    match bytes(&message, "bytes") {
                        Some(file) => fonts.push((face.family, file)),
                        None => {
                            webfonts::failed(&face);
                            let reason = text(&message, "error").unwrap_or_default();
                            let said = i18n::t("The font {name} could not be loaded, so the text shows a built-in one. {reason}");
                            notices::error(app, i18n::fmt(said, &[("name", &face.family), ("reason", &reason)]));
                        }
                    }
                }
                request => {
                    let done = answer(app, ctx, request, &message);
                    let reply = Outgoing::new("done").with("id", id(&message) as f64);
                    replies.push(match done {
                        Ok(Answer::Done) => reply,
                        Ok(Answer::File(file)) => reply.with_bytes("bytes", &file),
                        Ok(Answer::Text(value)) => reply.with("result", value),
                        Err(e) => reply.with("error", e),
                    });
                }
            }
        }
        if let Some(page) = &self.page {
            replies.iter().for_each(|reply| page.post(reply));
        }
        if !fonts.is_empty() {
            ctx.request_repaint();
        }
        // Every frame: layers of a document that was busy when its font came are redrawn later.
        served_fonts::install(app, ctx, fonts);
    }

    fn fonts_arrived(&mut self, app: &mut PhotocraftApp, message: &JsValue) {
        let families: Vec<_> = list(message, "families")
            .iter()
            .filter_map(|f| {
                let weights = list(f, "weights").iter().filter_map(JsValue::as_f64).map(|w| w as u16).collect();
                Some(webfonts::Family { name: text(f, "name")?, weights, italic: flag(f, "italic") })
            })
            .collect();
        if families.is_empty() {
            self.list_failed_at = Some(js_sys::Date::now());
            let reason = text(message, "error").unwrap_or_default();
            let said = i18n::t("The web font list could not be loaded; the built-in fonts still work. {reason}");
            notices::error(app, i18n::fmt(said, &[("reason", &reason)]));
        } else {
            self.list_failed_at = None;
            webfonts::set_list(families);
        }
    }

    /// Tells the page what the frame changed and what it needs.
    pub fn send(&mut self, app: &PhotocraftApp, dirty: bool) {
        let menu_open = served_fonts::font_menu_opened();
        let Some(page) = &self.page else { return };
        if menu_open && !self.menu_open {
            webfonts::want_list();
        }
        self.menu_open = menu_open;
        served_fonts::need_for_documents(app);
        if self.told.is_none() {
            page.post(&Outgoing::new("ready"));
        }
        let active = app.session.active();
        let now = Told {
            dirty,
            documents: app.session.documents().len(),
            name: active.map(|st| st.doc.name.clone()).unwrap_or_default(),
            size: active.map(|st| (st.doc.size.width, st.doc.size.height)).unwrap_or_default(),
        };
        if self.told.as_ref() != Some(&now) {
            page.post(
                &Outgoing::new("state")
                    .with("dirty", now.dirty)
                    .with("documents", now.documents as f64)
                    .with("name", now.name.as_str())
                    .with("width", now.size.0)
                    .with("height", now.size.1),
            );
            self.told = Some(now);
        }
        for cancelled in ai_tools::take_cancelled() {
            page.post(&Outgoing::new("ai-cancel").with("id", cancelled as f64));
        }
        for r in ai_tools::take_requests() {
            let mut out = Outgoing::new("ai").with("id", r.id as f64).with("tool", r.tool);
            for key in ["prompt", "model", "size"] {
                out = out.with(key, r.params.get(key).and_then(|v| v.as_str()).unwrap_or_default());
            }
            if let Some((width, height)) = r.canvas {
                out = out.with("canvas", Array::of2(&width.into(), &height.into()));
            }
            if let Some(area) = r.area {
                out = out.with("area", area.into_iter().map(JsValue::from).collect::<Array>());
            }
            if let Some(coverage) = &r.coverage {
                out = out.with_bytes("coverage", coverage);
            }
            if let Some(image) = &r.image {
                out = out.with_bytes("image", image);
            }
            page.post(&out);
        }
        let waits = self.list_failed_at.is_some_and(|at| js_sys::Date::now() - at < LIST_RETRY_MS);
        if webfonts::take_list_wanted() && !waits {
            page.post(&Outgoing::new("fonts-wanted"));
        }
        for face in webfonts::take_requests() {
            page.post(&Outgoing::new("font-wanted").with("family", face.family.as_str()).with("weight", face.weight).with("italic", face.italic));
        }
    }
}

enum Answer {
    Done,
    File(Vec<u8>),
    Text(String),
}

/// Runs a request that gets a `done` message back.
fn answer(app: &mut PhotocraftApp, ctx: &egui::Context, request: &str, message: &JsValue) -> Result<Answer, String> {
    let no_document = || i18n::t("No document is open.").to_owned();
    match request {
        "open" => {
            let file = bytes(message, "bytes").ok_or("the message has no file")?;
            app.open_bytes(&text(message, "name").unwrap_or_else(|| "image.png".into()), &file).map(|_| Answer::Done)
        }
        "export" => {
            let st = app.session.active().ok_or_else(no_document)?;
            let doc = &st.doc;
            match text(message, "kind").as_deref() {
                Some("png") => ai_layers::composite_png(doc).map_err(|e| e.to_string()),
                Some("psd") => ai_layers::layered_psd(doc).map_err(|e| e.to_string()),
                Some("layer") => {
                    let layer = st.active_layer.ok_or_else(|| i18n::t("Select a layer first.").to_owned())?;
                    ai_layers::layer_png(doc, layer).map_err(|e| e.to_string())
                }
                // One byte per canvas pixel, 255 where selected; no bytes without a selection.
                Some("selection") => Ok(ai_layers::selection_coverage(doc, doc.bounds()).unwrap_or_default()),
                _ => Err("unknown export kind".into()),
            }
            .map(Answer::File)
        }
        "insert" => {
            let image = pixels(message).ok_or("the message has no image")?;
            let name = text(message, "name").unwrap_or_else(|| i18n::t("Image").to_owned());
            match app.session.active().map(|st| st.doc.id) {
                Some(doc) => ai_layers::insert_layer(&mut app.session, doc, "Place Image", &name, &image, flag(message, "clip")).map(|_| Answer::Done),
                None => ai_layers::new_document(&mut app.session, &name, &image).map(|()| Answer::Done),
            }
            .map_err(|e| e.to_string())
        }
        "run" => {
            let command = text(message, "command").ok_or("the message names no command")?;
            let params = match text(message, "params") {
                Some(json) => serde_json::from_str(&json).map_err(|e| e.to_string())?,
                None => serde_json::json!({}),
            };
            photocraft_ui_egui::menus::invoke(app, ctx, &command, params).map(|v| Answer::Text(v.to_string()))
        }
        _ => Err(format!("unknown request {request}")),
    }
}
