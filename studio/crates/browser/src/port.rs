//! The browser supplies storage, speech and a socket. The native and browser
//! windows make the same decisions from studio_link's verified model.

use studio_link::{Events, Lost, Observation, Session, Ticket, Transport};
use studio_ui::Event;

type Changes = Vec<Event<Ticket>>;

/// The link requires a person welcome. A partial snapshot must never expose
/// saved drafts, nor can a welcome alone dismiss the pairing page.
async fn pair(transport: Transport) -> Option<(Session, Events)> {
    let mut session = Session::default();
    let (mut events, _) = session.connect(transport);
    while let Some(event) = events.recv().await {
        match session.receive(event) {
            Some(Observation::Ended { .. }) => break,
            Some(Observation::Updated) if session.model().is_live() => {
                return Some((session, events));
            }
            _ => {}
        }
    }
    None
}

fn observed(observation: Observation) -> Changes {
    vec![match observation {
        Observation::Updated => Event::Updated,
        Observation::Accepted { ticket, task } => Event::Accepted { ticket, task },
        Observation::Refused { ticket, detail, .. } => Event::Refused { ticket, detail },
        Observation::Text { ticket, text } => Event::Text {
            ticket,
            result: Ok(text),
        },
        Observation::TextFailed { ticket, error } => Event::Text {
            ticket,
            result: Err(error.to_string()),
        },
        Observation::Found { ticket, found } => Event::Found {
            ticket,
            result: Ok(found),
        },
        Observation::LookupFailed { ticket, error } => Event::Found {
            ticket,
            result: Err(error.to_string()),
        },
        Observation::Ended { reason, lost } => {
            let mut changes = interrupted(lost);
            changes.push(Event::Notice(reason.to_string()));
            changes.push(Event::Updated);
            return changes;
        }
    }]
}

/// A command may have committed. Report each ticket exactly once and never
/// rebuild a request from its old payload, including on manual replacement.
fn interrupted(lost: Lost) -> Changes {
    const MESSAGE: &str = "The connection ended while this was loading. Open it again.";
    let texts = lost.texts.into_iter().map(|ticket| Event::Text {
        ticket,
        result: Err(MESSAGE.into()),
    });
    let lookups = lost.lookups.into_iter().map(|ticket| Event::Found {
        ticket,
        result: Err(MESSAGE.into()),
    });
    lost.commands
        .into_iter()
        .map(Event::Unknown)
        .chain(texts)
        .chain(lookups)
        .collect()
}

#[cfg(target_family = "wasm")]
pub(crate) mod live {
    use std::cell::RefCell;
    use std::future::pending;

    use async_channel::{Receiver, Sender, bounded, unbounded};
    use futures::{FutureExt, select};
    use sha2::{Digest, Sha256};
    use studio_link::{Events, Session, Ticket};
    use studio_model::{Command, Lookup, Model, Status};
    use studio_ui::{Draft, Event, Microphone, Port};
    use studio_wire::Token;

    use super::{Changes, interrupted, observed, pair};
    use crate::{drafts::Drafts, socket, speech::Speech};

    const NO_MIC: &str = "On-device dictation is unavailable in this browser window.";

    pub(crate) struct Live {
        session: Session,
        token: Token,
        reconnect: Sender<()>,
        drafts: Drafts,
        speech: Speech,
    }

    pub(crate) struct Inbox {
        host: Option<Events>,
        reconnect: Receiver<()>,
        local: Receiver<Event<Ticket>>,
    }

    impl Live {
        pub(crate) async fn open(token: Token) -> Option<(Self, Inbox)> {
            let (session, events) = pair(socket::connect(&token.0).ok()?).await?;
            let scope = Sha256::new()
                .chain_update(b"smithers:studio:gpui:drafts:v1\0")
                .chain_update(token.0.as_bytes())
                .finalize()
                .into();
            let (tx, local) = unbounded();
            let (retry, reconnect) = bounded(1);
            let live = Self {
                session,
                token,
                reconnect: retry,
                drafts: Drafts::new(tx.clone(), scope),
                speech: Speech::new(tx),
            };
            let inbox = Inbox {
                host: Some(events),
                reconnect,
                local,
            };
            Some((live, inbox))
        }

