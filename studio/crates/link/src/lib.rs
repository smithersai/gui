//! Connects one [`Session`] on the interface thread to one Studio host.
//!
//! An adapter such as [`Local`] moves frames elsewhere. The app awaits [`Events::recv`] and passes
//! each event to [`Session::receive`], which updates the only [`Model`] and says what happened.
//! No method of a session blocks, and nothing is ever sent twice.
//!
//! In GPUI, keep the session in an entity, run this loop in a spawned foreground task and call
//! `receive` inside an entity update.
//!
//! ```no_run
//! use studio_link::{Local, Observation, Session};
//!
//! # async fn run(
//! #     socket: std::path::PathBuf,
//! #     token: studio_wire::Token,
//! #     random: [String; 2],
//! # ) -> Result<(), Box<dyn std::error::Error>> {
//! let [client, prefix] = random;
//! let build = "0.1.0".into();
//! let local = Local { socket, build, client, token, patience: Local::PATIENCE };
//! let mut session = Session::default();
//! let (mut events, _) = session.connect(local.connect(&prefix)?);
//! while let Some(event) = events.recv().await {
//!     match session.receive(event) {
//!         Some(Observation::Updated) => println!("{} tasks", session.model().tasks().len()),
//!         Some(Observation::Accepted { ticket, task }) => println!("{ticket:?} is in {task}"),
//!         Some(Observation::Ended { reason, lost }) => {
//!             println!("{reason} {} commands are unconfirmed.", lost.commands.len());
//!         }
//!         _ => {}
//!     }
//! }
//! // The rows are still readable. Connect again with a new prefix when the person asks.
//! # Ok(())
//! # }
//! ```

#![forbid(unsafe_code)]

#[cfg(unix)]
mod local;
mod lookup;

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::{self, Write as _};
use std::io;
use std::sync::{Arc, OnceLock};

use async_channel::{Receiver, Sender, bounded};
use sha2::{Digest, Sha256};
use studio_model::{Command, Fault, Found, Lookup, Model, Rejection, Status};
use studio_wire::{
    ClientFrame, Door, ErrorCode, HELLO_REQUEST, HostFrame, MAX_BLOB_BYTES, WireError,
    encode_client,
};

#[cfg(unix)]
pub use local::Local;

/// Commands that may wait for an answer at once. The host queues no more than this.
pub const MAX_COMMANDS: usize = 32;
/// Texts that may be read at once. With [`MAX_TEXT_SIZE`] this bounds the memory they use.
pub const MAX_TEXTS: usize = 4;
/// The largest text in bytes. The host stores nothing larger.
pub const MAX_TEXT_SIZE: usize = 16 * 1024 * 1024;
/// Lookups that may wait for an answer at once. Each answer is a single frame.
pub const MAX_LOOKUPS: usize = 4;

// The host leaves at most 16 states unacknowledged, so every request and acknowledgement fits.
const MAX_OUTGOING: usize = 64;
const MAX_INCOMING: usize = 32;

/// Names one request. It is unique within a session, including across connections.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Ticket(u64);

/// What an event meant. The debug output can contain host text, so do not log it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Observation {
    /// The rows or the status changed. Read [`Session::model`] again.
    Updated,
    /// The host committed the command. `task` is the task it belongs to.
    Accepted {
        ticket: Ticket,
        task: String,
    },
    /// The host declined the command. `detail` can be shown to a person.
    Refused {
        ticket: Ticket,
        code: String,
        detail: String,
    },
    /// The complete text, which matched the requested digest.
    Text {
        ticket: Ticket,
        text: String,
    },
    TextFailed {
        ticket: Ticket,
        error: TextError,
    },
    /// The complete answer. The repository was still at the commit that the lookup named, the task
    /// was still listed with the revision, or the view was live for a question about apps.
    Found {
        ticket: Ticket,
        found: Found,
    },
    LookupFailed {
        ticket: Ticket,
        error: LookupError,
    },
    /// The connection is over. The rows stay readable.
    Ended {
        reason: Reason,
        lost: Lost,
    },
}

/// Requests that a connection left unanswered.
#[must_use = "a person needs to know which commands are unconfirmed"]
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Lost {
    /// Sent but unconfirmed. The host may or may not have acted, and the next snapshot shows which.
    pub commands: Vec<Ticket>,
    /// Texts that can simply be read again.
    pub texts: Vec<Ticket>,
    /// Lookups that can simply be asked again.
    pub lookups: Vec<Ticket>,
}

