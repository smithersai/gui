//! Many starts and cancels of approved commands in one process, as hurried tab closes cause them.
//!
//! The workload runs in every test run and has no limit on its speed, only on what it leaves
//! behind. Its timings and the measured start of a command are for a person to read:
//!
//! ```text
//! cargo test --release -p studio-terminal --test launches -- --nocapture
//! cargo test --release -p studio-terminal --test launches -- --ignored --exact cached_start --nocapture
//! ```
#![cfg(unix)]

use std::io::ErrorKind;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use studio_terminal::{Launch, Session, Size};

const CANCELS: usize = 50;
/// The workload's own folder. Without it the ignored half has nothing to do.
const FOLDER: &str = "STUDIO_TERMINAL_WORKLOAD";

fn size() -> Size {
    Size::new(80, 24, 8, 18)
}

/// Far longer than anything here takes, so only what never happens fails.
fn wait(what: &str, mut condition: impl FnMut() -> bool) {
    let until = Instant::now() + Duration::from_secs(60);
    while !condition() {
        assert!(Instant::now() < until, "never happened: {what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// A private folder that is removed when the test ends. Every program of the workload ends with it.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "studio-launches-{name}-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir_all(path.join("checkout")).unwrap();
        std::fs::create_dir_all(path.join("tools")).unwrap();
        Self(path.canonicalize().unwrap())
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn tool(folder: &Path, name: &str, body: &str) {
    let path = folder.join("tools").join(name);
    std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

/// Startup files that print a lot. While `slow` exists they also leave a program running that
/// ignores the hangup, and never come to an end. Each `turn` changes them, so they are read again.
fn profile(folder: &Path, turn: usize) {
    let at = folder.display();
    std::fs::write(
        folder.join(".profile"),
        format!(
            "# turn {turn}\n\
             i=0\n\
             while [ $i -lt 400 ]; do\n\
             echo \"startup noise $i ........................................................\"\n\
             i=$((i+1))\n\
             done\n\
             if [ -e '{at}/slow' ]; then\n\
             '{at}/tools/studio-linger' startup &\n\
             : > '{at}/begun'\n\
             while [ -e '{at}/tools' ]; do echo more; sleep 1; done\n\
             fi\n\
             export PATH=\"{at}/tools:$PATH\"\n"
        ),
    )
    .unwrap();
}

/// What still runs of the workload: every process that names its folder, and every child of this
/// process, reaped or not.
fn left(folder: &Path) -> Vec<String> {
    let ps = Command::new("/bin/ps")
        .args(["-A", "-o", "ppid=", "-o", "pid=", "-o", "command="])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let asking = ps.id().to_string();
    let listed = ps.wait_with_output().unwrap();
    let (folder, own) = (
        folder.to_str().unwrap().to_owned(),
        std::process::id().to_string(),
    );
    String::from_utf8_lossy(&listed.stdout)
        .lines()
        .filter(|line| {
            let mut words = line.split_whitespace();
            let (parent, id) = (words.next(), words.next());
            id != Some(asking.as_str()) && (parent == Some(own.as_str()) || line.contains(&folder))
        })
        .map(str::to_owned)
        .collect()
}

/// The threads of this process, where the system tells.
fn threads() -> Option<usize> {
    if let Ok(tasks) = std::fs::read_dir("/proc/self/task") {
        return Some(tasks.count());
    }
    if !cfg!(target_os = "macos") {
        return None;
    }
    let listed = Command::new("/bin/ps")
        .args(["-M", "-p", &std::process::id().to_string()])
        .output()
        .ok()?;
    // One line of headings, then one line for each thread.
    String::from_utf8_lossy(&listed.stdout)
        .lines()
        .count()
        .checked_sub(1)
}

/// The open files of this process, its terminals among them.
fn files() -> usize {
    std::fs::read_dir("/dev/fd").map_or(0, Iterator::count)
}

fn p95(times: &mut [Duration]) -> Duration {
    times.sort();
    times[(times.len() * 95).div_ceil(100) - 1]
}

fn words(program: &str) -> Vec<String> {
    vec![program.to_owned()]
}

/// Runs an ignored test of this file in a process of its own, with a home folder of its own. So its
/// threads, files and children can be counted, and nobody's startup files are read.
fn alone(test: &str, folder: &Path) {
    let status = Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", test, "--nocapture"])
        .env(FOLDER, folder)
        .env("HOME", folder)
        .env("SMITHERS_TERMINAL_SHELL", "/bin/sh")
        .env_remove("ZDOTDIR")
        .env_remove("XDG_CONFIG_HOME")
        .status()
        .unwrap();
    assert!(status.success(), "{test} failed in its own process");
}

#[test]
fn fifty_cancelled_launches_leave_no_process_thread_or_file_behind() {
    let scratch = Scratch::new("cancels");
    alone("cancels", &scratch.0);
    assert!(
        scratch.0.join("finished").exists(),
        "the workload ran to its end"
    );
}

#[test]
#[ignore = "the other half of fifty_cancelled_launches_leave_no_process_thread_or_file_behind"]
fn cancels() {
    let Some(folder) = std::env::var_os(FOLDER).map(PathBuf::from) else {
        eprintln!("skipped: another test starts this one in a folder of its own");
        return;
    };
    let checkout = folder.join("checkout");
    let (slow, begun) = (folder.join("slow"), folder.join("begun"));
    let here = format!("[ -e '{}/tools' ]", folder.display());
    let linger = format!("'{}/tools/studio-linger'", folder.display());
    let begin = format!(": > '{}'", begun.display());
    tool(
        &folder,
        "studio-linger",
        &format!("trap '' HUP TERM\nwhile {here}; do sleep 1; done"),
    );
    // One program never stops printing. The other one ignores the hangup.
    tool(
        &folder,
        "studio-noisy",
        &format!("{linger} noisy &\n{begin}\nwhile {here}; do echo 'program noise'; done"),
    );
    tool(
        &folder,
        "studio-stubborn",
        &format!("trap '' HUP TERM\n{linger} stubborn &\n{begin}\nwhile {here}; do sleep 1; done"),
    );
    profile(&folder, 0);

    let before = (threads(), files());
    let mut cancelling = Vec::new();
    let mut stopping = Vec::new();
    let mut interrupted = 0;
    let began = Instant::now();
    for turn in 1..=CANCELS {
        let launch = Launch::default();
        let _ = std::fs::remove_file(&begun);
        let start = |program: &str| {
            let (root, words, launch) = (checkout.clone(), words(program), launch.clone());
            std::thread::spawn(move || {
                Session::command(&root, size(), &words, &launch).map(|(session, _)| session)
            })
        };
        let mut cancel = || {
            let at = Instant::now();
            launch.cancel();
            cancelling.push(at.elapsed());
            at
        };
        match turn % 4 {
            // The tab closes while the startup files run, and their own program with them.
            0 => {
                profile(&folder, turn);
                std::fs::write(&slow, "").unwrap();
                let starting = start("studio-stubborn");
                wait("the startup files ran", || begun.exists());
                let at = cancel();
                let error = starting.join().unwrap().err().expect("nothing started");
                stopping.push(at.elapsed());
                assert_eq!(error.kind(), ErrorKind::Interrupted, "{error}");
                interrupted += 1;
                std::fs::remove_file(&slow).unwrap();
            }
            // It closes at any moment of a start, also in the middle of the spawn.
            1 => {
                let starting = start("studio-stubborn");
                std::thread::sleep(Duration::from_millis(turn as u64 % 23));
                let at = cancel();
                match starting.join().unwrap() {
                    Ok(session) => drop(session),
                    Err(error) => {
                        assert_eq!(error.kind(), ErrorKind::Interrupted, "{error}");
                        interrupted += 1;
                    }
                }
                stopping.push(at.elapsed());
            }
            // It closes while the program runs.
            kind => {
                let program = ["studio-noisy", "studio-stubborn"][kind - 2];
                let session = start(program).join().unwrap().expect("the program starts");
                wait("the program ran", || begun.exists());
                let at = cancel();
                drop(session);
                stopping.push(at.elapsed());
            }
        }
    }
    let worked = began.elapsed();
    let closing = Instant::now();
    wait("every process ended", || left(&folder).is_empty());
    wait("every thread ended and every file closed", || {
        threads() <= before.0 && files() <= before.1
    });
    println!(
        "{CANCELS} cancels in {worked:.1?}, {interrupted} of them before a session was handed over\n\
         cancel call        p95 {:.3?}\n\
         cancel to returned p95 {:.1?}\n\
         all clean after the last one {:.1?}\n\
         threads {:?} before, {:?} after, open files {} before, {} after",
        p95(&mut cancelling),
        p95(&mut stopping),
        closing.elapsed(),
        before.0,
        threads(),
        before.1,
        files()
    );
    std::fs::write(folder.join("finished"), "").unwrap();
}

/// From the call to the end of a program that does nothing, so it includes finding the program,
/// the PTY and the program's own start. The person's real login shell and startup files answer
/// the first call. Nothing but `true` runs.
#[test]
#[ignore = "a measurement of this machine and its person's startup files"]
fn cached_start() {
    let scratch = Scratch::new("start");
    let checkout = scratch.0.join("checkout");
    let run = || {
        let began = Instant::now();
        let (session, ended) =
            Session::command(&checkout, size(), &words("true"), &Launch::default()).unwrap();
        let started = began.elapsed();
        while ended.recv_blocking().is_ok() {}
        assert_eq!(session.exit_code(), Some(Some(0)));
        (started, began.elapsed())
    };
    let (_, first) = run();
    let (mut started, mut ended): (Vec<_>, Vec<_>) = (0..CANCELS).map(|_| run()).unzip();
    let (started, ended) = (p95(&mut started), p95(&mut ended));
    println!(
        "first start, startup files read: {first:.1?}\n\
         {CANCELS} later starts, p95 until the program ran: {started:.1?}\n\
         {CANCELS} later starts, p95 until it ended:        {ended:.1?}"
    );
    assert!(
        ended < Duration::from_millis(300),
        "a cached start takes {ended:?} at p95"
    );
}
