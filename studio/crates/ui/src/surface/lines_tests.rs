//! A `scroll` builds only its lines of text in sight, and a screen reader still finds all of them.
//! These tests draw one view in several windows. In one of them GPUI lays out and reads every line
//! as an element of its own, without any block. The others must put their lines in the same places
//! and say the same. They count and compare elements and check no time.

use super::*;
use crate::surface::render::Whole;
use gpui::{Bounds, Pixels, ScrollHandle};
use std::collections::HashSet;

type Page = Entity<WorkingPage<Surfaced>>;

const LINES: usize = 200;
/// The one child of [`mixed`] that is no text, and its label.
const BUTTON: usize = 150;
const LABEL: &str = "Past the fold";
/// The lowest line is 17 high with a gap of 8, and the `scroll` shows 300 and builds 32 more on
/// each side.
const FEW: usize = 20;

/// A window with one view: a `scroll` with `children`, 300 high, and `below` under it.
fn open(
    cx: &mut TestAppContext,
    children: Vec<serde_json::Value>,
    below: Vec<serde_json::Value>,
    aloud: bool,
) -> (Page, &mut VisualTestContext) {
    let mut m = manifest("lines", json!({ "kind": "view", "view": "main" }));
    m["state"]["initial"] = json!({ "first": "Line 0.", "open": true, "picked": false });
    let set = |id: &str, path: &str, value: serde_json::Value| json!({ "id": id, "title": id, "on": [{ "do": "local.set", "path": path, "value": value }] });
    m["commands"] = json!([
        set("grow", "/first", json!("Line 0. It grows. ".repeat(40))),
        set("shrink", "/first", json!("Line 0.")),
        set("hide", "/open", json!(false)),
        set("show", "/open", json!(true)),
    ]);
    let mut all = vec![json!({ "type": "scroll", "height": 300, "children": children })];
    all.extend(below);
    let root = json!({ "type": "stack", "children": all });
    let bundle = custom(m, vec![("main", root)]).unwrap_or_else(|p| panic!("{p:?}"));
    let mut catalog = Catalog {
        listings: vec![Listing {
            bundle: Rc::new(bundle),
            origin: Origin::Installed,
        }],
        ..Catalog::default()
    };
    catalog.defaults.set(Scope::User, Some("lines".into()));
    let port = Rc::new(RefCell::new(Surfaced {
        model: Model::default(),
        catalog,
        requests: Vec::new(),
    }));
    let (page, cx) = cx.add_window_view(|w, cx| WorkingPage::new(port, w, cx));
    if aloud {
        cx.simulate_accessibility_activation();
    }
    let window = cx.update(|w, _| {
        w.activate_window();
        w.window_handle()
    });
    // With two pixels for a point, a label that forgets the scale is in the wrong place.
    cx.simulate_window_scale_factor_change(window, 2.);
    cx.simulate_resize(size(px(900.), px(700.)));
    redraw(cx);
    (page, cx)
}

/// Lines of every size and look. Some wrap, every tenth can hide, the first can grow and a button
/// stands between them.
fn mixed() -> Vec<serde_json::Value> {
    let sizes = ["small", "body", "title", "heading"];
    let tones = ["plain", "strong", "dim"];
    (0..LINES)
        .map(|i| {
            if i == BUTTON {
                return json!({ "type": "button", "label": LABEL,
                    "on": [{ "do": "local.set", "path": "/picked", "value": true }] });
            }
            let more = if i % 6 == 5 {
                " It wraps.".repeat(40)
            } else {
                String::new()
            };
            let mut line = json!({ "type": "text", "text": format!("Line {i}.{more}"),
                "size": sizes[i % 4], "tone": tones[i % 3], "mono": i % 5 == 4 });
            if i == 0 {
                line["text"] = json!({ "$state": "/first" });
            }
            if i % 10 == 3 {
                line["when"] = json!({ "$state": "/open" });
            }
            line
        })
        .collect()
}

