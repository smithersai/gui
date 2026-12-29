//! Every test runs a small script in place of the speech program, so none makes a sound.

use std::fs;
use std::sync::mpsc::{self, Receiver};

use studio_link::Ticket;
use studio_ui::{Event, Microphone, Port, Speech};

use super::*;
use crate::host::Host;
use crate::live::{Live, Message};
use crate::testing::{Folder, until};
use crate::voice::Limits;

type Reports = Receiver<(u64, Result<(), String>)>;

const LONG: Duration = Duration::from_secs(30);
const SUMMARY: &str = "Two tasks are running and one needs you.";

fn reader(folder: &Folder, limit: Duration, body: &str) -> (ReadAloud, Reports) {
    let program = folder.program("say", body);
    let (sender, reports) = mpsc::channel();
    let report = move |id, result| drop(sender.send((id, result)));
    let aloud = ReadAloud::new(Some(program), limit, Arc::new(report));
    (aloud, reports)
}

/// Takes the text, writes its own number to this file and then speaks for a minute.
fn endless(pid: &Path) -> String {
    format!("cat > /dev/null; echo $$ >> {pid:?}; exec sleep 60")
}

fn ended(reports: &Reports) -> (u64, Result<(), String>) {
    reports
        .recv_timeout(Duration::from_secs(10))
        .expect("a report")
}

/// The number of the program, once it runs.
fn running(pid: &Path) -> String {
    let mut text = String::new();
    until("the program runs", || {
        text = fs::read_to_string(pid).unwrap_or_default();
        text.ends_with('\n')
    });
    text.trim().to_owned()
}

fn alive(id: &str) -> bool {
    Command::new("/bin/kill")
        .args(["-0", id])
        .stderr(Stdio::null())
        .status()
        .unwrap()
        .success()
}

#[test]
fn only_the_program_of_macos_is_ever_used() {
    let expected = cfg!(target_os = "macos").then(|| PathBuf::from("/usr/bin/say"));
    assert_eq!(system(), expected);
}

#[test]
fn the_text_arrives_unchanged_on_the_input_and_the_report_follows_the_end() {
    let folder = Folder::new();
    let [words, said, gone] = ["words", "said", "gone"].map(|name| folder.0.join(name));
    let body = format!("echo \"$*\" > {words:?}; cat > {said:?}; sleep 0.1; touch {gone:?}");
    let (mut aloud, reports) = reader(&folder, LONG, &body);
    assert!(aloud.available());
    let text = "-v Zarvox it's $(touch bad) `date` \"done\" — 完了";
    aloud.speak(1, text).unwrap();
    assert_eq!(ended(&reports), (1, Ok(())));
    assert!(gone.exists());
    assert_eq!(fs::read_to_string(words).unwrap(), "-f -\n");
    assert_eq!(fs::read_to_string(said).unwrap(), text);
    assert!(reports.try_recv().is_err());
}

#[test]
fn text_that_is_long_hidden_or_a_command_never_reaches_the_program() {
    let folder = Folder::new();
    let log = folder.0.join("ran");
    let body = format!("touch {log:?}; cat > /dev/null");
    let (mut aloud, reports) = reader(&folder, LONG, &body);
    let long = "a".repeat(MAX_TEXT + 1);
    for text in [
        "",
        "  ",
        "one\ntwo",
        "one\0",
        "\u{1b}[2J",
        "\u{9b}",
        "[[rate 900]] fast",
        "slow ]]",
        "\u{202e}txt",
        "a\u{200b}b",
        &long,
    ] {
        let error = aloud.speak(1, text).unwrap_err();
        assert!(error.ends_with("aloud."), "{error}");
    }
    assert!(reports.try_recv().is_err());
    assert!(!log.exists());
    for text in ["Step [2] of 3 passed.", &long[1..]] {
        assert_eq!(checked(text), Ok(text));
    }
}

#[test]
fn silence_ends_the_process_and_repeating_it_changes_nothing() {
    let folder = Folder::new();
    let pid = folder.0.join("pid");
    let (mut aloud, reports) = reader(&folder, LONG, &endless(&pid));
    aloud.silence();
    aloud.speak(1, SUMMARY).unwrap();
    let process = running(&pid);
    aloud.silence();
    aloud.silence();
    assert_eq!(ended(&reports), (1, Ok(())));
    assert!(!alive(&process));
    aloud.silence();
    aloud.accept(1);
    aloud.silence();
    assert!(reports.try_recv().is_err());
}

