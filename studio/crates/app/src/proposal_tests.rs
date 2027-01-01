//! The runner and its records, with small shell programs in place of Bun. No project code runs.

use std::os::unix::fs::symlink;

use async_channel::unbounded;
use serde_json::{Value, json};

use super::*;
use crate::testing::{Folder, mode, until};

/// A stop ends early, so only a program that ignores it needs all of this grace.
const QUICK: Patience = Patience {
    run: Duration::from_secs(20),
    grace: Duration::from_secs(5),
};

fn identity() -> Identity {
    Identity {
        repo: "orchard".into(),
        task: "t1".into(),
        revision: 2,
        base: "0123456789abcdef0123456789abcdef01234567".into(),
        candidate: "0123456789abcdef".repeat(4),
        tree: "89abcdef0123456789abcdef0123456789abcdef".into(),
    }
}

/// A helper that repeats the identity it read and adds this result.
fn answer(status: &str, summary: &str) -> String {
    format!(
        r#"cat > stdin
line=$(cat stdin)
printf '%s' "${{line%?}}"
printf ',"status":"{status}","summary":"{summary}"}}\n'"#
    )
}

struct Desk {
    // Dropped first, so no test outlives its folder.
    proposals: Proposals,
    messages: async_channel::Receiver<Message>,
    folder: Folder,
}

impl Desk {
    fn new(body: &str) -> Self {
        Self::with(body, QUICK)
    }

    fn with(body: &str, patience: Patience) -> Self {
        let folder = Folder::new();
        let (proposals, messages) = launch(&folder, body, patience);
        let desk = Self {
            proposals,
            messages,
            folder,
        };
        desk.configure("orchard", "orchard");
        desk
    }

    /// One repository in the person's own settings, in an empty folder of this name.
    fn configure(&self, repo: &str, name: &str) {
        let path = self.folder.0.join(name);
        fs::create_dir_all(&path).unwrap();
        let settings = json!({ "repositories": [{ "id": repo, "path": path }] });
        fs::write(self.folder.0.join("settings.json"), settings.to_string()).unwrap();
    }

    /// Quits and starts again, with this helper.
    fn restart(&mut self, body: &str) {
        self.proposals.close();
        let (proposals, messages) = launch(&self.folder, body, QUICK);
        self.proposals = proposals;
        self.messages = messages;
    }

    fn run(&mut self) -> Option<Evidence> {
        self.proposals.start(identity()).unwrap();
        self.ended()
    }

    fn ended(&self) -> Option<Evidence> {
        until("the test ends", || self.proposals.active().is_none());
        self.proposals.evidence(&identity())
    }

    fn state(&self) -> (State, bool) {
        let evidence = self.proposals.evidence(&identity()).unwrap();
        (evidence.state, evidence.hold().is_some())
    }

    fn file(&self, name: &str) -> Option<String> {
        fs::read_to_string(self.folder.0.join(name)).ok()
    }

    fn record(&self) -> PathBuf {
        path(&self.folder.0.join("proposals"), &identity()).unwrap()
    }

    fn notice(&self) -> Option<String> {
        let mut last = None;
        until("the page is told", || match self.messages.try_recv() {
            Ok(Message::Proposal(notice)) => {
                last = notice;
                true
            }
            _ => false,
        });
        last
    }
}

fn launch(
    folder: &Folder,
    body: &str,
    patience: Patience,
) -> (Proposals, async_channel::Receiver<Message>) {
    let host = Host {
        home: folder.0.clone(),
        program: Some(Program {
            bun: folder.program("bun", body),
            entry: "/entry.ts".into(),
        }),
    };
    let (inbox, messages) = unbounded();
    let proposals = Proposals::new(folder.0.join("proposals"), host, inbox, patience);
    (proposals, messages)
}

