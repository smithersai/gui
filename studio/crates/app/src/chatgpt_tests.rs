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
    decode(&host(), request, body.to_string().as_bytes(), now)
}

#[test]
fn only_a_matching_grant_or_confirmed_revocation_counts() {
    let open = Request::Open(target());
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
fn focused_access_requires_the_exact_task_and_opening_revision() {
    let open = Request::Open(focused());
    let mut row = on();
    row["focus"] = json!({"task":"task-7", "revision":3});
    for request in [&open, &Request::Status] {
        assert_eq!(
            answer(request, &row).unwrap().grant.unwrap().target,
            focused()
        );
    }
    assert!(answer(&open, &on()).is_none());
    assert!(answer(&Request::Open(target()), &row).is_none());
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
    assert!(decode(&host(), &Request::Status, extra.as_bytes(), UNIX_EPOCH).is_none());
}

#[test]
fn uses_the_trusted_program_from_root_without_shell_interpolation_or_env_files() {
    let folder = Folder::new();
    let body = r#"
        [ "$PWD" = "/" ] || exit 2
        for home in "$@"; do :; done
        printf '%s\n' "$@" > "$home/words"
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
    let mut row = off();
    row["connect"] = format!(
        "codex mcp add smithers-studio -- '{}' --cwd=/ --no-env-file --no-install '/Studio App/main.js' voice-mcp --home '{}'",
        bun.display(), home.display()
    ).into();
    fs::write(home.join("reply"), row.to_string()).unwrap();
    for (request, name) in [
        (Request::Status, "voice-status"),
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
    assert!(run(&host, &Request::Open(focused()), LIMIT).is_none());
    assert_eq!(
        fs::read_to_string(home.join("words")).unwrap(),
        format!(
            "--cwd=/\n--no-env-file\n--no-install\n/Studio App/main.js\nvoice-focus\norchard\nbuilder\n{BASE}\ntask-7\n3\n--home\n{}\n",
            home.display()
        ),
    );
    let mut target = target();
    target.repository = "dir; exit 7".into();
    assert!(run(&host, &Request::Open(target), LIMIT).is_none());
    assert_eq!(
        fs::read_to_string(home.join("words")).unwrap(),
        format!(
            "--cwd=/\n--no-env-file\n--no-install\n/Studio App/main.js\nvoice-open\ndir; exit 7\nbuilder\n{BASE}\n--home\n{}\n",
            home.display()
        ),
    );
}

#[test]
fn bounds_the_read_and_the_wait_after_eof() {
    let folder = Folder::new();
    for (name, script) in [
        ("silent", "exec /bin/sleep 20"),
        ("closed", "exec 1>&-; exec /bin/sleep 20"),
        ("too-much", "exec /usr/bin/yes"),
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
fn opening_chatgpt_only_targets_the_desktop_bundle() {
    // Inspect the invocation without starting Launch Services or opening a real app.
    let command = desktop_command();
    assert_eq!(command.get_program().to_str(), Some("/usr/bin/open"));
    assert_eq!(
        command
            .get_args()
            .map(|s| s.to_str().unwrap())
            .collect::<Vec<_>>(),
        ["-b", "com.openai.codex"]
    );
}
