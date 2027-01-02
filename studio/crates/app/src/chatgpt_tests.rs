use std::fs;

use serde_json::{Value, json};

use super::*;
use crate::Program;
use crate::testing::Folder;

const BASE: &str = "0123456789abcdef0123456789abcdef01234567";
const NOW: u64 = 1_800_000_000_000;
const COMMAND: &str = r"codex mcp add smithers-studio -- '/Ada'\''s Studio/bun' --cwd=/ --no-env-file --no-install '/Ada'\''s Studio/main.js' voice-mcp --home '/Studio home'";

fn host() -> Host {
    Host {
        home: "/Studio home".into(),
        program: Some(Program {
            bun: "/Ada's Studio/bun".into(),
            entry: "/Ada's Studio/main.js".into(),
        }),
    }
}

fn target() -> Target {
    Target {
        repository: "orchard".into(),
        route: "builder".into(),
        base: BASE.into(),
        focus: None,
    }
}

fn focused() -> Target {
    Target {
        focus: Some(Subject {
            task: "task-7".into(),
            revision: 3,
        }),
        ..target()
    }
}

/// The request that every host knows.
fn allow_an_hour(target: Target) -> Request {
    Request::Open(target, Life::Hour)
}

fn off() -> Value {
    json!({
        "active":false, "repository":null, "model":null,
        "base":null, "expiresAt":null, "connect":COMMAND
    })
}

fn on() -> Value {
    json!({
        "active":true, "repository":"orchard", "model":"builder",
        "base":BASE, "expiresAt": NOW + 3_600_000, "connect":COMMAND
    })
}

fn answer(request: &Request, body: &Value) -> Option<Status> {
    let now = UNIX_EPOCH + Duration::from_millis(NOW);
    decode(&host(), request, false, body.to_string().as_bytes(), now)
}

fn inspected(body: &Value) -> Option<Status> {
    let now = UNIX_EPOCH + Duration::from_millis(NOW);
    let bytes = body.to_string();
    decode(&host(), &Request::Status, true, bytes.as_bytes(), now)
}

#[test]
fn only_a_matching_grant_or_confirmed_revocation_counts() {
    let open = allow_an_hour(target());
    let granted = answer(&open, &on()).unwrap();
    let grant = granted.grant.unwrap();
    assert_eq!(grant.target, target());
    assert_eq!(
        grant.expires,
        UNIX_EPOCH + Duration::from_millis(NOW + 3_600_000)
    );
    assert_eq!(granted.connect, COMMAND);
    assert!(answer(&Request::Status, &on()).is_some());
    assert!(answer(&Request::Close, &off()).unwrap().grant.is_none());
    assert!(answer(&open, &off()).is_none());
    assert!(answer(&Request::Close, &on()).is_none());
    for (key, value) in [
        ("base", json!("1".repeat(40))),
        ("repository", json!("elsewhere")),
        ("model", json!("another")),
        ("expiresAt", json!(NOW)),
        ("expiresAt", json!(NOW + 3_600_001)),
    ] {
        let mut row = on();
        row[key] = value;
        assert!(answer(&open, &row).is_none(), "{key}");
    }
}

#[test]
fn the_chosen_time_reaches_the_host_and_a_longer_grant_is_never_shown() {
    for (life, suffix, minutes) in [
        (Life::Quarter, "+15m", 15),
        (Life::Half, "+30m", 30),
        (Life::Hour, "", 60),
    ] {
        for (target, name) in [(target(), "voice-open"), (focused(), "voice-focus")] {
            let request = Request::Open(target.clone(), life);
            let command = voice_command(&host(), &request, false).unwrap();
            let words: Vec<_> = command.get_args().map(|s| s.to_str().unwrap()).collect();
            let base = format!("{BASE}{suffix}");
            assert_eq!(words[4..8], [name, "orchard", "builder", base.as_str()]);

            let mut row = on();
            if let Some(focus) = &target.focus {
                row["focus"] = json!({"task": focus.task, "revision": focus.revision});
            }
            row["expiresAt"] = (NOW + minutes * 60_000).into();
            let grant = answer(&request, &row).unwrap().grant.unwrap();
            assert_eq!(grant.target, target);
            row["expiresAt"] = (NOW + minutes * 60_000 + 1).into();
            assert!(answer(&request, &row).is_none(), "{suffix}");
        }
    }
}