fn redraw(cx: &mut VisualTestContext) {
    cx.update(|w, _| w.refresh());
    cx.run_until_parked();
}

fn handle(page: &Page, cx: &mut VisualTestContext) -> ScrollHandle {
    let key = surface::page::input_key("main", "/root/children/0", None);
    page.update(cx, |p, _| p.surfaces.scrolls[&key].clone())
}

/// Where the line at `i` was drawn in the last frame, if it was built.
fn line(cx: &mut VisualTestContext, i: usize) -> Option<Bounds<Pixels>> {
    let selector = format!("surface-main-/root/children/0/children/{i}-text");
    cx.debug_bounds(selector.leak())
}

fn built(cx: &mut VisualTestContext) -> Vec<(usize, Bounds<Pixels>)> {
    (0..LINES).filter_map(|i| Some((i, line(cx, i)?))).collect()
}

fn near(a: Pixels, b: Pixels) -> bool {
    (f32::from(a) - f32::from(b)).abs() < 0.5
}

/// A line or the button as a screen reader gets it.
#[derive(Debug)]
struct Said {
    /// Its accessibility id. It stays from frame to frame, unlike its key in the printed tree.
    node: u64,
    role: String,
    text: String,
    /// The left, top, right and bottom that a block gave this label, in points. An element of its
    /// own has none here.
    place: Option<[f64; 4]>,
}

impl Said {
    /// The place of this line among the children of [`mixed`]. The button has none.
    fn line(&self) -> Option<usize> {
        let (i, _) = self.text.strip_prefix("Line ")?.split_once('.')?;
        i.parse().ok()
    }

    /// Whether a block put this label where GPUI drew an element.
    fn stands_at(&self, drawn: &Bounds<Pixels>) -> bool {
        let edges = [drawn.left(), drawn.top(), drawn.right(), drawn.bottom()];
        self.place.is_some_and(|place| {
            place
                .iter()
                .zip(edges)
                .all(|(said, drawn)| (said - f64::from(f32::from(drawn))).abs() < 0.5)
        })
    }
}

/// The keys of the nodes inside a node, in the order that a screen reader reads them.
fn inside(node: &serde_json::Value) -> impl DoubleEndedIterator<Item = &str> {
    let keys = node["children"].as_array().into_iter().flatten();
    keys.map(|key| {
        key.as_str()
            .expect("a node names its children by their keys")
    })
}

/// What a screen reader gets from the last frame, from the first node to the last. Only the lines
/// and the button count here. It asks for no new frame. GPUI prints no rectangles, so the places
/// are those that the blocks gave their labels while [`Whole::labels`] lives.
fn said(cx: &mut VisualTestContext) -> Vec<Said> {
    let (tree, scale) = cx.update(|w, _| (w.debug_a11y_tree_json(), w.scale_factor()));
    assert!(scale > 1., "a forgotten scale shows only above 1");
    let tree: serde_json::Value = serde_json::from_str(&tree.unwrap()).unwrap();
    let nodes = tree["nodes"].as_object().expect("nodes");
    let within: HashSet<&str> = nodes.values().flat_map(inside).collect();
    assert!(!within.is_empty(), "no node names its children: {tree}");
    let mut open: Vec<&str> = nodes
        .keys()
        .map(String::as_str)
        .filter(|key| !within.contains(key))
        .collect();
    let mut said = Vec::new();
    while let Some(key) = open.pop() {
        let node = nodes
            .get(key)
            .unwrap_or_else(|| panic!("node {key} is missing"));
        open.extend(inside(node).rev());
        let aria = &node["aria"];
        let role = aria["role"].as_str().unwrap_or_default();
        let text = match role {
            "Label" => aria["value"].as_str(),
            "Button" => aria["label"].as_str(),
            _ => None,
        };
        let Some(text) = text.filter(|text| *text == LABEL || text.starts_with("Line ")) else {
            continue;
        };
        let id = node["accesskit_id"]
            .as_str()
            .and_then(|id| id.parse().ok())
            .unwrap_or_else(|| panic!("{text} has no accessibility id: {node}"));
        said.push(Said {
            node: id,
            role: role.to_owned(),
            text: text.to_owned(),
            place: Whole::label(id).map(|at| at.map(|edge| edge / f64::from(scale))),
        });
    }
    said
}

