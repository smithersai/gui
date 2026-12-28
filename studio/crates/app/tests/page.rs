//! The real page against a real host process and a real Git repository. Only the model is scripted.
//!
//! The tests use the page through its accessibility tree, the way a screen reader does. They need Bun
//! and the installed host dependencies.

#![cfg(unix)]

#[path = "support/driver.rs"]
mod driver;

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use driver::App;
use gpui::TestAppContext;
use serde_json::Value;
use studio_app::{Host, Program};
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

impl App {
    /// The place has one repository and one model, so nothing needs a choice.
    fn start(&mut self, request: &str) {
        self.cx.simulate_input(request);
        self.choose("Start");
    }

    /// Time to read. The page and the host measure it with clocks of their own.
    fn wait_to_decide(&mut self) {
        std::thread::sleep(DECIDE);
        self.cx.executor().advance_clock(DECIDE);
    }

    fn ready(&mut self) {
        self.until("the host is ready", |live| {
            let model = live.model();
            model.is_live()
                && model.repos().iter().any(|repo| repo.ready)
                && model.route("builder").is_some_and(|route| route.ready)
        });
    }

    /// Sends a correction that this page knows nothing about, as the browser does.
    fn revise_elsewhere(&mut self, text: &str) {
        let task = self.task().unwrap();
        let expect = task.binding();
        let sent = self.live.borrow_mut().send(studio_model::Command::Revise {
            expect,
            route: "builder",
            text,
        });
        assert!(sent.is_ok());
        self.until("the correction arrives", |live| {
            live.model().tasks()[0].revision == task.revision + 1
        });
    }

    fn open_task(&mut self) {
        self.choose("Work");
    }

