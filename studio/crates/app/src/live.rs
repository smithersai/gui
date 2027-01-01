//! The page's [`Port`] on a real host.

use std::fs::{DirBuilder, File};
use std::io::{self, Read};
use std::os::unix::fs::DirBuilderExt;
use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use async_channel::{Receiver, Sender, unbounded};
use studio_link::{Local, Lost, Observation, Reason, SendError, Session, Ticket};
use studio_model::{Command, Found, Lookup, Model, Status};
use studio_ui::proposal::{Evidence, Identity};
use studio_ui::{Draft, Event, Microphone, Port, Speech};
use studio_wire::{Door, Token};

use crate::drafts::Drafts;
use crate::host::Host;
use crate::proposal::{Patience, Proposals};
use crate::read_aloud::{self, ReadAloud};
use crate::surfaces::Surfaces;
use crate::voice::{Limits, Report, Voice};
use crate::working_set::WorkingSet;

const BUILD: &str = concat!("native-", env!("CARGO_PKG_VERSION"));
/// Waits before each automatic try. After the last one the person decides.
const RETRIES: [Duration; 3] = [
    Duration::ZERO,
    Duration::from_secs(1),
    Duration::from_secs(3),
];
/// A connection that lasted this long makes the next loss a new problem.
const SETTLED: Duration = Duration::from_secs(10);

/// An answer from another thread, for [`Live::handle`].
pub enum Message {
    /// The outcome of one search for the host. The number tells a late answer from the current one.
    Host(u64, Result<(PathBuf, Token), String>),
    Saved {
        task: Option<String>,
        sequence: u64,
        result: Result<(), String>,
    },
    Voice(Report),
    /// A reading ended, and so did its process.
    Spoken {
        id: u64,
        result: Result<(), String>,
    },
    /// News about Surfaces from a worker, the state writer or the runner.
    Surface(crate::surfaces::Inbound),
    /// Answers to a Surface request wait in the port, so the page gets them after its call.
    SurfaceReady,
    /// Working Set news from its writer or its watcher.
    WorkingSet(crate::working_set::Inbound),
    /// A proposal test ended. The port already knows its result. A sentence is for the person.
    Proposal(Option<String>),
}

pub struct Live {
    session: Session,
    host: Host,
    drafts: Drafts,
    surfaces: Surfaces,
    working_set: WorkingSet,
    proposals: Proposals,
    ready: Events,
    voice: Voice,
    /// From an accepted start to the final words or the failure.
    dictating: bool,
    aloud: ReadAloud,
    inbox: Sender<Message>,
    client: String,
    search: u64,
    searching: bool,
    retries: usize,
    live_since: Option<Instant>,
}

type Events = Vec<Event<Ticket>>;

