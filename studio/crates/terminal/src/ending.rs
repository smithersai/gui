//! Ends what a closed tab ran, on a thread of its own, so a close never waits in the window.
//!
//! Everything gets a hangup first, as when any terminal closes, and a moment to clean up. What
//! ignores that is killed. The event loop keeps reading meanwhile, because on a Mac a program whose
//! output nobody reads can wait in its own exit, and nothing would ever reap it.
//!
//! std signals one process only, so `kill` signals the groups and `ps` tells who belongs to whom.

use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use alacritty_terminal::event_loop::{EventLoopSender, Msg};

/// How long a closed program may take to end after the hangup.
const GRACE: Duration = Duration::from_secs(1);
/// How often what a program left running is looked for in that time.
const CHECK: Duration = Duration::from_millis(100);

/// A process and the time it started, which together never name another one.
type Process = (u32, String);

fn tool(program: &str) -> Command {
    let mut command = Command::new(program);
    command
        .env_clear()
        .current_dir("/")
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    command
}

/// Signals every process of a group. Signal `-0` only asks whether there is one.
fn signal(name: &str, group: u32) -> bool {
    // `kill` reads -1 as every process of the person's.
    group > 1
        && tool("/bin/kill")
            .args([name, "--", &format!("-{group}")])
            .stdout(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
}

fn kill(processes: &[Process]) {
    if !processes.is_empty() {
        let _ = tool("/bin/kill")
            .args(["-KILL", "--"])
            .args(processes.iter().map(|(id, _)| id.to_string()))
            .stdout(Stdio::null())
            .status();
    }
}

/// Every process with its parent.
fn processes() -> Vec<(u32, Process)> {
    let Ok(listed) = tool("/bin/ps")
        .args(["-A", "-o", "ppid=", "-o", "pid=", "-o", "lstart="])
        .output()
    else {
        return Vec::new();
    };
    String::from_utf8_lossy(&listed.stdout)
        .lines()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            let parent = words.next()?.parse().ok()?;
            let id = words.next()?.parse().ok()?;
            Some((parent, (id, words.collect::<Vec<_>>().join(" "))))
        })
        .collect()
}

/// What `root` started, and what that started, in whatever group it runs now.
fn family(root: u32) -> Vec<Process> {
    let all = processes();
    let mut found: Vec<Process> = Vec::new();
    let mut parents = vec![root];
    while let Some(parent) = parents.pop() {
        for (above, process) in &all {
            if *above == parent && !found.contains(process) {
                parents.push(process.0);
                found.push(process.clone());
            }
        }
    }
    found
}

/// Those of `family` that still run.
fn remaining(family: &[Process]) -> Vec<Process> {
    if family.is_empty() {
        return Vec::new();
    }
    processes()
        .into_iter()
        .map(|(_, process)| process)
        .filter(|process| family.contains(process))
        .collect()
}

/// The group that reads the keys of the terminal that `shell` leads, such as a program in an
/// interactive shell.
fn foreground(shell: u32) -> Option<u32> {
    let asked = tool("/bin/ps")
        .args(["-o", "tpgid=", "-p", &shell.to_string()])
        .output()
        .ok()?;
    String::from_utf8_lossy(&asked.stdout).trim().parse().ok()
}

/// Whether the session ended within `wait`. Its sender is dropped once the program is reaped.
fn left(gone: &mpsc::Receiver<()>, wait: Duration) -> bool {
    !matches!(
        gone.recv_timeout(wait),
        Err(mpsc::RecvTimeoutError::Timeout)
    )
}

/// Ends the session that `leader` leads. For an approved `command` that is everything it started.
/// A shell of the person's own hangs up its jobs itself, and one that they kept with `nohup` or
/// `disown` stays, as in any terminal.
pub(crate) fn end(leader: u32, command: bool, tx: &EventLoopSender, gone: &mpsc::Receiver<()>) {
    // Looked at while the program still runs. Later its children have another parent.
    let family = if command { family(leader) } else { Vec::new() };
    let until = Instant::now() + GRACE;
    if !signal("-HUP", leader) {
        // It is just ending, or there is no `kill`. Then the event loop hangs up itself.
        let _ = tx.send(Msg::Shutdown);
    }
    let mut ended = left(gone, GRACE);
    if !ended {
        for group in foreground(leader).into_iter().chain([leader]) {
            signal("-KILL", group);
        }
        ended = left(gone, GRACE);
    }
    if command {
        finish(leader, &family, until);
    }
    if !ended {
        let _ = tx.send(Msg::Shutdown);
    }
}

/// Ends what an approved program left running in its group or below it, by `until` at the latest.
fn finish(group: u32, family: &[Process], until: Instant) {
    loop {
        let rest = remaining(family);
        if rest.is_empty() && !signal("-0", group) {
            return;
        }
        if Instant::now() >= until {
            kill(&rest);
            signal("-KILL", group);
            return;
        }
        std::thread::sleep(CHECK);
    }
}

/// Stops a probe at once, with everything in the process group that it leads and everything below
/// it, then reaps it. It is not reaped before then, so its id names its own group and no other. A
/// probe that leads no group leaves only the processes below it.
pub(crate) fn stop(child: &mut Child) {
    let family = family(child.id());
    signal("-KILL", child.id());
    kill(&family);
    let _ = child.kill();
    let _ = child.wait();
}
