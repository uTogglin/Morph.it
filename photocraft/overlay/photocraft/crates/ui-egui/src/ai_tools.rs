//! The AI menu: Morph.it's own AI tools inside the editor.
//!
//! The editor runs no model and knows no key. It hands the page around it a [`Request`] (a picture
//! of the document, the selection, a prompt) and puts the answer back as a layer or a layer mask,
//! one history step each. The web shell carries both ways (`apps/photocraft-web/src/bridge.rs`);
//! without a page to ask, the menu is greyed.

use std::sync::{Mutex, MutexGuard, PoisonError};

use craft::ui::contract::{Bind, Props as _, Show as _, ShowContainer as _, Sizing};
use craft::ui::dialog::BlockingOverlay;
use craft::ui::display::{Progress, Shade, Text};
use craft::ui::patterns::form_dialogs::{DialogFields, Param, ParamDialog, ParamKind, ParamLayout, ParamResult};
use craft::ui::runtime::env::Label;
use craft::ui::runtime::overlay::CloseReason;
use craft::ui::style::TypeRole;
use photocraft_doc::{DocId, LayerId};
use photocraft_engine::ai_layers::{self, Pixels};
use serde_json::{Value, json};

use crate::PhotocraftApp;
use crate::dialogs::params;

const FAST: &str = "ai.removeBackgroundFast";
const DETAIL: &str = "ai.removeBackgroundDetail";
const REMOVE_OBJECT: &str = "ai.removeObject";
const GENERATE: &str = "ai.generate";
const EDIT: &str = "ai.edit";
/// The upstream command the page's background removal takes over in the interface.
const BUILT_IN: &str = "layer.removeBackground";

/// Passes between showing the progress card and reading the document, so the card is on screen
/// while a large image is encoded.
const PREPARE_AFTER: u8 = 2;

/// A model the page offers for Generate Image and Edit with a Prompt.
#[derive(Clone, Debug, Default)]
pub struct Model {
    pub id: String,
    pub label: String,
    /// Takes a picture to edit, not only a prompt.
    pub edits: bool,
}

/// A job for the page.
#[derive(Clone, Debug)]
pub struct Request {
    pub id: u64,
    /// `removeBackgroundFast`, `removeBackgroundDetail`, `removeObject`, `generate` or `edit`.
    pub tool: &'static str,
    /// The dialog's values: `prompt`, `model`, `size`.
    pub params: Value,
    /// The picture to work on, a PNG of the whole canvas.
    pub image: Option<Vec<u8>>,
    /// The canvas size; `None` with no document open.
    pub canvas: Option<(u32, u32)>,
    /// The selection's bounds on the canvas: x, y, width, height.
    pub area: Option<[i32; 4]>,
    /// The selection's coverage within `area`, one byte per pixel.
    pub coverage: Option<Vec<u8>>,
}

struct Pending {
    id: u64,
    command: &'static str,
    params: Value,
    doc: Option<DocId>,
    layer: Option<LayerId>,
    /// The answer is kept to the selection.
    clip: bool,
    title: String,
    note: String,
    fraction: Option<f32>,
    /// Passes left before the request is made; `None` once the page has it.
    prepare: Option<u8>,
}

struct State {
    available: bool,
    models: Vec<Model>,
    /// The model picked last; the dialogs start with it.
    chosen: String,
    last: u64,
    pending: Option<Pending>,
    requests: Vec<Request>,
    cancelled: Vec<u64>,
}

static STATE: Mutex<State> =
    Mutex::new(State { available: false, models: Vec::new(), chosen: String::new(), last: 0, pending: None, requests: Vec::new(), cancelled: Vec::new() });

fn state() -> MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(PoisonError::into_inner)
}

// ── the page's side ─────────────────────────────────────────────────────────

/// A page that runs the tools is there, offering `models`; `chosen` was picked the last time.
pub fn connect(models: Vec<Model>, chosen: String) {
    let mut s = state();
    s.available = true;
    s.models = models;
    s.chosen = chosen;
}

/// Whether there is a page that runs the tools.
pub(crate) fn available() -> bool {
    state().available
}

