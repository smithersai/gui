//! Adapter for the bundled host's short-lived, person-only voice commands.
//! No shell, browser credentials, microphone, or edits to the Codex configuration.

use std::io::Read;
use std::path::Path;
use std::pin::Pin;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Deserializer};
use studio_ui::chatgpt::{
    Access, Cloud, CloudPreview, Grant, Life, Reply, Request, Status, Target,
};
use studio_wire::Subject;

use crate::Host;

/// Status with its fallback, close, and opening the desktop app.
const LIMIT: Duration = Duration::from_secs(10);
/// Longer than the host's 20 second control deadline, because Bun has to start first.
/// Ending earlier could hide a grant or share that the host is about to confirm.
const CONTROL_LIMIT: Duration = Duration::from_secs(25);
const MAX_BYTES: u64 = 32 * 1024;

impl Access for Host {
    fn request(&self, request: Request) -> Reply {
        let host = self.clone();
        background(move || run(&host, &request, limit(&request)))
    }

    fn cloud(&self) -> Option<&dyn Cloud> {
        Some(self)
    }

    #[cfg(target_os = "macos")]
    fn desktop(&self) -> Option<&dyn studio_ui::chatgpt::Desktop> {
        Some(self)
    }
}

impl Cloud for Host {
    fn preview(
        &self,
        subject: Subject,
        expires: SystemTime,
        confirmation: String,
    ) -> Pin<Box<dyn Future<Output = Option<CloudPreview>>>> {
        let host = self.clone();
        background(move || {
            let bytes = run_cloud(
                &host,
                &subject,
                expires,
                &confirmation,
                CloudAction::Preview,
            )?;
            decode_preview(&bytes, expires, SystemTime::now())
        })
    }

    fn share(
        &self,
        subject: Subject,
        expires: SystemTime,
        confirmation: String,
        ticket: String,
    ) -> Pin<Box<dyn Future<Output = bool>>> {
        let host = self.clone();
        background(move || {
            run_cloud(
                &host,
                &subject,
                expires,
                &confirmation,
                CloudAction::Share(&ticket),
            )
            .is_some_and(|bytes| {
                share_confirmed(&host, &subject, expires, &bytes, SystemTime::now())
            })
        })
    }
}

#[cfg(target_os = "macos")]
impl studio_ui::chatgpt::Desktop for Host {
    fn open(&self) -> Pin<Box<dyn Future<Output = bool>>> {
        background(|| {
            execute(desktop_command(), Instant::now() + LIMIT)
                .and_then(Answer::success)
                .is_some()
        })
    }
}

/// Open a new local chat with a fixed draft. The person reviews and sends it.
/// Never add a task, path, workspace or any other data to this link.
#[cfg(any(target_os = "macos", test))]
fn desktop_command() -> Command {
    let mut command = Command::new("/usr/bin/open");
    command.args([
        "-b",
        "com.openai.codex",
        "codex://threads/new?prompt=Check%20task%20status%20in%20Smithers%20Studio%20once%20now.%20For%20every%20follow-up%20about%20current%20status,%20check%20Studio%20once%20again.%20Use%20only%20that%20fresh%20result.%20In%2030%20words%20or%20fewer,%20name%20the%20project%20and%20say%20what%20needs%20attention.%20Skip%20IDs.%20Change%20nothing.%20Do%20not%20wait%20or%20promise%20updates.",
    ]);
    command
}

fn limit(request: &Request) -> Duration {
    match request {
        Request::Open(..) => CONTROL_LIMIT,
        Request::Status | Request::Close => LIMIT,
    }
}

fn background<T: Default + Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Pin<Box<dyn Future<Output = T>>> {
    let (send, receive) = async_channel::bounded(1);
    // Failed thread creation or a dropped sender means unknown access or a failed launch.
    let _ = thread::Builder::new()
        .name("studio-voice-access".into())
        .spawn(move || {
            let _ = send.try_send(work());
        });
    Box::pin(async move { receive.recv().await.unwrap_or_default() })
}

