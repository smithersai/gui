//! Uses the native page the way a person with a keyboard and a screen reader does.

use std::cell::RefCell;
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
        let (live, inbox) = Live::open(host, folder, helper, Limits::HELPER).unwrap();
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
        Self { live, cx }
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
                "waited too long until {what}. The page shows:\n{}",
                self.page()
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    pub fn page(&mut self) -> String {
        let lines = self
            .controls()
            .into_iter()
            .filter(|control| !control.label.is_empty());
        lines
            .map(|c| {
                format!(
                    "{}{} {:?} {:?}\n",
                    if c.focused { "> " } else { "" },
                    c.role,
                    c.label,
                    c.description
                )
            })
            .collect()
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

    /// Moves to the button whose label starts like this and presses Return.
    pub fn choose(&mut self, label: &str) {
        self.reach(label);
        self.press("enter");
    }

    /// Moves with Tab to the button whose label starts like this.
    pub fn reach(&mut self, label: &str) {
        let end = Instant::now() + Duration::from_secs(20);
        loop {
            let controls = self.controls();
            let count = controls.len();
            let wanted = |c: &Control| c.role == "Button" && c.label.starts_with(label);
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