impl Live {
    /// Reads the saved drafts. `folder` belongs to this app alone, and `helper` is `StudioDictation`.
    pub fn open(
        host: Host,
        folder: PathBuf,
        helper: Option<PathBuf>,
        limits: Limits,
    ) -> io::Result<(Self, Receiver<Message>)> {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&folder)?;
        // Every sender either follows one press or is coalesced, so this queue stays short.
        let (inbox, messages) = unbounded();
        let saved = inbox.clone();
        let drafts = Drafts::open(
            folder.join("drafts"),
            Box::new(move |task, sequence, result| {
                let _ = saved.try_send(Message::Saved {
                    task,
                    sequence,
                    result,
                });
            }),
        )?;
        let heard = inbox.clone();
        let voice = Voice::new(
            helper,
            limits,
            Arc::new(move |report| {
                let _ = heard.try_send(Message::Voice(report));
            }),
        );
        let spoken = inbox.clone();
        let aloud = ReadAloud::new(
            read_aloud::system(),
            read_aloud::LIMIT,
            Arc::new(move |id, result| {
                let _ = spoken.try_send(Message::Spoken { id, result });
            }),
        );
        let surfaces = Surfaces::open(folder.join("surfaces"), host.clone(), inbox.clone())?;
        let working_set = WorkingSet::open(&folder, host.clone(), inbox.clone())?;
        let proposals = Proposals::new(
            folder.join("proposals"),
            host.clone(),
            inbox.clone(),
            Patience::HELPER,
        );
        let live = Self {
            session: Session::default(),
            host,
            drafts,
            surfaces,
            working_set,
            proposals,
            ready: Vec::new(),
            voice,
            dictating: false,
            aloud,
            inbox,
            client: random()?,
            search: 0,
            searching: false,
            retries: 0,
            live_since: None,
        };
        Ok((live, messages))
    }

    /// Looks for the host and asks what dictation can do. Both answer later.
    pub fn begin(&mut self) {
        self.voice.probe();
        self.look(Duration::ZERO);
    }

    /// Asks only what dictation can do. The host stays alone until [`Port::reconnect`].
    pub fn begin_draft(&self) {
        self.voice.probe();
    }

    /// Replaces the program that reads aloud, or removes it, so that no test makes a sound.
    pub fn set_reader(&mut self, program: Option<PathBuf>) {
        self.aloud.set_program(program);
    }

    /// Stops reading aloud, leaves the host, ends a recording and writes every waiting draft.
    pub fn close(&mut self) {
        self.aloud.set_program(None);
        self.search += 1;
        let _ = self.session.disconnect();
        self.voice.close();
        self.drafts.close();
        self.surfaces.close();
        self.working_set.close();
        // Last, because a test can take a moment to end and everything above is then safe.
        self.proposals.close();
    }

    /// Lets a test put a slow or failing disk behind the real port.
    #[cfg(test)]
    pub(crate) fn surfaces_mut(&mut self) -> &mut Surfaces {
        &mut self.surfaces
    }

    /// Why this app creates no branch from the current change of a task. The page asks too. This
    /// check stands between every native approval and the host, whatever the page drew.
    fn branch_hold(&self, task: &str) -> Option<&'static str> {
        let identity = self.model().task(task).and_then(Identity::of)?;
        self.proposals.evidence(&identity)?.hold()
    }

    fn look(&mut self, wait: Duration) {
        self.search += 1;
        self.searching = true;
        let (host, inbox, search) = (self.host.clone(), self.inbox.clone(), self.search);
        thread::spawn(move || {
            thread::sleep(wait);
            let _ = inbox.try_send(Message::Host(search, host.reach()));
        });
    }

    /// Applies an answer. The page gets the events, and new connection events need a loop of their own.
    pub fn handle(&mut self, message: Message) -> (Events, Option<studio_link::Events>) {
        match message {
            Message::Host(search, _) if search != self.search => (Vec::new(), None),
            Message::Host(_, found) => {
                self.searching = false;
                match found.and_then(|(socket, token)| self.connect(socket, token)) {
                    Ok((events, lost)) => (forget(lost), Some(events)),
                    Err(message) => (vec![Event::Notice(message), Event::Updated], None),
                }
            }
            Message::Saved {
                task,
                sequence,
                result,
            } => (
                vec![Event::Saved {
                    task,
                    sequence,
                    result,
                }],
                None,
            ),
            Message::Voice(report) => {
                let events = match self.voice.accept(report) {
                    None => Vec::new(),
                    Some(None) => vec![Event::Updated],
                    Some(Some((id, event))) => {
                        if matches!(event, Speech::Final(_) | Speech::Failed(_)) {
                            self.dictating = false;
                        }
                        vec![Event::Speech { id, event }]
                    }
                };
                (events, None)
            }
            Message::Spoken { id, result } => {
                self.aloud.accept(id);
                (vec![Event::Spoken { id, result }], None)
            }
            Message::Surface(inbound) => (self.surfaces.handle(inbound), None),
            Message::SurfaceReady => (std::mem::take(&mut self.ready), None),
            Message::WorkingSet(inbound) => (self.working_set.handle(inbound), None),
            Message::Proposal(notice) => {
                let notice = notice.map(Event::Notice);
                (notice.into_iter().chain([Event::Updated]).collect(), None)
            }
        }
    }

    fn connect(
        &mut self,
        socket: PathBuf,
        token: Token,
    ) -> Result<(studio_link::Events, Lost), String> {
        let problem = "This app could not prepare a connection to the host.";
        let local = Local {
            socket,
            build: BUILD.into(),
            client: self.client.clone(),
            token,
            patience: Local::PATIENCE,
        };
        let prefix = random().map_err(|_| problem)?;
        Ok(self
            .session
            .connect(local.connect(&prefix).map_err(|_| problem)?))
    }

    /// Applies one event of a connection.
    pub fn receive(&mut self, event: studio_link::Event) -> Events {
        let seen = self.session.receive(event);
        if self.session.status() == Status::Live {
            self.live_since.get_or_insert_with(Instant::now);
        }
        match seen {
            None => Vec::new(),
            Some(Observation::Updated) => vec![Event::Updated],
            Some(Observation::Accepted { ticket, task }) => vec![Event::Accepted { ticket, task }],
            Some(Observation::Refused { ticket, detail, .. }) => {
                vec![Event::Refused { ticket, detail }]
            }
            Some(Observation::Text { ticket, text }) => vec![Event::Text {
                ticket,
                result: Ok(text),
            }],
            Some(Observation::TextFailed { ticket, error }) => {
                vec![Event::Text {
                    ticket,
                    result: Err(error.to_string()),
                }]
            }
            Some(Observation::Found { ticket, found }) => vec![answered(ticket, Ok(found))],
            Some(Observation::LookupFailed { ticket, error }) => {
                vec![answered(ticket, Err(error.to_string()))]
            }
            Some(Observation::Ended { reason, lost }) => {
                let mut events = forget(lost);
                events.extend(self.after(&reason).map(Event::Notice));
                events.push(Event::Updated);
                events
            }
        }
    }

    /// Decides what follows a lost connection. A sentence means that the person decides.
    fn after(&mut self, reason: &Reason) -> Option<String> {
        if self
            .live_since
            .take()
            .is_some_and(|since| since.elapsed() >= SETTLED)
        {
            self.retries = 0;
        }
        let broken = matches!(
            reason,
            Reason::Closed | Reason::Failed(_) | Reason::TimedOut
        );
        if !broken {
            // The host answered and refused, or speaks another protocol. Asking again changes nothing.
            return Some(reason.to_string());
        }
        if *reason == Reason::Closed && !self.host.crashed() {
            return Some("The Studio host was stopped. Reconnect to start it again.".into());
        }
        let Some(wait) = RETRIES.get(self.retries) else {
            return Some(format!("{reason} Reconnect to try again."));
        };
        self.retries += 1;
        self.look(*wait);
        None
    }
}