/// Every line has a label of a block with a place. The button is an element of its own.
#[track_caller]
fn check_labels(said: &[Said], at: &str) {
    for one in said {
        let role = if one.line().is_some() {
            "Label"
        } else {
            "Button"
        };
        assert_eq!(one.role, role, "{one:?}: {at}");
        assert_eq!(one.place.is_some(), role == "Label", "{one:?}: {at}");
    }
    let nodes: HashSet<u64> = said.iter().map(|one| one.node).collect();
    assert_eq!(nodes.len(), said.len(), "each has a node of its own: {at}");
}

/// What the children of [`mixed`] say at first, in their order.
fn first_words() -> Vec<String> {
    let says = |el: &serde_json::Value| {
        let text = el["text"].as_str().or(el["label"].as_str());
        text.unwrap_or("Line 0.").to_owned()
    };
    mixed().iter().map(says).collect()
}

/// One frame: what was built, what a screen reader gets if there is one, what the `scroll` shows
/// and how far it scrolls.
struct Seen {
    at: String,
    built: Vec<(usize, Bounds<Pixels>)>,
    said: Vec<Said>,
    view: Bounds<Pixels>,
    end: Pixels,
}

fn look(at: String, scroll: &ScrollHandle, cx: &mut VisualTestContext) -> Seen {
    let aloud = cx.update(|w, _| w.is_a11y_active());
    Seen {
        at,
        built: built(cx),
        said: if aloud { said(cx) } else { Vec::new() },
        view: scroll.bounds(),
        end: scroll.max_offset().y,
    }
}

/// Goes through changes, widths and places, and looks at each. It looks after a change of the
/// words or the width before it asks for another frame, so a place that settles late is seen.
fn walk(page: &Page, cx: &mut VisualTestContext) -> Vec<Seen> {
    let scroll = handle(page, cx);
    let mut seen = Vec::new();
    for step in ["start", "grow", "hide", "shrink", "show"] {
        if step != "start" {
            command(page, cx, step);
            seen.push(look(format!("{step}, changed"), &scroll, cx));
        }
        for width in [900., 520.] {
            cx.simulate_resize(size(px(width), px(700.)));
            cx.run_until_parked();
            seen.push(look(format!("{step}, now {width} wide"), &scroll, cx));
            for part in [0., 0.4, 1.] {
                let end = scroll.max_offset().y;
                scroll.set_offset(point(px(0.), -(end * part)));
                redraw(cx);
                let at = format!("{step}, {width} wide, at {part}");
                seen.push(look(at, &scroll, cx));
            }
        }
    }
    seen
}

/// Every line that would show is built, in the place where GPUI puts it when it lays out all of
/// them, and few others are, also with a screen reader. The `scroll` ends in the same place.
#[gpui::test]
fn lines_in_sight_stand_where_all_lines_would_put_them(cx: &mut TestAppContext) {
    let mut runs = Vec::new();
    for (aloud, whole) in [(false, false), (true, false), (true, true)] {
        let _labels = Whole::labels();
        let _whole = whole.then(Whole::start);
        let (page, window) = open(cx, mixed(), Vec::new(), aloud);
        runs.push(walk(&page, window));
    }
    let all = runs.pop().unwrap();
    for few in &runs {
        compare(few, &all);
    }
    let [_, aloud] = runs.as_slice() else {
        panic!("one run without a screen reader and one with it")
    };
    for (few, all) in aloud.iter().zip(&all) {
        compare_said(few, all);
    }
}

/// How many lines of [`mixed`] hide in the frame `at`.
fn hidden(at: &str) -> usize {
    if at.starts_with("hide") || at.starts_with("shrink") {
        LINES / 10
    } else {
        0
    }
}

