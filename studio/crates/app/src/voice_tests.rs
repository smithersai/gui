use std::fs;
use std::sync::mpsc::Receiver;

use super::*;
use crate::testing::{Folder, until};

const QUICK: Limits = Limits {
    probe: Duration::from_millis(1500),
    allow: Duration::from_millis(1500),
    listen: Duration::from_millis(3000),
    finish: Duration::from_millis(1500),
    exit: Duration::from_millis(500),
};

/// `$1` is the action. `wait_s` reads one byte and succeeds only for `s`.
const PRELUDE: &str =
    "wait_s() { [ \"$(dd bs=1 count=1 2>/dev/null)\" = s ]; }\nsay() { echo \"$1\"; }\n";

fn voice(folder: &Folder, body: &str) -> (Voice, Receiver<Report>) {
    let helper = folder.program("StudioDictation", &format!("{PRELUDE}{body}"));
    let (sender, reports) = mpsc::channel();
    let report = move |report| drop(sender.send(report));
    (Voice::new(Some(helper), QUICK, Arc::new(report)), reports)
}

fn next(voice: &mut Voice, reports: &Receiver<Report>) -> Option<Option<(u64, Speech)>> {
    let report = reports
        .recv_timeout(Duration::from_secs(10))
        .expect("a report");
    voice.accept(report)
}

fn probed(folder: &Folder, body: &str) -> Microphone {
    let (mut voice, reports) = voice(folder, body);
    voice.probe();
    next(&mut voice, &reports);
    voice.microphone()
}

/// Words, or the sentence of the failure, with every partial before it.
fn heard(voice: &mut Voice, reports: &Receiver<Report>) -> (Vec<String>, Result<String, String>) {
    let mut partials = Vec::new();
    loop {
        match next(voice, reports).flatten().expect("speech").1 {
            Speech::Listening => partials.push("listening".into()),
            Speech::Partial(text) => partials.push(text),
            Speech::Final(text) => return (partials, Ok(text)),
            Speech::Failed(text) => return (partials, Err(text)),
        }
    }
}

const LISTEN: &str = r#"case $1 in probe) say '{"type":"ready"}';; listen)"#;

fn listening(folder: &Folder, body: &str) -> (Voice, Receiver<Report>) {
    let (mut voice, reports) = voice(folder, &format!("{LISTEN} {body};; esac"));
    voice.probe();
    next(&mut voice, &reports);
    assert!(voice.microphone() == Microphone::Ready);
    (voice, reports)
}