/// Why a connection ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Reason {
    /// Either side closed it normally.
    Closed,
    /// The host declined the hello.
    Refused {
        code: String,
        detail: String,
    },
    /// The host offered a delegated connection, which this app does not use.
    NotPerson,
    /// Another user could reach the socket, so the token was not sent.
    NotPrivate,
    Unreachable(io::ErrorKind),
    Failed(io::ErrorKind),
    /// The host did not greet, finish a packet or take data in time.
    TimedOut,
    Malformed(WireError),
    /// A valid frame arrived out of place, or answered nothing that was asked.
    Unexpected,
    /// The adapter took too little from the outgoing queue.
    Stalled,
    /// The model could not follow the updates.
    Fault(Fault),
}

impl fmt::Display for Reason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Closed => f.write_str("The connection was closed."),
            Self::Refused { detail, .. } => f.write_str(detail),
            Self::NotPerson => f.write_str("The host did not accept this app as a person."),
            Self::NotPrivate => f.write_str("The host socket is not in a private folder."),
            Self::Unreachable(kind) => write!(f, "The host could not be reached ({kind})."),
            Self::Failed(kind) => write!(f, "The connection failed ({kind})."),
            Self::TimedOut => f.write_str("The host stopped responding."),
            Self::Malformed(error) => write!(f, "The host sent unreadable data ({error})."),
            Self::Unexpected => f.write_str("The host sent an unexpected message."),
            Self::Stalled => f.write_str("Too much was waiting to be sent."),
            Self::Fault(fault) => write!(f, "The view stopped updating because {fault}."),
        }
    }
}

impl std::error::Error for Reason {}

/// Why nothing was sent. The host never saw the request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SendError {
    /// The current rows rule the command out.
    Rejected(Rejection),
    /// Too many requests are waiting for an answer.
    Busy,
    Offline,
    /// The request does not fit the protocol.
    Invalid(WireError),
}

impl fmt::Display for SendError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Rejected(rejection) => rejection.fmt(f),
            Self::Busy => f.write_str("Too much is waiting, so nothing was sent."),
            Self::Offline => f.write_str("The host is not connected, so nothing was sent."),
            Self::Invalid(error) => write!(f, "This is not valid, so nothing was sent ({error})."),
        }
    }
}

impl std::error::Error for SendError {}

/// Why a text is not available. No part of it is ever returned.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TextError {
    Refused {
        code: String,
        detail: String,
    },
    /// The bytes do not match the requested digest or arrived out of order.
    Damaged,
    TooLarge,
    /// The bytes are intact but are not UTF-8.
    NotText,
}

impl fmt::Display for TextError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Refused { detail, .. } => detail,
            Self::Damaged => "This text arrived damaged.",
            Self::TooLarge => "This text is larger than 16 MiB.",
            Self::NotText => "This content is not text.",
        })
    }
}

impl std::error::Error for TextError {}

/// Why a lookup has no answer. No part of a dropped answer is ever returned.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LookupError {
    /// The host declined. An older host does so with the code `unknown_tag`.
    Refused { code: String, detail: String },
    /// The answer does not fit the question or its own identities.
    Damaged,
    /// The repository moved to another commit or became unavailable while the host was reading, or
    /// the task or its revision is no longer listed. Installed views are also dropped when the view
    /// is no longer live.
    Outdated(Rejection),
}

impl fmt::Display for LookupError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Refused { detail, .. } => f.write_str(detail),
            Self::Damaged => f.write_str("The host's answer could not be verified."),
            // The rejection itself says that nothing was sent, which is not true here.
            Self::Outdated(Rejection::NotLive) => {
                f.write_str("This view is catching up with the host. Try again shortly.")
            }
            Self::Outdated(rejection) => rejection.fmt(f),
        }
    }
}

impl std::error::Error for LookupError {}

/// The identity of one connection. Its address tells events of different connections apart.
struct Line {
    prefix: String,
    end: OnceLock<Reason>,
}

/// The app's end of a connection, for [`Session::connect`].
pub struct Transport {
    line: Arc<Line>,
    frames: Sender<String>,
    events: Receiver<HostFrame>,
}

/// The adapter's end of a connection. Dropping it ends the connection.
///
/// The adapter sends its hello first and then everything from `frames` in order.
pub struct Port {
    line: Arc<Line>,
    /// Encoded client frames. This closes when the app leaves.
    pub frames: Receiver<String>,
    /// Decoded host frames. When it is full, wait on a thread of your own or [`close`](Self::close).
    pub events: Sender<HostFrame>,
}