/// Only an unsupported inspection leads to a second command. Both share one deadline.
fn run(host: &Host, request: &Request, limit: Duration) -> Option<Status> {
    let end = Instant::now() + limit;
    let mut inspect = matches!(request, Request::Status);
    let mut answer = execute(voice_command(host, request, inspect)?, end)?;
    if inspect && answer.unsupported() {
        inspect = false;
        answer = execute(voice_command(host, request, inspect)?, end)?;
    }
    let bytes = answer.success()?;
    decode(host, request, inspect, &bytes, SystemTime::now())
}

/// The commit and the chosen time in one word, as CHATGPT.md describes it. The whole hour keeps the
/// request that every host knows. An older host refuses a shorter one and opens nothing.
fn timed(base: &str, life: Life) -> String {
    match life {
        Life::Hour => base.to_owned(),
        Life::Quarter | Life::Half => format!("{base}+{}m", life.minutes()),
    }
}

fn voice_program(host: &Host) -> Option<Command> {
    let program = host.program.as_ref()?;
    if !program.bun.is_absolute() || !program.entry.is_absolute() || !host.home.is_absolute() {
        return None;
    }
    let mut command = Command::new(&program.bun);
    command
        .args(["--cwd=/", "--no-env-file", "--no-install"])
        .arg(&program.entry);
    Some(command)
}

fn voice_command(host: &Host, request: &Request, inspect: bool) -> Option<Command> {
    let mut command = voice_program(host)?;
    match request {
        Request::Status if inspect => command.arg("voice-inspect"),
        Request::Status => command.arg("voice-status"),
        Request::Open(target, life) => {
            let base = timed(&target.base, *life);
            let scope = [&target.repository, &target.route, &base];
            if let Some(focus) = &target.focus {
                if !valid_focus(focus) {
                    return None;
                }
                command
                    .arg("voice-focus")
                    .args(scope)
                    .arg(&focus.task)
                    .arg(focus.revision.to_string())
            } else {
                command.arg("voice-open").args(scope)
            }
        }
        Request::Close => command.arg("voice-close"),
    };
    command.arg("--home").arg(&host.home);
    Some(command)
}

// Return the exact millisecond the host granted. Rounding could select another grant.
fn grant_expiry(expires: SystemTime, now: SystemTime, life: Life) -> Option<u64> {
    let left = expires.duration_since(now).ok()?;
    let elapsed = expires.duration_since(UNIX_EPOCH).ok()?;
    let ms = u64::try_from(elapsed.as_millis()).ok()?;
    (!left.is_zero()
        && left <= Duration::from_secs(life.minutes() * 60)
        && (1..=studio_wire::MAX_INTEGER).contains(&ms)
        && Duration::from_millis(ms) == elapsed)
        .then_some(ms)
}

// A ticket binds the reviewed preview to one host session, even if two grants
// would have the same task and expiry. Never retry a refused share with a fresh ticket.
enum CloudAction<'a> {
    Preview,
    Share(&'a str),
}

fn cloud_digest(word: &str) -> bool {
    word.len() == 64 && lower_hex(word)
}

fn cloud_command(
    host: &Host,
    subject: &Subject,
    expires: SystemTime,
    confirmation: &str,
    action: CloudAction<'_>,
    now: SystemTime,
) -> Option<Command> {
    if !valid_focus(subject) || !cloud_digest(confirmation) {
        return None;
    }
    let name = match action {
        CloudAction::Preview => "voice-preview-cloud",
        CloudAction::Share(ticket) if cloud_digest(ticket) => "voice-share-cloud",
        CloudAction::Share(_) => return None,
    };
    let ms = grant_expiry(expires, now, Life::Hour)?;
    let mut command = voice_program(host)?;
    command
        .arg(name)
        .arg(&subject.task)
        .arg(subject.revision.to_string())
        .arg(confirmation)
        .arg(ms.to_string());
    if let CloudAction::Share(ticket) = action {
        command.arg(ticket);
    }
    command.arg("--home").arg(&host.home);
    Some(command)
}