        pub(crate) fn close(&mut self) {
            self.reconnect.close();
            let _ = self.session.disconnect();
            self.speech.silence();
            self.drafts.flush();
        }
    }

    async fn receive(host: &mut Option<Events>) -> Option<studio_link::Event> {
        match host {
            Some(events) => events.recv().await,
            None => pending().await,
        }
    }

    impl Inbox {
        /// Drive all sources on the UI thread. No port borrow crosses an
        /// await or the subsequent WorkingPage::observe, which may send again.
        pub(crate) async fn next(&mut self, port: &RefCell<Live>) -> Option<Changes> {
            let incoming = select! {
                event = self.local.recv().fuse() => return Some(vec![event.ok()?]),
                again = self.reconnect.recv().fuse() => {
                    again.ok()?;
                    None
                },
                event = receive(&mut self.host).fuse() => Some(event?),
            };
            let mut live = port.borrow_mut();
            if let Some(event) = incoming {
                let seen = live.session.receive(event);
                // A protocol fault can end the session before socket close.
                // Dropping Events also wakes the adapter and stops this line.
                if !live.session.is_open() {
                    self.host = None;
                }
                return Some(seen.map_or_else(Vec::new, observed));
            }
            // A resync may already have completed since the press.
            if live.session.model().is_live() {
                return Some(Vec::new());
            }
            let transport = match socket::connect(&live.token.0) {
                Ok(transport) => transport,
                Err(reason) => return Some(vec![Event::Notice(reason)]),
            };
            let (events, lost) = live.session.connect(transport);
            self.host = Some(events);
            let mut changes = interrupted(lost);
            changes.push(Event::Updated);
            Some(changes)
        }
    }

    impl Port for Live {
        type Ticket = Ticket;

        fn model(&self) -> &Model {
            self.session.model()
        }

        fn send(&mut self, command: Command<'_>) -> Result<Ticket, String> {
            self.session.send(command).map_err(|e| e.to_string())
        }

        fn read_text(&mut self, digest: &str) -> Result<Ticket, String> {
            self.session.read_text(digest).map_err(|e| e.to_string())
        }

        fn lookup(&mut self, query: Lookup) -> Result<Ticket, String> {
            self.session.lookup(query).map_err(|e| e.to_string())
        }

        fn reconnect(&mut self) -> Result<(), String> {
            if self.session.is_open() && !matches!(self.session.status(), Status::Stale(_)) {
                return Ok(());
            }
            match self.reconnect.try_send(()) {
                Ok(()) | Err(async_channel::TrySendError::Full(())) => Ok(()),
                Err(_) => Err("Reload Studio to connect again.".into()),
            }
        }

        fn selected_task(&self) -> Option<String> {
            self.drafts.selected_task()
        }

        fn remember_task(&mut self, task: Option<&str>) {
            self.drafts.remember_task(task);
        }

        fn restore(&self, task: Option<&str>) -> Option<Draft> {
            self.drafts.restore(task)
        }

        fn save(&mut self, task: Option<&str>, draft: &Draft, sequence: u64) -> Result<(), String> {
            self.drafts.save(task, draft, sequence)
        }

        fn can_speak(&self) -> bool {
            self.speech.can_speak()
        }

        fn speak(&mut self, id: u64, text: &str) -> Result<(), String> {
            self.speech.speak(id, text)
        }

        fn silence(&mut self) {
            self.speech.silence();
        }

        fn microphone(&self) -> Microphone {
            Microphone::Unavailable(NO_MIC.into())
        }

        fn request_permission(&mut self) -> Result<(), String> {
            Err(NO_MIC.into())
        }

        fn start_listening(&mut self, _id: u64) -> Result<(), String> {
            Err(NO_MIC.into())
        }

        // There is no capture or browser permission request to cancel.
        fn stop_listening(&mut self, _id: u64) {}
    }
}

#[cfg(test)]
mod tests {
    use std::pin::pin;

    use futures::FutureExt;
    use serde_json::json;
    use studio_link::{Port, Reason};
    use studio_model::{Command, Lookup};
    use studio_wire::{ClientFrame, Door, HostFrame, Proto, canonical, decode_client, decode_host};

    use super::*;

    const BASE: &str = "0123456789abcdef0123456789abcdef01234567";