fn answered(ticket: Ticket, result: Result<Found, String>) -> Event<Ticket> {
    Event::Found { ticket, result }
}

/// Tells the page about every request that will get no answer.
fn forget(lost: Lost) -> Events {
    const INTERRUPTED: &str = "The connection ended while this was loading. Open it again.";
    let texts = lost.texts.into_iter().map(|ticket| Event::Text {
        ticket,
        result: Err(INTERRUPTED.into()),
    });
    let lookups = lost.lookups.into_iter();
    let lookups = lookups.map(|ticket| answered(ticket, Err(INTERRUPTED.into())));
    lost.commands
        .into_iter()
        .map(Event::Unknown)
        .chain(texts)
        .chain(lookups)
        .collect()
}

/// 32 hexadecimal digits that nobody can guess.
fn random() -> io::Result<String> {
    let mut bytes = [0; 16];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn said(error: SendError) -> String {
    error.to_string()
}

impl Port for Live {
    type Ticket = Ticket;

    fn terminal_directory(&self) -> Option<studio_ui::TerminalDirectory> {
        let host = self.host.clone();
        Some(Arc::new(move |repo| host.checkout(repo)))
    }

    fn model(&self) -> &Model {
        self.session.model()
    }

    fn send(&mut self, command: Command<'_>) -> Result<Ticket, String> {
        if let Command::Propose { expect, .. } | Command::Press { expect, .. } = &command
            && let Some(reason) = self.branch_hold(&expect.task)
        {
            return Err(reason.into());
        }
        self.session.send(command).map_err(said)
    }

    fn read_text(&mut self, digest: &str) -> Result<Ticket, String> {
        self.session.read_text(digest).map_err(said)
    }

    fn lookup(&mut self, query: Lookup) -> Result<Ticket, String> {
        self.session.lookup(query).map_err(said)
    }

    fn reconnect(&mut self) -> Result<(), String> {
        if !self.searching {
            self.retries = 0;
            self.look(Duration::ZERO);
        }
        Ok(())
    }

    fn restore(&self, task: Option<&str>) -> Option<Draft> {
        self.drafts.get(&task.map(str::to_owned))
    }

    fn restore_stash(&self, task: Option<&str>) -> Vec<Draft> {
        self.drafts.stash(&task.map(str::to_owned))
    }

    fn save_with_stash(
        &mut self,
        task: Option<&str>,
        draft: &Draft,
        stash: &[Draft],
        sequence: u64,
    ) -> Result<(), String> {
        self.drafts
            .save_with_stash(task.map(str::to_owned), draft, stash, sequence)
    }

    fn save(&mut self, task: Option<&str>, draft: &Draft, sequence: u64) -> Result<(), String> {
        self.drafts.save(task.map(str::to_owned), draft, sequence)
    }

    fn chatgpt_voice(&self) -> Option<&dyn studio_ui::chatgpt::Access> {
        self.host.program.as_ref()?;
        Some(&self.host)
    }

    fn microphone(&self) -> Microphone {
        self.voice.microphone()
    }

    fn request_permission(&mut self) -> Result<(), String> {
        self.voice.allow()
    }

    fn start_listening(&mut self, id: u64) -> Result<(), String> {
        // The microphone must never hear this app.
        self.aloud.silence();
        self.voice.listen(id)?;
        self.dictating = true;
        Ok(())
    }

    fn stop_listening(&mut self, id: u64) {
        self.voice.stop(id);
    }

    fn can_speak(&self) -> bool {
        self.aloud.available()
    }

    fn speak(&mut self, id: u64, text: &str) -> Result<(), String> {
        if self.dictating {
            return Err("Finish dictating before you listen.".into());
        }
        self.aloud.speak(id, text)
    }

    fn silence(&mut self) {
        self.aloud.silence();
    }

    fn surfaces(&self) -> studio_ui::surface::Catalog {
        self.surfaces.catalog()
    }

    fn surface_state(&self, instance: &str) -> Option<studio_ui::surface::Stored> {
        self.surfaces.state(instance)
    }

    fn surface(&mut self, request: studio_ui::surface::Request) -> Result<(), String> {
        let events = self.surfaces.request(request)?;
        if !events.is_empty() {
            self.ready.extend(events);
            let _ = self.inbox.try_send(Message::SurfaceReady);
        }
        Ok(())
    }

    fn working_set(&self) -> studio_ui::working_set::port::Snapshot {
        self.working_set.snapshot()
    }

    fn working_set_request(
        &mut self,
        request: studio_ui::working_set::port::Request,
    ) -> Result<(), String> {
        self.working_set.request(request)
    }

    fn tests_proposals(&self) -> bool {
        self.proposals.available()
    }

    fn proposal_evidence(&self, identity: &Identity) -> Option<Evidence> {
        self.proposals.evidence(identity)
    }

    fn active_proposal(&self) -> Option<Identity> {
        self.proposals.active()
    }

    fn test_proposal(&mut self, identity: Identity) -> Result<(), String> {
        // The host's current row decides, not what the page remembers.
        let model = self.session.model();
        let current = model.is_live()
            && model.door() == Some(Door::Person)
            && model.task(&identity.task).and_then(Identity::of).as_ref() == Some(&identity);
        if !current {
            return Err("This proposal changed. Review it again before you test it.".into());
        }
        self.proposals.start(identity)
    }

    fn stop_proposal_test(&mut self, identity: &Identity) {
        self.proposals.stop(identity);
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::fs;
    use std::os::unix::net::UnixListener;
    use std::pin::pin;
    use std::rc::Rc;
    use std::task::{Context, Poll, Waker};

    use gpui::TestAppContext;
    use serde_json::json;
    use studio_link::Transport;
    use studio_wire::{canonical, decode_host};

    use super::*;
    use crate::host::Program;
    use crate::testing::{Folder, until};

    #[gpui::test]
    fn a_draft_window_starts_the_host_only_after_a_person_reconnects(cx: &mut TestAppContext) {
        cx.executor().allow_parking();
        let folder = Folder::new();
        let socket = folder.0.join("studio.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        listener.set_nonblocking(true).unwrap();
        for (name, words) in [
            ("session.json", json!({ "socket": socket })),
            ("identity.json", json!({ "native": "example-token-01" })),
        ] {
            fs::write(folder.0.join(name), words.to_string()).unwrap();
        }
        // The listener answers for a host that can be found only after this program has run.
        let start = r#"cd "$5" && mkdir run && mv session.json identity.json run && echo ready"#;
        let program = Program {
            bun: folder.program("bun", start),
            entry: "/entry.ts".into(),
        };
        let host = Host {
            home: folder.0.clone(),
            program: Some(program),
        };
        let probe = r#"[ "$*" = probe ] && echo '{"type":"available"}'"#;
        let helper = folder.program("StudioDictation", probe);
        let own = folder.0.join("app");
        let (live, inbox) = Live::open(host, own, Some(helper), Limits::HELPER).unwrap();
        let port = Rc::new(RefCell::new(live));
        cx.update(|cx| {
            let opening = studio_ui::window::open(cx, port.clone());
            crate::run_draft_window(cx, port.clone(), inbox, opening)
        })
        .detach();

        until("the probe answers", || {
            cx.run_until_parked();
            port.borrow().microphone() == Microphone::NeedsPermission
        });
        // No search began, so no sentence about a missing host can come later either.
        assert_eq!(port.borrow().search, 0);
        assert!(!folder.0.join("run").exists());

        fs::write(folder.0.join("settings.json"), "{}").unwrap();
        port.borrow_mut().reconnect().unwrap();
        // A second press while the first one is being answered starts nothing.
        port.borrow_mut().reconnect().unwrap();
        // One connection proves that the host listens, and the next one is the session.
        let mut connections = Vec::new();
        until("the app joins the host that it started", || {
            cx.run_until_parked();
            while let Ok((connection, _)) = listener.accept() {
                connections.push(connection);
            }
            connections.len() == 2
        });
        assert_eq!(port.borrow().search, 1);
        port.borrow_mut().close();
    }

    #[test]
    fn the_port_itself_refuses_a_branch_from_a_failed_proposal() {
        let folder = Folder::new();
        let checkout = folder.0.join("orchard");
        fs::create_dir(&checkout).unwrap();
        let settings = json!({ "repositories": [{ "id": "orchard", "path": checkout }] });
        fs::write(folder.0.join("settings.json"), settings.to_string()).unwrap();
        // It repeats the identity that it read and adds a failure.
        let fail = r#"read -r line
printf '%s' "${line%?}"
printf ',"status":"failed","summary":"1 failed"}\n'"#;
        let host = Host {
            home: folder.0.clone(),
            program: Some(Program {
                bun: folder.program("bun", fail),
                entry: "/entry.ts".into(),
            }),
        };
        let (mut live, inbox) =
            Live::open(host, folder.0.join("app"), None, Limits::HELPER).unwrap();

        let example = include_str!("../../../protocol/TASKS.md");
        let row = example.split_once("```row\n").unwrap().1;
        let row: serde_json::Value = row.lines().next().unwrap().parse().unwrap();
        let (transport, port) = Transport::pair("proposalconnect1").unwrap();
        let (mut events, _) = live.session.connect(transport);
        for frame in [
            json!({
                "t": "welcome", "proto": 1, "epoch": "e1", "door": "person", "capabilities": []
            }),
            json!({
                "t": "snapshot", "epoch": "e1", "cursor": "c1", "part": 0, "parts": 1,
                "rows": [{ "table": "task", "id": "t1", "rev": 5, "row": row }]
            }),
        ] {
            let frame = decode_host(canonical(&frame).unwrap()).unwrap();
            port.events.try_send(frame).unwrap();
            let mut next = pin!(events.recv());
            let mut context = Context::from_waker(Waker::noop());
            let Poll::Ready(Some(event)) = next.as_mut().poll(&mut context) else {
                panic!("the frame did not arrive");
            };
            live.receive(event);
        }

        let task = live.model().task("t1").unwrap();
        let (expect, identity) = (task.binding(), Identity::of(task).unwrap());
        let mut other = identity.clone();
        other.tree = "e".repeat(40);
        assert!(live.test_proposal(other).is_err());
        assert!(live.active_proposal().is_none());

        live.test_proposal(identity.clone()).unwrap();
        until("the test ends", || live.active_proposal().is_none());
        let evidence = live.proposal_evidence(&identity).unwrap();
        let hold = evidence.hold().unwrap();
        let candidate = identity.candidate.clone();
        for command in [
            Command::Propose {
                expect: expect.clone(),
                candidate: &candidate,
            },
            Command::Press {
                expect,
                decision: "d1",
                subject: "unused",
            },
        ] {
            assert_eq!(live.send(command).unwrap_err(), hold);
        }
        let mut told = false;
        while let Ok(message) = inbox.try_recv() {
            told |= matches!(message, Message::Proposal(None));
        }
        assert!(told);

        // Without the host's current row nobody can say that this is still the proposal.
        let _ = live.session.disconnect();
        assert!(live.test_proposal(identity).is_err());
        live.close();
    }

    #[test]
    fn a_lost_connection_answers_every_read_once() {
        let base = "0123456789abcdef0123456789abcdef01234567";
        let repo = json!({
            "id": "orchard", "name": "Orchard", "base": base, "branch": null, "excluded": 0,
            "where": "This Mac", "ready": true, "reason": null
        });
        let row = json!({ "table": "repo", "id": "orchard", "rev": 1, "row": repo });
        let welcome = json!({
            "t": "welcome", "proto": 1, "epoch": "e1", "door": "person",
            "capabilities": [{ "id": "repo.read", "state": "proven" }]
        });
        let snapshot = json!({
            "t": "snapshot", "epoch": "e1", "cursor": "c1", "part": 0, "parts": 1, "rows": [row]
        });

        let (transport, port) = Transport::pair("firstconnection1").unwrap();
        let mut session = Session::default();
        let (mut events, _) = session.connect(transport);
        for frame in [welcome, snapshot] {
            let frame = decode_host(canonical(&frame).unwrap()).unwrap();
            port.events.try_send(frame).unwrap();
            let mut next = pin!(events.recv());
            let mut context = Context::from_waker(Waker::noop());
            let Poll::Ready(Some(event)) = next.as_mut().poll(&mut context) else {
                panic!("the frame did not arrive");
            };
            session.receive(event);
        }

        let text = session.read_text(&"a".repeat(64)).unwrap();
        let query = Lookup::Files {
            repo: "orchard".into(),
            base: base.into(),
            filter: String::new(),
        };
        let lookup = session.lookup(query).unwrap();
        let told = forget(session.disconnect());
        let [
            Event::Text {
                ticket: first,
                result: Err(_),
            },
            Event::Found {
                ticket: second,
                result: Err(_),
            },
        ] = told.as_slice()
        else {
            panic!("two answers were due and {} came", told.len());
        };
        assert_eq!((*first, *second), (text, lookup));
        assert!(forget(session.disconnect()).is_empty());
    }
}