#[test]
fn stopping_at_any_moment_leaves_no_process_and_reports_once() {
    let folder = Folder::new();
    let pids = folder.0.join("pids");
    let (mut aloud, reports) = reader(&folder, LONG, &endless(&pids));
    for id in 0..40 {
        aloud.speak(id, SUMMARY).unwrap();
        thread::sleep(Duration::from_micros(id * 400));
        aloud.silence();
        assert_eq!(ended(&reports), (id, Ok(())));
        aloud.accept(id);
    }
    assert!(reports.try_recv().is_err());
    for process in fs::read_to_string(pids).unwrap_or_default().lines() {
        assert!(!alive(process), "{process}");
    }
}

#[test]
fn a_reading_that_is_stopped_while_it_starts_never_gets_its_text() {
    let folder = Folder::new();
    let said = folder.0.join("said");
    let program = folder.program("say", &format!("cat > {said:?}"));
    let turn = Turn::default();
    turn.stop();
    assert_eq!(read(&program, SUMMARY, LONG, &turn), Ok(()));
    assert!(!said.exists());

    // Here the process already exists when the stop is seen.
    let child = start(&program).unwrap();
    let process = child.id().to_string();
    assert_eq!(turn.follow(child, SUMMARY, LONG), Ok(()));
    assert!(!alive(&process));
    assert_eq!(fs::read_to_string(said).unwrap_or_default(), "");
}

#[test]
fn another_reading_replaces_the_current_one() {
    let folder = Folder::new();
    let [pid, said] = ["pid", "said"].map(|name| folder.0.join(name));
    let first = format!("[ $text = first ] && echo $$ > {pid:?} && exec sleep 60");
    let body = format!("text=$(cat); {first}; echo $text > {said:?}");
    let (mut aloud, reports) = reader(&folder, LONG, &body);
    aloud.speak(1, "first").unwrap();
    let process = running(&pid);
    aloud.speak(2, "second").unwrap();
    let mut both = [ended(&reports), ended(&reports)];
    both.sort();
    assert_eq!(both, [(1, Ok(())), (2, Ok(()))]);
    assert!(!alive(&process));
    assert_eq!(fs::read_to_string(&said).unwrap(), "second\n");

    // The late report of the first one does not make the second one's number free again.
    aloud.accept(1);
    assert!(aloud.speak(2, "third").is_err());
    aloud.accept(2);
    aloud.speak(2, "third").unwrap();
    assert_eq!(ended(&reports), (2, Ok(())));
    assert_eq!(fs::read_to_string(&said).unwrap(), "third\n");
}

#[test]
fn a_refused_text_still_ends_the_current_reading() {
    let folder = Folder::new();
    let pid = folder.0.join("pid");
    let (mut aloud, reports) = reader(&folder, LONG, &endless(&pid));
    aloud.speak(1, SUMMARY).unwrap();
    let process = running(&pid);
    assert!(aloud.speak(2, "[[volm 1]]").is_err());
    assert_eq!(ended(&reports), (1, Ok(())));
    assert!(!alive(&process));
    assert!(reports.try_recv().is_err());
}

#[test]
fn every_failure_is_one_sentence_without_the_text() {
    let folder = Folder::new();
    let pid = folder.0.join("pid");
    let endless = endless(&pid);
    for (body, limit, sentence) in [
        ("cat > /dev/null; exit 3", LONG, FAILED),
        ("exit 3", LONG, FAILED),
        ("cat > /dev/null; kill -9 $$", LONG, FAILED),
        (endless.as_str(), Duration::from_millis(500), TOO_LONG),
    ] {
        let (mut aloud, reports) = reader(&folder, limit, body);
        aloud.speak(1, SUMMARY).unwrap();
        assert_eq!(ended(&reports), (1, Err(sentence.into())), "{body}");
    }
    for process in fs::read_to_string(pid).unwrap_or_default().lines() {
        assert!(!alive(process));
    }

    let (mut aloud, reports) = reader(&folder, LONG, "");
    aloud.set_program(Some(folder.0.join("missing")));
    aloud.speak(1, SUMMARY).unwrap();
    assert_eq!(ended(&reports), (1, Err(FAILED.into())));
}

