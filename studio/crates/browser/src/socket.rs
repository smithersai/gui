//! The browser adapter. Two local tasks own the socket, so nothing here can hold up the interface.
//!
//! Callbacks only leave work behind and never run the app. The reader hands frames to the app and
//! then says why there are no more. The writer lasts until the app's queue closes, whichever side
//! ended the connection, and then removes every callback. Nothing reconnects or is sent again here.

use std::cell::{Cell, OnceCell};
use std::io::ErrorKind;
use std::rc::Rc;

use async_channel::{Receiver, Sender, bounded};
use js_sys::{JsString, Uint8Array};
use studio_link::{Port, Reason, Transport};
use studio_wire::{
    ClientFrame, Door, ErrorCode, HELLO_REQUEST, HostFrame, MAX_BODY_BYTES, Proto, Token,
    WireError, decode_host, encode_client,
};
use wasm_bindgen::closure::Closure;
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::spawn_local;
use web_sys::{CloseEvent, MessageEvent, WebSocket, Window};

const BUILD: &str = concat!("browser-", env!("CARGO_PKG_VERSION"));
const INSECURE: &str = "Open Studio over HTTPS or at http://127.0.0.1 to connect.";
const INVALID: &str = "That pairing code is not valid. Copy it again.";
const UNABLE: &str = "This browser could not open a connection to the host.";

/// How long the host may take to greet and to accept data.
const PATIENCE_MS: i32 = 10_000;
/// The browser never says when it has room again, so a full buffer is checked this often.
const POLL_MS: i32 = 50;
const MAX_POLLS: i32 = PATIENCE_MS / POLL_MS;
/// What the browser may hold before more is handed to it. The largest frame always fits.
const MAX_BUFFERED_BYTES: usize = 4 * MAX_BODY_BYTES;
/// Room for the largest snapshot, the states that may follow it unacknowledged and the replies that
/// the host queues.
const MAX_WAITING_BYTES: usize = 40 * 1024 * 1024;
/// Twice the parts of the longest snapshot.
const MAX_WAITING_FRAMES: usize = 8 * 1024;
/// What browsers report when a connection ends without a closing handshake.
const ABNORMAL: u16 = 1006;

thread_local! {
    /// A fresh identity for this run of the page.
    static CLIENT: OnceCell<String> = const { OnceCell::new() };
}

/// Starts connecting to this page's own host and returns at once. Any later failure arrives as the
/// last event.
///
/// An error can be shown to a person and never contains the token.
pub(crate) fn connect(token: &str) -> Result<Transport, String> {
    let window = web_sys::window().ok_or(UNABLE)?;
    let address = own_host(&window).ok_or(INSECURE)?;
    let client = client(&window).ok_or(UNABLE)?;
    let hello = hello(token, client).map_err(|_| INVALID)?;
    let prefix = random(&window).ok_or(UNABLE)?;
    let (transport, port) = Transport::pair(&prefix).map_err(|_| UNABLE)?;
    let (intake, messages) = Intake::new(port);
    let connection = Rc::new(Connection {
        socket: WebSocket::new(&address).map_err(|_| UNABLE)?,
        opened: Cell::new(false),
        intake,
    });
    let Some(callbacks) = Callbacks::attach(&connection, hello) else {
        connection.end(Reason::Closed);
        return Err(UNABLE.into());
    };
    spawn_local(Rc::clone(&connection).read(messages));
    spawn_local(connection.write(callbacks));
    Ok(transport)
}

fn own_host(window: &Window) -> Option<String> {
    let page = window.location();
    address(
        &page.protocol().ok()?,
        &page.hostname().ok()?,
        &page.host().ok()?,
    )
}

/// Allows only TLS or IPv4 loopback, since the token travels over this connection.
fn address(protocol: &str, hostname: &str, host: &str) -> Option<String> {
    match (protocol, hostname) {
        ("https:", _) => Some(format!("wss://{host}/ws")),
        ("http:", "127.0.0.1") => Some(format!("ws://{host}/ws")),
        _ => None,
    }
}

fn client(window: &Window) -> Option<String> {
    CLIENT.with(|client| {
        if let Some(client) = client.get() {
            return Some(client.clone());
        }
        let fresh = random(window)?;
        Some(client.get_or_init(|| fresh).clone())
    })
}