impl Transport {
    /// Creates both ends of a connection.
    ///
    /// `prefix` starts every request identity. It must be a new random value for each connection,
    /// made of 16 to 64 ASCII letters and digits.
    pub fn pair(prefix: &str) -> Result<(Self, Port), WireError> {
        let valid = (16..=64).contains(&prefix.len())
            && prefix.bytes().all(|byte| byte.is_ascii_alphanumeric());
        if !valid {
            return Err(WireError {
                code: ErrorCode::Field,
                path: "prefix",
            });
        }
        let line = Arc::new(Line {
            prefix: prefix.into(),
            end: OnceLock::new(),
        });
        let (frames, outgoing) = bounded(MAX_OUTGOING);
        let (incoming, events) = bounded(MAX_INCOMING);
        let port = Port {
            line: Arc::clone(&line),
            frames: outgoing,
            events: incoming,
        };
        let transport = Self {
            line,
            frames,
            events,
        };
        Ok((transport, port))
    }
}

impl Port {
    /// Ends the connection without waiting. Frames already delivered are still received, followed
    /// by the first reason given.
    pub fn close(&self, reason: Reason) {
        // Only the first reason counts, and it must be readable before the queues close.
        let _ = self.line.end.set(reason);
        self.frames.close();
        self.events.close();
    }
}

impl Drop for Port {
    fn drop(&mut self) {
        self.close(Reason::Closed);
    }
}

/// Something that happened on one connection, for [`Session::receive`].
pub struct Event {
    line: Arc<Line>,
    body: Body,
}

enum Body {
    Frame(HostFrame),
    Ended(Reason),
}

/// The events of one connection. Dropping this ends the connection.
#[must_use = "dropping the events ends the connection"]
pub struct Events {
    line: Arc<Line>,
    frames: Sender<String>,
    events: Receiver<HostFrame>,
    ended: bool,
}

impl Events {
    /// Waits for the next event without polling. The last one always says why the connection
    /// ended, and `None` follows it.
    pub async fn recv(&mut self) -> Option<Event> {
        if self.ended {
            return None;
        }
        let body = if let Ok(frame) = self.events.recv().await {
            Body::Frame(frame)
        } else {
            self.ended = true;
            Body::Ended(self.line.end.get().cloned().unwrap_or(Reason::Closed))
        };
        Some(Event {
            line: Arc::clone(&self.line),
            body,
        })
    }
}

impl Drop for Events {
    fn drop(&mut self) {
        self.events.close();
        self.frames.close();
    }
}

/// One view of a host and the connection that feeds it.
#[derive(Default)]
pub struct Session {
    model: Model,
    link: Option<Link>,
    /// The newest ticket. It keeps counting across connections.
    issued: u64,
}

impl Session {
    /// The rows, which stay readable without a connection.
    pub fn model(&self) -> &Model {
        &self.model
    }

    pub fn status(&self) -> Status {
        self.model.status()
    }

    /// Whether a connection is attached. While the status is still offline, it is being opened.
    pub fn is_open(&self) -> bool {
        self.link.is_some()
    }

    /// Attaches a connection in place of any earlier one.
    ///
    /// The rows stay as they are until the new host state is complete. Late events of the earlier
    /// connection are ignored, and its unanswered requests are returned.
    pub fn connect(&mut self, transport: Transport) -> (Events, Lost) {
        let lost = self.disconnect();
        self.link = Some(Link {
            line: Arc::clone(&transport.line),
            frames: transport.frames.clone(),
            greeted: false,
            commands: BTreeSet::new(),
            texts: BTreeMap::new(),
            lookups: BTreeMap::new(),
        });
        let events = Events {
            line: transport.line,
            frames: transport.frames,
            events: transport.events,
            ended: false,
        };
        (events, lost)
    }

    /// Leaves the host and keeps the rows. Commands that are already queued may still be sent.
    pub fn disconnect(&mut self) -> Lost {
        self.model.disconnect();
        let Some(mut link) = self.link.take() else {
            return Lost::default();
        };
        Lost {
            commands: std::mem::take(&mut link.commands).into_iter().collect(),
            texts: std::mem::take(&mut link.texts).into_keys().collect(),
            lookups: std::mem::take(&mut link.lookups).into_keys().collect(),
        }
    }

    /// Applies one event. `None` means that nothing visible changed.
    pub fn receive(&mut self, event: Event) -> Option<Observation> {
        let link = self.link.as_mut();
        let link = link.filter(|link| Arc::ptr_eq(&link.line, &event.line))?;
        let handled = match event.body {
            Body::Frame(frame) => link.handle(&mut self.model, frame),
            Body::Ended(reason) => Err(reason),
        };
        handled.unwrap_or_else(|reason| {
            let lost = self.disconnect();
            Some(Observation::Ended { reason, lost })
        })
    }

