//! Web fonts: families the page around the editor can fetch (the Fontsource library), one face at
//! a time and only when something needs it.
//!
//! The editor never contacts a font host. It says that it wants the list ([`take_list_wanted`]),
//! once a font menu opens or a document names a family it lacks, and which faces it needs
//! ([`take_requests`]); the page fetches and hands over the files. A listed family is offered in
//! the font menus through [`crate::served`].

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};

use photocraft_doc::text::CharStyle;

use crate::fonts::FontDb;

/// A family the page can fetch.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Family {
    pub name: String,
    /// The weights it comes in, 100 to 900.
    pub weights: Vec<u16>,
    pub italic: bool,
}

/// One face to fetch.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Face {
    pub family: String,
    pub weight: u16,
    pub italic: bool,
}

/// A face some text names that the editor lacks, by the names it may be listed under.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Missing {
    keys: Vec<String>,
    weight: u16,
    italic: bool,
}

#[derive(Default)]
struct State {
    /// Listed families by [`key`]; `None` until the page has sent the list.
    listed: Option<HashMap<String, Family>>,
    list_wanted: bool,
    /// Waiting for the list.
    missing: Vec<Missing>,
    /// Asked for once: fetched, being fetched or failed.
    asked: Vec<Face>,
    /// Those of `asked` that could not be fetched.
    failed: Vec<Face>,
    queue: Vec<Face>,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);

