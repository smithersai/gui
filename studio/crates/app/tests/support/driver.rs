//! Uses the native page the way a person with a keyboard and a screen reader does.

use std::cell::RefCell;
use std::fs;
use std::path::PathBuf;
use std::pin::Pin;
use std::rc::Rc;
use std::task::{Context, Waker};
use std::time::{Duration, Instant};

use gpui::{KeyDownEvent, KeyUpEvent, Keystroke, TestAppContext, VisualTestContext};
use serde_json::Value;
use studio_app::{Host, Limits, Live, show};
use studio_model::Task;
use studio_ui::Port;

/// One running app. Dropping it is a person who quits.
pub struct App {
    pub live: Rc<RefCell<Live>>,
    pub cx: VisualTestContext,
    log: PathBuf,
}

pub struct Control {
    pub role: String,
    pub label: String,
    pub description: String,
    pub value: String,
    pub focused: bool,
}

impl App {
    pub fn open(host: Host, cx: &mut TestAppContext) -> Self {
        Self::with_voice(host, None, cx)
    }

    pub fn with_voice(host: Host, helper: Option<PathBuf>, cx: &mut TestAppContext) -> Self {
        cx.executor().allow_parking();
        let folder = host.home.join("app");
        let log = host.home.join("logs/host.jsonl");
        let (mut live, inbox) = Live::open(host, folder, helper, Limits::HELPER).unwrap();
        // No test may speak through the speakers of the computer that runs it.
        live.set_reader(None);
        let live = Rc::new(RefCell::new(live));
        let mut shown = Box::pin(cx.update(|cx| show(cx, live.clone(), inbox)));
        cx.executor().run_until_parked();
        // The task ends only when the window is gone, so an early end is the reason why there is none.
        let early = shown.as_mut().poll(&mut Context::from_waker(Waker::noop()));
        assert!(early.is_pending(), "no window: {early:?}");
        Pin::into_inner(shown).detach();
        let window = cx.windows()[0];
        let mut cx = VisualTestContext::from_window(window, cx);
        cx.simulate_accessibility_activation();
        cx.update(|window, _| window.activate_window());
        Self { live, cx, log }
    }

    /// The last lines of the host's own record, which has times, codes and no private text. They say
    /// what the host was waiting for when a test gives up.
    fn record(&self) -> String {
        let text = fs::read_to_string(&self.log).unwrap_or_default();
        let lines: Vec<&str> = text.lines().collect();
        lines[lines.len().saturating_sub(40)..].join("\n")
    }

    pub fn controls(&mut self) -> Vec<Control> {
        self.cx.update(|window, _| window.refresh());
        self.cx.run_until_parked();
        let tree = self
            .cx
            .update(|window, _| window.debug_a11y_tree_json())
            .expect("an accessibility tree");
        let tree: Value = serde_json::from_str(&tree).unwrap();
        let focus = tree["gpui_focus"].as_str();
        let nodes = tree["nodes"].as_object().expect("nodes");
        let read = |(id, node): (&String, &Value)| {
            let text = |name: &str| node["aria"][name].as_str().unwrap_or_default().to_owned();
            Control {
                role: text("role"),
                label: text("label"),
                description: text("description"),
                value: text("value"),
                focused: focus == Some(id),
            }
        };
        nodes.iter().map(read).collect()
    }

    pub fn until(&mut self, what: &str, mut holds: impl FnMut(&Live) -> bool) {
        let end = Instant::now() + Duration::from_secs(30);
        loop {
            self.cx.run_until_parked();
            if holds(&self.live.borrow()) {
                return;
            }
            assert!(
                Instant::now() < end,
                "waited too long until {what}. The page shows:\n{}\nThe host recorded:\n{}",
                self.page(),
                self.record()
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// Everything that a screen reader can say about the page.
    pub fn page(&mut self) -> String {
        let mut page = String::new();
        for c in self.controls() {
            let mark = if c.focused { "> " } else { "" };
            if c.role == "Label" {
                page += &format!("{mark}{}\n", c.value);
            } else if !c.label.is_empty() {
                page += &format!("{mark}{} {:?} {:?}\n", c.role, c.label, c.description);
            }
        }
        page
    }

    /// A key goes down and up again. Buttons act on the release.
    pub fn press(&mut self, key: &'static str) {
        let keystroke = Keystroke::parse(key).unwrap();
        self.cx.simulate_event(KeyDownEvent {
            keystroke: keystroke.clone(),
            is_held: false,
            prefer_character_input: false,
        });
        self.cx.simulate_event(KeyUpEvent { keystroke });
        self.cx.run_until_parked();
    }

    /// Moves to the button or list whose label starts like this and presses Return.
    pub fn choose(&mut self, label: &str) {
        self.reach(label);
        self.press("enter");
    }

    /// Moves with Tab to the button or list whose label starts like this.
    pub fn reach(&mut self, label: &str) {
        let end = Instant::now() + Duration::from_secs(20);
        loop {
            let controls = self.controls();
            let count = controls.len();
            let wanted = |c: &Control| {
                matches!(c.role.as_str(), "Button" | "List") && c.label.starts_with(label)
            };
            if controls
                .iter()
                .any(|c| wanted(c) && c.description != "Unavailable")
            {
                for _ in 0..=count {
                    if self.controls().iter().any(|c| c.focused && wanted(c)) {
                        return;
                    }
                    self.press("tab");
                }
            }
            assert!(
                Instant::now() < end,
                "the keyboard cannot reach {label:?}. The page shows:\n{}",
                self.page()
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// How tall the page draws the element with this debug selector.
    pub fn height(&mut self, selector: &'static str) -> f32 {
        self.controls();
        let bounds = self.cx.debug_bounds(selector).expect("a drawn element");
        bounds.size.height.into()
    }

    /// The text in the editor, which accessibility reports as its value.
    pub fn text(&mut self) -> String {
        let editor = self
            .controls()
            .into_iter()
            .find(|c| c.role == "MultilineTextInput");
        editor.expect("an editor").value
    }

    /// Selects everything in the editor and types over it.
    pub fn rewrite(&mut self, text: &str) {
        for _ in 0..40 {
            if self
                .controls()
                .iter()
                .any(|c| c.focused && c.role == "MultilineTextInput")
            {
                self.press("cmd-a");
                self.cx.simulate_input(text);
                self.cx.run_until_parked();
                return;
            }
            self.press("tab");
        }
        panic!(
            "the keyboard cannot reach the editor. The page shows:\n{}",
            self.page()
        );
    }

    /// A person quits. The host stays.
    pub fn quit(self) {
        self.live.borrow_mut().close();
        let mut cx = self.cx;
        cx.update(|window, _| window.remove_window());
        cx.run_until_parked();
    }

    pub fn task(&self) -> Option<Task> {
        self.live.borrow().model().tasks().first().cloned()
    }
}
