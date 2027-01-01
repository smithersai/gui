use std::os::unix::net::{UnixListener, UnixStream};

use super::*;
use crate::testing::{Folder, mode, until};

/// Stands in for Bun. It gets the arguments `--no-install ENTRY serve --home HOME`.
fn host(folder: &Folder, body: &str) -> Host {
    let home = folder.0.join("home");
    DirBuilder::new().mode(0o700).create(&home).unwrap();
    fs::write(home.join("settings.json"), "{}").unwrap();
    let program = Program {
        bun: folder.program("bun", body),
        entry: "/entry.ts".into(),
    };
    Host {
        home,
        program: Some(program),
    }
}

fn leave_files(home: &Path) -> PathBuf {
    let run = home.join("run");
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&run)
        .unwrap();
    let socket = run.join("studio.sock");
    fs::write(
        run.join("session.json"),
        format!(r#"{{"version":1,"socket":{socket:?},"pid":1}}"#),
    )
    .unwrap();
    fs::write(
        run.join("identity.json"),
        r#"{"web":"w","native":"the-native-token","port":1}"#,
    )
    .unwrap();
    socket
}

fn problem(host: &Host) -> String {
    host.reach().map(|_| ()).unwrap_err()
}

#[test]
fn a_running_host_is_joined_and_never_started_twice() {
    let folder = Folder::new();
    let host = host(&folder, "touch \"$5/started\"");
    let socket = leave_files(&host.home);
    let _listener = UnixListener::bind(&socket).unwrap();
    let (found, token) = host.reach().unwrap();
    assert_eq!((found, token.0.as_str()), (socket, "the-native-token"));
    assert!(!host.home.join("started").exists());
}

#[test]
fn a_dead_host_is_replaced_by_one_that_outlives_this_app() {
    let folder = Folder::new();
    let host = host(
        &folder,
        "echo \"$@\" > \"$5/words\"; pwd > \"$5/place\"; echo '{\"ready\":true}'; exec sleep 30",
    );
    // The files of the dead host are there, and nobody listens. The started one listens only later.
    let socket = leave_files(&host.home);
    assert!(host.crashed());
    drop(UnixListener::bind(&socket).unwrap());
    // A program that another test starts at this moment holds a copy of the listener for a while.
    until("the socket is dead", || {
        UnixStream::connect(&socket).is_err()
    });
    assert_eq!(
        problem(&host),
        "The Studio host ended right after its start."
    );
    let home = host.home.to_str().unwrap();
    until("the program wrote its words", || {
        host.home.join("place").exists()
    });
    assert_eq!(
        fs::read_to_string(host.home.join("words")).unwrap(),
        format!("--no-install /entry.ts serve --home {home}\n")
    );
    assert_eq!(
        fs::read_to_string(host.home.join("place")).unwrap(),
        format!("{home}\n")
    );
    assert_eq!(mode(&host.home.join("logs/host-error.log")), 0o600);
}

#[test]
fn a_refused_start_repeats_the_sentence_of_the_host() {
    let folder = Folder::new();
    let refused = host(
        &folder,
        "echo 'settings.models is missing' >&2; echo more >&2; exit 1",
    );
    assert_eq!(problem(&refused), "settings.models is missing");
    let program = refused.program.as_ref().unwrap();
    fs::write(&program.bun, "#!/bin/sh\nexit 1\n").unwrap();
    // The earlier sentence is gone, so it cannot explain a different failure.
    assert_eq!(problem(&refused), "The Studio host could not be started.");
}

#[test]
fn without_settings_or_a_program_the_person_learns_what_to_do() {
    let folder = Folder::new();
    let mut host = host(&folder, "touch \"$5/started\"");
    fs::remove_file(host.home.join("settings.json")).unwrap();
    let said = problem(&host);
    let bun = &host.program.as_ref().unwrap().bun;
    assert_eq!(
        said,
        format!(
            "Choose a repository first. Run: {} /entry.ts init --repo PATH --home {}",
            bun.display(),
            host.home.display()
        )
    );
    // The app bundle has a space in its name, and a name can have a quote.
    assert_eq!(
        quoted(Path::new("/Ada's/Smithers Studio.app/bun")),
        r"'/Ada'\''s/Smithers Studio.app/bun'"
    );
    assert!(!host.home.join("started").exists() && !host.crashed());
    host.program = None;
    assert_eq!(problem(&host), "The Studio host is not running.");
}

#[test]
fn terminal_resolves_a_local_repository_id_without_using_it_as_a_path() {
    let folder = Folder::new();
    let host = host(&folder, "");
    let settings = host.home.join("settings.json");
    let entry = serde_json::json!({"id":"test", "path":folder.0, "name":"Test"});
    let configure = |rows| {
        fs::write(
            &settings,
            serde_json::json!({"repositories":rows}).to_string(),
        )
        .unwrap()
    };
    configure(vec![entry.clone()]);
    assert_eq!(host.checkout(Some("test")), Some(folder.0.clone()));
    assert_eq!(host.checkout(Some("/tmp")), None);
    assert_eq!(host.checkout(None), std::env::home_dir());
    configure(vec![entry.clone(), entry]);
    assert_eq!(host.checkout(Some("test")), None);
}