struct Guard(MutexGuard<'static, Option<State>>);

impl Guard {
    fn get(&mut self) -> &mut State {
        self.0.get_or_insert_default()
    }
}

fn state() -> Guard {
    Guard(STATE.lock().unwrap_or_else(PoisonError::into_inner))
}

/// A family name as PSD files and font lists spell it differently: "PT Sans" and "PTSans" are one.
fn key(name: &str) -> String {
    name.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

impl Family {
    /// The face nearest to `weight`: upright when the family has no italics.
    fn face(&self, weight: u16, italic: bool) -> Face {
        let weight = self.weights.iter().copied().min_by_key(|w| (w.abs_diff(weight), *w)).unwrap_or(400);
        Face { family: self.name.clone(), weight, italic: italic && self.italic }
    }
}

impl State {
    fn find(&self, keys: &[String]) -> Option<&Family> {
        let listed = self.listed.as_ref()?;
        keys.iter().find_map(|k| listed.get(k))
    }

    fn ask(&mut self, face: Face) {
        if !self.asked.contains(&face) {
            self.asked.push(face.clone());
            self.queue.push(face);
        }
    }
}

/// A font menu opened: its list is wanted if it hasn't come yet.
pub fn want_list() {
    let mut s = state();
    let s = s.get();
    s.list_wanted |= s.listed.is_none();
}

/// Whether the page should send the list now; asking resets it, so a failed list is asked for
/// again the next time something wants it.
pub fn take_list_wanted() -> bool {
    std::mem::take(&mut state().get().list_wanted)
}

/// The list arrived: its families join the font menus, and faces that waited for it are asked for.
pub fn set_list(families: Vec<Family>) {
    crate::served::add_families(families.iter().map(|f| f.name.clone()));
    let mut s = state();
    let s = s.get();
    s.listed = Some(families.into_iter().map(|f| (key(&f.name), f)).collect());
    for m in std::mem::take(&mut s.missing) {
        if let Some(face) = s.find(&m.keys).map(|f| f.face(m.weight, m.italic)) {
            s.ask(face);
        }
    }
}

/// Faces to fetch, each named once.
pub fn take_requests() -> Vec<Face> {
    std::mem::take(&mut state().get().queue)
}

/// The pointer rests on `family` in a font menu, which previews it: its regular face is fetched.
/// Nothing for a family that isn't listed.
pub fn rest_on(family: &str) {
    let mut s = state();
    let s = s.get();
    if let Some(face) = s.find(&[key(family)]).map(|f| f.face(400, false)) {
        s.ask(face);
    }
}

/// `family` was picked: [`rest_on`], and faces of it that failed before may be tried again.
pub fn pick(family: &str) {
    {
        let mut s = state();
        let State { asked, failed, .. } = s.get();
        asked.retain(|f| f.family != family || !failed.contains(f));
        failed.retain(|f| f.family != family);
    }
    rest_on(family);
}

/// `face` could not be fetched. Text set in it keeps its stand-in; only picking the family again
/// tries once more, so a redraw never repeats a failed fetch.
pub fn failed(face: &Face) {
    let mut s = state();
    let s = s.get();
    if !s.failed.contains(face) {
        s.failed.push(face.clone());
    }
}

/// Style names of a listed family, light to black, upright before italic; empty for other families.
pub fn styles(family: &str) -> Vec<String> {
    let s = &mut state();
    let Some(family) = s.get().find(&[key(family)]) else { return Vec::new() };
    let mut weights = family.weights.clone();
    weights.sort_unstable();
    let slopes: &[bool] = if family.italic { &[false, true] } else { &[false] };
    slopes.iter().flat_map(|&italic| weights.iter().map(move |&w| crate::fonts::fallback_style(f32::from(w), italic))).collect()
}

/// Asks for the face `style` is set in when the editor lacks it and the page may have it.
pub fn need(fonts: &mut FontDb, style: &CharStyle) {
    let (mut keys, mut weight, mut italic) = (vec![key(&style.font_family)], style.weight, style.italic);
    // A PSD names the face; the family beside it can be a stand-in.
    let face = style.postscript_name.as_deref().map(|ps| (ps, fonts.resolve_postscript(ps)));
    match face {
        Some((_, found)) if found.exact => return,
        Some((ps, found)) => {
            let stem = ps.rsplit_once('-').map_or(ps, |(family, _)| family);
            keys = vec![key(stem), key(&crate::fonts::guess_from_postscript(ps).family)];
            (weight, italic) = (found.weight, found.italic);
        }
        None => {
            if has_face(fonts, &style.font_family, weight, italic) {
                return;
            }
        }
    }
    let mut s = state();
    let s = s.get();
    if s.listed.is_some() {
        if let Some(face) = s.find(&keys).map(|f| f.face(weight, italic))
            && !has_face(fonts, &face.family, face.weight, face.italic)
        {
            s.ask(face);
        }
    // A bundled family lacking one style is no reason to fetch the list.
    } else if !fonts.has_family(&style.font_family) || style.postscript_name.is_some() {
        let missing = Missing { keys, weight, italic };
        if !s.missing.contains(&missing) {
            s.missing.push(missing);
            s.list_wanted = true;
        }
    }
}

fn has_face(fonts: &mut FontDb, family: &str, weight: u16, italic: bool) -> bool {
    fonts.faces(family).iter().any(|f| {
        let weight = f32::from(weight);
        let varies = f.axes.iter().any(|(tag, min, _, max)| tag == "wght" && (*min..=*max).contains(&weight));
        f.italic == italic && (varies || (f.weight - weight).abs() < 1.0)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn style(family: &str, weight: u16, italic: bool) -> CharStyle {
        CharStyle { font_family: family.into(), weight, italic, ..Default::default() }
    }

    /// One test, since the state is the process's.
    #[test]
    fn faces_are_asked_for_once_and_only_when_needed() {
        let mut fonts = FontDb::new();
        need(&mut fonts, &style("Inter", 400, false));
        assert!(!take_list_wanted(), "a bundled font needs no list");

        let mut psd = style("Inter", 400, false);
        psd.postscript_name = Some("WebTestPTSans-BoldItalic".into());
        need(&mut fonts, &psd);
        assert!(take_list_wanted() && !take_list_wanted(), "a font of a document the editor lacks");
        assert!(take_requests().is_empty(), "nothing to fetch before the list");

        set_list(vec![
            Family { name: "Web Test PT Sans".into(), weights: vec![400, 700], italic: true },
            Family { name: "Web Test Display".into(), weights: vec![300, 900], italic: false },
        ]);
        let face = |family: &str, weight, italic| Face { family: family.into(), weight, italic };
        assert_eq!(take_requests(), [face("Web Test PT Sans", 700, true)]);
        assert!(crate::served::families().contains(&"Web Test Display".to_owned()));

        pick("Web Test Display");
        pick("Web Test Display");
        pick("Not Listed");
        assert_eq!(take_requests(), [face("Web Test Display", 300, false)], "the nearest weight, once");
        need(&mut fonts, &style("Web Test Display", 800, true));
        assert_eq!(take_requests(), [face("Web Test Display", 900, false)], "no italics to fetch");

        failed(&face("Web Test Display", 300, false));
        rest_on("Web Test Display");
        assert!(take_requests().is_empty(), "a redraw does not repeat a failed fetch");
        pick("Web Test Display");
        assert_eq!(take_requests().len(), 1, "a failed face can be tried again");

        assert_eq!(styles("Web Test PT Sans"), ["Regular", "Bold", "Italic", "Bold Italic"]);
        assert!(styles("Inter").is_empty());
        want_list();
        assert!(!take_list_wanted(), "the list is here");
    }
}