#[test]
fn a_probe_tells_what_this_mac_can_do_and_never_opens_the_microphone() {
    let folder = Folder::new();
    let log = folder.0.join("actions");
    let body = |line: &str| format!("echo $1 >> {log:?}; say '{line}'");
    assert!(probed(&folder, &body(r#"{"type":"ready"}"#)) == Microphone::Ready);
    assert!(probed(&folder, &body(r#"{"type":"available"}"#)) == Microphone::NeedsPermission);
    assert!(matches!(
        probed(&folder, &body(r#"{"type":"unavailable","reason":"microphone"}"#)),
        Microphone::Denied(text) if text.contains("System Settings")
    ));
    assert!(matches!(
        probed(&folder, &body(r#"{"type":"unavailable","reason":"unsupported"}"#)),
        Microphone::Unavailable(text) if text.contains("on the device")
    ));
    assert_eq!(fs::read_to_string(log).unwrap(), "probe\n".repeat(4));
}

#[test]
fn a_helper_that_breaks_the_protocol_is_not_trusted() {
    let folder = Folder::new();
    for body in [
        "exit 0",
        "say ready",
        r#"say '{"type":"ready"}'; exit 1"#,
        r#"say '{"type":"ready","extra":1}'"#,
        r#"say '{"type":"listening"}'"#,
        r#"printf '{"type":"ready"}'"#,
        r#"say '{"type":"ready"}'; sleep 20"#,
        "sleep 20",
    ] {
        let expected = "The dictation helper did not answer correctly.";
        assert!(
            matches!(probed(&folder, body), Microphone::Unavailable(text) if text == expected),
            "{body}"
        );
    }
    let (sender, reports) = mpsc::channel();
    let mut none = Voice::new(
        None,
        QUICK,
        Arc::new(move |report| drop(sender.send(report))),
    );
    none.probe();
    assert!(none.allow().is_err() && none.listen(1).is_err() && reports.try_recv().is_err());
}

#[test]
fn permission_is_asked_once_and_a_grant_records_nothing() {
    let folder = Folder::new();
    let log = folder.0.join("actions");
    let (mut voice, reports) = voice(
        &folder,
        &format!(
            r#"echo $1 >> {log:?}; case $1 in probe) say '{{"type":"available"}}';; *) say '{{"type":"ready"}}';; esac"#
        ),
    );
    voice.probe();
    next(&mut voice, &reports);
    assert!(voice.listen(1).is_err());
    voice.allow().unwrap();
    voice.allow().unwrap();
    assert!(voice.microphone() == Microphone::Requesting);
    next(&mut voice, &reports);
    assert!(voice.microphone() == Microphone::Ready);
    assert_eq!(fs::read_to_string(log).unwrap(), "probe\nallow\n");
}

#[test]
fn released_words_arrive_after_the_helper_has_ended() {
    let folder = Folder::new();
    let gone = folder.0.join("gone");
    let (mut voice, reports) = listening(
        &folder,
        &format!(
            r#"say '{{"type":"listening"}}'; say '{{"type":"partial","text":"open"}}'
               wait_s && say '{{"type":"ending"}}' && say '{{"type":"final","text":"open the file"}}'
               sleep 0.1; touch {gone:?}"#
        ),
    );
    voice.listen(7).unwrap();
    assert!(voice.listen(8).is_err());
    assert!(matches!(
        next(&mut voice, &reports),
        Some(Some((7, Speech::Listening)))
    ));
    // Another recording's release changes nothing.
    voice.stop(6);
    voice.stop(7);
    voice.stop(7);
    let (partials, words) = heard(&mut voice, &reports);
    assert_eq!(
        (partials, words),
        (vec!["open".into()], Ok("open the file".into()))
    );
    assert!(gone.exists());
    voice.listen(8).unwrap();
}

#[test]
fn every_failure_is_one_sentence_and_never_final_words() {
    let folder = Folder::new();
    let early = "Dictation ended early. Try again.";
    let heading = r#"say '{"type":"listening"}'; say '{"type":"partial","text":"half"}'"#;
    for (body, sentence) in [
        (
            r#"wait_s; say '{"type":"unavailable","reason":"silence"}'"#,
            "No speech was heard.",
        ),
        ("exit 0", early),
        ("kill -9 $$", early),
        ("say nonsense", early),
        (r#"say '{"type":"final","text":" "}'"#, early),
        (r#"say '{"type":"final","text":"words"}'; exit 74"#, early),
        (r#"say '{"type":"final","text":"words"}'; sleep 20"#, early),
        (r#"say '{"type":"ready"}'"#, early),
        // It ignores the release, so this side ends the wait.
        (
            "wait_s; exec sleep 20",
            "Dictation took too long. Speak for less than 50 seconds.",
        ),
    ] {
        let (mut voice, reports) = listening(&folder, &format!("{heading}; {body}"));
        voice.listen(1).unwrap();
        voice.stop(1);
        let (partials, words) = heard(&mut voice, &reports);
        assert_eq!(words, Err(sentence.into()), "{body}");
        assert_eq!(partials, ["listening", "half"], "{body}");
    }
}

#[test]
fn leaving_ends_the_helper_and_drops_its_words() {
    let folder = Folder::new();
    let pid = folder.0.join("pid");
    let (mut voice, reports) = listening(
        &folder,
        &format!(r#"echo $$ > {pid:?}; say '{{"type":"listening"}}'; exec sleep 60"#),
    );
    voice.listen(3).unwrap();
    next(&mut voice, &reports);
    let id = fs::read_to_string(&pid).unwrap();
    voice.close();
    let alive = || {
        Command::new("/bin/kill")
            .args(["-0", id.trim()])
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .success()
    };
    until("the helper is gone", || !alive());
    let late = reports.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(voice.accept(late).is_none());
}