#[test]
fn a_run_sends_one_exact_identity_to_one_fixed_command() {
    let look = r#"printf '%s\n' "$@" > args
pwd > cwd
env > env
grep -l '"outcome":"started"' proposals/*.json > seen
"#;
    let mut desk = Desk::new(&format!("{look}{}", answer("passed", "3 passed, 0 failed")));
    assert!(desk.proposals.evidence(&identity()).is_none());
    let evidence = desk.run().unwrap();
    assert_eq!(evidence.state, State::Passed);
    assert_eq!(evidence.summary, "3 passed, 0 failed");
    assert_eq!(evidence.identity, identity());
    assert!(evidence.hold().is_none() && desk.notice().is_none());

    let home = desk.folder.0.to_str().unwrap().to_owned();
    let args = desk.file("args").unwrap();
    let args: Vec<&str> = args.lines().collect();
    assert_eq!(
        args,
        [
            "--no-install",
            "--no-env-file",
            "/entry.ts",
            "test-proposal",
            "--home",
            home.as_str()
        ]
    );
    assert_eq!(desk.file("cwd").unwrap().trim_end(), home);
    // Cargo gives its variables to this test, and none of them may reach the helper.
    assert!(!desk.file("env").unwrap().contains("CARGO"));
    let input = desk.file("stdin").unwrap();
    assert!(input.ends_with('\n') && input.lines().count() == 1);
    let asked = identity();
    assert_eq!(
        input.parse::<Value>().unwrap(),
        json!({
            "repo": asked.repo, "task": asked.task, "revision": asked.revision,
            "base": asked.base, "candidate": asked.candidate, "tree": asked.tree
        })
    );
    // The unfinished record was on disk before the helper ran.
    assert!(!desk.file("seen").unwrap().is_empty());

    let record = desk.record();
    assert_eq!(
        (mode(&record), mode(record.parent().unwrap())),
        (0o600, 0o700)
    );
    let kept: Value = fs::read_to_string(&record).unwrap().parse().unwrap();
    assert_eq!(kept["command"], "bun --no-install test");
    assert_eq!(kept["outcome"], "passed");
}

#[test]
fn a_failure_outlives_a_restart_until_the_same_change_passes() {
    let mut desk = Desk::new(&answer("failed", "2 passed, 1 failed"));
    assert_eq!(desk.run().unwrap().state, State::Failed);

    desk.restart(&answer("unavailable", "No test files were found"));
    assert_eq!(desk.state(), (State::Failed, true));
    desk.run();
    assert_eq!(desk.state(), (State::Unavailable, true));

    desk.restart(&answer("passed", "3 passed, 0 failed"));
    assert_eq!(desk.state(), (State::Unavailable, true));
    // A follow-up, another task or another tree has no part in it.
    let changes: [fn(&mut Identity); 6] = [
        |i| i.repo = "another".into(),
        |i| i.task = "t2".into(),
        |i| i.revision += 1,
        |i| i.base = "e".repeat(40),
        |i| i.candidate = "e".repeat(64),
        |i| i.tree = "e".repeat(40),
    ];
    for change in changes {
        let mut other = identity();
        change(&mut other);
        assert!(desk.proposals.evidence(&other).is_none(), "{other:?}");
    }
    desk.run();
    assert_eq!(desk.state(), (State::Passed, false));
    desk.restart("exit 1");
    assert_eq!(desk.state(), (State::Passed, false));
}

#[test]
fn quitting_during_a_test_holds_the_branch_after_the_restart() {
    let mut desk = Desk::new("touch ready; exec sleep 60");
    desk.proposals.start(identity()).unwrap();
    until("the helper runs", || desk.file("ready").is_some());
    assert_eq!(desk.state(), (State::Running, true));
    desk.restart(&answer("unavailable", "No test files were found"));
    assert_eq!(desk.state(), (State::Interrupted, true));
    // Tests are optional. A change that cannot be tested and never failed is not held for good.
    desk.run();
    assert_eq!(desk.state(), (State::Unavailable, false));
}

#[test]
fn a_stop_lets_the_helper_clean_up_and_names_one_test_only() {
    let body = "trap 'echo done > cleaned; exit 0' TERM
touch ready
while :; do sleep 0.02; done";
    let mut desk = Desk::new(body);
    desk.proposals.start(identity()).unwrap();
    until("the helper runs", || desk.file("ready").is_some());

    let mut other = identity();
    other.revision += 1;
    for next in [identity(), other.clone()] {
        let refused = desk.proposals.start(next).unwrap_err();
        assert!(refused.contains("Another proposal"), "{refused}");
    }
    desk.proposals.stop(&other);
    assert_eq!(desk.state(), (State::Running, true));
    desk.proposals.stop(&identity());
    assert_eq!(desk.ended().unwrap().state, State::Stopped);
    assert!(desk.file("cleaned").is_some());
    assert_eq!(desk.state(), (State::Stopped, false));
}

#[test]
fn a_test_that_hangs_ends_with_everything_it_started() {
    // Both processes ignore the polite signal.
    let body = "trap '' TERM
sleep 60 &
echo $! > child
wait";
    let patience = Patience {
        run: Duration::from_secs(1),
        grace: Duration::from_millis(200),
    };
    let mut desk = Desk::with(body, patience);
    let evidence = desk.run().unwrap();
    assert_eq!(evidence.state, State::Unavailable);
    assert!(evidence.summary.contains("out of time"));
    let child = desk.file("child").unwrap().trim_end().to_owned();
    until("the child is gone", || {
        let alive = Command::new("/bin/kill")
            .args(["-0", &child])
            .stderr(Stdio::null())
            .status();
        !alive.unwrap().success()
    });
}

#[test]
fn only_a_strict_answer_about_the_same_change_counts() {
    let good = || {
        let mut reply = serde_json::to_value(identity()).unwrap();
        reply["status"] = "passed".into();
        reply["summary"] = "3 passed, 0 failed".into();
        reply
    };
    let read = |reply: &Value| decode(reply.to_string().as_bytes(), &identity());
    let passed = Some((Outcome::Passed, "3 passed, 0 failed".to_owned()));
    assert_eq!(read(&good()), passed);

    for (field, value) in [
        ("repo", json!("another")),
        ("task", json!("t2")),
        ("revision", json!(3)),
        ("revision", json!("2")),
        ("revision", json!(2.5)),
        ("base", json!("e".repeat(40))),
        ("candidate", json!("e".repeat(64))),
        ("tree", json!("e".repeat(40))),
        ("tree", Value::Null),
        ("status", json!("ok")),
        ("status", json!("PASSED")),
        ("status", json!(true)),
        ("summary", json!("")),
        ("summary", json!("3 passed\n\u{1b}[31m")),
        ("log", json!("extra")),
    ] {
        let mut reply = good();
        reply[field] = value;
        assert_eq!(read(&reply), None, "{reply}");
    }
    for field in [
        "repo",
        "task",
        "revision",
        "base",
        "candidate",
        "tree",
        "status",
        "summary",
    ] {
        let mut reply = good();
        reply.as_object_mut().unwrap().remove(field);
        assert_eq!(read(&reply), None, "no {field}");
    }

    let line = good().to_string();
    let values: Vec<Value> = good().as_object().unwrap().values().cloned().collect();
    for text in [
        String::new(),
        "\n".into(),
        format!("log\n{line}"),
        format!("{line}\n{line}"),
        format!("{line}\n\n"),
        format!(" {line}"),
        line[..line.len() - 1].to_owned(),
        json!(values).to_string(),
    ] {
        assert_eq!(decode(text.as_bytes(), &identity()), None, "{text}");
    }
    // The limit is for the line without its end.
    let padded = |width: usize| format!("{line:<width$}\n");
    let (full, long) = (padded(MAX_REPLY), padded(MAX_REPLY + 1));
    assert_eq!(decode(full.as_bytes(), &identity()), passed);
    assert_eq!(decode(long.as_bytes(), &identity()), None);

    // Words that cannot be shown never turn a failure into something harmless.
    let mut failed = good();
    failed["status"] = "failed".into();
    failed["summary"] = "\u{1b}[31mfailed".into();
    let fixed = "The tests failed.".to_owned();
    assert_eq!(read(&failed), Some((Outcome::Failed, fixed)));
}

#[test]
fn a_helper_that_breaks_never_passes() {
    let passed = answer("passed", "3 passed, 0 failed");
    for body in [
        format!("{passed}\nexit 1"),
        "exit 0".into(),
        "echo passed".into(),
        "cat".into(),
        "yes | head -c 100000".into(),
    ] {
        let mut desk = Desk::new(&body);
        desk.run();
        assert_eq!(desk.state(), (State::Unavailable, false), "{body}");
    }
}

#[test]
fn a_record_that_cannot_be_trusted_holds_until_a_pass() {
    let mut desk = Desk::new("exit 1");
    let good = |outcome| {
        let record = Record::new(&identity(), outcome, "3 passed".into(), false);
        serde_json::to_value(record).unwrap()
    };
    let changed = |field: &str, value: Value| {
        let mut record = good(Outcome::Passed);
        record[field] = value;
        record.to_string()
    };
    let mut other = identity();
    other.revision += 1;
    fs::create_dir(desk.folder.0.join("proposals")).unwrap();
    for text in [
        String::new(),
        "{".into(),
        changed("identity", serde_json::to_value(other).unwrap()),
        changed("version", json!(2)),
        changed("command", json!("bun test")),
        changed("outcome", json!("fine")),
        changed("summary", json!("two\nlines")),
        changed("unresolved", json!(true)),
        changed("extra", json!(1)),
        "x".repeat(MAX_RECORD as usize + 1),
    ] {
        fs::write(desk.record(), &text).unwrap();
        desk.restart("exit 1");
        let text = &text[..text.len().min(200)];
        assert_eq!(desk.state(), (State::Unreadable, true), "{text}");
    }
    let real = desk.folder.0.join("real.json");
    fs::write(&real, good(Outcome::Passed).to_string()).unwrap();
    fs::remove_file(desk.record()).unwrap();
    symlink(&real, desk.record()).unwrap();
    desk.restart("exit 1");
    assert_eq!(desk.state(), (State::Unreadable, true));

    desk.run();
    assert_eq!(desk.state(), (State::Unavailable, true));
    desk.restart(&answer("passed", "3 passed"));
    desk.run();
    assert_eq!(desk.state(), (State::Passed, false));
}

/// The host reads the same cases in `host/test/proposal-hold.test.ts`.
#[test]
fn the_app_and_the_host_judge_every_record_alike() {
    let cases = include_str!("../../../protocol/proposal-records-v1.json");
    let cases: Value = cases.parse().unwrap();
    let identity: Identity = serde_json::from_value(cases["identity"].clone()).unwrap();
    let named = cases["named"].as_str().unwrap();
    assert_eq!(serde_json::to_string(&identity).unwrap(), named);

    let folder = Folder::new();
    let file = path(&folder.0, &identity).unwrap();
    let digest: String = Sha256::digest(named.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    assert_eq!(file, folder.0.join(format!("{digest}.json")));
    let filled = |case: &Value| case.as_str().unwrap().replace("$IDENTITY", named);
    let known = |text: &str| {
        fs::write(&file, text).unwrap();
        read(&folder.0, &identity).unwrap()
    };
    for case in cases["records"].as_array().unwrap() {
        let text = filled(&case["text"]);
        assert_eq!(
            known(&text).hold().is_some(),
            !case["hold"].is_null(),
            "{text}"
        );
        // The host compares every byte, so this app has to write exactly these.
        let read: Record = serde_json::from_str(&text).unwrap();
        let written = Record::new(&identity, read.outcome, read.summary, read.unresolved);
        assert_eq!(serde_json::to_string(&written).unwrap(), text);
    }
    for case in cases["unreadable"].as_array().unwrap() {
        let text = filled(case);
        assert_eq!(known(&text).state, State::Unreadable, "{text}");
    }
}

#[test]
fn a_result_that_cannot_be_saved_never_frees_the_branch() {
    // The record was saved before the helper began, and then the disk takes nothing more.
    let broken = "rm -r proposals && echo 'in the way' > proposals";
    for (status, state) in [
        ("passed", State::Interrupted),
        ("unavailable", State::Interrupted),
        ("failed", State::Failed),
    ] {
        let result = answer(status, "3 passed, 0 failed");
        let mut desk = Desk::new(&format!("{broken}\n{result}"));
        let evidence = desk.run().unwrap();
        assert_eq!(evidence.state, state, "{status}");
        assert!(evidence.hold().is_some(), "{status}");
        assert_eq!(evidence.summary == RESULT_LOST, state == State::Interrupted);
        assert_eq!(desk.notice().as_deref(), Some(RESULT_NOT_SAVED));
        desk.restart("exit 1");
        assert_eq!(desk.state(), (State::Unreadable, true), "{status}");
    }
}

#[test]
fn a_refused_or_unknown_repository_starts_no_process() {
    let body = format!("touch ran\n{}", answer("passed", "3 passed"));
    // Only the name of an empty folder. No code of the refused project is part of this test.
    for (repo, name, why) in [
        ("orchard", "eliza-sample", REFUSED),
        ("another", "another", NOT_HERE),
    ] {
        let mut desk = Desk::new(&body);
        desk.configure(repo, name);
        assert!(desk.run().is_none());
        assert_eq!(desk.notice().as_deref(), Some(why));
        assert!(desk.file("ran").is_none() && !desk.record().exists());
    }

    // What was known before stays true when nothing ran.
    let mut desk = Desk::new(&answer("failed", "1 failed"));
    desk.run();
    assert!(desk.notice().is_none());
    desk.configure("orchard", "eliza-sample");
    desk.run();
    assert_eq!(desk.notice().as_deref(), Some(REFUSED));
    assert_eq!(desk.state(), (State::Failed, true));
}

#[test]
fn nothing_runs_without_a_record_or_a_host_program() {
    let mut desk = Desk::new("touch ran");
    fs::write(desk.folder.0.join("proposals"), "in the way").unwrap();
    desk.run();
    assert_eq!(desk.notice().as_deref(), Some(NOT_SAVED));
    assert!(desk.file("ran").is_none());

    let host = Host {
        home: desk.folder.0.clone(),
        program: None,
    };
    let (inbox, _messages) = unbounded();
    let mut joined = Proposals::new(desk.folder.0.join("other"), host, inbox, QUICK);
    assert!(!joined.available());
    assert_eq!(joined.start(identity()).unwrap_err(), MISSING);
    assert!(joined.active().is_none() && joined.evidence(&identity()).is_none());
}