    fn welcome(host: &Port, door: Door) {
        host.events
            .try_send(HostFrame::Welcome {
                proto: Proto,
                epoch: "e1".into(),
                door,
                capabilities: Vec::new(),
            })
            .unwrap();
    }

    fn snapshot(host: &Port, part: u64) {
        let row = if part == 0 {
            json!({"table": "repo", "id": "orchard", "rev": 1, "row": {
                "id": "orchard", "name": "Orchard", "base": BASE, "branch": null,
                "excluded": 0, "where": "This Mac", "ready": true, "reason": null
            }})
        } else {
            json!({"table": "route", "id": "fast", "rev": 1, "row": {
                "id": "fast", "name": "Fast", "provider": "vendor", "model": "model",
                "effort": "high", "account": "Personal", "payer": "subscription",
                "destination": "local", "role": "build", "ready": true, "reason": null
            }})
        };
        let frame = json!({
            "t": "snapshot", "epoch": "e1", "cursor": "c1", "part": part, "parts": 2,
            "rows": [row]
        });
        let frame = decode_host(canonical(&frame).unwrap()).unwrap();
        host.events.try_send(frame).unwrap();
    }

    #[test]
    fn a_frame_door_cannot_open_the_page() {
        let (transport, host) = Transport::pair("firstconnection1").unwrap();
        welcome(&host, Door::Frame);
        assert!(pair(transport).now_or_never().unwrap().is_none());
        assert!(host.frames.is_closed());
    }

    #[test]
    fn only_the_complete_person_snapshot_opens_the_page() {
        let (transport, host) = Transport::pair("firstconnection1").unwrap();
        let mut pairing = pin!(pair(transport));
        welcome(&host, Door::Person);
        assert!(pairing.as_mut().now_or_never().is_none());
        snapshot(&host, 0);
        assert!(pairing.as_mut().now_or_never().is_none());
        assert!(host.frames.is_empty());
        snapshot(&host, 1);
        let (session, _events) = pairing.now_or_never().unwrap().unwrap();
        assert!(session.model().is_live());
        assert!(session.model().repo("orchard").is_some());
        assert!(session.model().route("fast").is_some());
        assert!(matches!(
            decode_client(host.frames.try_recv().unwrap()),
            Ok(ClientFrame::Ack { cursor }) if cursor == "c1"
        ));
    }

    #[test]
    fn a_closed_socket_resolves_each_pending_ticket_once_without_replay() {
        let (transport, host) = Transport::pair("firstconnection1").unwrap();
        welcome(&host, Door::Person);
        snapshot(&host, 0);
        snapshot(&host, 1);
        let (mut session, mut events) = pair(transport).now_or_never().unwrap().unwrap();
        let command = session
            .send(Command::Start {
                repo: "orchard",
                base: BASE,
                route: "fast",
                text: "Review the plan",
            })
            .unwrap();
        let text = session.read_text(&"a".repeat(64)).unwrap();
        let files = session
            .lookup(Lookup::Files {
                repo: "orchard".into(),
                base: BASE.into(),
                filter: String::new(),
            })
            .unwrap();
        host.close(Reason::Closed);
        let ended = events.recv().now_or_never().unwrap().unwrap();
        let changes = observed(session.receive(ended).unwrap());
        assert!(matches!(
            changes.as_slice(),
            [
                Event::Unknown(a),
                Event::Text { ticket: b, result: Err(_) },
                Event::Found { ticket: c, result: Err(_) },
                Event::Notice(_),
                Event::Updated
            ] if (*a, *b, *c) == (command, text, files)
        ));
        assert!(session.model().repo("orchard").is_some());
        let (transport, other) = Transport::pair("otherconnection2").unwrap();
        let (mut next, lost) = session.connect(transport);
        assert!(interrupted(lost).is_empty());
        welcome(&other, Door::Person);
        snapshot(&other, 0);
        snapshot(&other, 1);
        for _ in 0..3 {
            let _ = session.receive(next.recv().now_or_never().unwrap().unwrap());
        }
        assert!(session.model().is_live());
        assert!(matches!(
            decode_client(other.frames.try_recv().unwrap()),
            Ok(ClientFrame::Ack { .. })
        ));
        assert!(other.frames.is_empty());
    }
}
