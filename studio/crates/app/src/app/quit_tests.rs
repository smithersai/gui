//! The ways out of the native app with its real menu, port and disk. No host runs here, and each test
//! has a private folder of its own.

use std::fs;
use std::time::Duration;

use gpui::{KeyDownEvent, KeyUpEvent, Keystroke, TestAppContext, VisualTestContext, WindowHandle};
use serde_json::{Value, json};
use studio_ui::surface::{Files, Request, Scope, Source, canonical_hash};
use studio_ui::{Port as _, WorkingPage};

use super::*;

const INSTANCE: &str = "notes@global";
const QUESTION: &str = "Quit Smithers?";

/// A layout with a note that is sent after a delay and a title that waits for Return.
fn files() -> Files {
    let manifest = json!({
        "surface": 1, "id": "notes", "version": "1.0.0", "title": "Notes", "instance": "global",
        "state": {
            "schemaVersion": 1,
            "schema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["note", "title"],
                "properties": {
                    "note": { "type": "string", "maxLength": 80 },
                    "title": { "type": "string", "maxLength": 80 }
                }
            },
            "initial": { "note": "", "title": "" }
        },
        "layouts": {
            "compact": {
                "chrome": { "sidebar": false, "header": true, "rail": false },
                "root": { "kind": "view", "view": "main" }
            }
        }
    });
    let view = json!({
        "view": 1, "id": "main", "title": "Main",
        "root": {
            "type": "stack",
            "children": [
                { "type": "input", "bind": "/note", "label": "Note", "debounce": 100 },
                { "type": "input", "bind": "/title", "label": "Title" }
            ]
        }
    });
    [("surface.json", manifest), ("views/main.json", view)]
        .into_iter()
        .map(|(name, file)| (name.to_owned(), file.to_string().into_bytes()))
        .collect()
}

fn port(home: &Path) -> (Live, async_channel::Receiver<studio_app::Message>) {
    let host = Host {
        home: home.to_owned(),
        program: None,
    };
    Live::open(host, home.join("app"), None, Limits::HELPER).unwrap()
}

/// A private folder in which the person installed the layout and chose it for everything.
fn home(name: &str) -> PathBuf {
    let home = env::temp_dir().join(format!("studio-quit-{name}-{}", std::process::id()));
    let checkout = home.join("orchard");
    let files = files();
    for (path, bytes) in &files {
        let path = checkout.join(".smithers/surfaces/notes").join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }
    let settings = json!({ "repositories": [{ "id": "orchard", "path": checkout }] });
    fs::write(home.join("settings.json"), settings.to_string()).unwrap();
    let (mut live, _inbox) = port(&home);
    live.surface(Request::Install {
        source: Source::Draft {
            repo: "orchard".into(),
            name: "notes".into(),
        },
        hash: canonical_hash(&files),
        develop: false,
    })
    .unwrap();
    live.surface(Request::Default {
        scope: Scope::User,
        surface: Some("notes".into()),
    })
    .unwrap();
    live.close();
    home
}

/// The open window, driven by keys alone.
struct Desk {
    page: WindowHandle<WorkingPage<Live>>,
    cx: VisualTestContext,
}

impl Desk {
    fn of(cx: &mut TestAppContext) -> Self {
        cx.run_until_parked();
        let window = cx.windows()[0];
        let mut visual = VisualTestContext::from_window(window, cx);
        visual.simulate_accessibility_activation();
        visual.update(|w, _| w.activate_window());
        visual.run_until_parked();
        Self {
            page: WindowHandle::new(window.window_id()),
            cx: visual,
        }
    }

    fn state(&mut self) -> Value {
        self.page
            .update(&mut self.cx, |page, _, _| page.surface_snapshot().state)
            .unwrap()
    }

    fn tree(&mut self) -> String {
        self.cx.update(|w, _| w.refresh());
        self.cx.run_until_parked();
        self.cx.update(|w, _| w.debug_a11y_tree_json()).unwrap()
    }

    fn press(&mut self, key: &'static str) {
        let keystroke = Keystroke::parse(key).unwrap();
        self.cx.simulate_event(KeyDownEvent {
            keystroke: keystroke.clone(),
            is_held: false,
            prefer_character_input: false,
        });
        // The window can be gone by now, and then no key comes up in it.
        if !self.cx.windows().is_empty() {
            self.cx.simulate_event(KeyUpEvent { keystroke });
        }
        self.cx.run_until_parked();
    }

