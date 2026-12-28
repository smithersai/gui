//! The real page against a real host process and a real Git repository. Only the model is scripted.
//!
//! The tests use the page through its accessibility tree, the way a screen reader does. They need Bun
//! and the installed host dependencies.

#![cfg(unix)]

use std::cell::RefCell;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::rc::Rc;
use std::time::{Duration, Instant};

use gpui::{KeyDownEvent, KeyUpEvent, Keystroke, TestAppContext, VisualTestContext};
use serde_json::Value;
use studio_app::{Host, Limits, Live, Program, show};
use studio_model::{Phase, Task};
use studio_ui::Port;

const GIT: &str = "/usr/bin/git";
const DECIDE: Duration = Duration::from_millis(450);
const REQUEST: &str = "append src/slug.ts export const limit = 40";

struct Place {
    root: PathBuf,
    home: PathBuf,
    project: PathBuf,
    base: String,
}

impl Place {
    /// A repository with one commit, one change in the index and one that is not staged.
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().canonicalize().unwrap();
        let root = root.join(format!("sp{}-{name}", std::process::id()));
        let (home, project) = (root.join("home"), root.join("orchard"));
        fs::create_dir_all(project.join("src")).unwrap();
        fs::create_dir_all(&home).unwrap();
        for folder in [&root, &home] {
            fs::set_permissions(folder, fs::Permissions::from_mode(0o700)).unwrap();
        }
        git(&project, &["init", "-q", "-b", "main"]);
        fs::write(project.join("src/slug.ts"), "export const slug = 1\n").unwrap();
        fs::write(project.join("notes.md"), "notes\n").unwrap();
        git(&project, &["add", "."]);
        git(&project, &["commit", "-q", "-m", "Start"]);
        fs::write(project.join("notes.md"), "staged\n").unwrap();
        git(&project, &["add", "notes.md"]);
        fs::write(project.join("notes.md"), "staged and then edited\n").unwrap();
        fs::write(project.join("scratch.txt"), "untracked\n").unwrap();
        let base = git(&project, &["rev-parse", "HEAD"]);
        Self {
            root,
            home,
            project,
            base,
        }
    }

    /// The app starts this host itself. The entry only adds the repository and the scripted model.
    fn host(&self, delay: u32) -> Host {
        let studio = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .canonicalize()
            .unwrap();
        let fixture = studio.join("host/test/support/host-process.ts");
        let entry = self.root.join("entry.ts");
        let words = format!(
            "process.argv = [\"bun\", \"host\", {:?}, {:?}, \"{delay}\"]\nawait import({fixture:?})\n",
            self.home, self.project
        );
        fs::write(&entry, words).unwrap();
        // The scripted host needs no settings, and the app only checks that a person made some.
        fs::write(self.home.join("settings.json"), "{}").unwrap();
        Host {
            home: self.home.clone(),
            program: Some(Program { bun: bun(), entry }),
        }
    }

    /// Everything that must stay as the person left it.
    fn untouched(&self) -> Vec<String> {
        let read = |name: &str| fs::read_to_string(self.project.join(name)).unwrap();
        vec![
            read("notes.md"),
            read("scratch.txt"),
            read("src/slug.ts"),
            read(".git/config"),
            read(".git/HEAD"),
            git(&self.project, &["rev-parse", "HEAD"]),
            git(&self.project, &["ls-files", "--stage"]),
            git(&self.project, &["status", "--porcelain"]),
        ]
    }

    /// How many prompts reached the scripted model.
    fn prompts(&self) -> usize {
        fs::read_to_string(self.home.join("prompts.log")).map_or(0, |text| text.lines().count())
    }

    fn branches(&self) -> String {
        git(&self.project, &["branch", "--format=%(refname:short)"])
    }

    fn pid(&self) -> Option<String> {
        let session = fs::read_to_string(self.home.join("run/session.json")).ok()?;
        Some(serde_json::from_str::<Value>(&session).ok()?["pid"].to_string())
    }

    fn signal(&self, name: &str) {
        if let Some(pid) = self.pid() {
            let _ = Command::new("/bin/kill")
                .args([name, &pid])
                .stderr(Stdio::null())
                .status();
        }
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        // The host outlives the app on purpose, so the test ends the one it caused.
        self.signal("-9");
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn git(project: &Path, words: &[&str]) -> String {
    let output = Command::new(GIT)
        .current_dir(project)
        .env_clear()
        .envs([
            ("GIT_CONFIG_NOSYSTEM", "1"),
            ("GIT_CONFIG_GLOBAL", "/dev/null"),
            ("GIT_AUTHOR_NAME", "Fixture"),
            ("GIT_AUTHOR_EMAIL", "fixture@example.invalid"),
            ("GIT_COMMITTER_NAME", "Fixture"),
            ("GIT_COMMITTER_EMAIL", "fixture@example.invalid"),
        ])
        .args(words)
        .output()
        .unwrap();
    assert!(output.status.success(), "git {words:?}");
    String::from_utf8(output.stdout)
        .unwrap()
        .trim_end()
        .to_owned()
}

fn bun() -> PathBuf {
    let folders = std::env::var_os("PATH").unwrap_or_default();
    let own = std::env::home_dir().map(|home| home.join(".bun/bin"));
    std::env::split_paths(&folders)
        .chain(own)
        .map(|folder| folder.join("bun"))
        .find(|path| path.exists())
        .expect("these tests need Bun")
}

/// One running app. Dropping it is a person who quits.
struct App {
    live: Rc<RefCell<Live>>,
    cx: VisualTestContext,
}

struct Control {
    role: String,
    label: String,
    description: String,
    value: String,
    focused: bool,
}

impl App {
    fn open(host: Host, cx: &mut TestAppContext) -> Self {
        Self::with_voice(host, None, cx)
    }

    fn with_voice(host: Host, helper: Option<PathBuf>, cx: &mut TestAppContext) -> Self {
        cx.executor().allow_parking();
        let folder = host.home.join("app");
        let (live, inbox) = Live::open(host, folder, helper, Limits::HELPER).unwrap();
        let live = Rc::new(RefCell::new(live));
        let shown = cx.update(|cx| show(cx, live.clone(), inbox));
        cx.run_until_parked();
        shown.detach();
        let window = cx.windows()[0];
        let mut cx = VisualTestContext::from_window(window, cx);
        cx.simulate_accessibility_activation();
        cx.update(|window, _| window.activate_window());
        Self { live, cx }
    }

    fn controls(&mut self) -> Vec<Control> {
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

    fn until(&mut self, what: &str, mut holds: impl FnMut(&Live) -> bool) {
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

    fn page(&mut self) -> String {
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
    fn press(&mut self, key: &'static str) {
        let keystroke = Keystroke::parse(key).unwrap();
        self.cx.simulate_event(KeyDownEvent {
            keystroke: keystroke.clone(),
            is_held: false,
            prefer_character_input: false,
        });
        self.cx.simulate_event(KeyUpEvent { keystroke });
        self.cx.run_until_parked();
    }

    /// Moves with Tab to the button whose label starts like this and presses Return.
    fn choose(&mut self, label: &str) {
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
                        self.press("enter");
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

    fn start(&mut self, request: &str) {
        self.cx.simulate_input(request);
        self.choose("Choose repository");
        self.choose("Use repository");
        self.choose("Models");
        self.choose("Use this model");
        self.choose("Start");
    }

    /// The text in the editor, which accessibility reports as its value.
    fn text(&mut self) -> String {
        let editor = self
            .controls()
            .into_iter()
            .find(|c| c.role == "MultilineTextInput");
        editor.expect("an editor").value
    }

    /// Selects everything in the editor and types over it.
    fn rewrite(&mut self, text: &str) {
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
    fn quit(self) {
        self.live.borrow_mut().close();
        let mut cx = self.cx;
        cx.update(|window, _| window.remove_window());
        cx.run_until_parked();
    }

    /// Time to read. The page and the host measure it with clocks of their own.
    fn wait_to_decide(&mut self) {
        std::thread::sleep(DECIDE);
        self.cx.executor().advance_clock(DECIDE);
    }

    fn task(&self) -> Option<Task> {
        self.live.borrow().model().tasks().first().cloned()
    }

    fn ready(&mut self) {
        self.until("the host is ready", |live| {
            let model = live.model();
            model.is_live()
                && model.repos().iter().any(|repo| repo.ready)
                && model.route("builder").is_some_and(|route| route.ready)
        });
    }

    fn reach(&mut self, phase: Phase) -> Task {
        self.until(&format!("the task is {phase:?}"), |live| {
            live.model()
                .tasks()
                .first()
                .is_some_and(|task| task.phase == phase)
        });
        self.task().unwrap()
    }
}

#[gpui::test]
fn a_person_takes_a_task_from_the_native_page_to_a_branch(cx: &mut TestAppContext) {
    let place = Place::new("journey");
    let before = place.untouched();
    let mut app = App::open(place.host(0), cx);
    app.ready();
    app.start(REQUEST);
    let task = app.reach(Phase::Review);
    assert_eq!(
        (task.text.as_str(), task.plan.base.as_str()),
        (REQUEST, place.base.as_str())
    );
    assert_eq!(place.branches(), "main");

    app.choose("Create branch");
    app.reach(Phase::Deciding);
    app.choose("Review decision");
    // A press right after the question cannot be a decision, so the page asks for another one.
    app.choose("Create local branch");
    assert!(app.page().contains("Release any held keys."));
    assert_eq!(app.task().unwrap().phase, Phase::Deciding);
    let subject = app.task().unwrap().decision.unwrap().subject;
    assert!(!app.page().contains(&subject));
    app.choose("Show exact identifiers");
    assert!(app.page().contains(&subject));
    app.choose("Hide exact identifiers");
    assert!(!app.page().contains(&subject));
    app.wait_to_decide();
    app.choose("Create local branch");
    let applied = app.reach(Phase::Applied).applied.unwrap();

    let branch = git(
        &place.project,
        &["rev-parse", &format!("refs/heads/{}", task.branch)],
    );
    assert_eq!(branch, applied.commit);
    let file = git(&place.project, &["show", &format!("{branch}:src/slug.ts")]);
    assert_eq!(file, "export const slug = 1\nexport const limit = 40");
    assert_eq!(
        git(&place.project, &["rev-parse", &format!("{branch}^")]),
        place.base
    );
    assert_eq!(place.untouched(), before);
}

#[gpui::test]
fn a_crashed_host_comes_back_and_never_repeats_the_prompt(cx: &mut TestAppContext) {
    let place = Place::new("crash");
    let before = place.untouched();
    let mut app = App::open(place.host(60_000), cx);
    app.ready();
    app.start(REQUEST);
    app.until("the prompt is sent", |_| place.prompts() == 1);
    let first = place.pid();
    // The next host answers at once, so a repeated prompt would show.
    place.host(0);
    place.signal("-9");
    app.reach(Phase::Failed);
    assert_ne!(place.pid(), first);
    app.ready();
    assert_eq!((place.prompts(), app.text().as_str()), (1, REQUEST));

    app.choose("Retry work");
    app.reach(Phase::Review);
    assert_eq!((place.prompts(), place.branches().as_str()), (3, "main"));
    assert_eq!(place.untouched(), before);
}

#[gpui::test]
fn a_host_that_a_person_stops_stays_stopped_until_they_reconnect(cx: &mut TestAppContext) {
    let place = Place::new("stop");
    let mut app = App::open(place.host(0), cx);
    app.ready();
    app.cx.simulate_input("half a thought");
    place.signal("-TERM");
    app.until("the connection ends", |live| !live.model().is_live());
    std::thread::sleep(Duration::from_millis(300));
    app.cx.run_until_parked();
    assert!(place.pid().is_none());
    // The rows stay readable and the text stays in the editor.
    assert!(app.live.borrow().model().repo("orchard").is_some());
    assert_eq!(app.text(), "half a thought");
    app.choose("Reconnect");
    app.ready();
    assert!(place.pid().is_some());
}

#[gpui::test]
fn quitting_keeps_the_draft_and_the_work(cx: &mut TestAppContext) {
    let place = Place::new("quit");
    let mut app = App::open(place.host(1_500), cx);
    app.ready();
    app.start(REQUEST);
    app.until("the prompt is sent", |_| place.prompts() == 1);
    app.choose("+   New work");
    app.cx.simulate_input("the next idea");
    let host = place.pid();
    app.quit();

    let mut app = App::open(place.host(0), cx);
    assert_eq!(app.text(), "the next idea");
    app.reach(Phase::Review);
    // The same host did the work while no app was open.
    assert_eq!((place.pid(), place.prompts()), (host, 2));
}

#[gpui::test]
fn a_changed_requirement_replaces_the_reply_of_the_old_one(cx: &mut TestAppContext) {
    let place = Place::new("change");
    let mut app = App::open(place.host(1_200), cx);
    app.ready();
    app.start(REQUEST);
    app.until("the prompt is sent", |_| place.prompts() == 1);
    app.until("the page shows the task", |live| {
        live.model().tasks().len() == 1
    });
    app.rewrite("append src/slug.ts export const limit = 80");
    app.choose("Update scope");
    let task = app.reach(Phase::Review);
    assert_eq!(
        (task.revision, task.text.as_str()),
        (2, "append src/slug.ts export const limit = 80")
    );
    let diff = task.candidate.unwrap().diff;
    app.until("the diff is shown", |_| true);
    let end = Instant::now() + Duration::from_secs(10);
    while !app.page().contains("+export const limit = 80") {
        assert!(
            Instant::now() < end,
            "no diff {diff}. The page shows:\n{}",
            app.page()
        );
    }
    assert!(!app.page().contains("limit = 40"));
}

#[gpui::test]
fn dictated_words_only_ever_reach_the_draft(cx: &mut TestAppContext) {
    let place = Place::new("voice");
    let helper = place.root.join("StudioDictation");
    let script = r#"#!/bin/sh
case $1 in
  probe) echo '{"type":"available"}' ;;
  allow) echo '{"type":"ready"}' ;;
  listen)
    echo '{"type":"listening"}'
    echo '{"type":"partial","text":"append source"}'
    dd bs=1 count=1 2>/dev/null >/dev/null
    echo '{"type":"ending"}'
    echo '{"type":"final","text":"append src/slug.ts export const limit = 40"}' ;;
esac
"#;
    fs::write(&helper, script).unwrap();
    fs::set_permissions(&helper, fs::Permissions::from_mode(0o700)).unwrap();
    let mut app = App::with_voice(place.host(0), Some(helper), cx);
    app.ready();
    app.choose("Turn on microphone");
    app.choose("Allow microphone");
    app.choose("Dictate");
    app.choose("Stop listening");
    let end = Instant::now() + Duration::from_secs(10);
    while app.text() != REQUEST {
        assert!(
            Instant::now() < end,
            "no words. The page shows:\n{}",
            app.page()
        );
    }
    // Words start nothing and approve nothing. A person still chooses the target and presses Start.
    std::thread::sleep(Duration::from_millis(200));
    app.cx.run_until_parked();
    assert_eq!(
        (app.live.borrow().model().tasks().len(), place.prompts()),
        (0, 0)
    );
}