/// The jobs waiting to be sent to the page.
pub fn take_requests() -> Vec<Request> {
    std::mem::take(&mut state().requests)
}

/// The jobs the user cancelled since the last call.
pub fn take_cancelled() -> Vec<u64> {
    std::mem::take(&mut state().cancelled)
}

/// What the page is doing on job `id`.
pub fn progress(id: u64, note: &str, fraction: Option<f32>) {
    if let Some(p) = state().pending.as_mut().filter(|p| p.id == id) {
        p.note = note.to_owned();
        p.fraction = fraction.filter(|f| f.is_finite()).map(|f| f.clamp(0.0, 1.0));
    }
}

/// Takes job `id` off the screen; `None` when it was cancelled meanwhile.
fn finished(id: u64) -> Option<Pending> {
    state().pending.take_if(|p| p.id == id)
}

/// Job `id` failed: says why and leaves the document as it is.
pub fn fail(app: &mut PhotocraftApp, id: u64, message: &str) {
    if let Some(p) = finished(id) {
        crate::notices::error(app, format!("{}: {message}", p.title));
    }
}

/// Job `id` made an image: it becomes a new layer, or a document when none was open.
pub fn finish_image(app: &mut PhotocraftApp, id: u64, pixels: &Pixels) {
    let Some(p) = finished(id) else { return };
    let (label, name) = match p.command {
        GENERATE => ("Generate Image", tl!("Generated image")),
        REMOVE_OBJECT => ("Remove Object", tl!("Removed object")),
        _ => ("Edit with a Prompt", tl!("AI edit")),
    };
    let done = match p.doc {
        Some(doc) => ai_layers::insert_layer(&mut app.session, doc, label, name, pixels, p.clip).map(|_| ()),
        None => ai_layers::new_document(&mut app.session, name, pixels),
    };
    settle(app, &p, done.map_err(|e| e.to_string()));
}

/// Job `id` cut a layer out: `coverage` (one byte per canvas pixel) becomes its layer mask.
pub fn finish_mask(app: &mut PhotocraftApp, id: u64, coverage: &[u8]) {
    let Some(p) = finished(id) else { return };
    let done = match (p.doc, p.layer) {
        (Some(doc), Some(layer)) => ai_layers::mask_layer(&mut app.session, doc, layer, "Remove Background", coverage).map_err(|e| e.to_string()),
        _ => Err(tl!("The document is closed").to_owned()),
    };
    settle(app, &p, done);
}

fn settle(app: &mut PhotocraftApp, p: &Pending, done: Result<(), String>) {
    match done {
        Ok(()) => {
            app.commands_run += 1;
            app.ui.status = p.title.clone();
            app.ui.status_error = false;
        }
        Err(e) => crate::notices::error(app, e),
    }
}

// ── the menu ────────────────────────────────────────────────────────────────

/// Whether the item `id` can be picked; `None` for a command that isn't in the AI menu.
pub fn is_enabled(app: &PhotocraftApp, id: &str) -> Option<bool> {
    let needs_document = match id {
        GENERATE => false,
        FAST | DETAIL | REMOVE_OBJECT | EDIT => true,
        _ => return None,
    };
    let s = state();
    Some(s.available && s.pending.is_none() && (!needs_document || app.session.active().is_some()))
}

/// Runs an AI menu item, and Remove Background from the Properties panel, the task bar and the
/// Layer menu. `None` for any other command.
pub fn invoke(app: &mut PhotocraftApp, id: &str, params: &Value) -> Option<Result<Value, String>> {
    let command = match id {
        FAST | BUILT_IN => FAST,
        DETAIL => DETAIL,
        REMOVE_OBJECT => REMOVE_OBJECT,
        GENERATE => GENERATE,
        EDIT => EDIT,
        _ => return None,
    };
    {
        let s = state();
        if !s.available {
            // On its own page the editor still has its built-in background removal.
            return (id != BUILT_IN).then(|| Err(tl!("The AI tools are not available here.").to_owned()));
        }
        if s.pending.is_some() {
            return Some(Err(tl!("An AI tool is already running.").to_owned()));
        }
    }
    let asks = matches!(command, GENERATE | EDIT) && params.get("prompt").is_none();
    Some(if asks { open(app, command) } else { start(app, command, params) }.map(|()| Value::Null))
}

