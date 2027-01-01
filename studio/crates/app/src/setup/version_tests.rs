//! Small scripts stand in for Codex here. The rules for a real program are tested in `setup_tests.rs`.

use super::*;
use crate::testing::{Folder, until};

#[test]
fn only_the_whole_line_of_one_release_counts() {
    let folder = Folder::new();
    let answers = |body: &str| ask(&folder.program("codex", body));
    let good = format!("echo 'codex-cli {CODEX_VERSION}'");
    assert_eq!(answers(&good), Release::Supported);
    for other in ["0.170.0", "0.169.10", "0.169.1-alpha.2"] {
        assert_eq!(
            answers(&format!("echo 'codex-cli {other}'")),
            Release::Other(other.to_owned())
        );
    }
    for odd in [
        "exit 0".to_owned(),
        format!("{good}; exit 1"),
        format!("{good}; echo more"),
        format!("echo '{CODEX_VERSION}'"),
        format!("echo 'codex-cli {CODEX_VERSION} (fork)'"),
        // Words of the program never reach the person, and an error stream is no answer.
        "echo 'codex-cli please run this command'".to_owned(),
        format!("{good} >&2"),
    ] {
        assert_eq!(answers(&odd), Release::Unknown, "{odd}");
    }
    assert_eq!(ask(&folder.0.join("none")), Release::Unknown);
}

#[test]
fn the_program_gets_one_word_and_nothing_of_the_person() {
    let folder = Folder::new();
    let program = folder.program(
        "codex",
        r#"{
  echo "words=$# $1"
  echo "files=$(ls -A | wc -l | tr -d ' ')"
  echo "home=$HOME"
  echo "profile=$CODEX_HOME"
  echo "temporary=$TMPDIR"
  echo "here=$(pwd -P)"
  env | sed 's/=.*//; s/^/variable=/'
} > "$0.seen"
touch "$HOME/left-behind""#,
    );
    assert_eq!(ask(&program), Release::Unknown);
    let seen = fs::read_to_string(folder.0.join("codex.seen")).unwrap();
    let value = |name: &str| {
        let line = seen.lines().find_map(|line| line.strip_prefix(name));
        line.unwrap_or_else(|| panic!("no {name} in {seen}"))
            .to_owned()
    };
    assert_eq!(value("words="), "1 --version");
    assert_eq!(value("files="), "0");
    let scratch = value("home=");
    assert!(scratch.contains("studio-version-"), "{scratch}");
    for name in ["profile=", "temporary=", "here="] {
        assert_eq!(value(name), scratch, "{name}");
    }
    // A shell adds the last ones by itself.
    let known = [
        "PATH",
        "HOME",
        "TMPDIR",
        "CODEX_HOME",
        "PWD",
        "OLDPWD",
        "SHLVL",
        "_",
        "__CF_USER_TEXT_ENCODING",
    ];
    for name in seen
        .lines()
        .filter_map(|line| line.strip_prefix("variable="))
    {
        assert!(known.contains(&name), "{name} reached the program");
    }
    assert!(!Path::new(&scratch).exists());
}

#[test]
fn a_program_that_never_ends_is_stopped_with_everything_it_started() {
    let folder = Folder::new();
    let program = folder.program("codex", "sleep 300 &\necho $! > \"$0.child\"\nsleep 300");
    let started = Instant::now();
    assert_eq!(
        ask_within(&program, Duration::from_secs(3)),
        Release::Unknown
    );
    assert!(started.elapsed() < Duration::from_secs(60));
    let child = fs::read_to_string(folder.0.join("codex.child")).unwrap();
    until("the child of the program is gone", || {
        let state = Command::new("/bin/ps")
            .args(["-o", "stat=", "-p", child.trim()])
            .output()
            .unwrap();
        let state = String::from_utf8_lossy(&state.stdout).trim().to_owned();
        state.is_empty() || state.starts_with('Z')
    });
}

#[test]
fn endless_output_is_no_answer() {
    let folder = Folder::new();
    let program = folder.program("codex", "while :; do echo 'codex-cli 0.169.1'; done");
    let started = Instant::now();
    assert_eq!(ask(&program), Release::Unknown);
    // The limit ends it and not the patience.
    assert!(started.elapsed() < PATIENCE);
}