fn run_cloud(
    host: &Host,
    subject: &Subject,
    expires: SystemTime,
    confirmation: &str,
    action: CloudAction<'_>,
) -> Option<Vec<u8>> {
    let command = cloud_command(
        host,
        subject,
        expires,
        confirmation,
        action,
        SystemTime::now(),
    )?;
    execute(command, Instant::now() + CONTROL_LIMIT)?.success()
}

fn decode_preview(bytes: &[u8], expires: SystemTime, now: SystemTime) -> Option<CloudPreview> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Preview {
        code: u8,
        ticket: String,
    }

    grant_expiry(expires, now, Life::Hour)?;
    // Reject positional arrays as well as extra fields and additional replies.
    if !bytes.trim_ascii_start().starts_with(b"{") {
        return None;
    }
    let Preview { code, ticket } = serde_json::from_slice(bytes).ok()?;
    (code <= 123 && cloud_digest(&ticket)).then_some(CloudPreview { code, ticket })
}

// Only the host checks the exact live revision. Its reply carries the original
// grant, whose focus follows this task from the revision at which it opened.
fn share_confirmed(
    host: &Host,
    subject: &Subject,
    expires: SystemTime,
    bytes: &[u8],
    now: SystemTime,
) -> bool {
    decode(host, &Request::Status, false, bytes, now)
        .and_then(|status| status.grant)
        .filter(|grant| grant.expires == expires)
        .and_then(|grant| grant.target.focus)
        .is_some_and(|focus| focus.task == subject.task && focus.revision <= subject.revision)
}

/// What a program printed before it exited. There is none after a timeout or too much output.
struct Answer {
    exit: ExitStatus,
    stdout: Vec<u8>,
}

impl Answer {
    fn success(self) -> Option<Vec<u8>> {
        self.exit.success().then_some(self.stdout)
    }

    /// Whether the command line or the running host is too old for `voice-inspect`. Either way
    /// the command exits with 2 and prints nothing. Every other failure stays a failure.
    fn unsupported(&self) -> bool {
        self.exit.code() == Some(2) && self.stdout.is_empty()
    }
}

fn execute(mut command: Command, end: Instant) -> Option<Answer> {
    let mut child = command
        // Never forward the project directory or Studio’s environment to another app.
        .current_dir("/")
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let answer = collect(&mut child, end);
    if answer.is_none() {
        let _ = child.kill();
        let _ = child.wait();
    }
    answer
}

/// Bound both output and exit. A process can close its output and keep running.
fn collect(child: &mut Child, end: Instant) -> Option<Answer> {
    let stdout = child.stdout.take()?;
    let (send, receive) = mpsc::sync_channel(1);
    thread::Builder::new()
        .name("studio-voice-reply".into())
        .spawn(move || {
            let mut bytes = Vec::new();
            let read = stdout.take(MAX_BYTES + 1).read_to_end(&mut bytes);
            // Otherwise the dropped sender ends the wait at once.
            if read.is_ok_and(|size| size as u64 <= MAX_BYTES) {
                let _ = send.send(bytes);
            }
        })
        .ok()?;
    let left = || end.saturating_duration_since(Instant::now());
    let stdout = receive.recv_timeout(left()).ok()?;
    while !left().is_zero() {
        if let Some(exit) = child.try_wait().ok()? {
            return Some(Answer { exit, stdout });
        }
        thread::sleep(left().min(Duration::from_millis(10)));
    }
    None
}

// Nullable, but the key must be present.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    Option::deserialize(d)
}

fn valid_focus(focus: &Subject) -> bool {
    id(&focus.task)
        && !matches!(focus.task.as_str(), "constructor" | "prototype")
        && (1..=studio_wire::MAX_INTEGER).contains(&focus.revision)
}

// Only omission means repository access. Reject null and positional arrays.
fn focus<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Subject>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged, deny_unknown_fields)]
    enum Focus {
        Task { task: String, revision: u64 },
    }
    let Focus::Task { task, revision } = Focus::deserialize(d)?;
    let subject = Subject { task, revision };
    if !valid_focus(&subject) {
        return Err(serde::de::Error::custom("invalid task binding"));
    }
    Ok(Some(subject))
}