/// A screen reader gets every line once, in the order and in the place that it has when each line
/// is an element of its own. `all` has no labels of blocks, and its places are those where GPUI
/// drew the elements. The button has no place to read here. The lines around it are compared, so
/// the room between them is the same.
fn compare_said(few: &Seen, all: &Seen) {
    let at = &all.at;
    assert_eq!(all.said.len(), LINES - hidden(at), "every child: {at}");
    assert!(
        all.said.iter().all(|one| one.place.is_none()),
        "no block takes part: {at}"
    );
    let words = |seen: &Seen| -> Vec<(String, String)> {
        let said = seen.said.iter();
        said.map(|one| (one.role.clone(), one.text.clone()))
            .collect()
    };
    assert_eq!(words(few), words(all), "{at}");
    check_labels(&few.said, at);
    let lines: Vec<(usize, &Said)> = few
        .said
        .iter()
        .filter_map(|one| Some((one.line()?, one)))
        .collect();
    assert_eq!(lines.len(), all.built.len(), "one label for a line: {at}");
    for ((i, one), (n, place)) in lines.into_iter().zip(&all.built) {
        assert_eq!(i, *n, "{at}");
        assert!(one.stands_at(place), "{one:?} and not {place:?}: {at}");
    }
}

fn compare(few: &[Seen], all: &[Seen]) {
    assert_eq!(few.len(), all.len());
    for (few, all) in few.iter().zip(all) {
        let at = &all.at;
        assert_eq!(all.built.len(), LINES - 1 - hidden(at), "every line: {at}");
        assert!(
            !few.built.is_empty() && few.built.len() <= FEW,
            "{} lines built: {at}",
            few.built.len()
        );
        assert!(
            near(few.end, all.end) && all.end > px(1_000.),
            "ends at {:?} and not {:?}: {at}",
            few.end,
            all.end
        );
        for (i, place) in &all.built {
            let shows = place.bottom() > all.view.top() && place.top() < all.view.bottom();
            let found = few.built.iter().find(|(n, _)| n == i);
            assert!(found.is_some() || !shows, "line {i} is missing: {at}");
            if let Some((_, found)) = found {
                assert!(
                    near(found.left(), place.left())
                        && near(found.top(), place.top())
                        && near(found.right(), place.right())
                        && near(found.bottom(), place.bottom()),
                    "line {i} at {found:?} and not {place:?}: {at}"
                );
            }
        }
    }
}

/// A screen reader that starts while the window is open finds every line once and in order, also
/// out of sight. The window still builds only the lines in sight, each where its label is.
#[gpui::test]
fn a_screen_reader_finds_every_line(cx: &mut TestAppContext) {
    let _labels = Whole::labels();
    let (_, cx) = open(cx, mixed(), Vec::new(), false);
    assert!(built(cx).len() <= FEW);
    cx.simulate_accessibility_activation();
    let shown = tree(cx);
    for i in (0..LINES).filter(|i| *i != BUTTON) {
        assert!(shown.contains(&format!("Line {i}.")), "line {i} is missing");
    }
    let said = said(cx);
    check_labels(&said, "at first");
    let words: Vec<String> = said.iter().map(|one| one.text.clone()).collect();
    assert_eq!(words, first_words());
    let built = built(cx);
    let few = built.len();
    assert!(few > 0 && few <= FEW, "{few} lines built");
    for (i, drawn) in &built {
        let label = said.iter().find(|one| one.line() == Some(*i)).unwrap();
        assert!(label.stands_at(drawn), "{label:?} and not {drawn:?}");
    }
    assert!(line(cx, LINES - 1).is_none(), "the last line is not built");
}