    /// Queues a command that the current rows allow.
    ///
    /// An error means that nothing was sent. A ticket means that the outcome is open until an
    /// [`Observation`] names it or [`Lost`] lists it. A lost command is never repeated here.
    pub fn send(&mut self, command: Command<'_>) -> Result<Ticket, SendError> {
        let link = self.link.as_mut().ok_or(SendError::Offline)?;
        if link.commands.len() >= MAX_COMMANDS {
            return Err(SendError::Busy);
        }
        let ticket = Ticket(self.issued + 1);
        let frame = self.model.command(link.request(ticket), command);
        link.queue(&frame.map_err(SendError::Rejected)?)?;
        self.issued = ticket.0;
        link.commands.insert(ticket);
        Ok(ticket)
    }

    /// Requests a diff, file list or log by the digest in a task row.
    ///
    /// It answers with [`Observation::Text`] once the complete bytes match the digest.
    pub fn read_text(&mut self, digest: &str) -> Result<Ticket, SendError> {
        let link = self.link.as_mut().filter(|link| link.greeted);
        let link = link.ok_or(SendError::Offline)?;
        if link.texts.len() >= MAX_TEXTS {
            return Err(SendError::Busy);
        }
        let ticket = Ticket(self.issued + 1);
        link.ask(ticket, digest, 0)?;
        self.issued = ticket.0;
        let blob = Blob {
            digest: digest.into(),
            bytes: Vec::new(),
            hash: Sha256::new(),
        };
        link.texts.insert(ticket, blob);
        Ok(ticket)
    }

    /// Asks for committed files of a repository at the commit in its current row, for one earlier
    /// request of a listed task, or for the views installed on this host.
    ///
    /// Each ticket gets exactly one of [`Observation::Found`], [`Observation::LookupFailed`] or a
    /// place in [`Lost`]. A lookup changes nothing on the host, so it can always be asked again.
    pub fn lookup(&mut self, query: Lookup) -> Result<Ticket, SendError> {
        let link = self.link.as_mut().ok_or(SendError::Offline)?;
        if link.lookups.len() >= MAX_LOOKUPS {
            return Err(SendError::Busy);
        }
        let ticket = Ticket(self.issued + 1);
        let frame = self.model.lookup(link.request(ticket), &query);
        link.queue(&frame.map_err(SendError::Rejected)?)?;
        self.issued = ticket.0;
        link.lookups.insert(ticket, query);
        Ok(ticket)
    }
}

/// The session's side of one connection.
struct Link {
    line: Arc<Line>,
    frames: Sender<String>,
    greeted: bool,
    commands: BTreeSet<Ticket>,
    texts: BTreeMap<Ticket, Blob>,
    lookups: BTreeMap<Ticket, Lookup>,
}

impl Drop for Link {
    fn drop(&mut self) {
        // The events hold another sender, so dropping this one would not wake the adapter.
        self.frames.close();
    }
}

impl Link {
    fn handle(
        &mut self,
        model: &mut Model,
        frame: HostFrame,
    ) -> Result<Option<Observation>, Reason> {
        match frame {
            HostFrame::Welcome { door, .. } if !self.greeted => {
                if door != Door::Person {
                    return Err(Reason::NotPerson);
                }
                self.greeted = true;
                self.install(model, frame)
            }
            HostFrame::Refused { req, code, detail } if !self.greeted && req == HELLO_REQUEST => {
                Err(Reason::Refused { code, detail })
            }
            _ if !self.greeted => Err(Reason::Unexpected),
            HostFrame::Snapshot { .. } | HostFrame::Delta { .. } | HostFrame::Resync { .. } => {
                self.install(model, frame)
            }
            HostFrame::Accepted { req, run, .. } => {
                let ticket = self.ticket(&req)?;
                if !self.commands.remove(&ticket) {
                    return Err(Reason::Unexpected);
                }
                Ok(Some(Observation::Accepted { ticket, task: run }))
            }
            HostFrame::Refused { req, code, detail } => {
                let ticket = self.ticket(&req)?;
                if self.commands.remove(&ticket) {
                    return Ok(Some(Observation::Refused {
                        ticket,
                        code,
                        detail,
                    }));
                }
                if self.texts.remove(&ticket).is_some() {
                    let error = TextError::Refused { code, detail };
                    return Ok(Some(Observation::TextFailed { ticket, error }));
                }
                self.lookups.remove(&ticket).ok_or(Reason::Unexpected)?;
                let error = LookupError::Refused { code, detail };
                Ok(Some(Observation::LookupFailed { ticket, error }))
            }
            HostFrame::BlobPart {
                req,
                offset,
                bytes,
                last,
            } => {
                let ticket = self.ticket(&req)?;
                self.extend(ticket, offset, &bytes, last)
            }
            HostFrame::Rows { req, rows, next } => {
                let ticket = self.ticket(&req)?;
                let asked = self.lookups.remove(&ticket).ok_or(Reason::Unexpected)?;
                let error = match model.check_lookup(&asked) {
                    Err(rejection) => LookupError::Outdated(rejection),
                    Ok(()) => match lookup::read(&asked, rows, next.as_deref()) {
                        Some(found) => return Ok(Some(Observation::Found { ticket, found })),
                        None => LookupError::Damaged,
                    },
                };
                Ok(Some(Observation::LookupFailed { ticket, error }))
            }
            HostFrame::Welcome { .. } => Err(Reason::Unexpected),
        }
    }