    fn arrive(&mut self, phase: Phase) -> Task {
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
    let task = app.arrive(Phase::Review);
    assert_eq!(
        (task.text.as_str(), task.plan.base.as_str()),
        (REQUEST, place.base.as_str())
    );
    assert_eq!(place.branches(), "main");
    // The name in the summary is drawn as code, and a screen reader gets the words that are drawn.
    let summary = "I added the lines that you asked for to src/slug.ts.\n";
    assert!(app.page().contains(summary), "{}", app.page());

    app.choose("Create branch");
    app.arrive(Phase::Deciding);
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
    let applied = app.arrive(Phase::Applied).applied.unwrap();
    // A screen reader learns the result and its evidence too, not only a person who sees them.
    let page = app.page();
    for words in [
        "Local branch created · r1",
        &applied.branch,
        &applied.commit,
        "Passed",
    ] {
        assert!(page.contains(words), "no {words:?} in:\n{page}");
    }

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
fn one_repository_and_one_model_need_no_choice_until_one_changes_under_a_request(
    cx: &mut TestAppContext,
) {
    let place = Place::new("only");
    let mut app = App::open(place.host(0), cx);
    app.ready();
    assert!(app.page().contains("Orchard / main"), "{}", app.page());
    let commit = |app: &mut App| {
        let words = ["commit", "-q", "--allow-empty", "-m", "Someone else's work"];
        git(&place.project, &words);
        let head = git(&place.project, &["rev-parse", "HEAD"]);
        app.until("the host reads the commit", |live| {
            live.model().repos()[0].base == head
        });
        head
    };
    // Nobody wrote anything yet, so the empty request follows the repository.
    let base = commit(&mut app);
    assert!(
        app.page().contains(&format!("Base {base}")),
        "{}",
        app.page()
    );
    app.start(REQUEST);
    assert_eq!(app.arrive(Phase::Review).plan.base, base);

    // A person who already wrote something looks at the new commit first.
    app.choose("+   New work");
    app.cx.simulate_input("the next idea");
    let base = commit(&mut app);
    let review = "Review the repository and choose its current base.";
    assert!(app.page().contains(review), "{}", app.page());
    app.choose("Orchard / main");
    app.choose("Use repository");
    app.choose("Models");
    app.choose("Selected");
    assert!(!app.page().contains(review));
    assert!(app.page().contains(&format!("Base {base}")));
    assert_eq!(app.text(), "the next idea");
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
    app.arrive(Phase::Failed);
    assert_ne!(place.pid(), first);
    app.ready();
    assert_eq!((place.prompts(), app.text().as_str()), (1, REQUEST));

    app.press("left");
    app.choose("Retry work");
    app.arrive(Phase::Review);
    // Nobody edited anything, so the page has nothing to say about edits.
    assert!(!app.page().contains("Your edits"), "{}", app.page());
    assert_eq!((place.prompts(), place.branches().as_str()), (3, "main"));
    assert_eq!(place.untouched(), before);
}

#[gpui::test]
fn a_first_start_leads_to_the_one_step_that_only_a_person_can_take(cx: &mut TestAppContext) {
    let place = Place::new("first");
    // The real command line, because the page repeats what it prints.
    let entry = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../host/src/main.ts");
    let program = Program {
        bun: bun(),
        entry: entry.canonicalize().unwrap(),
    };
    let host = Host {
        home: place.home.clone(),
        program: Some(program),
    };
    let mut app = App::open(host, cx);
    app.cx.run_until_parked();
    app.cx.simulate_input("fix the slug");
    app.choose("Copy command");
    let copied = app.cx.read_from_clipboard().and_then(|item| item.text());
    let command = copied
        .unwrap()
        .replace("PATH", place.project.to_str().unwrap());
    let output = Command::new("/bin/sh")
        .args(["-c", &command])
        .output()
        .unwrap();
    assert!(output.status.success(), "{command}: {output:?}");

    app.choose("Reconnect");
    app.until("the host reads the repository", |live| {
        live.model().is_live() && live.model().repos().iter().any(|repo| repo.ready)
    });
    let page = app.page();
    assert!(page.contains("orchard / main"), "{page}");
    assert!(
        page.contains("settings.json") && !page.contains("Choose a ready model"),
        "{page}"
    );
    assert_eq!(app.text(), "fix the slug");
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
    app.arrive(Phase::Review);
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
    let long = format!(
        "append src/slug.ts export const limit = 80\n{}",
        "because of this ".repeat(40)
    );
    app.rewrite(&long);
    app.choose("Update scope");
    let task = app.arrive(Phase::Review);
    assert_eq!((task.revision, task.text.as_str()), (2, long.as_str()));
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
    // A long request is folded, and its heading still says all of it.
    assert!(app.page().contains(long.lines().last().unwrap()));
    let folded = app.height("scope");
    app.choose("Show the whole request");
    assert!(app.height("scope") > folded);
    app.choose("Show less");
    assert_eq!(app.height("scope"), folded);
    app.choose("Show the whole request");
    // Another page folds it again.
    app.choose("+   New work");
    app.choose("Work");
    app.reach("Show the whole request");
}

#[gpui::test]
fn the_instruction_follows_other_surfaces_until_a_person_edits_it(cx: &mut TestAppContext) {
    let place = Place::new("follow");
    let mut app = App::open(place.host(1_200), cx);
    app.ready();
    app.start(REQUEST);
    app.until("the page shows the task", |live| {
        live.model().tasks().len() == 1
    });
    // Moving the caret is not an edit.
    app.press("left");
    app.revise_elsewhere("append src/slug.ts export const limit = 80");
    let text = app.task().unwrap().text;
    assert_eq!(app.text(), text);
    assert!(!app.page().contains("Draft for"), "{}", app.page());

    app.rewrite("my own words");
    app.revise_elsewhere("append src/slug.ts export const limit = 90");
    assert_eq!(app.text(), "my own words");
    assert!(app.page().contains("Draft for r2 · Now r3"));
    app.quit();

    // Edits return after a restart. An instruction that nobody edited does not.
    let mut app = App::open(place.host(1_200), cx);
    app.ready();
    app.open_task();
    assert_eq!(app.text(), "my own words");
    app.choose("Load current scope");
    app.press("left");
    app.quit();
    let mut app = App::open(place.host(1_200), cx);
    app.ready();
    app.revise_elsewhere("append src/slug.ts export const limit = 100");
    app.open_task();
    assert_eq!(app.text(), "append src/slug.ts export const limit = 100");
    assert!(!app.page().contains("Draft for"), "{}", app.page());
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
    sleep 1
    echo '{"type":"final","text":"append src/slug.ts export const limit = 40"}' ;;
esac
"#;
    fs::write(&helper, script).unwrap();
    fs::set_permissions(&helper, fs::Permissions::from_mode(0o700)).unwrap();
    let mut app = App::with_voice(place.host(60_000), Some(helper), cx);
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

    // Another surface corrects the task while the person speaks. The words wait to be placed, and the
    // instruction is the new one, because nobody edited the old one.
    app.choose("Start");
    app.until("the prompt is sent", |_| place.prompts() == 1);
    app.choose("Dictate");
    let correction = "append src/slug.ts export const limit = 90";
    app.revise_elsewhere(correction);
    let end = Instant::now() + Duration::from_secs(10);
    while !app.page().contains("Insert transcript") {
        assert!(Instant::now() < end, "no transcript:\n{}", app.page());
    }
    assert_eq!(app.text(), correction);
    assert!(!app.page().contains("Draft for"), "{}", app.page());

    // Words that wait count as something written, so the page does not follow another commit in silence.
    app.choose("+   New work");
    app.choose("Dictate");
    app.cx.simulate_input("x");
    app.press("backspace");
    app.choose("Stop listening");
    let end = Instant::now() + Duration::from_secs(10);
    while !app.page().contains("Insert transcript") {
        assert!(Instant::now() < end, "no transcript:\n{}", app.page());
    }
    assert_eq!(app.text(), "");
    let words = ["commit", "-q", "--allow-empty", "-m", "Someone else's work"];
    git(&place.project, &words);
    let head = git(&place.project, &["rev-parse", "HEAD"]);
    app.until("the host reads the commit", |live| {
        live.model().repos()[0].base == head
    });
    app.choose("Insert transcript");
    assert_eq!(app.text(), REQUEST);
    let review = "Review the repository and choose its current base.";
    assert!(app.page().contains(review), "{}", app.page());
}