#[test]
fn focused_access_requires_the_exact_task_and_opening_revision() {
    let open = allow_an_hour(focused());
    let mut row = on();
    row["focus"] = json!({"task":"task-7", "revision":3});
    for request in [&open, &Request::Status] {
        assert_eq!(
            answer(request, &row).unwrap().grant.unwrap().target,
            focused()
        );
    }
    assert!(answer(&open, &on()).is_none());
    assert!(answer(&allow_an_hour(target()), &row).is_none());
    assert!(answer(&Request::Close, &row).is_none());
    let mut closed = off();
    closed["focus"] = row["focus"].clone();
    assert!(answer(&Request::Status, &closed).is_none());
    assert!(answer(&Request::Close, &closed).is_none());
    for other in [
        json!({"task":"task-8", "revision":3}),
        json!({"task":"task-7", "revision":4}),
    ] {
        row["focus"] = other;
        assert!(answer(&open, &row).is_none());
    }
    for invalid in [
        Value::Null,
        json!(["task-7", 3]),
        json!({"task":"task-7@3", "revision":3}),
        json!({"task":"constructor", "revision":3}),
        json!({"task":"task-7"}),
        json!({"task":"task-7", "revision":"3"}),
        json!({"task":"task-7", "revision":0}),
        json!({"task":"task-7", "revision":studio_wire::MAX_INTEGER + 1}),
        json!({"task":"task-7", "revision":3, "extra":true}),
    ] {
        row["focus"] = invalid;
        assert!(answer(&Request::Status, &row).is_none(), "{row}");
    }
}

fn invalid_cloud_digests() -> [String; 9] {
    [
        String::new(),
        "a".repeat(63),
        "a".repeat(65),
        "F".repeat(64),
        format!("{}g", "a".repeat(63)),
        format!("{}\n", "a".repeat(63)),
        format!("{}é", "a".repeat(62)),
        format!("{}\0", "a".repeat(63)),
        "--home".into(),
    ]
}

#[test]
fn cloud_commands_require_a_wire_subject_lowercase_digests_and_absolute_paths() {
    let subject = focused().focus.unwrap();
    let digest = "0123456789abcdef".repeat(4);
    let now = UNIX_EPOCH + Duration::from_millis(NOW);
    let expires = now + Duration::from_secs(3600);
    let command = |host: &Host, subject: &Subject, digest: &str| {
        cloud_command(host, subject, expires, digest, CloudAction::Preview, now)
    };
    assert!(command(&host(), &subject, &digest).is_some());
    for invalid in invalid_cloud_digests() {
        assert!(command(&host(), &subject, &invalid).is_none());
        let share = CloudAction::Share(&invalid);
        assert!(cloud_command(&host(), &subject, expires, &digest, share, now).is_none());
    }
    for task in ["", "--home", "a/b", "constructor", "prototype"] {
        let mut invalid = subject.clone();
        invalid.task = task.into();
        assert!(command(&host(), &invalid, &digest).is_none());
    }
    for revision in [0, studio_wire::MAX_INTEGER + 1] {
        let mut invalid = subject.clone();
        invalid.revision = revision;
        assert!(command(&host(), &invalid, &digest).is_none());
    }
    let mut invalid = host();
    invalid.home = "home".into();
    assert!(command(&invalid, &subject, &digest).is_none());
    let mut invalid = host();
    invalid.program.as_mut().unwrap().entry = "main.js".into();
    assert!(command(&invalid, &subject, &digest).is_none());
    let mut invalid = host();
    invalid.program.as_mut().unwrap().bun = "bun".into();
    assert!(command(&invalid, &subject, &digest).is_none());
    invalid.program = None;
    assert!(command(&invalid, &subject, &digest).is_none());
}