/// A line keeps its node while the `scroll` moves, while another line changes its words and while
/// others hide, so a screen reader stays on the line that it reads.
#[gpui::test]
fn a_line_keeps_its_node(cx: &mut TestAppContext) {
    let _labels = Whole::labels();
    let (page, cx) = open(cx, mixed(), Vec::new(), true);
    let nodes = |cx: &mut VisualTestContext| -> Vec<(String, u64)> {
        let name = |text: &str| text.split('.').next().unwrap_or_default().to_owned();
        let said = said(cx);
        check_labels(&said, "in each frame");
        said.into_iter()
            .map(|one| (name(&one.text), one.node))
            .collect()
    };
    let first = nodes(cx);
    let unique: HashSet<u64> = first.iter().map(|(_, node)| *node).collect();
    assert_eq!(unique.len(), LINES, "each child has a node of its own");

    let scroll = handle(&page, cx);
    let end = scroll.max_offset().y;
    scroll.set_offset(point(px(0.), -end));
    redraw(cx);
    assert!(line(cx, 0).is_none() && line(cx, LINES - 1).is_some());
    assert_eq!(nodes(cx), first, "after scrolling to the end");

    command(&page, cx, "grow");
    redraw(cx);
    assert!(said(cx)[0].text.contains("It grows."));
    assert_eq!(nodes(cx), first, "after the first line changed");

    command(&page, cx, "hide");
    redraw(cx);
    let left: Vec<(String, u64)> = first
        .into_iter()
        .filter(|(name, _)| !name.ends_with('3'))
        .collect();
    assert_eq!(nodes(cx), left, "after every tenth line hid");
}

/// Tab reaches a button that is out of sight between lines that are not built. The `scroll` shows
/// it with the lines around it, and Return presses it.
#[gpui::test]
fn tab_reaches_a_button_between_lines_out_of_sight(cx: &mut TestAppContext) {
    let (page, cx) = open(cx, mixed(), Vec::new(), false);
    let handle = handle(&page, cx);
    assert!(line(cx, 0).is_some() && line(cx, BUTTON - 1).is_none());
    for _ in 0..200 {
        if handle.offset().y < px(0.) {
            break;
        }
        press(cx, "tab");
        cx.run_until_parked();
    }
    redraw(cx);
    assert!(
        line(cx, 0).is_none() && line(cx, BUTTON - 1).is_some(),
        "the lines beside the button are in sight at {:?}",
        handle.offset()
    );
    press(cx, "enter");
    cx.run_until_parked();
    let state = page.update(cx, |p, _| p.surface_snapshot()).state;
    assert_eq!(state["picked"], true, "{state}");
}

/// Lines out of sight pay as before. With the stack, the `scroll`, its hundred lines and the list,
/// 3,897 numbers make exactly 4,000 elements. One more stops the view.
#[gpui::test]
fn lines_out_of_sight_still_pay(cx: &mut TestAppContext) {
    let lines: Vec<_> = (0..100)
        .map(|i| json!({ "type": "text", "text": format!("Line {i}.") }))
        .collect();
    for (count, stops) in [(3_897, false), (3_898, true)] {
        let (_, window) = open(cx, lines.clone(), vec![numbers(count)], false);
        assert_eq!(
            window.debug_bounds("surface-error").is_some(),
            stops,
            "{count} numbers"
        );
        assert_eq!(line(window, 0).is_some(), !stops, "{count} numbers");
    }
}

/// A line that cannot be evaluated shows its tile between its neighbors.
#[gpui::test]
fn a_fault_keeps_its_place_between_lines(cx: &mut TestAppContext) {
    let text = |text: serde_json::Value| json!({ "type": "text", "text": text });
    let children = vec![
        text(json!("Above")),
        text(json!({ "$div": [1, 0] })),
        text(json!("Below")),
    ];
    let (_, cx) = open(cx, children, Vec::new(), false);
    let tile = cx.debug_bounds("surface-error").expect("the fault shows");
    let (above, below) = (line(cx, 0).unwrap(), line(cx, 2).unwrap());
    assert!(
        above.bottom() <= tile.top() && tile.bottom() <= below.top(),
        "{above:?} {tile:?} {below:?}"
    );
    assert!(line(cx, 1).is_none());
}