/// 32 hexadecimal digits that nobody can guess.
fn random(window: &Window) -> Option<String> {
    // The browser refuses to fill shared memory, which a build with threads uses for everything
    // that belongs to Rust.
    let bytes = Uint8Array::new_with_length(16);
    let crypto = window.crypto().ok()?;
    crypto.get_random_values_with_js_u8_array(&bytes).ok()?;
    let bytes = bytes.to_vec();
    Some(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// The only frame that ever holds the token.
fn hello(token: &str, client: String) -> Result<String, WireError> {
    encode_client(&ClientFrame::Hello {
        proto: Proto,
        build: BUILD.into(),
        client,
        token: Token(token.trim().into()),
        // Every connection starts with a complete snapshot.
        resume: None,
    })
}

/// Accepts the welcome of a person as the first frame. Any other says why the connection ends.
fn admit(first: &HostFrame) -> Result<(), Reason> {
    match first {
        HostFrame::Welcome {
            door: Door::Person, ..
        } => Ok(()),
        HostFrame::Welcome { .. } => Err(Reason::NotPerson),
        HostFrame::Refused { req, code, detail } if req == HELLO_REQUEST => Err(Reason::Refused {
            code: code.clone(),
            detail: detail.clone(),
        }),
        _ => Err(Reason::Unexpected),
    }
}

/// Explains a close code. The browser does not say why a socket never opened.
fn closed(opened: bool, code: u16) -> Reason {
    match code {
        _ if !opened => Reason::Unreachable(ErrorKind::ConnectionRefused),
        // A normal end, a host that is going away and an end without a code.
        1000 | 1001 | 1005 => Reason::Closed,
        // The host objected to something, such as a hello that came too late.
        1008 => Reason::Failed(ErrorKind::ConnectionAborted),
        // The host has no room for another connection.
        1013 => Reason::Failed(ErrorKind::ResourceBusy),
        _ => Reason::Failed(ErrorKind::ConnectionReset),
    }
}

fn malformed(code: ErrorCode) -> Reason {
    Reason::Malformed(WireError { code, path: "" })
}

/// Everything that has arrived and not reached the app yet. It knows nothing about the browser.
struct Intake {
    port: Port,
    /// Undecoded messages, which take far less memory than frames.
    inbox: Sender<String>,
    waiting: Cell<usize>,
    greeted: Cell<bool>,
    ended: OnceCell<Reason>,
}

impl Intake {
    fn new(port: Port) -> (Self, Receiver<String>) {
        let (inbox, messages) = bounded(MAX_WAITING_FRAMES);
        let intake = Self {
            port,
            inbox,
            waiting: Cell::new(0),
            greeted: Cell::new(false),
            ended: OnceCell::new(),
        };
        (intake, messages)
    }

    /// Keeps a message without waiting. A browser cannot slow the host down, so there is a limit.
    fn accept(&self, text: String) -> Result<(), Reason> {
        let waiting = self.waiting.get().saturating_add(text.len());
        if waiting > MAX_WAITING_BYTES || self.inbox.is_full() {
            return Err(Reason::Failed(ErrorKind::QuotaExceeded));
        }
        self.waiting.set(waiting);
        // This only fails after the end, when nothing more counts.
        let _ = self.inbox.try_send(text);
        Ok(())
    }

    /// Accepts nothing more. Only the first reason counts.
    fn end(&self, reason: Reason) {
        let _ = self.ended.set(reason);
        self.inbox.close();
    }

    /// Hands every frame to the app in order and then says why there are no more.
    async fn deliver(&self, messages: &Receiver<String>) {
        let reason = match self.forward(messages).await {
            // This frame arrived before any later end of the socket.
            Err(reason) => reason,
            Ok(()) => self.ended.get().cloned().unwrap_or(Reason::Closed),
        };
        self.port.close(reason);
    }

    async fn forward(&self, messages: &Receiver<String>) -> Result<(), Reason> {
        while let Ok(text) = messages.recv().await {
            let left = self.waiting.get().saturating_sub(text.len());
            self.waiting.set(left);
            let frame = decode_host(text).map_err(Reason::Malformed)?;
            if !self.greeted.get() {
                admit(&frame)?;
                self.greeted.set(true);
            }
            // Later messages wait in the inbox while the app is busy.
            if self.port.events.send(frame).await.is_err() {
                break;
            }
        }
        Ok(())
    }
}

/// One socket, shared by its callbacks and both tasks. It must not own the callbacks, because they
/// keep it alive.
struct Connection {
    socket: WebSocket,
    opened: Cell<bool>,
    intake: Intake,
}

impl Connection {
    fn greet(&self, hello: &str) {
        self.opened.set(true);
        if self.socket.send_with_str(hello).is_err() {
            self.end(Reason::Failed(ErrorKind::BrokenPipe));
        }
    }

    fn take(&self, data: &JsValue) {
        let taken = match data.dyn_ref::<JsString>() {
            // Text never has more UTF-16 units than bytes, so this refuses before it copies.
            Some(text) if text.length() as usize > MAX_BODY_BYTES => {
                Err(malformed(ErrorCode::Size))
            }
            Some(text) => self.intake.accept(text.into()),
            // Binary messages carry audio, which is never negotiated here.
            None => Err(malformed(ErrorCode::Kind)),
        };
        if let Err(reason) = taken {
            self.end(reason);
        }
    }

    fn expire(&self) {
        if !self.intake.greeted.get() {
            self.end(Reason::TimedOut);
        }
    }

    fn end(&self, reason: Reason) {
        self.intake.end(reason);
        // This cannot fail without a code, and what was already sent still goes out.
        let _ = self.socket.close();
    }

    async fn read(self: Rc<Self>, messages: Receiver<String>) {
        self.intake.deliver(&messages).await;
        self.end(Reason::Closed);
    }

    /// Sends what the app queues. After a failure it still waits for the reader, which closes the
    /// queue once the app has every frame that arrived.
    async fn write(self: Rc<Self>, callbacks: Callbacks) {
        while let Ok(text) = self.intake.port.frames.recv().await {
            if let Err(reason) = self.send(&text).await {
                self.end(reason);
            }
        }
        // The app left, unless the reader has already given a better reason.
        self.intake.port.close(Reason::Closed);
        self.end(Reason::Closed);
        drop(callbacks);
    }

    /// Hands one frame to the browser as soon as it has room.
    async fn send(&self, text: &str) -> Result<(), Reason> {
        // Only the hello may come before the welcome, and a session follows that too.
        if !self.intake.greeted.get() {
            return Err(Reason::Unexpected);
        }
        let mut lowest = u32::MAX;
        let mut stalls = 0;
        while self.socket.ready_state() == WebSocket::OPEN {
            let buffered = self.socket.buffered_amount();
            if (buffered as usize).saturating_add(text.len()) <= MAX_BUFFERED_BYTES {
                let sent = self.socket.send_with_str(text);
                return sent.map_err(|_| Reason::Failed(ErrorKind::BrokenPipe));
            }
            stalls = if buffered < lowest { 0 } else { stalls + 1 };
            if stalls >= MAX_POLLS {
                return Err(Reason::TimedOut);
            }
            lowest = buffered;
            pause().await.ok_or(Reason::TimedOut)?;
        }
        // The close event says why, and the session then reports this request as lost.
        Ok(())
    }
}

/// Everything the browser may call. Dropping this detaches it all, so nothing runs afterwards.
struct Callbacks {
    socket: WebSocket,
    _deadline: Timer,
    _opened: Closure<dyn FnMut()>,
    _message: Closure<dyn FnMut(MessageEvent)>,
    _failed: Closure<dyn FnMut()>,
    _closed: Closure<dyn FnMut(CloseEvent)>,
}

impl Callbacks {
    /// `None` means that the browser refused the timer, and then nothing is attached.
    fn attach(connection: &Rc<Connection>, hello: String) -> Option<Self> {
        let line = Rc::clone(connection);
        let deadline = Timer::start(PATIENCE_MS, move || line.expire())?;

        // This runs at most once, which also frees the token.
        let line = Rc::clone(connection);
        let opened: Closure<dyn FnMut()> = Closure::once(move || line.greet(&hello));
        let line = Rc::clone(connection);
        let message = Closure::<dyn FnMut(MessageEvent)>::new(move |event: MessageEvent| {
            line.take(&event.data());
        });
        let line = Rc::clone(connection);
        let failed = Closure::<dyn FnMut()>::new(move || {
            line.end(closed(line.opened.get(), ABNORMAL));
        });
        let line = Rc::clone(connection);
        let ended = Closure::<dyn FnMut(CloseEvent)>::new(move |event: CloseEvent| {
            line.end(closed(line.opened.get(), event.code()));
        });

        let socket = connection.socket.clone();
        socket.set_onopen(Some(opened.as_js_value().unchecked_ref()));
        socket.set_onmessage(Some(message.as_js_value().unchecked_ref()));
        socket.set_onerror(Some(failed.as_js_value().unchecked_ref()));
        socket.set_onclose(Some(ended.as_js_value().unchecked_ref()));
        Some(Self {
            socket,
            _deadline: deadline,
            _opened: opened,
            _message: message,
            _failed: failed,
            _closed: ended,
        })
    }
}

impl Drop for Callbacks {
    fn drop(&mut self) {
        self.socket.set_onopen(None);
        self.socket.set_onmessage(None);
        self.socket.set_onerror(None);
        self.socket.set_onclose(None);
    }
}

/// Runs its work once, unless it is dropped first.
struct Timer {
    window: Window,
    id: i32,
    _work: Closure<dyn FnMut()>,
}

impl Timer {
    fn start(wait_ms: i32, work: impl FnMut() + 'static) -> Option<Self> {
        let window = web_sys::window()?;
        let work = Closure::<dyn FnMut()>::new(work);
        let id = window
            .set_timeout_with_callback_and_timeout_and_arguments_0(
                work.as_js_value().unchecked_ref(),
                wait_ms,
            )
            .ok()?;
        Some(Self {
            window,
            id,
            _work: work,
        })
    }
}

impl Drop for Timer {
    fn drop(&mut self) {
        self.window.clear_timeout_with_handle(self.id);
    }
}

/// Waits for one poll. `None` means that the browser refused the timer.
async fn pause() -> Option<()> {
    let (ring, rung) = bounded(1);
    let _timer = Timer::start(POLL_MS, move || {
        let _ = ring.try_send(());
    })?;
    rung.recv().await.ok()
}

#[cfg(test)]
mod tests {
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    use studio_link::{Events, Lost, Observation, Session};
    use studio_wire::{decode_client, encode_host};

    use super::*;

    const TOKEN: &str = "an-example-token-for-tests";

    struct Desk {
        session: Session,
        events: Events,
        intake: Intake,
        messages: Receiver<String>,
    }

    impl Desk {
        fn new() -> Self {
            let (transport, port) = Transport::pair("0123456789abcdef").expect("a pair");
            let (intake, messages) = Intake::new(port);
            let mut session = Session::default();
            let (events, _) = session.connect(transport);
            Self {
                session,
                events,
                intake,
                messages,
            }
        }

        fn next(&mut self) -> Option<Observation> {
            let event = now(self.events.recv()).expect("an event");
            self.session.receive(event)
        }
    }

    /// Runs work that has nothing to wait for.
    fn now<T>(work: impl Future<Output = T>) -> T {
        let mut work = pin!(work);
        let mut context = Context::from_waker(Waker::noop());
        match work.as_mut().poll(&mut context) {
            Poll::Ready(value) => value,
            Poll::Pending => panic!("this had to wait"),
        }
    }

    fn text(frame: &HostFrame) -> String {
        encode_host(frame).expect("a valid frame")
    }

    fn welcome(door: Door) -> String {
        text(&HostFrame::Welcome {
            proto: Proto,
            epoch: "e1".into(),
            door,
            capabilities: Vec::new(),
        })
    }

    fn resync() -> String {
        text(&HostFrame::Resync {
            reason: "gap".into(),
        })
    }

    fn refused(req: &str) -> String {
        text(&HostFrame::Refused {
            req: req.into(),
            code: "unauthenticated".into(),
            detail: "Pair again".into(),
        })
    }

    fn ended(reason: Reason) -> Option<Observation> {
        let lost = Lost::default();
        Some(Observation::Ended { reason, lost })
    }

    #[test]
    fn everything_that_arrived_comes_before_the_first_reason() {
        let mut desk = Desk::new();
        for message in [welcome(Door::Person), resync()] {
            assert_eq!(desk.intake.accept(message), Ok(()));
        }
        let reason = Reason::Failed(ErrorKind::ConnectionReset);
        desk.intake.end(reason.clone());
        desk.intake.end(Reason::Closed);
        now(desk.intake.deliver(&desk.messages));

        assert_eq!(desk.intake.waiting.get(), 0);
        assert_eq!(desk.next(), Some(Observation::Updated));
        assert_eq!(desk.next(), Some(Observation::Updated));
        assert_eq!(desk.next(), ended(reason));
        assert!(now(desk.events.recv()).is_none());
    }

    #[test]
    fn only_the_welcome_of_a_person_opens_the_connection() {
        let refusal = Reason::Refused {
            code: "unauthenticated".into(),
            detail: "Pair again".into(),
        };
        let untagged = WireError {
            code: ErrorCode::Tag,
            path: "t",
        };
        for (first, reason) in [
            (resync(), Reason::Unexpected),
            (refused("r1"), Reason::Unexpected),
            (refused(HELLO_REQUEST), refusal),
            (welcome(Door::Frame), Reason::NotPerson),
            ("{}".into(), Reason::Malformed(untagged)),
            (String::new(), malformed(ErrorCode::Size)),
        ] {
            let mut desk = Desk::new();
            assert_eq!(desk.intake.accept(first), Ok(()));
            // The host closes right after it refuses, and that says less.
            desk.intake.end(closed(true, 1008));
            now(desk.intake.deliver(&desk.messages));
            assert!(!desk.intake.greeted.get());
            assert_eq!(desk.next(), ended(reason));
        }
    }

    #[test]
    fn a_host_that_runs_too_far_ahead_is_refused() {
        let full = Err(Reason::Failed(ErrorKind::QuotaExceeded));
        let frames = MAX_WAITING_BYTES / MAX_BODY_BYTES;
        for (size, count) in [(MAX_BODY_BYTES, frames), (1, MAX_WAITING_FRAMES)] {
            let desk = Desk::new();
            let message = "x".repeat(size);
            for _ in 0..count {
                assert_eq!(desk.intake.accept(message.clone()), Ok(()));
            }
            assert_eq!(desk.intake.accept(message), full);
        }
    }

    #[test]
    fn leaving_ends_both_directions() {
        let Desk {
            session,
            events,
            intake,
            messages,
        } = Desk::new();
        drop(session);
        assert!(now(intake.port.frames.recv()).is_err());

        assert_eq!(intake.accept(welcome(Door::Person)), Ok(()));
        drop(events);
        now(intake.deliver(&messages));
    }

    #[test]
    fn only_the_hello_holds_the_token() {
        let sent = hello(&format!(" {TOKEN}\n"), "c1".into()).expect("a valid hello");
        let expected = ClientFrame::Hello {
            proto: Proto,
            build: BUILD.into(),
            client: "c1".into(),
            token: Token(TOKEN.into()),
            resume: None,
        };
        assert_eq!(decode_client(sent), Ok(expected));

        let error = hello("short", "c1".into()).expect_err("an invalid token");
        assert_eq!(error.path, "token");
    }

    #[test]
    fn only_this_page_over_tls_or_loopback_is_dialed() {
        for (protocol, hostname, host, expected) in [
            (
                "http:",
                "127.0.0.1",
                "127.0.0.1:4100",
                Some("ws://127.0.0.1:4100/ws"),
            ),
            (
                "https:",
                "studio.example",
                "studio.example",
                Some("wss://studio.example/ws"),
            ),
            ("http:", "localhost", "localhost:4100", None),
            ("http:", "studio.example", "studio.example", None),
            ("file:", "", "", None),
        ] {
            assert_eq!(address(protocol, hostname, host).as_deref(), expected);
        }
    }

    #[test]
    fn every_close_has_a_reason() {
        let refused = Reason::Unreachable(ErrorKind::ConnectionRefused);
        assert_eq!(closed(false, ABNORMAL), refused);
        for code in [1000, 1001, 1005] {
            assert_eq!(closed(true, code), Reason::Closed);
        }
        for (code, kind) in [
            (ABNORMAL, ErrorKind::ConnectionReset),
            (1008, ErrorKind::ConnectionAborted),
            (1013, ErrorKind::ResourceBusy),
        ] {
            assert_eq!(closed(true, code), Reason::Failed(kind));
        }
    }
}