/// Checks that `command` has something to work on and shows its progress card.
fn start(app: &mut PhotocraftApp, command: &'static str, params: &Value) -> Result<(), String> {
    let title = match command {
        FAST | DETAIL => tl!("Remove Background"),
        REMOVE_OBJECT => tl!("Remove Object"),
        GENERATE => tl!("Generate Image"),
        _ => tl!("Edit with a Prompt"),
    };
    // Text being typed is committed first, so the picture and the history step are complete.
    let mut layer = None;
    let mut clip = false;
    let doc = match app.session.active() {
        Some(st) => {
            if matches!(command, FAST | DETAIL) {
                let id = params.get("layer").and_then(Value::as_u64).map(LayerId).or(st.active_layer);
                let found = id.and_then(|id| st.doc.layer(id)).ok_or_else(|| tl!("Select a layer first.").to_owned())?;
                if found.locks.all {
                    return Err(tl!("The layer is locked.").to_owned());
                }
                layer = Some(found.id);
            }
            clip = st.doc.selection.is_some() && !matches!(command, FAST | DETAIL);
            if command == REMOVE_OBJECT && !clip {
                return Err(tl!("Select the object to remove first, with any selection tool.").to_owned());
            }
            Some(st.doc.id)
        }
        None if command == GENERATE => None,
        None => return Err(tl!("No document is open.").to_owned()),
    };
    let mut s = state();
    s.last += 1;
    s.pending = Some(Pending {
        id: s.last,
        command,
        params: params.clone(),
        doc,
        layer,
        clip,
        title: title.to_owned(),
        note: String::new(),
        fraction: None,
        prepare: Some(PREPARE_AFTER),
    });
    drop(s);
    app.ctx().request_repaint();
    Ok(())
}

/// Reads the document for the waiting job and queues its request.
fn prepare(app: &PhotocraftApp) -> Result<(), String> {
    let (id, command, params, doc, layer, clip) = match &state().pending {
        Some(p) => (p.id, p.command, p.params.clone(), p.doc, p.layer, p.clip),
        None => return Ok(()),
    };
    let mut request = Request { id, tool: command.trim_start_matches("ai."), params, image: None, canvas: None, area: None, coverage: None };
    if let Some(doc) = doc {
        let st = app.session.active().filter(|st| st.doc.id == doc).ok_or_else(|| tl!("The document is closed").to_owned())?;
        let doc = &st.doc;
        request.canvas = Some((doc.size.width, doc.size.height));
        if clip {
            let area = ai_layers::selection_bounds(doc).ok_or_else(|| tl!("The selection is empty.").to_owned())?;
            request.coverage = ai_layers::selection_coverage(doc, area);
            request.area = Some([area.x0, area.y0, area.width() as i32, area.height() as i32]);
        }
        request.image = match (command, layer) {
            (GENERATE, _) => None,
            (_, Some(layer)) => Some(ai_layers::layer_png(doc, layer).map_err(|e| e.to_string())?),
            _ => Some(ai_layers::composite_png(doc).map_err(|e| e.to_string())?),
        };
    }
    state().requests.push(request);
    Ok(())
}

