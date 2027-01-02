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

    /// A host whose model thinks for this many milliseconds.
    fn host(&self, delay: u32) -> Host {
        self.scripted(&delay.to_string())
    }

    /// A host whose builder gives each answer only after a `release`, so a test decides what comes first.
    fn held(&self) -> Host {
        self.scripted("held")
    }

    /// Lets the builder that waited longest answer. Its prompt must be in the log already.
    fn release(&self) {
        assert!(self.signal("-USR2"), "no host took the release");
    }

    /// The app starts this host itself. The entry only adds the repository and the scripted model.
    fn scripted(&self, delay: &str) -> Host {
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

    /// The scripted host, and the real program for everything else that the app starts.
    #[cfg(target_os = "macos")]
    fn with_proposal_tests(&self) -> Host {
        let host = self.host(0);
        let main = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../host/src/main.ts");
        let main = main.canonicalize().unwrap();
        let entry = self.root.join("entry.ts");
        let serve = fs::read_to_string(&entry).unwrap();
        // The real program ends the process itself, so only one of the two lines ever counts.
        let words =
            format!("if (process.argv[2] === \"test-proposal\") await import({main:?})\n{serve}");
        fs::write(&entry, words).unwrap();
        self.play("settings");
        host
    }

    /// Runs one command of `host/test/support/proposal-process.ts` and returns what it printed.
    #[cfg(target_os = "macos")]
    fn play(&self, command: &str) -> String {
        let script = "../../host/test/support/proposal-process.ts";
        let output = Command::new(bun())
            .arg("--no-install")
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join(script))
            .arg(command)
            .args([&self.home, &self.project])
            .output()
            .unwrap();
        assert!(output.status.success(), "{command}: {output:?}");
        String::from_utf8(output.stdout)
            .unwrap()
            .trim_end()
            .to_owned()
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

    /// False when there was no host to take it.
    fn signal(&self, name: &str) -> bool {
        self.pid().is_some_and(|pid| {
            Command::new("/bin/kill")
                .args([name, &pid])
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        })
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

    /// Confirms one test of the shown change, as a person who reads the sheet first, and waits for
    /// this result.
    #[cfg(target_os = "macos")]
    fn test_proposal(&mut self, result: &str) {
        self.choose("Test proposal");
        // Only the sheet has this button, so the next one is the button of the sheet too.
        self.reach("Cancel");
        self.wait_to_decide();
        self.choose("Test proposal");
        // The helper may take 90 seconds, and the app waits a little longer for its answer.
        let end = Instant::now() + Duration::from_secs(120);
        while !self.page().contains(result) {
            assert!(Instant::now() < end, "no {result:?} in:\n{}", self.page());
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// The scope revision of every run that has not ended, and whether it was withdrawn.
    fn runs(&self) -> Vec<(u64, bool)> {
        let task = self.task().unwrap();
        task.runs
            .iter()
            .map(|run| (run.revision, run.withdrawn))
            .collect()
    }

    /// Waits for a phase of any revision. After a correction, wait for its revision first.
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
    use studio_model::Requirement::{Check, Review};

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
    assert_eq!(applied.branch, task.branch);
    // The scripted reviewer uses a different provider. The only check looks for merge markers.
    assert!(matches!(
        task.plan.requirements.as_slice(),
        [Check { id, .. }, Review { route, .. }] | [Review { route, .. }, Check { id, .. }]
            if id == "merge-markers" && route.provider != task.plan.route.provider
    ));
    assert_eq!((task.evidence.reviews, task.evidence.independent), (1, 1));
    // The branch also appears in the toolbar. A screen reader needs it beside the result.
    let page = app.page();
    let result = format!(
        "\nLocal branch created · r1\n{}\n{}\n",
        applied.branch, applied.commit
    );
    assert!(page.contains(&result), "no {result:?} in:\n{page}");
    let evidence = "No new merge markers · Independent review passed · Host ran no tests";
    assert!(
        page.lines().any(|line| line == evidence),
        "no {evidence:?} in:\n{page}"
    );
    assert!(!page.contains("Model review passed"), "{page}");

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

/// The app runs the real helper in the real sandbox and saves what came of it, and the host reads
/// that record. The browser is a process of its own, so nothing in this app can be what refuses it.
#[cfg(target_os = "macos")]
#[gpui::test]
fn a_proposal_that_failed_here_gets_no_branch_from_a_paired_browser_until_its_fix_passes(
    cx: &mut TestAppContext,
) {
    // Its one test fails until a later turn adds the name that it looks for.
    let broken = "append src/slug.test.ts import { expect, test } from \"bun:test\"
append src/slug.test.ts import * as slug from \"./slug.ts\"
append src/slug.test.ts test(\"limit\", () => expect(Object.keys(slug)).toContain(\"limit\"))";
    let place = Place::new("proposal");
    let before = place.untouched();
    let mut app = App::open(place.with_proposal_tests(), cx);
    app.ready();
    app.start(broken);
    app.arrive(Phase::Review);
    app.test_proposal("Proposal tests failed");
    assert!(app.page().contains("0 passed, 1 failed."));
    assert!(
        app.controls()
            .iter()
            .any(|c| c.label.starts_with("Create branch") && c.description == "Unavailable")
    );
    assert_eq!(place.play("branch"), "proposal_unresolved");
    assert_eq!(app.task().unwrap().phase, Phase::Review);
    assert_eq!(place.branches(), "main");

    app.rewrite(REQUEST);
    app.choose("Send follow-up");
    app.until("the fix is sealed", |live| {
        let task = &live.model().tasks()[0];
        task.revision == 2 && task.phase == Phase::Review
    });
    assert!(app.page().contains("Proposal tests not run"));
    app.test_proposal("Proposal tests passed");
    assert_eq!(place.play("branch"), "accepted");
    let applied = app.arrive(Phase::Applied).applied.unwrap();
    assert_eq!(place.branches(), format!("main\n{}", applied.branch));
    assert_eq!(place.untouched(), before);
}

#[gpui::test]
fn a_person_reads_that_the_repository_moved_before_each_of_two_approvals(cx: &mut TestAppContext) {
    let place = Place::new("moved");
    let mut app = App::open(place.host(0), cx);
    app.ready();
    app.start(REQUEST);
    app.arrive(Phase::Review);
    git(
        &place.project,
        &["commit", "-q", "--allow-empty", "-m", "Mine"],
    );
    let head = git(&place.project, &["rev-parse", "HEAD"]);
    app.until("the host reads the commit", |live| {
        live.model().repos()[0].base == head
    });
    let before = place.untouched();
    let moved = "Your repository has moved to another commit";
    let source = format!(
        "The branch still starts from commit {}. Studio last saw your repository at commit {}",
        &place.base[..12],
        &head[..12]
    );
    let told = "The last approval created no branch";

    app.choose("Create branch");
    app.arrive(Phase::Deciding);
    app.choose("Review decision");
    let page = app.page();
    for words in [moved, &source, "Creating it needs two approvals."] {
        assert!(page.contains(words), "no {words:?} in:\n{page}");
    }
    assert!(!page.contains(told), "{page}");
    app.wait_to_decide();
    app.choose("Create local branch");
    let refused = app.arrive(Phase::Review);
    assert_eq!(refused.problem.as_deref(), Some("base_unconfirmed"));
    assert_eq!(place.branches(), "main");

    app.choose("Create branch");
    app.arrive(Phase::Deciding);
    app.choose("Review decision");
    let page = app.page();
    for words in [moved, &source, told, "This approval can create it."] {
        assert!(page.contains(words), "no {words:?} in:\n{page}");
    }
    app.wait_to_decide();
    app.choose("Create local branch");
    let applied = app.arrive(Phase::Applied).applied.unwrap();
    assert_eq!(
        git(
            &place.project,
            &["rev-parse", &format!("{}^", applied.branch)]
        ),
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
    app.reach("Retry work");
    assert_eq!((place.prompts(), app.text().as_str()), (1, REQUEST));
    assert_eq!(app.task().unwrap().revision, 1);
    // Switching to a new message and back is not a retry.
    app.choose("Follow up");
    assert_eq!(app.text(), "");
    app.choose("Edit request");
    assert_eq!((place.prompts(), app.text().as_str()), (1, REQUEST));

    app.press("left");
    app.choose("Retry work");
    assert_eq!(app.arrive(Phase::Review).revision, 2);
    // Nobody edited anything, so the page has nothing to say about edits.
    assert!(!app.page().contains("Your edits"), "{}", app.page());
    assert_eq!((place.prompts(), place.branches().as_str()), (3, "main"));
    assert_eq!(place.untouched(), before);
}

#[gpui::test]
fn host_recovery_keeps_an_unsent_follow_up_without_replaying_it(cx: &mut TestAppContext) {
    let place = Place::new("crash-draft");
    let mut app = App::open(place.held(), cx);
    app.ready();
    app.start(REQUEST);
    app.until("the first worker starts", |_| place.prompts() == 1);
    app.reach("Edit request");
    let draft = "Keep the old URLs working.";
    app.rewrite(draft);
    place.host(0);
    assert!(place.signal("-9"));
    let failed = app.arrive(Phase::Failed);
    app.ready();
    assert_eq!((failed.revision, failed.text.as_str()), (1, REQUEST));
    assert_eq!(app.text(), draft);
    app.reach("Send follow-up");
    assert_eq!(place.prompts(), 1);
    app.choose("Discard edits");
    app.reach("Retry work");
    assert_eq!((place.prompts(), app.text().as_str()), (1, REQUEST));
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
    let mut app = App::open(place.held(), cx);
    app.ready();
    app.start(REQUEST);
    app.until("the prompt is sent", |_| place.prompts() == 1);
    app.choose("+   New work");
    app.cx.simulate_input("the next idea");
    let host = place.pid();
    app.quit();
    // The model answers only now, so the work cannot have ended before the person quit.
    place.release();

    let mut app = App::open(place.host(0), cx);
    assert_eq!(app.text(), "the next idea");
    app.arrive(Phase::Review);
    // The same host did the work while no app was open.
    assert_eq!((place.pid(), place.prompts()), (host, 2));
}

#[gpui::test]
fn a_spoken_follow_up_steers_work_and_another_turn_keeps_the_sealed_change(
    cx: &mut TestAppContext,
) {
    let place = Place::new("follow-up");
    let before = place.untouched();
    let helper = place.root.join("StudioDictation");
    let script = r#"#!/bin/sh
case $1 in
  probe) echo '{"type":"ready"}' ;;
  listen)
    echo '{"type":"listening"}'
    echo '{"type":"partial","text":"Add a label"}'
    dd bs=1 count=1 2>/dev/null >/dev/null
    echo '{"type":"ending"}'
    echo '{"type":"final","text":"append src/slug.ts export const label = 2"}' ;;
esac
"#;
    fs::write(&helper, script).unwrap();
    fs::set_permissions(&helper, fs::Permissions::from_mode(0o700)).unwrap();
    let mut app = App::with_voice(place.held(), Some(helper), cx);
    app.ready();
    app.start(REQUEST);
    app.until("the first prompt is held", |_| place.prompts() == 1);
    app.reach("Edit request");
    assert_eq!(app.text(), "");
    assert!(
        app.controls()
            .iter()
            .any(|c| c.role == "MultilineTextInput" && c.label == "Follow-up message")
    );
    app.choose("Dictate");
    app.choose("Stop listening");
    let message = "append src/slug.ts export const label = 2";
    let until = Instant::now() + Duration::from_secs(10);
    while app.text() != message {
        assert!(Instant::now() < until, "no follow-up:\n{}", app.page());
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!((place.prompts(), app.task().unwrap().revision), (1, 1));
    assert!(!app.page().contains("Edit request"));
    app.choose("Send now");
    app.until("follow-up accepted", |live| {
        live.model().tasks()[0].revision == 2
    });
    let scope = format!("{REQUEST}\n\nFollow-up:\n{message}");
    assert_eq!(app.task().unwrap().text, scope);
    assert_eq!(app.runs(), [(1, true), (2, false)]);
    place.release();
    app.until("the replacement worker starts", |_| place.prompts() == 2);
    place.release();
    let task = app.arrive(Phase::Review);
    let seed = task.candidate.unwrap().digest;
    assert_eq!(app.text(), "");
    assert!(
        app.controls()
            .iter()
            .any(|c| c.role == "Heading" && c.label == message)
    );
    app.choose("Earlier turns");
    assert!(app.page().contains(REQUEST));
    app.choose("Hide earlier turns");
    app.choose("Edit request");
    assert_eq!(app.text(), scope);
    app.choose("Follow up");
    assert_eq!(app.text(), "");

    // A saved message neither approves the old result nor becomes a replacement on restart.
    app.reach("Create branch");
    let last = "append src/slug.ts export const size = 3";
    app.rewrite(last);
    assert!(
        app.controls()
            .iter()
            .any(|c| { c.label.starts_with("Create branch") && c.description == "Unavailable" })
    );
    app.quit();
    let mut app = App::open(place.held(), cx);
    app.ready();
    app.open_task();
    assert_eq!(app.text(), last);
    app.cx
        .simulate_resize(gpui::size(gpui::px(390.), gpui::px(760.)));
    app.choose("Send follow-up");
    app.until("third revision", |live| {
        live.model().tasks()[0].revision == 3
    });
    let third = app.task().unwrap();
    assert_eq!(third.seed, Some(seed));
    assert_eq!(third.text, format!("{scope}\n\nFollow-up:\n{last}"));
    assert_eq!(third.plan, task.plan);
    assert_eq!(app.live.borrow().model().tasks().len(), 1);
    assert_eq!(place.untouched(), before);
    assert_eq!(place.branches(), "main");
}

#[gpui::test]
fn after_this_keeps_running_work_and_the_next_unsent_draft(cx: &mut TestAppContext) {
    let place = Place::new("after-this");
    let before = place.untouched();
    let mut app = App::open(place.held(), cx);
    app.ready();
    app.start(REQUEST);
    app.until("the first worker starts", |_| place.prompts() == 1);
    app.reach("Edit request");
    app.cx
        .simulate_resize(gpui::size(gpui::px(390.), gpui::px(640.)));
    let message = "append src/slug.ts export const label = 2";
    app.rewrite(message);
    assert!(app.page().contains("Send now"));
    app.choose("After this");
    app.reach("Remove queued follow-up");
    let queued = app.task().unwrap();
    assert_eq!((queued.revision, queued.text.as_str()), (1, REQUEST));
    let next = queued.queued.unwrap();
    assert_eq!(next.text, message);
    assert!(!next.held);
    assert_eq!(app.runs(), [(1, false)]);
    assert_eq!(app.text(), "");
    assert!(app.page().contains(message));
    assert!(!app.page().contains("After this"));
    app.rewrite("Keep these words for later.");
    app.press("cmd-enter");
    assert_eq!(app.task().unwrap().revision, 1);
    assert_eq!(place.prompts(), 1);
    place.release();
    app.until("a review and exactly one new attempt", |live| {
        live.model().tasks()[0].revision == 2 && place.prompts() == 3
    });
    let active = app.task().unwrap();
    assert!(active.seed.is_some() && active.queued.is_none());
    assert_eq!(active.text, format!("{REQUEST}\n\nFollow-up:\n{message}"));
    assert_eq!(app.runs(), [(2, false)]);
    assert_eq!(app.text(), "Keep these words for later.");
    assert!(app.page().contains("Draft for r1 · Now r2"));
    app.choose("Keep my edits for r2");
    place.release();
    app.arrive(Phase::Review);
    // The active work ended between drafting and using the queue shortcut.
    // The same keystroke must never become an immediate new revision.
    app.press("cmd-l");
    app.press("cmd-shift-enter");
    assert!(app.page().contains("Nothing can be queued now."));
    assert_eq!(app.task().unwrap().revision, 2);
    assert_eq!(place.prompts(), 4);
    assert_eq!(app.text(), "Keep these words for later.");
    assert_eq!(place.untouched(), before);
    assert_eq!(place.branches(), "main");
}

#[gpui::test]
fn keyboard_queue_stop_and_remove_preserve_the_original_work_and_draft(cx: &mut TestAppContext) {
    let place = Place::new("held-queue");
    let mut app = App::open(place.held(), cx);
    app.ready();
    app.start(REQUEST);
    app.until("the first worker starts", |_| place.prompts() == 1);
    app.reach("Edit request");
    let message = "Keep these URLs.\nInclude a redirect test.";
    app.rewrite(message);
    app.press("cmd-shift-enter");
    app.reach("Remove queued follow-up");
    app.choose("Stop work");
    app.until("stop holds the follow-up", |live| {
        live.model().tasks()[0]
            .queued
            .as_ref()
            .is_some_and(|q| q.held)
    });
    place.release();
    app.arrive(Phase::Stopped);
    assert!(app.page().contains("Held follow-up"));
    assert!(app.page().contains("Work was stopped."));
    app.rewrite("An unrelated local draft.");
    app.choose("Copy queued follow-up");
    assert_eq!(
        app.cx
            .read_from_clipboard()
            .and_then(|c| c.text())
            .as_deref(),
        Some(message)
    );
    app.choose("Remove queued follow-up");
    app.until("the ticket disappears", |live| {
        live.model().tasks()[0].queued.is_none()
    });
    assert_eq!(app.text(), "An unrelated local draft.");
    let stopped = app.task().unwrap();
    assert_eq!((stopped.revision, stopped.text.as_str()), (1, REQUEST));
    assert_eq!(place.prompts(), 1);
    assert_eq!(place.branches(), "main");
}

#[gpui::test]
fn follow_up_edits_wait_for_a_choice_when_another_surface_changes_the_request(
    cx: &mut TestAppContext,
) {
    let place = Place::new("stale-turn");
    let mut app = App::open(place.host(0), cx);
    app.ready();
    app.start(REQUEST);
    app.arrive(Phase::Review);
    app.rewrite(&format!("[Source src/slug.ts:1 · orchard@{}]", place.base));
    assert!(
        app.page()
            .contains("Edit the full request to change source references.")
    );
    app.press("cmd-enter");
    assert_eq!(app.task().unwrap().revision, 1);
    app.choose("Discard edits");
    let message = "append src/slug.ts export const next = 2";
    app.rewrite(message);
    let changed = "append src/slug.ts export const limit = 90";
    app.revise_elsewhere(changed);
    assert_eq!(app.text(), message);
    assert!(app.page().contains("Draft for r1 · Now r2"));
    app.choose("Keep my edits for r2");
    assert_eq!(app.text(), message);
    app.choose("Send follow-up");
    app.until("the newer task accepts the message", |live| {
        live.model().tasks()[0].revision == 3
    });
    assert_eq!(
        app.task().unwrap().text,
        format!("{changed}\n\nFollow-up:\n{message}")
    );
    assert_eq!(place.branches(), "main");
}

#[gpui::test]
fn a_changed_requirement_replaces_the_reply_of_the_old_one(cx: &mut TestAppContext) {
    let place = Place::new("change");
    let mut app = App::open(place.held(), cx);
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
    app.choose("Edit request");
    app.rewrite(&long);
    app.choose("Review correction");
    let controls = app.controls();
    assert!(
        controls
            .iter()
            .any(|c| c.focused && c.role == "Heading" && c.label == "Review correction")
    );
    for text in [REQUEST, long.as_str(), place.base.as_str()] {
        assert!(
            controls
                .iter()
                .any(|c| c.role == "Label" && c.value == text)
        );
    }
    let page = app.page();
    let route = app.live.borrow().model().route("builder").unwrap().clone();
    for text in [
        "withdraws any active work",
        "Current request",
        "Complete replacement",
        "Orchard",
        &route.model,
        &route.effort,
        &route.account,
        &route.payer,
        &route.destination,
    ] {
        assert!(page.contains(text), "missing {text} in {page}");
    }
    app.press("cmd-enter");
    app.press("escape");
    assert_eq!(app.text(), long);
    assert_eq!(app.runs(), [(1, false)]);
    app.press("cmd-enter");
    app.reach("Send correction");
    app.press("cmd-enter");
    assert!(app.page().contains("Send correction"));
    assert_eq!((app.task().unwrap().revision, place.prompts()), (1, 1));
    app.choose("Send correction");
    app.until("the host records the correction", |live| {
        live.model().tasks()[0].revision == 2
    });
    assert_eq!(app.task().unwrap().text, long);
    // The old prompt still has no answer, so the correction arrived while its work was running.
    assert_eq!(app.runs(), [(1, true), (2, false)]);

    // The old answer comes too late and before the new one. It ends its own run and changes nothing else.
    // The new prompt is awaited after that, so a host that does one thing at a time also gets here.
    place.release();
    app.until("the old run ends", |live| {
        let runs = &live.model().tasks()[0].runs;
        runs.iter().all(|run| run.revision == 2)
    });
    assert_eq!(app.runs(), [(2, false)]);
    let task = app.task().unwrap();
    assert_eq!(task.phase, Phase::Starting);
    assert!(task.candidate.is_none());

    app.until("the new prompt is sent", |_| place.prompts() == 2);
    place.release();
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
    app.choose("Edit request");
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
    app.choose("Edit request");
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
    app.choose("Edit request");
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

#[gpui::test]
fn inspect_changes_and_verified_logs_without_losing_the_request(cx: &mut TestAppContext) {
    let place = Place::new("inspect");
    fs::write(
        place.project.join("src/alpha.ts"),
        "export const alpha = 1\n",
    )
    .unwrap();
    git(&place.project, &["add", "src/alpha.ts"]);
    git(
        &place.project,
        &[
            "commit",
            "-q",
            "-m",
            "Alpha",
            "--only",
            "--",
            "src/alpha.ts",
        ],
    );
    let before = place.untouched();
    let mut app = App::open(place.host(0), cx);
    app.ready();
    let request = format!("append src/alpha.ts export const first = 0\n{REQUEST}");
    app.start(&request);
    let task = app.arrive(Phase::Review);
    let diff = task.candidate.unwrap().diff;

    app.choose("Edit request");
    app.choose("Focus changes");
    // A focused diff drops the conversation wrapper. Both file controls must retain
    // distinct accessibility nodes even when the release renderer omits duplicate IDs.
    let controls = app.controls();
    for label in ["Open files", "Files (2)"] {
        assert_eq!(
            controls
                .iter()
                .filter(|c| c.role == "Button" && c.label == label)
                .count(),
            1,
            "expected one {label:?} button"
        );
    }
    assert!(
        app.page().contains("+export const first = 0"),
        "{}",
        app.page()
    );
    app.press("right");
    let file = app.page();
    assert!(
        file.contains("+export const limit = 40") && !file.contains("+export const first = 0"),
        "{file}"
    );
    assert!(!file.contains("Create branch"), "{file}");
    app.choose("Exact patch");
    assert!(
        app.page()
            .contains("diff --git a/src/slug.ts b/src/slug.ts")
    );
    app.choose("Source view");
    app.press("end");
    app.press("enter");
    // Merely selecting a row never edits or submits the request.
    assert_eq!(app.text(), request);
    app.choose("Insert reference");
    let draft = app.text();
    // Each file contributes four headers, one hunk, one unchanged and one added line.
    assert!(
        draft.contains(&format!("[r1 · Diff line 14 · {diff}]")),
        "{draft}"
    );
    app.press("escape");
    assert!(app.page().contains("Focus changes"));

    app.choose("Evidence");
    app.choose("View log for merge-markers");
    app.reach("Verified output lines");
    let log = app.page();
    assert!(!log.contains("Add failure to request"));
    for line in [
        "requirement merge-markers",
        "result passed",
        "2 added lines read, 0 with a marker",
    ] {
        assert!(log.contains(line), "{log}");
    }
    app.press("escape");
    app.choose("View log for model-review");
    app.reach("Verified output lines");
    assert!(!app.page().contains("Add failure to request"));
    assert!(
        app.page()
            .contains("I read the diff and found nothing that has to be fixed.")
    );
    app.press("escape");
    app.press("escape");
    app.choose("Activity");
    assert!(app.page().contains("Current request · r1"));
    app.press("escape");
    assert_eq!(app.text(), draft);
    assert_eq!(app.task().unwrap().revision, 1);
    assert_eq!(place.prompts(), 2);
    assert_eq!(place.branches(), "main");
    assert_eq!(place.untouched(), before);
}

#[gpui::test]
fn inspect_a_pinned_file_and_insert_only_a_reference_at_the_caret(cx: &mut TestAppContext) {
    let place = Place::new("browse");
    fs::write(
        place.project.join("src/slug.ts"),
        "const one = 1\nconst two = 2\n",
    )
    .unwrap();
    fs::write(place.project.join("src/empty.ts"), "").unwrap();
    git(&place.project, &["add", "src/empty.ts"]);
    git(
        &place.project,
        &[
            "commit",
            "-q",
            "-m",
            "Two lines",
            "--only",
            "--",
            "src/slug.ts",
            "src/empty.ts",
        ],
    );
    let base = git(&place.project, &["rev-parse", "HEAD"]);
    // A dirty file of the same name must not enter the viewer.
    fs::write(
        place.project.join("src/slug.ts"),
        "unfinished private work\n",
    )
    .unwrap();
    let before = place.untouched();
    let mut app = App::open(place.host(0), cx);
    app.ready();
    app.rewrite("Review 🌱 @slug:2");
    app.press("tab");
    app.press("enter");
    app.reach("Committed source lines");
    app.choose("Insert reference to line 2");
    assert_eq!(
        app.text(),
        format!("Review 🌱 [Source src/slug.ts:2 · orchard@{base}] ")
    );
    app.press("cmd-z");
    assert_eq!(app.text(), "Review 🌱 @slug:2");
    app.rewrite("DraftX");
    app.press("left");
    app.choose("Open files");
    let limit = Instant::now() + Duration::from_secs(15);
    while !app
        .controls()
        .iter()
        .any(|c| c.role == "ListItem" && c.label == "src/slug.ts")
    {
        assert!(
            Instant::now() < limit,
            "missing source list:\n{}",
            app.page()
        );
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(!app.page().contains("notes.md"));
    app.cx.simulate_input("SLUG:2");
    app.press("enter");
    app.reach("Committed source lines");
    let source = app.page();
    assert!(
        source.contains("const two = 2") && !source.contains("unfinished private work"),
        "{source}"
    );
    assert_eq!(app.text(), "DraftX");
    assert!(source.contains("Insert reference to line 2"));
    app.choose("Find");
    app.cx.simulate_input("const one");
    assert!(app.page().contains("1 of 1"));
    app.press("escape");
    app.reach("Insert reference to line 1");
    let location = if app.cx.update(|_, cx| cx.platform_info().is_mac()) {
        "cmd-alt-c"
    } else {
        "ctrl-alt-c"
    };
    app.press(location);
    assert_eq!(
        app.cx
            .update(|_, cx| cx.read_from_clipboard().and_then(|c| c.text()))
            .as_deref(),
        Some("src/slug.ts:1")
    );
    assert_eq!(app.text(), "DraftX");
    app.choose("Go to line");
    app.cx.simulate_input("99");
    app.press("enter");
    assert!(app.page().contains("Enter a line number in this file."));
    app.press("cmd-a");
    app.cx.simulate_input("2");
    app.press("enter");
    app.choose("Insert reference to line 2");
    let draft = format!("Draft [Source src/slug.ts:2 · orchard@{base}] X");
    assert_eq!(app.text(), draft);
    assert_eq!(place.untouched(), before);
    assert_eq!(place.prompts(), 0);
    assert!(app.live.borrow().model().tasks().is_empty());

    // An external commit invalidates an open source view, never the person's own words.
    app.choose("Open files");
    app.reach("Matching files");
    let limit = Instant::now() + Duration::from_secs(15);
    while !app
        .controls()
        .iter()
        .any(|c| c.role == "ListItem" && c.label == "src/slug.ts")
    {
        assert!(
            Instant::now() < limit,
            "missing source list:\n{}",
            app.page()
        );
        std::thread::sleep(Duration::from_millis(5));
    }
    // The empty file comes first in path order. The host defines its one addressable line.
    app.press("home");
    app.press("enter");
    app.reach("Committed source lines");
    assert!(app.page().contains("Empty file"), "{}", app.page());
    app.reach("Insert reference to line 1");
    assert_eq!(app.text(), draft);
    git(
        &place.project,
        &["commit", "-q", "--allow-empty", "-m", "Different base"],
    );
    app.until("the host updates the repository", |live| {
        live.model().repos()[0].base != base
    });
    assert!(!app.page().contains("Committed source lines"));
    assert_eq!(app.text(), draft);
    assert_eq!(place.prompts(), 0);
}

#[gpui::test]
fn toggle_dictation_is_local_to_the_active_request(cx: &mut TestAppContext) {
    use studio_ui::Microphone;

    fn wait_for(app: &mut App, visible: impl Fn(&mut App) -> bool) {
        let end = Instant::now() + Duration::from_secs(10);
        while !visible(app) {
            assert!(Instant::now() < end, "dictation state:\n{}", app.page());
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    let place = Place::new("toggle");
    let helper = place.root.join("StudioDictation");
    let script = r#"#!/bin/sh
case $1 in
  probe) echo '{"type":"available"}' ;;
  allow) echo '{"type":"ready"}' ;;
  listen)
    echo listen >> "$0.calls"
    echo '{"type":"listening"}'
    dd bs=1 count=1 2>/dev/null >/dev/null
    echo '{"type":"ending"}'
    echo '{"type":"final","text":"my words"}' ;;
esac
"#;
    fs::write(&helper, script).unwrap();
    fs::set_permissions(&helper, fs::Permissions::from_mode(0o700)).unwrap();
    let mut app = App::with_voice(place.host(0), Some(helper), cx);
    app.ready();
    let (toggle, search) = if app.cx.update(|_, cx| cx.platform_info().is_mac()) {
        ("cmd-shift-m", "cmd-k")
    } else {
        ("ctrl-shift-m", "ctrl-k")
    };
    app.until("probe finishes", |live| {
        live.microphone() == Microphone::NeedsPermission
    });
    app.press(toggle);
    assert!(app.page().contains("Allow microphone"));
    // Another keystroke in a sheet cannot grant access or start capture.
    app.press(toggle);
    assert!(app.live.borrow().microphone() == Microphone::NeedsPermission);
    app.choose("Allow microphone");
    app.until("helper ready", |live| {
        live.microphone() == Microphone::Ready
    });

    let listening = |app: &mut App| {
        app.controls()
            .iter()
            .any(|c| c.role == "Status" && c.label == "Listening · Esc to finish")
    };
    app.press(toggle);
    wait_for(&mut app, listening);
    // A held-key repeat and an unrelated F8 release cannot stop a toggle session.
    app.cx.simulate_event(gpui::KeyDownEvent {
        keystroke: gpui::Keystroke::parse(toggle).unwrap(),
        is_held: true,
        prefer_character_input: false,
    });
    app.press("f8");
    assert!(listening(&mut app));
    app.press(toggle);
    wait_for(&mut app, |a| a.text() == "my words");

    // A different surface took focus before the final text arrived.
    app.press(toggle);
    wait_for(&mut app, listening);
    app.press(search);
    assert!(app.page().contains("Search work"));
    app.press(toggle);
    app.choose("Back");
    wait_for(&mut app, |a| a.page().contains("Insert transcript"));
    assert_eq!(app.text(), "my words");
    // The request dock remains available beside sources. Closing that view
    // makes a late result a suggestion, even when the draft hasn't changed.
    app.choose("Discard");
    app.choose("Open files");
    app.reach("Matching files");
    app.press(toggle);
    wait_for(&mut app, listening);
    app.choose("Back to request");
    wait_for(&mut app, |a| a.page().contains("Insert transcript"));
    assert_eq!(app.text(), "my words");
    let log = fs::read_to_string(place.root.join("StudioDictation.calls")).unwrap();
    assert_eq!(log.lines().count(), 3);
    assert!(app.live.borrow().model().tasks().is_empty());
    assert_eq!(place.prompts(), 0);
}

#[gpui::test]
fn source_ids_are_exact_for_editing_copy_and_approval(cx: &mut TestAppContext) {
    let place = Place::new("source-preview");
    let request = format!("{REQUEST}\n[Source src/slug.ts:1 · orchard@{}]", place.base);
    let mut app = App::open(place.host(0), cx);
    app.ready();
    app.start(&request);
    assert_eq!(app.arrive(Phase::Review).text, request);
    app.choose("Edit request");

    // The shortened heading still speaks the complete request. Toggling it
    // while the composer is idle neither edits the draft nor sends anything.
    app.reach("Show source IDs");
    assert!(
        app.controls()
            .iter()
            .any(|c| c.role == "Heading" && c.label == request)
    );
    assert_eq!(app.text(), request);
    app.choose("Show source IDs");
    app.choose("Hide source IDs");
    app.press("cmd-l");
    app.press("cmd-a");
    app.press("cmd-c");
    assert_eq!(
        app.cx.read_from_clipboard().and_then(|item| item.text()),
        Some(request.clone())
    );
    assert_eq!(app.task().unwrap().revision, 1);

    app.choose("Create branch");
    app.arrive(Phase::Deciding);
    app.choose("Review decision");
    assert!(
        app.controls()
            .iter()
            .any(|c| c.role == "Label" && c.value == request)
    );
    assert_eq!(place.branches(), "main");
}

#[gpui::test]
fn a_committed_checklist_only_appends_reviewed_steps_to_the_current_draft(cx: &mut TestAppContext) {
    use gpui::{px, size};

    let place = Place::new("checklist");
    let path = "src/release.flow.md";
    fs::write(
        place.project.join(path),
        "# Improve checkout\n- [ ] Test cancel\n- [ ] Handle tax\n- [ ] Review the diff\n",
    )
    .unwrap();
    git(&place.project, &["add", path]);
    git(
        &place.project,
        &["commit", "-q", "-m", "Checklist", "--only", "--", path],
    );
    let base = git(&place.project, &["rev-parse", "HEAD"]);
    fs::write(
        place.project.join(path),
        "# Private edit\n- [ ] Do not show\n",
    )
    .unwrap();
    let before = place.untouched();
    let mut app = App::open(place.host(0), cx);
    app.ready();
    app.cx.simulate_resize(size(px(390.), px(760.)));
    let original = "Retain this 🌱 draft";
    app.cx.simulate_input(original);
    app.press("shift-left");

    let open = |app: &mut App| {
        app.choose("Open files");
        app.cx.simulate_input("release.flow");
        app.press("enter");
        app.reach("Committed source lines");
        assert!(app.page().contains("Insert reference to line 1"));
        app.choose("Open checklist");
        app.reach("Checklist steps");
        let page = app.page();
        assert!(page.contains(path) && page.contains(&base[..8]), "{page}");
        assert!(
            page.contains("Improve checkout") && !page.contains("Private edit"),
            "{page}"
        );
        assert!(
            app.controls()
                .iter()
                .any(|c| c.label == "Add to request" && c.description == "Unavailable")
        );
    };
    open(&mut app);
    app.press("space");
    app.press("escape");
    app.reach("Committed source lines");
    app.choose("Open checklist");
    assert!(app.page().contains("1 of 3 selected"));
    app.choose("Back to source");
    app.press("escape");
    assert_eq!(app.text(), original);

    // Leaving the file drops its choices. No selected text is replaced.
    open(&mut app);
    app.press("end");
    app.press("space");
    app.press("home");
    app.press("enter");
    let preview = "Improve checkout\n- Test cancel\n- Review the diff";
    assert!(
        app.controls()
            .iter()
            .any(|c| c.role == "Label" && c.value == preview)
    );
    assert_eq!(app.text(), original);
    for id in ["checklist-steps", "checklist-preview", "add-checklist"] {
        let bounds = app.cx.debug_bounds(id).expect("visible checklist region");
        assert!(
            bounds.size.height > px(24.)
                && bounds.left() >= px(0.)
                && bounds.right() <= px(390.)
                && bounds.bottom() <= px(760.),
            "{id}: {bounds:?}"
        );
    }
    app.choose("Add to request");
    assert_eq!(app.text(), format!("{original}\n{preview}"));
    assert!(app.page().contains("Checklist added to draft"));
    assert!(
        app.controls()
            .iter()
            .any(|c| c.role == "MultilineTextInput" && c.focused)
    );
    app.press("cmd-c");
    assert_eq!(
        app.cx
            .read_from_clipboard()
            .and_then(|item| item.text())
            .as_deref(),
        Some("t")
    );
    app.press("cmd-z");
    assert_eq!(app.text(), original);
    assert!(!app.page().contains("Checklist added to draft"));
    assert_eq!(place.prompts(), 0);
    assert!(app.live.borrow().model().tasks().is_empty());
    assert_eq!(place.untouched(), before);
}

#[gpui::test]
fn spoken_navigation_keeps_the_correction_and_never_submits_it(cx: &mut TestAppContext) {
    use studio_ui::Microphone;

    fn wait(app: &mut App, ready: impl Fn(&mut App) -> bool) {
        let until = Instant::now() + Duration::from_secs(12);
        while !ready(app) {
            assert!(Instant::now() < until, "voice navigation:\n{}", app.page());
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    let place = Place::new("voice-views");
    let before = place.untouched();
    let helper = place.root.join("StudioDictation");
    let script = r#"#!/bin/sh
case $1 in
  probe) echo '{"type":"ready"}' ;;
  listen)
    echo '{"type":"listening"}'
    echo '{"type":"partial","text":"Smithers, open files."}'
    dd bs=1 count=1 2>/dev/null >/dev/null
    echo '{"type":"ending"}'
    cat "$0.final" ;;
esac
"#;
    fs::write(&helper, script).unwrap();
    fs::set_permissions(&helper, fs::Permissions::from_mode(0o700)).unwrap();
    let mut app = App::with_voice(place.host(0), Some(helper), cx);
    app.ready();
    app.until("scripted microphone", |live| {
        live.microphone() == Microphone::Ready
    });
    app.start(REQUEST);
    app.arrive(Phase::Review);
    app.choose("Edit request");
    app.reach("Focus changes");
    let (toggle, focus) = if app.cx.update(|_, cx| cx.platform_info().is_mac()) {
        ("cmd-shift-m", "cmd-l")
    } else {
        ("ctrl-shift-m", "ctrl-l")
    };
    let begin = |app: &mut App, text: &str| {
        let line = serde_json::json!({"type":"final", "text":text});
        fs::write(
            place.root.join("StudioDictation.final"),
            format!("{line}\n"),
        )
        .unwrap();
        app.press(toggle);
        wait(app, |a| a.page().contains("Smithers, open files."));
        assert!(!app.page().contains("Matching files"));
    };
    let ask = |app: &mut App, text: &str| {
        begin(app, text);
        app.press(toggle);
        wait(app, |a| {
            a.controls()
                .iter()
                .any(|c| c.role == "Status" && c.label.contains(text))
        });
        assert_eq!(app.text(), REQUEST);
    };

    // The same selected character is still the target after three voice actions.
    app.press(focus);
    app.press("cmd-a");
    app.press("right");
    app.press("shift-left");
    ask(&mut app, "Smithers, show changes.");
    assert!(app.page().contains("Back to previous view"));
    assert!(app.page().contains("Exact patch"));
    ask(&mut app, "Smithers, show evidence.");
    assert!(app.page().contains("View log for merge-markers"));
    ask(&mut app, "Smithers, go back.");
    assert!(app.page().contains("Focus changes"));
    app.choose("Insert as text");
    assert_eq!(
        app.text(),
        format!("{}Smithers, go back.", &REQUEST[..REQUEST.len() - 1])
    );
    app.press("cmd-z");
    assert_eq!(app.text(), REQUEST);

    // A final following an edit stays a suggestion. Even the literal shortcut
    // can be inserted for review without opening a file or updating the task.
    begin(&mut app, "Smithers, open files.");
    app.cx.simulate_input("8");
    let correction = app.text();
    assert_ne!(correction, REQUEST);
    app.press(toggle);
    wait(&mut app, |a| a.page().contains("Insert transcript"));
    assert!(!app.page().contains("Matching files"));
    assert_eq!(app.text(), correction);
    app.choose("Insert transcript");
    assert!(app.text().contains("Smithers, open files."));
    app.press("cmd-z");
    assert_eq!(app.text(), correction);

    // This phrase deliberately has no voice action.
    begin(&mut app, "Smithers, create a branch.");
    app.press(toggle);
    wait(&mut app, |a| {
        a.text().contains("Smithers, create a branch.")
    });
    let task = app.task().unwrap();
    assert_eq!(
        (task.revision, task.phase, task.text.as_str()),
        (1, Phase::Review, REQUEST)
    );
    assert_eq!(place.prompts(), 2);
    assert_eq!(place.branches(), "main");
    assert_eq!(place.untouched(), before);
}

#[gpui::test]
fn an_earlier_request_is_read_only_and_survives_a_new_window(cx: &mut TestAppContext) {
    let place = Place::new("earlier");
    let before = place.untouched();
    let first = format!(
        "{REQUEST}\nCheck `slug` 🌱 [Source src/slug.ts:1 · orchard@{}]",
        place.base
    );
    let second = "append src/slug.ts export const limit = 80";
    let mut app = App::open(place.host(0), cx);
    app.ready();
    app.start(&first);
    app.arrive(Phase::Review);
    app.choose("Edit request");
    app.rewrite(second);
    app.choose("Review correction");
    assert!(
        app.controls()
            .iter()
            .any(|c| c.role == "Label" && c.value == first)
    );
    app.choose("Keep editing");
    assert_eq!(app.text(), second);
    app.choose("Review correction");
    app.choose("Send correction");
    app.until("the host accepts revision two", |live| {
        live.model().tasks()[0].revision == 2
    });
    assert_eq!(app.arrive(Phase::Review).text, second);
    app.choose("Edit request");
    let prompts = place.prompts();
    let copies = |app: &mut App| {
        app.controls()
            .iter()
            .filter(|c| c.role == "Label" && c.value == first)
            .count()
    };

    // Revision one was already observed. Show it once, with the original source ID.
    app.choose("Activity");
    assert_eq!(copies(&mut app), 0);
    app.choose("Earlier requests");
    assert!(app.page().contains("Seen in this window"));
    assert_eq!(copies(&mut app), 1);
    assert_eq!(app.text(), second);
    app.quit();

    // Restart the fixture host too, so only the durable record can supply r1.
    assert!(place.signal("-TERM"));
    let shutdown = Instant::now() + Duration::from_secs(10);
    while place.pid().is_some() {
        assert!(Instant::now() < shutdown, "fixture host did not exit");
        std::thread::sleep(Duration::from_millis(5));
    }
    // A new native instance only knows r2. Opening Activity itself must not
    // disclose r1, and reading it must not disturb the unsent correction.
    let mut app = App::open(place.host(0), cx);
    app.ready();
    app.open_task();
    app.choose("Edit request");
    assert_eq!(app.text(), second);
    app.cx
        .simulate_resize(gpui::size(gpui::px(390.), gpui::px(760.)));
    let unsent = "Keep my draft here.";
    app.rewrite(unsent);
    app.choose("Activity");
    assert!(app.page().contains("Current request · r2"));
    assert_eq!(copies(&mut app), 0);
    app.choose("Earlier requests");
    let deadline = Instant::now() + Duration::from_secs(10);
    while copies(&mut app) == 0 {
        assert!(
            Instant::now() < deadline,
            "r1 not available after reopening"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(copies(&mut app), 1);
    assert!(!app.page().contains("Seen in this window"));
    assert_eq!(app.text(), unsent);
    app.choose("Hide earlier requests");
    assert_eq!(copies(&mut app), 0);
    app.press("escape");
    assert_eq!(app.text(), unsent);
    let task = app.task().unwrap();
    assert_eq!((task.revision, task.text.as_str()), (2, second));
    assert_eq!(place.prompts(), prompts);
    assert_eq!(place.untouched(), before);
}

#[gpui::test]
fn add_failure_keeps_edits_and_only_prepares_a_correction(cx: &mut TestAppContext) {
    use gpui::{px, size};

    let place = Place::new("repair");
    let before = place.untouched();
    let mut app = App::open(place.host(0), cx);
    app.ready();
    app.cx.simulate_resize(size(px(390.), px(760.)));
    let request = format!("append src/slug.ts {} ours", "<".repeat(7));
    app.start(&request);
    let task = app.arrive(Phase::Review);
    assert_eq!(task.blocked.as_deref(), Some("proof_failed"));
    app.choose("Edit request");
    let inspect = |app: &mut App| {
        app.choose("Evidence");
        app.choose("View log for merge-markers");
        app.reach("Verified output lines");
        assert!(app.page().contains("result failed"));
    };
    inspect(&mut app);
    assert_eq!(app.text(), request);
    // The draft and selection change after the verified log has been read.
    let edited = "Keep the first line 🌱";
    // The log is the last reader tab stop. Tab must enter the correction editor.
    app.press("tab");
    assert!(
        app.controls()
            .iter()
            .any(|c| c.role == "MultilineTextInput" && c.focused)
    );
    app.rewrite(edited);
    app.press("shift-left");
    #[cfg(debug_assertions)]
    {
        let b = app.cx.debug_bounds("add-failure").unwrap();
        assert!(
            b.left() >= px(0.) && b.right() <= px(390.) && b.bottom() <= px(760.),
            "{b:?}"
        );
    }
    app.choose("Add failure to request");
    let correction = app.text();
    assert!(
        correction.starts_with(&format!("{edited}\n\nFix the failed check")),
        "{correction}"
    );
    assert!(correction.contains("merge-markers"), "{correction}");
    assert!(
        app.controls()
            .iter()
            .any(|c| c.role == "MultilineTextInput" && c.focused)
    );
    assert!(!app.page().contains("Verified output lines"));
    app.cx.simulate_input("!");
    assert_eq!(app.text(), format!("{correction}!"));
    app.press("cmd-z");
    assert_eq!(app.text(), correction);
    app.press("cmd-z");
    assert_eq!(app.text(), edited);
    app.press("cmd-c");
    assert_eq!(
        app.cx
            .read_from_clipboard()
            .and_then(|i| i.text())
            .as_deref(),
        Some("🌱")
    );
    app.press("cmd-shift-z");
    assert_eq!(app.text(), correction);

    inspect(&mut app);
    assert!(
        app.controls()
            .iter()
            .any(|c| c.label == "Already in request" && c.description == "Unavailable")
    );
    assert_eq!(app.text(), correction);
    assert_eq!(app.task().unwrap().revision, 1);
    assert_eq!(place.prompts(), 2);
    assert_eq!(place.untouched(), before);

    // The focus shortcut also works directly from the output reader.
    let focus = if app.cx.update(|_, cx| cx.platform_info().is_mac()) {
        "cmd-l"
    } else {
        "ctrl-l"
    };
    app.press(focus);
    assert!(
        app.controls()
            .iter()
            .any(|c| c.role == "MultilineTextInput" && c.focused)
    );
    assert!(app.page().contains("Verified output lines"));
    // Another surface replaces the scope while we read. No old action survives.
    app.rewrite(edited);
    app.reach("Add failure to request");
    app.revise_elsewhere(REQUEST);
    let page = app.page();
    assert!(!page.contains("Add failure to request") && !page.contains("Verified output lines"));
    assert_eq!(app.text(), edited);
}
