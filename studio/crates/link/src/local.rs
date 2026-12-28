//! The native adapter. Two threads own the socket, so nothing here can hold up the interface.
//!
//! Each thread that ends closes the port and the socket, which wakes the other one.

use std::fs;
use std::io::{self, ErrorKind, Read, Write};
use std::net::Shutdown;
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use studio_wire::{
    ClientFrame, PacketKind, PacketReader, Proto, Token, WireError, decode_host, encode_client,
    packet,
};

use crate::{Port, Reason, Transport};

const CHUNK_BYTES: usize = 64 * 1024;

/// How to reach the host on this computer. It can be used for any number of connections.
#[derive(Clone)]
pub struct Local {
    /// An absolute path in a folder that only this user can open.
    pub socket: PathBuf,
    pub build: String,
    /// A fresh identity for this run of the app.
    pub client: String,
    /// The host's token for native apps.
    pub token: Token,
    /// How long the host may take to greet, to finish a packet and to accept data.
    pub patience: Duration,
}

impl Local {
    pub const PATIENCE: Duration = Duration::from_secs(10);

    /// Starts connecting and returns at once. Any later failure arrives as the last event.
    ///
    /// `prefix` follows the rules of [`Transport::pair`]. An error means that a value does not fit
    /// the protocol, and it never contains the value.
    pub fn connect(&self, prefix: &str) -> Result<Transport, WireError> {
        let hello = encode_client(&ClientFrame::Hello {
            proto: Proto,
            build: self.build.clone(),
            client: self.client.clone(),
            token: self.token.clone(),
            // Every connection starts with a complete snapshot.
            resume: None,
        })?;
        let hello = packet(PacketKind::Json, hello)?;
        let (transport, port) = Transport::pair(prefix)?;
        let port = Arc::new(port);
        let worker = Arc::clone(&port);
        let socket = self.socket.clone();
        let patience = self.patience;
        let started = spawn("studio-link-write", move || {
            if let Err(reason) = run(&socket, &hello, &worker, patience) {
                worker.close(reason);
            }
        });
        if let Err(reason) = started {
            port.close(reason);
        }
        Ok(transport)
    }
}

fn spawn(name: &str, work: impl FnOnce() + Send + 'static) -> Result<(), Reason> {
    let thread = thread::Builder::new().name(name.into());
    thread.spawn(work).map(drop).map_err(failed)
}

/// Connects, starts the reader and then writes until the connection ends.
fn run(socket: &Path, hello: &[u8], port: &Arc<Port>, patience: Duration) -> Result<(), Reason> {
    let mut stream = open(socket)?;
    stream.set_write_timeout(Some(patience)).map_err(failed)?;
    let input = stream.try_clone().map_err(failed)?;
    let reader = Arc::clone(port);
    spawn("studio-link-read", move || {
        let result = read(&input, &reader, patience);
        finish(&input, &reader, result);
    })?;
    let result = write(&mut stream, hello, port);
    finish(&stream, port, result);
    Ok(())
}

fn open(socket: &Path) -> Result<UnixStream, Reason> {
    let unreachable = |error: io::Error| Reason::Unreachable(error.kind());
    let folder = socket.parent().filter(|_| socket.is_absolute());
    let folder = fs::symlink_metadata(folder.ok_or(Reason::NotPrivate)?).map_err(unreachable)?;
    // Only its owner can look into such a folder, so nobody else can have placed the socket.
    if !folder.is_dir() || folder.mode() & 0o077 != 0 {
        return Err(Reason::NotPrivate);
    }
    UnixStream::connect(socket).map_err(unreachable)
}

fn finish(stream: &UnixStream, port: &Port, result: Result<(), Reason>) {
    // The reason goes first, since the other thread wakes up with a less precise one.
    port.close(result.err().unwrap_or(Reason::Closed));
    // This only fails when the socket is already disconnected.
    let _ = stream.shutdown(Shutdown::Both);
}

fn write(stream: &mut UnixStream, hello: &[u8], port: &Port) -> Result<(), Reason> {
    stream.write_all(hello).map_err(failed)?;
    while let Ok(text) = port.frames.recv_blocking() {
        let bytes = packet(PacketKind::Json, text).map_err(Reason::Malformed)?;
        stream.write_all(&bytes).map_err(failed)?;
    }
    Ok(())
}

fn read(mut stream: &UnixStream, port: &Port, patience: Duration) -> Result<(), Reason> {
    let mut packets = PacketReader::default();
    let mut chunk = vec![0; CHUNK_BYTES];
    // The host must greet in time, and a packet that has begun must end in time. A quiet
    // connection between packets has no deadline.
    let mut deadline = Some(Instant::now() + patience);
    loop {
        let left = deadline.map(|at| at.saturating_duration_since(Instant::now()));
        if left == Some(Duration::ZERO) {
            return Err(Reason::TimedOut);
        }
        // macOS refuses this once the peer has closed. Reads cannot block then, and the last
        // frames may still be waiting, so it is not a failure.
        let _ = stream.set_read_timeout(left);
        let count = match stream.read(&mut chunk) {
            Ok(0) => return packets.end().map_err(Reason::Malformed),
            Ok(count) => count,
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) => return Err(failed(error)),
        };
        let mut input = &chunk[..count];
        while !input.is_empty() {
            let Some(packet) = packets.read(&mut input).map_err(Reason::Malformed)? else {
                deadline.get_or_insert_with(|| Instant::now() + patience);
                break;
            };
            deadline = None;
            let frame = decode_host(packet.body).map_err(Reason::Malformed)?;
            // Waiting here stops reading, so a busy app slows the host instead of using memory.
            if port.events.send_blocking(frame).is_err() {
                return Ok(());
            }
        }
    }
}

fn failed(error: io::Error) -> Reason {
    match error.kind() {
        // Systems report an expired socket timeout as either kind.
        ErrorKind::WouldBlock | ErrorKind::TimedOut => Reason::TimedOut,
        kind => Reason::Failed(kind),
    }
}