/// The progress card of the running job, over the whole window; Cancel and Escape drop the job.
pub fn dialog(app: &mut PhotocraftApp, ui: &mut egui::Ui) {
    let mut due = None;
    let (title, note, fraction) = {
        let mut s = state();
        let Some(p) = s.pending.as_mut() else { return };
        if let Some(left) = p.prepare.as_mut() {
            *left = left.saturating_sub(1);
            if *left == 0 {
                p.prepare = None;
                due = Some(p.id);
            }
            ui.ctx().request_repaint();
        }
        (p.title.clone(), p.note.clone(), p.fraction)
    };
    let mut opened = true;
    let out = BlockingOverlay::new(title.clone()).opened(Bind::bound(&mut opened)).card(true).cancel(tl!("Cancel").to_owned()).show(ui, |ui, _| {
        Text::new(title.clone()).role(TypeRole::BodyStrong).show(ui);
        Text::new(if note.is_empty() { tl!("Working…").to_owned() } else { note.clone() }).shade(Shade::Muted).show(ui);
        let bar = fraction.map_or_else(Progress::indeterminate, Progress::new);
        bar.label(title.clone()).sizing(Sizing::FillWidth).show(ui);
        Text::new(tl!("Esc to cancel").to_owned()).shade(Shade::Faint).show(ui);
    });
    if matches!(out.closed, Some(CloseReason::Requested | CloseReason::Escape)) {
        let mut s = state();
        if let Some(p) = s.pending.take() {
            s.cancelled.push(p.id);
        }
        return;
    }
    if let Some(id) = due
        && let Err(e) = prepare(app)
    {
        fail(app, id, &e);
    }
}

// ── the prompt dialogs ──────────────────────────────────────────────────────

/// Whether the hosted dialog with `key` asks for a prompt.
pub(crate) fn owns(key: &str) -> bool {
    matches!(key, GENERATE | EDIT)
}

fn open(app: &mut PhotocraftApp, command: &'static str) -> Result<(), String> {
    let selected = app.session.active().map(|st| st.doc.selection.is_some());
    let (title, prompt) = match (command, selected) {
        (GENERATE, _) => (tl!("Generate Image"), tl!("Describe the image:")),
        (_, None) => return Err(tl!("No document is open.").to_owned()),
        (_, Some(true)) => (tl!("Edit the Selection with a Prompt"), tl!("Describe the change:")),
        (_, Some(false)) => (tl!("Edit the Image with a Prompt"), tl!("Describe the change:")),
    };
    let chosen = state().chosen.clone();
    let models: Vec<(String, Label)> =
        state().models.iter().filter(|m| command == GENERATE || m.edits).map(|m| (m.id.clone(), Label::from(m.label.clone()))).collect();
    let first = models.iter().find(|(id, _)| *id == chosen).or(models.first()).map(|(id, _)| id.clone());
    params::open_param(app, command, DialogFields::new(), Value::Null, move |fields: &mut DialogFields| {
        let mut rows = vec![Param::new("prompt", prompt, ParamKind::text("")).multiline(4)];
        if !models.is_empty() {
            rows.push(Param::new("model", tl!("Model:"), ParamKind::choice(models.clone(), first.clone())));
        }
        if command == GENERATE {
            let sizes = [
                ("auto", tl!("Automatic")),
                ("1024x1024", tl!("Square (1024 × 1024)")),
                ("1536x1024", tl!("Landscape (1536 × 1024)")),
                ("1024x1536", tl!("Portrait (1024 × 1536)")),
                ("hd", tl!("High resolution")),
            ];
            let sizes = sizes.into_iter().map(|(id, label)| (id.to_owned(), Label::from(label))).collect();
            rows.push(Param::new("size", tl!("Size:"), ParamKind::choice(sizes, Some("auto".to_owned()))));
        }
        ParamDialog::command(command, title, rows).values(Bind::bound(fields)).layout(ParamLayout::Stacked)
    });
    Ok(())
}

/// Holds the dialog open until there is a prompt.
pub(crate) fn check(_app: &mut PhotocraftApp, result: &ParamResult) -> Result<(), Label> {
    match result.fields.text("prompt") {
        Some(text) if !text.trim().is_empty() => Ok(()),
        _ => Err(Label::from(tl!("Type a description first."))),
    }
}

/// OK: sends the prompt.
pub(crate) fn run(app: &mut PhotocraftApp, _ctx: &egui::Context, result: ParamResult) {
    let command = if result.key == GENERATE { GENERATE } else { EDIT };
    let text = |key: &str| result.fields.text(key).map(str::trim).unwrap_or_default().to_owned();
    let params = json!({"prompt": text("prompt"), "model": text("model"), "size": text("size")});
    state().chosen = text("model");
    if let Err(e) = start(app, command, &params) {
        crate::notices::error(app, e);
    }
}