    fn write(&mut self, text: &str) {
        self.cx.simulate_input(text);
        self.cx.run_until_parked();
    }

    fn wait(&mut self, ms: u64) {
        self.cx.executor().advance_clock(Duration::from_millis(ms));
        self.cx.run_until_parked();
    }

    /// Tab until the note has the keyboard. It then holds and has saved "oats".
    fn tab_to_note(&mut self) {
        for _ in 0..60 {
            self.press("tab");
            self.write("oats");
            self.wait(200);
            if self.state()["note"] == "oats" {
                return;
            }
        }
        panic!("Tab never reached the note");
    }
}

/// A log out or a restart of the Mac ends the app without a question. Words that only wait for
/// their delay still reach the disk, before the port closes.
#[gpui::test]
fn a_quit_that_asks_nobody_saves_words_behind_a_delay(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let home = home("delay");
    let (live, _inbox) = port(&home);
    let live = Rc::new(RefCell::new(live));
    cx.update(|cx| leaving(cx, live.clone()));
    let _opening = cx.update(|cx| window::open(cx, live.clone()));
    let mut desk = Desk::of(cx);
    desk.tab_to_note();
    desk.write(" and milk");
    assert_eq!(desk.state()["note"], "oats", "the delay has not ended");
    cx.quit();

    let (again, _inbox) = port(&home);
    let kept = again.surface_state(INSTANCE).expect("the state is on disk");
    assert_eq!(kept.value["note"], "oats and milk");
    drop(again);
    fs::remove_dir_all(home).unwrap();
}

/// The menu's shortcuts ask while a title waits for Return. Going back keeps the title, and after it
/// was sent the window closes at once.
#[gpui::test]
fn the_shortcuts_ask_while_words_are_not_sent(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let home = home("keys");
    let (live, _inbox) = port(&home);
    let live = Rc::new(RefCell::new(live));
    cx.update(menus);
    let _opening = cx.update(|cx| window::open(cx, live.clone()));
    let mut desk = Desk::of(cx);
    desk.tab_to_note();
    desk.press("cmd-q");
    assert!(!desk.tree().contains(QUESTION), "nothing waits");

    desk.press("tab");
    desk.write("Plan");
    for key in ["cmd-q", "cmd-w"] {
        desk.press(key);
        assert_eq!(cx.windows().len(), 1, "{key}");
        let question = desk.tree();
        assert!(question.contains(QUESTION), "{key} {question}");
        desk.press("escape");
        assert!(!desk.tree().contains(QUESTION), "{key}");
    }
    assert_eq!(desk.state()["title"], "", "asking sends nothing");
    desk.press("enter");
    assert_eq!(desk.state()["title"], "Plan");
    desk.press("cmd-w");
    assert!(cx.windows().is_empty());

    live.borrow_mut().close();
    let (again, _inbox) = port(&home);
    let kept = again.surface_state(INSTANCE).expect("the state is on disk");
    assert_eq!(kept.value["title"], "Plan");
    drop(again);
    fs::remove_dir_all(home).unwrap();
}

/// The window of a first run follows the same rules, also for its close button.
#[gpui::test]
fn a_first_run_window_asks_only_when_something_waits(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    let home = home("first");
    let (live, inbox) = port(&home);
    let live = Rc::new(RefCell::new(live));
    cx.update(menus);
    let running = cx.update(|cx| crate::welcome::open(cx, home.clone(), live.clone(), inbox));
    let mut desk = Desk::of(cx);
    assert!(desk.cx.simulate_close(), "a fresh window closes freely");
    desk.tab_to_note();
    assert!(desk.cx.simulate_close());
    desk.press("tab");
    desk.write("Plan");
    assert!(!desk.cx.simulate_close());
    assert!(desk.tree().contains(QUESTION));
    desk.press("escape");
    desk.press("enter");
    assert_eq!(desk.state()["title"], "Plan");
    desk.press("cmd-w");
    assert!(cx.windows().is_empty());
    live.borrow_mut().close();
    drop(running);
    fs::remove_dir_all(home).unwrap();
}