#[test]
fn leaving_ends_the_reading_and_allows_no_other() {
    let folder = Folder::new();
    let pid = folder.0.join("pid");
    let (mut aloud, reports) = reader(&folder, LONG, &endless(&pid));
    aloud.speak(1, SUMMARY).unwrap();
    let process = running(&pid);
    aloud.set_program(None);
    assert_eq!(ended(&reports), (1, Ok(())));
    assert!(!alive(&process));
    assert!(!aloud.available());
    assert_eq!(aloud.speak(2, SUMMARY), Err(UNAVAILABLE.into()));

    fs::remove_file(&pid).unwrap();
    let (mut aloud, reports) = reader(&folder, LONG, &endless(&pid));
    aloud.speak(1, SUMMARY).unwrap();
    let process = running(&pid);
    drop(aloud);
    assert_eq!(ended(&reports), (1, Ok(())));
    assert!(!alive(&process));
}

/// Answers of the port that matter here, in words.
fn told(event: Event<Ticket>) -> Option<String> {
    match event {
        Event::Spoken { id, result } => Some(format!("spoken {id} {result:?}")),
        Event::Speech { id, event } => Some(match event {
            Speech::Listening => format!("listening {id}"),
            Speech::Partial(_) => format!("partial {id}"),
            Speech::Final(_) => format!("final {id}"),
            Speech::Failed(_) => format!("failed {id}"),
        }),
        _ => None,
    }
}

struct App {
    live: Live,
    messages: async_channel::Receiver<Message>,
    seen: Vec<String>,
}

impl App {
    fn until(&mut self, what: &str, holds: impl Fn(&Live, &[String]) -> bool) {
        until(what, || {
            while let Ok(message) = self.messages.try_recv() {
                let (events, _) = self.live.handle(message);
                self.seen.extend(events.into_iter().filter_map(told));
            }
            holds(&self.live, &self.seen)
        });
    }

    fn sees(&mut self, what: &str) {
        self.until(what, |_, seen| seen.iter().any(|event| event == what));
    }
}

/// It hears nothing, and ends when the person releases the button.
const DICTATION: &str = r#"case $1 in
probe) echo '{"type":"ready"}' ;;
listen)
  echo '{"type":"listening"}'
  dd bs=1 count=1 > /dev/null 2>&1
  echo '{"type":"unavailable","reason":"silence"}' ;;
esac"#;

#[test]
fn dictation_and_reading_aloud_never_overlap() {
    let folder = Folder::new();
    let pid = folder.0.join("pid");
    let helper = folder.program("StudioDictation", DICTATION);
    let say = folder.program("say", &endless(&pid));
    let host = Host {
        home: folder.0.clone(),
        program: None,
    };
    let own = folder.0.join("app");
    let (mut live, messages) = Live::open(host, own, Some(helper), Limits::HELPER).unwrap();
    live.set_reader(Some(say));
    let mut app = App {
        live,
        messages,
        seen: Vec::new(),
    };
    app.live.begin();
    app.until("dictation is ready", |live, _| {
        live.microphone() == Microphone::Ready
    });
    assert!(app.live.can_speak());
    // Opening the app reads nothing.
    assert!(!pid.exists());

    app.live.speak(1, SUMMARY).unwrap();
    let process = running(&pid);
    app.live.start_listening(2).unwrap();
    assert!(app.live.speak(3, SUMMARY).is_err());
    app.sees("spoken 1 Ok(())");
    assert!(!alive(&process));
    app.sees("listening 2");
    assert!(app.live.speak(3, SUMMARY).is_err());
    app.live.stop_listening(2);
    app.sees("failed 2");

    fs::remove_file(&pid).unwrap();
    app.live.speak(4, SUMMARY).unwrap();
    let process = running(&pid);
    app.live.silence();
    app.sees("spoken 4 Ok(())");
    assert!(!alive(&process));

    fs::remove_file(&pid).unwrap();
    app.live.speak(5, SUMMARY).unwrap();
    let process = running(&pid);
    app.live.close();
    app.sees("spoken 5 Ok(())");
    assert!(!alive(&process));
    assert!(!app.live.can_speak());
    assert!(app.live.speak(6, SUMMARY).is_err());
    assert_eq!(app.seen.len(), 5, "{:?}", app.seen);
}