    fn install(&self, model: &mut Model, frame: HostFrame) -> Result<Option<Observation>, Reason> {
        let before = model.status();
        let ack = model.apply(frame).map_err(Reason::Fault)?;
        if let Some(ack) = &ack {
            follow(self.queue(ack))?;
        }
        let visible = ack.is_some() || model.status() != before;
        Ok(visible.then_some(Observation::Updated))
    }

    fn extend(
        &mut self,
        ticket: Ticket,
        offset: u64,
        bytes: &[u8],
        last: bool,
    ) -> Result<Option<Observation>, Reason> {
        let mut blob = self.texts.remove(&ticket).ok_or(Reason::Unexpected)?;
        let read = match blob.append(offset, bytes) {
            Ok(()) if last => blob.finish(),
            Ok(()) => {
                let asked = self.ask(ticket, &blob.digest, blob.bytes.len() as u64);
                self.texts.insert(ticket, blob);
                return follow(asked).map(|()| None);
            }
            Err(error) => Err(error),
        };
        Ok(Some(match read {
            Ok(text) => Observation::Text { ticket, text },
            Err(error) => Observation::TextFailed { ticket, error },
        }))
    }

    fn request(&self, ticket: Ticket) -> String {
        format!("{}-{}", self.line.prefix, ticket.0)
    }

    fn ticket(&self, req: &str) -> Result<Ticket, Reason> {
        let number: Option<u64> = req
            .rsplit_once('-')
            .and_then(|(_, number)| number.parse().ok());
        number
            .map(Ticket)
            .filter(|ticket| self.request(*ticket) == req)
            .ok_or(Reason::Unexpected)
    }

    fn ask(&self, ticket: Ticket, digest: &str, offset: u64) -> Result<(), SendError> {
        self.queue(&ClientFrame::Blob {
            req: self.request(ticket),
            digest: digest.into(),
            offset,
            length: MAX_BLOB_BYTES as u64,
        })
    }

    fn queue(&self, frame: &ClientFrame) -> Result<(), SendError> {
        let text = encode_client(frame).map_err(SendError::Invalid)?;
        self.frames.try_send(text).map_err(|error| {
            if error.is_full() {
                SendError::Busy
            } else {
                SendError::Offline
            }
        })
    }
}

/// Judges a frame that the session queued on its own, which nobody else would notice failing.
fn follow(queued: Result<(), SendError>) -> Result<(), Reason> {
    match queued {
        Err(SendError::Busy) => Err(Reason::Stalled),
        Err(SendError::Invalid(error)) => Err(Reason::Malformed(error)),
        // A closed adapter gives its own reason after the frames it already delivered.
        _ => Ok(()),
    }
}

/// A text being read. Hashing each part as it arrives keeps every event short.
struct Blob {
    digest: String,
    bytes: Vec<u8>,
    hash: Sha256,
}

impl Blob {
    fn append(&mut self, offset: u64, bytes: &[u8]) -> Result<(), TextError> {
        if offset != self.bytes.len() as u64 {
            return Err(TextError::Damaged);
        }
        if self.bytes.len() + bytes.len() > MAX_TEXT_SIZE {
            return Err(TextError::TooLarge);
        }
        self.hash.update(bytes);
        self.bytes.extend_from_slice(bytes);
        Ok(())
    }

    fn finish(self) -> Result<String, TextError> {
        if hex(self.hash.finalize().iter()) != self.digest {
            return Err(TextError::Damaged);
        }
        String::from_utf8(self.bytes).map_err(|_| TextError::NotText)
    }
}

/// Spells a digest as the protocol does.
fn hex<'a>(bytes: impl Iterator<Item = &'a u8>) -> String {
    let mut text = String::with_capacity(64);
    for byte in bytes {
        // Writing to a String cannot fail.
        let _ = write!(text, "{byte:02x}");
    }
    text
}