// A plain boolean when present. Null is not the same as omission.
fn flag<'de, D: Deserializer<'de>>(d: D) -> Result<Option<bool>, D::Error> {
    bool::deserialize(d).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Output {
    active: bool,
    #[serde(deserialize_with = "present")]
    repository: Option<String>,
    #[serde(deserialize_with = "present")]
    model: Option<String>,
    #[serde(deserialize_with = "present")]
    base: Option<String>,
    #[serde(deserialize_with = "present")]
    expires_at: Option<u64>,
    connect: String,
    #[serde(default, deserialize_with = "focus")]
    focus: Option<Subject>,
    #[serde(default, deserialize_with = "flag")]
    status_checked: Option<bool>,
}

fn decode(
    host: &Host,
    request: &Request,
    inspect: bool,
    bytes: &[u8],
    now: SystemTime,
) -> Option<Status> {
    if !bytes.trim_ascii_start().starts_with(b"{") {
        return None;
    }
    let row: Output = serde_json::from_slice(bytes).ok()?;
    registration(host, &row.connect)?;
    // An inspection of active access always has this field. No other answer may.
    if row.status_checked.is_some() != (inspect && row.active) {
        return None;
    }
    let grant = match (
        row.active,
        row.repository,
        row.model,
        row.base,
        row.expires_at,
    ) {
        (false, None, None, None, None)
            if row.focus.is_none() && !matches!(request, Request::Open(..)) =>
        {
            None
        }
        (true, Some(repository), Some(route), Some(base), Some(ms)) => {
            let expires = UNIX_EPOCH.checked_add(Duration::from_millis(ms))?;
            let target = Target {
                repository,
                route,
                base,
                focus: row.focus,
            };
            // Never show access as granted if it outlasts what the person chose.
            let most = match request {
                Request::Open(_, life) => *life,
                Request::Status | Request::Close => Life::Hour,
            };
            grant_expiry(expires, now, most)?;
            if matches!(request, Request::Close)
                || matches!(request, Request::Open(expected, _) if expected != &target)
                || !scope_id(&target.repository)
                || !scope_id(&target.route)
                || !matches!(target.base.len(), 40 | 64)
                || !lower_hex(&target.base)
            {
                return None;
            }
            Some(Grant {
                target,
                expires,
                status_checked: row.status_checked,
            })
        }
        _ => return None,
    };
    Some(Status {
        grant,
        connect: row.connect,
    })
}

fn lower_hex(word: &str) -> bool {
    word.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

// Repository and model names in voice-session.ts are narrower than wire task IDs.
fn scope_id(word: &str) -> bool {
    (1..=40).contains(&word.len())
        && !word.starts_with('-')
        && word
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn id(word: &str) -> bool {
    word.len() <= studio_wire::MAX_ID_LENGTH
        && word.starts_with(|c: char| c.is_ascii_alphanumeric())
        && word
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

/// Never put arbitrary process output on the clipboard. Match the command against
/// this installation, allowing Bun to resolve a symlink to its absolute path.
fn registration(host: &Host, text: &str) -> Option<()> {
    if text.chars().any(char::is_control) {
        return None;
    }
    let program = host.program.as_ref()?;
    let mut rest = text.strip_prefix("codex mcp add smithers-studio -- ")?;
    for (path, suffix) in [
        (&program.bun, " --cwd=/ --no-env-file --no-install "),
        (&program.entry, " voice-mcp --home "),
        (&host.home, ""),
    ] {
        rest = path_prefix(rest, path, suffix)
            .or_else(|| path_prefix(rest, &path.canonicalize().ok()?, suffix))?;
    }
    rest.is_empty().then_some(())
}

fn path_prefix<'a>(text: &'a str, path: &Path, suffix: &str) -> Option<&'a str> {
    let word = path.to_str()?;
    if word
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"_@%+=:,./-".contains(&b))
        && let Some(rest) = text.strip_prefix(word).and_then(|s| s.strip_prefix(suffix))
    {
        return Some(rest);
    }
    let quoted = format!("'{}'", word.replace('\'', r"'\''"));
    text.strip_prefix(&quoted)?.strip_prefix(suffix)
}

#[cfg(test)]
#[path = "chatgpt_tests.rs"]
mod tests;