#[test]
fn cloud_preview_accepts_only_one_exit_and_a_valid_ticket() {
    let now = UNIX_EPOCH + Duration::from_millis(NOW);
    let expires = now + Duration::from_secs(900);
    let parse = |row: Value| decode_preview(&serde_json::to_vec(&row).unwrap(), expires, now);
    let ticket = "0123456789abcdef".repeat(4);
    for code in [0, 1, 123] {
        let preview = parse(json!({"code":code, "ticket":ticket})).unwrap();
        assert_eq!(preview.code, code);
        assert_eq!(preview.ticket, ticket);
    }
    for code in [
        json!(-1),
        json!(124),
        json!(256),
        json!(0.5),
        json!("0"),
        json!(true),
        Value::Null,
    ] {
        assert!(parse(json!({"code":code, "ticket":ticket})).is_none());
    }
    for invalid in invalid_cloud_digests() {
        assert!(parse(json!({"code":0, "ticket":invalid})).is_none());
    }
    for invalid in [
        json!([0, ticket]),
        json!({"code":0}),
        json!({"ticket":ticket}),
        json!({"code":0, "ticket":null}),
        json!({"code":0, "ticket":ticket, "extra":true}),
    ] {
        assert!(parse(invalid).is_none());
    }
    let valid = json!({"code":0, "ticket":ticket}).to_string();
    for invalid in [
        format!("{valid}\n{valid}"),
        valid.replacen('{', r#"{"code":0,"#, 1),
        valid.replacen('{', r#"{"ticket":"bad","#, 1),
    ] {
        assert!(decode_preview(invalid.as_bytes(), expires, now).is_none());
    }
    assert!(decode_preview(valid.as_bytes(), expires, expires).is_none());
}

#[test]
fn cloud_commands_never_round_or_send_a_lapsed_grant() {
    let subject = focused().focus.unwrap();
    let digest = "0123456789abcdef".repeat(4);
    let now = UNIX_EPOCH + Duration::from_millis(NOW);
    for expires in [
        now - Duration::from_millis(1),
        now,
        now + Duration::from_micros(1500),
        now + Duration::from_millis(3_600_001),
    ] {
        for action in [CloudAction::Preview, CloudAction::Share(&digest)] {
            assert!(cloud_command(&host(), &subject, expires, &digest, action, now).is_none());
        }
    }
    let mut row = on();
    row["focus"] = json!({"task":"task-7", "revision":1});
    let bytes = serde_json::to_vec(&row).unwrap();
    let expires = now + Duration::from_secs(3600);
    // Still valid when dispatched, expired just as the answer arrived.
    let action = CloudAction::Share(&digest);
    assert!(cloud_command(&host(), &subject, expires, &digest, action, now).is_some());
    assert!(!share_confirmed(
        &host(),
        &subject,
        expires,
        &bytes,
        expires
    ));
}

#[test]
fn cloud_share_requires_a_live_trusted_grant_on_the_same_task() {
    let subject = focused().focus.unwrap();
    let now = UNIX_EPOCH + Duration::from_millis(NOW);
    let expires = now + Duration::from_secs(3600);
    let confirmed = |row: &Value| {
        let bytes = serde_json::to_vec(row).unwrap();
        share_confirmed(&host(), &subject, expires, &bytes, now)
    };
    assert!(!confirmed(&off()));
    assert!(!confirmed(&on()));
    let mut row = on();
    for revision in [1, 3] {
        row["focus"] = json!({"task":"task-7", "revision":revision});
        assert!(confirmed(&row));
    }
    for (key, value) in [
        ("active", json!(false)),
        ("focus", Value::Null),
        ("focus", json!({"task":"task-8", "revision":3})),
        ("focus", json!({"task":"task-7", "revision":4})),
        ("focus", json!({"task":"task-7", "revision":0})),
        (
            "connect",
            json!(COMMAND.replace("/Studio home", "/Elsewhere")),
        ),
        ("repository", json!("other.repo")),
        ("model", json!("a".repeat(41))),
        ("base", json!(BASE.to_uppercase())),
        ("expiresAt", json!(NOW)),
        ("expiresAt", json!(NOW + 3_600_001)),
        ("statusChecked", json!(false)),
        ("manualCloud", json!({"code":0})),
    ] {
        let mut invalid = row.clone();
        invalid[key] = value;
        assert!(!confirmed(&invalid), "{key}");
    }
    for key in [
        "active",
        "repository",
        "model",
        "base",
        "connect",
        "expiresAt",
        "focus",
    ] {
        let mut missing = row.clone();
        missing.as_object_mut().unwrap().remove(key);
        assert!(!confirmed(&missing), "{key}");
    }
}

#[test]
fn no_ambiguous_status_or_untrusted_clipboard_text() {
    for command in [
        COMMAND.replace("/Studio home", "/Elsewhere"),
        COMMAND.replace("voice-mcp", "serve"),
        COMMAND.replace("--cwd=/ --no-env-file ", ""),
        COMMAND.replace("--cwd=/", "--cwd=/project"),
        COMMAND.replace("--no-env-file ", ""),
        format!("{COMMAND}; echo extra"),
        format!("{COMMAND}\n"),
        COMMAND.replace("'/Studio home'", "/Studio home"),
    ] {
        let mut row = off();
        row["connect"] = command.into();
        assert!(answer(&Request::Status, &row).is_none());
    }
    let mut row = off();
    row.as_object_mut().unwrap().remove("base");
    assert!(answer(&Request::Status, &row).is_none());
    let mut row = off();
    row["model"] = "extra".into();
    assert!(answer(&Request::Status, &row).is_none());
    let extra = format!("{}\n{}", off(), on());
    let bytes = extra.as_bytes();
    assert!(decode(&host(), &Request::Status, false, bytes, UNIX_EPOCH).is_none());
}

#[test]
fn only_an_inspection_of_active_access_reports_a_status_check() {
    let open = allow_an_hour(target());
    for request in [&open, &Request::Status] {
        let grant = answer(request, &on()).unwrap().grant.unwrap();
        assert_eq!(grant.status_checked, None);
    }
    assert!(inspected(&off()).unwrap().grant.is_none());
    for checked in [true, false] {
        let mut row = on();
        row["statusChecked"] = checked.into();
        let grant = inspected(&row).unwrap().grant.unwrap();
        assert_eq!(grant.status_checked, Some(checked));
        assert_eq!(grant.target, target());
        for request in [&open, &Request::Status, &Request::Close] {
            assert!(answer(request, &row).is_none());
        }
        row["expiresAt"] = NOW.into();
        assert!(inspected(&row).is_none());
        let mut row = off();
        row["statusChecked"] = checked.into();
        assert!(inspected(&row).is_none());
        assert!(answer(&Request::Close, &row).is_none());
    }
    assert!(inspected(&on()).is_none());
    for invalid in [Value::Null, json!("true"), json!(1), json!([true])] {
        let mut row = on();
        row["statusChecked"] = invalid;
        assert!(inspected(&row).is_none(), "{row}");
    }
    let twice = r#"{"statusChecked":true,"statusChecked":false,"#;
    let twice = on().to_string().replacen('{', twice, 1);
    let now = UNIX_EPOCH + Duration::from_millis(NOW);
    assert!(decode(&host(), &Request::Status, true, twice.as_bytes(), now).is_none());
}

fn voice_fixture(folder: &Folder) -> (Host, String) {
    let body = r#"
        [ "$PWD" = "/" ] || exit 2
        for home in "$@"; do :; done
        printf '%s\n' "$@" > "$home/words"
        printf '%s\n' "$5" >> "$home/calls"
        if [ "$5" = voice-share-cloud ]; then
            [ "${10}" = "$(/bin/cat "$home/ticket")" ] || exit 1
        fi
        /bin/cat "$home/reply"
        if [ -e "$home/fail" ]; then exit 1; fi
    "#;
    let bun = folder.program("bun", body);
    let home = folder.0.join("Studio Home");
    fs::create_dir(&home).unwrap();
    let host = Host {
        home: home.clone(),
        program: Some(Program {
            bun: bun.clone(),
            entry: "/Studio App/main.js".into(),
        }),
    };
    let connect = format!(
        "codex mcp add smithers-studio -- '{}' --cwd=/ --no-env-file --no-install '/Studio App/main.js' voice-mcp --home '{}'",
        bun.display(),
        home.display()
    );
    (host, connect)
}

fn cloud_reply<T>(mut reply: Pin<Box<dyn Future<Output = T>>>) -> T {
    use std::task::{Context, Poll, Waker};

    let mut result = None;
    crate::testing::until("the Cloud reply", || {
        if let Poll::Ready(value) = reply.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
            result = Some(value);
        }
        result.is_some()
    });
    result.unwrap()
}

#[test]
fn cloud_share_uses_only_the_reviewed_ticket_and_never_retries_a_replacement_grant() {
    let folder = Folder::new();
    let (host, connect) = voice_fixture(&folder);
    let home = &host.home;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    let ms = now.as_millis() as u64 + 900_000;
    let expires = UNIX_EPOCH + Duration::from_millis(ms);
    let subject = focused().focus.unwrap();
    let digest = "0123456789abcdef".repeat(4);
    let ticket = "cd".repeat(32);
    let cloud = host.cloud().unwrap();
    let preview = || cloud_reply(cloud.preview(subject.clone(), expires, digest.clone()));
    let output = json!({"code":11, "ticket":ticket});
    fs::write(home.join("reply"), output.to_string()).unwrap();
    fs::write(home.join("fail"), "").unwrap();
    assert!(preview().is_none());
    fs::remove_file(home.join("fail")).unwrap();
    let reviewed = preview().unwrap();
    assert_eq!(reviewed.code, 11);
    assert_eq!(reviewed.ticket, ticket);
    assert_eq!(
        fs::read_to_string(home.join("words")).unwrap(),
        format!(
            "--cwd=/\n--no-env-file\n--no-install\n/Studio App/main.js\nvoice-preview-cloud\ntask-7\n3\n{digest}\n{ms}\n--home\n{}\n",
            home.display()
        ),
    );
    assert_eq!(
        fs::read_to_string(home.join("calls")).unwrap(),
        "voice-preview-cloud\nvoice-preview-cloud\n"
    );

    let mut row = on();
    row["connect"] = connect.into();
    row["focus"] = json!({"task":"task-7", "revision":1});
    row["expiresAt"] = ms.into();
    fs::write(home.join("reply"), row.to_string()).unwrap();
    fs::write(home.join("ticket"), &ticket).unwrap();
    let share = || {
        cloud_reply(cloud.share(
            subject.clone(),
            expires,
            digest.clone(),
            reviewed.ticket.clone(),
        ))
    };
    assert!(share());
    assert_eq!(
        fs::read_to_string(home.join("words")).unwrap(),
        format!(
            "--cwd=/\n--no-env-file\n--no-install\n/Studio App/main.js\nvoice-share-cloud\ntask-7\n3\n{digest}\n{ms}\n{ticket}\n--home\n{}\n",
            home.display()
        ),
    );
    fs::write(home.join("fail"), "").unwrap();
    assert!(!share());
    fs::remove_file(home.join("fail")).unwrap();
    // Same task, revision, and expiry, but another session now holds access.
    fs::write(home.join("ticket"), "ef".repeat(32)).unwrap();
    fs::write(home.join("calls"), "").unwrap();
    assert!(!share());
    assert_eq!(
        fs::read_to_string(home.join("calls")).unwrap(),
        "voice-share-cloud\n"
    );

    fs::write(home.join("ticket"), &ticket).unwrap();
    for replacement in [ms - 1, ms + 1] {
        row["expiresAt"] = replacement.into();
        fs::write(home.join("reply"), row.to_string()).unwrap();
        assert!(!share());
    }
}

#[test]
fn uses_the_trusted_program_from_root_without_shell_interpolation_or_env_files() {
    let folder = Folder::new();
    let (host, connect) = voice_fixture(&folder);
    let home = &host.home;
    let mut row = off();
    row["connect"] = connect.into();
    fs::write(home.join("reply"), row.to_string()).unwrap();
    for (request, name) in [
        (Request::Status, "voice-inspect"),
        (Request::Close, "voice-close"),
    ] {
        assert!(run(&host, &request, LIMIT).unwrap().grant.is_none());
        assert_eq!(
            fs::read_to_string(home.join("words")).unwrap(),
            format!(
                "--cwd=/\n--no-env-file\n--no-install\n/Studio App/main.js\n{name}\n--home\n{}\n",
                home.display()
            ),
        );
    }
    fs::write(home.join("fail"), "").unwrap();
    assert!(run(&host, &Request::Status, LIMIT).is_none());
    fs::remove_file(home.join("fail")).unwrap();
    // An inactive response never confirms a grant, even with exit status zero.
    assert!(run(&host, &allow_an_hour(focused()), LIMIT).is_none());
    assert_eq!(
        fs::read_to_string(home.join("words")).unwrap(),
        format!(
            "--cwd=/\n--no-env-file\n--no-install\n/Studio App/main.js\nvoice-focus\norchard\nbuilder\n{BASE}\ntask-7\n3\n--home\n{}\n",
            home.display()
        ),
    );
    let mut target = target();
    target.repository = "dir; exit 7".into();
    assert!(run(&host, &allow_an_hour(target), LIMIT).is_none());
    assert_eq!(
        fs::read_to_string(home.join("words")).unwrap(),
        format!(
            "--cwd=/\n--no-env-file\n--no-install\n/Studio App/main.js\nvoice-open\ndir; exit 7\nbuilder\n{BASE}\n--home\n{}\n",
            home.display()
        ),
    );
}

#[test]
fn falls_back_to_plain_status_only_when_inspection_is_unsupported() {
    let folder = Folder::new();
    let home = &folder.0;
    let body = r#"
        for home in "$@"; do :; done
        echo "$5" >> "$home/calls"
        if [ "$5" = voice-status ]; then
            if [ -e "$home/refuse" ]; then exit 2; fi
            if [ -e "$home/slow" ]; then /bin/sleep 0.3; fi
            exec /bin/cat "$home/status"
        fi
        . "$home/script"
    "#;
    let bun = folder.program("bun", body);
    let mut row = on();
    row["connect"] = format!(
        "codex mcp add smithers-studio -- '{}' --cwd=/ --no-env-file --no-install /entry.js voice-mcp --home '{}'",
        bun.display(),
        home.display()
    )
    .into();
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    row["expiresAt"] = (now.as_millis() as u64 + 1_800_000).into();
    fs::write(home.join("status"), row.to_string()).unwrap();
    let host = Host {
        home: home.clone(),
        program: Some(Program {
            bun,
            entry: "/entry.js".into(),
        }),
    };
    let ask = |request: &Request, script: &str, limit: Duration| {
        fs::write(home.join("script"), script).unwrap();
        fs::write(home.join("calls"), "").unwrap();
        let status = run(&host, request, limit);
        (status, fs::read_to_string(home.join("calls")).unwrap())
    };

    // An old command line and an old running host look the same. Only the code counts, so
    // the message can say anything and be longer than a pipe holds.
    let old = "echo Usage >&2; exit 2";
    let noisy = "/usr/bin/head -c 200000 /dev/zero >&2; exit 2";
    for script in [old, noisy, "exit 2"] {
        let (status, calls) = ask(&Request::Status, script, LIMIT);
        let grant = status.unwrap().grant.unwrap();
        assert_eq!(grant.target, target());
        assert_eq!(grant.status_checked, None);
        assert_eq!(calls, "voice-inspect\nvoice-status\n");
    }
    // An earlier command line said this for an old host. The words never decide.
    let words = "echo 'Name a repository, a model and the full base commit exactly as Studio lists them.' >&2; exit 1";
    for script in [
        words,
        "exit 1",
        "echo 'Studio did not confirm this.' >&2; exit 1",
        "echo Usage >&2; exit 1",
        "exit 3",
        "kill -9 $$",
        "exit 0",
        "echo '{}'",
        r"printf '{\377'",
        "echo '{}'; exit 2",
        "echo; exit 2",
        // Active access without the required field.
        r#"/bin/cat "$home/status""#,
    ] {
        let (status, calls) = ask(&Request::Status, script, LIMIT);
        assert!(status.is_none(), "{script}");
        assert_eq!(calls, "voice-inspect\n", "{script}");
    }
    for (request, name) in [
        (allow_an_hour(target()), "voice-open\n"),
        (allow_an_hour(focused()), "voice-focus\n"),
        (Request::Close, "voice-close\n"),
    ] {
        for script in [old, words] {
            let (status, calls) = ask(&request, script, LIMIT);
            assert!(status.is_none());
            assert_eq!(calls, name);
        }
    }
    let short = Duration::from_millis(150);
    let (status, calls) = ask(&Request::Status, "exec /bin/sleep 20", short);
    assert!(status.is_none());
    assert!(!calls.contains("voice-status"));
    // Each command fits this limit alone. Together they do not.
    fs::write(home.join("slow"), "").unwrap();
    let script = "/bin/sleep 0.3; exit 2";
    let (status, _) = ask(&Request::Status, script, Duration::from_millis(500));
    assert!(status.is_none());
    // The older question is asked once, even if it is refused with the same code.
    fs::write(home.join("refuse"), "").unwrap();
    let (status, calls) = ask(&Request::Status, old, LIMIT);
    assert!(status.is_none());
    assert_eq!(calls, "voice-inspect\nvoice-status\n");
}

#[test]
fn opening_access_and_sharing_outlast_the_host_control_deadline() {
    let control = Duration::from_secs(20);
    assert!(CONTROL_LIMIT > control);
    for target in [target(), focused()] {
        assert!(limit(&allow_an_hour(target)) > control);
    }
    for request in [Request::Status, Request::Close] {
        assert_eq!(limit(&request), LIMIT);
        assert!(limit(&request) < control);
    }
}

#[test]
fn bounds_the_read_and_the_wait_after_eof() {
    let folder = Folder::new();
    for (name, script) in [
        ("silent", "exec /bin/sleep 20"),
        ("closed", "exec 1>&- 2>&-; exec /bin/sleep 20"),
        ("endless", "exec /usr/bin/yes"),
    ] {
        let host = Host {
            home: folder.0.clone(),
            program: Some(Program {
                bun: folder.program(name, script),
                entry: "/entry.ts".into(),
            }),
        };
        let start = Instant::now();
        assert!(run(&host, &Request::Status, Duration::from_millis(150)).is_none());
        assert!(start.elapsed() < Duration::from_secs(5));
    }
}

#[test]
fn too_much_output_ends_and_reaps_the_program_before_the_deadline() {
    let folder = Folder::new();
    let script = r#"
        for home in "$@"; do :; done
        echo $$ > "$home/pid"
        /usr/bin/head -c 40000 /dev/zero
        exec /bin/sleep 20
    "#;
    let host = Host {
        home: folder.0.clone(),
        program: Some(Program {
            bun: folder.program("bun", script),
            entry: "/entry.ts".into(),
        }),
    };
    let start = Instant::now();
    assert!(run(&host, &Request::Status, LIMIT).is_none());
    assert!(start.elapsed() < LIMIT);
    // A process that was killed but not reaped would still accept this signal.
    let pid = fs::read_to_string(folder.0.join("pid")).unwrap();
    let probe = Command::new("/bin/sh")
        .args(["-c", r#"kill -0 "$0""#, pid.trim()])
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert!(!probe.success());
}

#[test]
fn the_registration_may_resolve_bun_and_home_links_but_cannot_switch_installations() {
    use std::os::unix::fs::symlink;

    let folder = Folder::new();
    let root = &folder.0;
    let runtime = root.join("bun-1.3");
    let data = root.join("Studio Home");
    fs::write(&runtime, "").unwrap();
    fs::create_dir(&data).unwrap();
    let bun = root.join("bun");
    let home = root.join("current");
    symlink(&runtime, &bun).unwrap();
    symlink(&data, &home).unwrap();
    let install = Host {
        home,
        program: Some(Program {
            bun,
            entry: "/Applications/Studio.app/Contents/Resources/main.js".into(),
        }),
    };
    let command = format!(
        "codex mcp add smithers-studio -- {} --cwd=/ --no-env-file --no-install /Applications/Studio.app/Contents/Resources/main.js voice-mcp --home '{}'",
        runtime.display(),
        data.display()
    );
    assert!(registration(&install, &command).is_some());
    assert!(registration(&install, &command.replace("bun-1.3", "bun-2")).is_none());
}

#[test]
fn opening_chatgpt_only_passes_the_fixed_draft_to_the_desktop_bundle() {
    // Inspect the invocation without starting Launch Services or opening a real app.
    let command = desktop_command();
    assert_eq!(command.get_program().to_str(), Some("/usr/bin/open"));
    let draft = "Check task status in Smithers Studio once now. For every follow-up about current status, check Studio once again. Use only that fresh result. In 30 words or fewer, name the project and say what needs attention. Skip IDs. Change nothing. Do not wait or promise updates.";
    let link = format!("codex://threads/new?prompt={}", draft.replace(' ', "%20"));
    assert_eq!(
        command
            .get_args()
            .map(|s| s.to_str().unwrap())
            .collect::<Vec<_>>(),
        ["-b", "com.openai.codex", link.as_str()]
    );
}
