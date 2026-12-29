//! Adapter for the bundled host's three short-lived, person-only voice commands.
//! No shell, browser credentials, microphone, or edits to the Codex configuration.

use std::io::Read;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Deserializer};
use studio_ui::chatgpt::{Access, Grant, Reply, Request, Status, Target};

use crate::Host;

const LIMIT: Duration = Duration::from_secs(10);
const MAX_BYTES: u64 = 32 * 1024;

impl Access for Host {
    fn request(&self, request: Request) -> Reply {
        let host = self.clone();
        let (send, receive) = async_channel::bounded(1);
        // A failed spawn or a dropped sender resolves to unknown access.
        let _ = thread::Builder::new()
            .name("studio-voice-access".into())
            .spawn(move || {
                let _ = send.try_send(run(&host, &request, LIMIT));
            });
        Box::pin(async move { receive.recv().await.ok().flatten() })
    }
}

fn run(host: &Host, request: &Request, limit: Duration) -> Option<Status> {
    let program = host.program.as_ref()?;
    if !program.bun.is_absolute() || !program.entry.is_absolute() || !host.home.is_absolute() {
        return None;
    }
    let mut command = Command::new(&program.bun);
    command
        .args(["--cwd=/", "--no-env-file", "--no-install"])
        .arg(&program.entry);
    match request {
        Request::Status => command.arg("voice-status"),
        Request::Open(target) => command
            .arg("voice-open")
            .arg(&target.repository)
            .arg(&target.route)
            .arg(&target.base),
        Request::Close => command.arg("voice-close"),
    };
    let end = Instant::now() + limit;
    let mut child = command
        .arg("--home")
        .arg(&host.home)
        // Neither Bun nor the CLI should inherit a project directory or read its .env.
        .current_dir("/")
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let Some(reply) = collect(&mut child, end) else {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    };
    decode(host, request, &reply, SystemTime::now())
}

/// Bound both output and exit. A process can close stdout and keep running.
fn collect(child: &mut Child, end: Instant) -> Option<Vec<u8>> {
    let stdout = child.stdout.take()?;
    let (send, receive) = mpsc::sync_channel(1);
    thread::Builder::new()
        .name("studio-voice-reply".into())
        .spawn(move || {
            let mut bytes = Vec::new();
            if stdout.take(MAX_BYTES + 1).read_to_end(&mut bytes).is_ok() {
                let _ = send.send(bytes);
            }
        })
        .ok()?;
    let left = || end.saturating_duration_since(Instant::now());
    let bytes = receive.recv_timeout(left()).ok()?;
    if bytes.len() as u64 > MAX_BYTES {
        return None;
    }
    while !left().is_zero() {
        if let Some(exit) = child.try_wait().ok()? {
            return exit.success().then_some(bytes);
        }
        thread::sleep(left().min(Duration::from_millis(10)));
    }
    None
}

// Nullable, but the key must be present.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    Option::deserialize(d)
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
}

fn decode(host: &Host, request: &Request, bytes: &[u8], now: SystemTime) -> Option<Status> {
    let row: Output = serde_json::from_slice(bytes).ok()?;
    registration(host, &row.connect)?;
    let grant = match (
        row.active,
        row.repository,
        row.model,
        row.base,
        row.expires_at,
    ) {
        (false, None, None, None, None) if !matches!(request, Request::Open(_)) => None,
        (true, Some(repository), Some(route), Some(base), Some(ms)) => {
            let expires = UNIX_EPOCH.checked_add(Duration::from_millis(ms))?;
            let left = expires.duration_since(now).ok()?;
            let target = Target {
                repository,
                route,
                base,
            };
            if left.is_zero()
                || left > Duration::from_secs(3600)
                || matches!(request, Request::Close)
                || matches!(request, Request::Open(expected) if expected != &target)
                || !id(&target.repository)
                || !id(&target.route)
                || !matches!(target.base.len(), 40 | 64)
                || !target.base.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return None;
            }
            Some(Grant { target, expires })
        }
        _ => return None,
    };
    Some(Status {
        grant,
        connect: row.connect,
    })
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
