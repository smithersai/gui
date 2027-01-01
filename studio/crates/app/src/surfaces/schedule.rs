//! Ten thousand seeded schedules over the real [`Surfaces`], its real saver and files, and the page's
//! real engine.
//!
//! One seed decides every turn: clicks, task switches, updates, answers, the order in which news
//! arrives, a step of the disk that fails, a runner that dies before or after it stored an end, a kill
//! of the app and a quit. Only what surrounds the app is a stand-in: the person, the terminal and the
//! runner's process, which speaks the runner's lines. Each flush is visited, and can fail, but does not
//! wait for the disk.
//!
//! After every turn the promises of `protocol/SURFACE-RECOVERY.md` are checked. A failure prints its
//! seed and its turns, and `STUDIO_SCHEDULE_SEED=<seed>` runs that schedule alone.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use async_channel::{Receiver, unbounded};
use serde_json::json;
use studio_ui::surface::runtime::Effect;
use studio_ui::surface::{Answer, Trigger};

use super::disk::faults::{Fault, Plan, Shared, shared, with};
use super::*;
use crate::testing::Folder;

const SCHEDULES: u64 = 10_000;
const TURNS: usize = 80;
const TASKS: [&str; 2] = ["t1", "t2"];
const STEPS: [(&str, &str); 2] = [("first", "one"), ("second", "two")];
const DRAFTS: [&str; 3] = ["one", "two", "three"];

const WORK: &str = r#"{
  "surface": 1, "id": "work", "version": "1.0.0", "title": "Work", "instance": "task",
  "grants": ["terminal.run"],
  "state": {
    "schemaVersion": 1, "schema": { "type": "object" },
    "initial": { "n": 0, "started": 0, "ended": [] }
  },
  "commands": [
    { "id": "go", "title": "Go", "on": [
      { "do": "local.inc", "path": "/started" },
      { "do": "flow.work", "input": { "n": { "$state": "/n" } } }
    ] },
    { "id": "bump", "title": "Bump", "on": [{ "do": "local.inc", "path": "/n" }] }
  ],
  "layouts": { "compact": { "root": { "kind": "view", "view": "main" } } }
}"#;
const VIEW: &str =
    r#"{ "view": 1, "id": "main", "title": "Main", "root": { "type": "text", "text": "Work" } }"#;
const FLOW: &str = r#"{
  "flow": 1, "id": "work", "title": "Work",
  "steps": [
    { "id": "first", "run": "terminal.run", "title": "First", "command": ["bun", "one"] },
    { "id": "second", "run": "terminal.run", "title": "Second", "command": ["bun", "two"] }
  ],
  "success": []
}"#;

/// Version 1, a version with the same schema and one that migrates.
pub(super) fn versions() -> [Files; 3] {
    let third = WORK
        .replace("\"1.0.0\"", "\"2.0.0\"")
        .replace("\"schemaVersion\": 1", "\"schemaVersion\": 2")
        .replace(
            "\"commands\"",
            "\"migrate\": [{ \"do\": \"local.set\", \"path\": \"/migrated\", \"value\": true }], \"commands\"",
        );
    [
        WORK.to_owned(),
        WORK.replace("\"1.0.0\"", "\"1.1.0\""),
        third,
    ]
    .map(|manifest| {
        [
            ("surface.json", manifest.as_str()),
            ("views/main.json", VIEW),
            ("flows/work.json", FLOW),
        ]
        .into_iter()
        .map(|(name, text)| (name.to_owned(), text.as_bytes().to_vec()))
        .collect()
    })
}

/// One folder with a configured repository and its drafts, which every schedule of a thread reads.
struct Ground {
    folder: Folder,
    host: Host,
    hashes: Vec<String>,
}

impl Ground {
    fn new() -> Self {
        let folder = Folder::new();
        let checkout = folder.0.join("orchard");
        let mut hashes = Vec::new();
        for (name, files) in DRAFTS.iter().zip(versions()) {
            let root = checkout.join(".smithers/surfaces").join(name);
            for (path, bytes) in &files {
                let path = root.join(path);
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(path, bytes).unwrap();
            }
            hashes.push(canonical_hash(&files));
        }
        let settings = json!({ "repositories": [{ "id": "orchard", "path": checkout }] });
        fs::write(folder.0.join("settings.json"), settings.to_string()).unwrap();
        let host = Host {
            home: folder.0.clone(),
            program: None,
        };
        Self {
            folder,
            host,
            hashes,
        }
    }
}

struct Random(u64);

impl Random {
    fn below(&mut self, end: u64) -> u64 {
        // xorshift64*, which needs a seed other than zero.
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        (self.0.wrapping_mul(0x2545_f491_4f6c_dd1d) >> 33) % end
    }

    fn one_in(&mut self, n: u64) -> bool {
        self.below(n) == 0
    }
}

/// The input of the runner's current process. Without `lines` the process is gone.
#[derive(Default)]
struct Pipe {
    generation: u64,
    lines: Option<mpsc::Receiver<String>>,
    refuses: bool,
}

/// One run of the app.
struct Session {
    surfaces: Surfaces,
    saver: Saver,
    inbox: Sender<Message>,
    messages: Receiver<Message>,
}

/// What a flow did in the runner's current process.
struct Work {
    call: Value,
    exits: Vec<i64>,
}

/// How often the schedules reached what they are about.
#[derive(Debug, Default)]
struct Tally {
    calls: u64,
    commands: u64,
    replays: u64,
    runner_deaths: u64,
    failed_steps: u64,
    kills: u64,
    quits: u64,
    quits_with_flow: u64,
    quits_with_update: u64,
    updates: u64,
    waits: u64,
    switches_with_flow: u64,
    failed_calls: u64,
    unsaved_calls: u64,
    ends_before_save: u64,
}

impl Tally {
    fn rows(&mut self) -> [(&'static str, &mut u64); 15] {
        [
            ("calls", &mut self.calls),
            ("commands", &mut self.commands),
            ("replays", &mut self.replays),
            ("runner deaths", &mut self.runner_deaths),
            ("failed disk steps", &mut self.failed_steps),
            ("kills", &mut self.kills),
            ("quits", &mut self.quits),
            ("quits with an open flow", &mut self.quits_with_flow),
            ("quits with a waiting update", &mut self.quits_with_update),
            ("updates", &mut self.updates),
            ("updates that waited", &mut self.waits),
            (
                "task switches with an open flow",
                &mut self.switches_with_flow,
            ),
            ("calls that failed to start", &mut self.failed_calls),
            ("calls whose save failed", &mut self.unsaved_calls),
            (
                "kills and quits with a call that waits for the disk",
                &mut self.ends_before_save,
            ),
        ]
    }
}

struct World<'a> {
    seed: u64,
    random: Random,
    ground: &'a Ground,
    app: PathBuf,
    plan: Shared,
    pipe: Rc<RefCell<Pipe>>,
    session: Option<Session>,

    // The page.
    engine: Engine,
    active: usize,
    sheet: VecDeque<(String, String)>,
    /// Commands that run in a terminal, with the exit that they will have.
    terminal: Vec<(String, String, i32)>,
    /// Calls that the app took and has not settled.
    calls: BTreeSet<String>,
    /// Calls that ended because their sequence did not reach the disk.
    unsaved: BTreeSet<String>,

    // The runner. Its ends survive every process, as its store does.
    process: u64,
    work: BTreeMap<String, Work>,
    ends: BTreeMap<String, (Value, String)>,
    told: Vec<(u64, String)>,

    // What must stay true across every run of the app.
    sent: BTreeMap<String, Value>,
    hashes: BTreeMap<String, String>,
    used: BTreeMap<String, u64>,
    started: BTreeMap<(String, String), i32>,
    committed: BTreeMap<(String, Key), Value>,
    saved: BTreeMap<String, u64>,

    checked: usize,
    turns: Vec<String>,
    tally: Tally,
}

impl Drop for World<'_> {
    fn drop(&mut self) {
        if thread::panicking() {
            eprintln!(
                "STUDIO_SCHEDULE_SEED={}\n{}",
                self.seed,
                self.turns.join("\n")
            );
        }
        // Nothing of this schedule is written any more.
        with(&self.plan, |plan| plan.crashed = true);
        self.session = None;
        let _ = fs::remove_dir_all(&self.app);
    }
}

fn instance(task: usize) -> String {
    format!("work@task:{}", TASKS[task])
}

impl<'a> World<'a> {
    fn new(seed: u64, ground: &'a Ground) -> Self {
        let mut world = Self {
            seed,
            random: Random((seed + 1).wrapping_mul(0x9e37_79b9_7f4a_7c15)),
            ground,
            app: ground.folder.0.join(format!("app-{seed}")),
            plan: shared(true),
            pipe: Rc::default(),
            session: None,
            engine: Engine::default(),
            active: 0,
            sheet: VecDeque::new(),
            terminal: Vec::new(),
            calls: BTreeSet::new(),
            unsaved: BTreeSet::new(),
            process: 0,
            work: BTreeMap::new(),
            ends: BTreeMap::new(),
            told: Vec::new(),
            sent: BTreeMap::new(),
            hashes: BTreeMap::new(),
            used: BTreeMap::new(),
            started: BTreeMap::new(),
            committed: BTreeMap::new(),
            saved: BTreeMap::new(),
            checked: 0,
            turns: Vec::new(),
            tally: Tally::default(),
        };
        world.open();
        world.install(0, false);
        world
    }

    fn note(&mut self, text: impl Into<String>) {
        self.turns.push(text.into());
    }

    fn session(&mut self) -> &mut Session {
        self.session.as_mut().expect("the app runs")
    }

    fn surfaces(&mut self) -> &mut Surfaces {
        &mut self.session().surfaces
    }

    /// The app starts on a disk that works.
    fn open(&mut self) {
        self.tally.failed_steps += with(&self.plan, |plan| {
            let hits = plan.hits;
            *plan = Plan {
                quick: true,
                ..Plan::default()
            };
            hits
        });
        self.checked = usize::MAX;
        *self.pipe.borrow_mut() = Pipe::default();
        let pipe = self.pipe.clone();
        let launch: Launch = Box::new(move |_, generation, _| {
            let mut pipe = pipe.borrow_mut();
            if pipe.refuses {
                return Err("The layout runner could not start.".into());
            }
            let (writer, lines) = mpsc::channel();
            pipe.generation = generation;
            pipe.lines = Some(lines);
            Ok(Runner {
                child: None,
                writer,
                waits: None,
            })
        });
        let (inbox, messages) = unbounded();
        let disk = Disk {
            plan: Some(self.plan.clone()),
        };
        let host = self.ground.host.clone();
        let (surfaces, saver) =
            Surfaces::parts(self.app.clone(), host, inbox.clone(), disk, launch).unwrap();
        self.session = Some(Session {
            surfaces,
            saver,
            inbox,
            messages,
        });
    }

    // The page.

    fn click(&mut self, command: &str) {
        let instance = instance(self.active);
        let Some(bundle) = self.engine.bundle(&instance).cloned() else {
            return;
        };
        self.note(format!("click {command} in {instance}"));
        let trigger = Trigger::Command { id: command.into() };
        let steps = surface::steps_for(&bundle, &trigger, &BTreeSet::new()).unwrap();
        let context = json!({ "root": "orchard", "focusedItem": TASKS[self.active] });
        let effects = self
            .engine
            .dispatch(&instance, &steps, &json!({}), &context, false);
        self.apply(effects);
    }

    fn switch(&mut self) {
        if self.engine.running(&instance(self.active)) > 0 {
            self.tally.switches_with_flow += 1;
        }
        self.active = 1 - self.active;
        self.note(format!("switch to {}", TASKS[self.active]));
        self.resolve();
    }

    /// Opens the version in use for the task in front, unless a flow of it still runs there.
    fn resolve(&mut self) {
        let instance = instance(self.active);
        let Some(listing) = self.surfaces().catalog().get("work").cloned() else {
            return;
        };
        let open = self.engine.bundle(&instance).map(|b| b.hash.clone());
        if open.as_ref() == Some(&listing.bundle.hash) || self.engine.running(&instance) > 0 {
            return;
        }
        let saved = self.surfaces().state(&instance);
        let opened = self
            .engine
            .open(&instance, listing.bundle.clone(), saved.clone());
        let effects = opened.unwrap_or_else(|why| {
            // An install checks every state that was saved. Only a start that nobody touched is not
            // one, so after an update to an older schema the page begins it again.
            let untouched = self.engine.stored(&instance);
            let untouched = untouched.is_some_and(|s| (s.rev, s.seq) == (0, 0));
            assert!(
                untouched,
                "an installed version opens every saved state: {why}"
            );
            self.engine.forget(&instance);
            self.engine.open(&instance, listing.bundle, saved).unwrap()
        });
        self.apply(effects);
    }

    fn apply(&mut self, effects: Vec<Effect>) {
        for effect in effects {
            match effect {
                Effect::Save { instance, stored } => {
                    let key = (stored.rev, stored.seq);
                    self.committed
                        .insert((instance.clone(), key), stored.value.clone());
                    let saved = self.surfaces().request(Request::Save { instance, stored });
                    assert!(saved.is_ok(), "the page only saves newer states");
                }
                Effect::Call(call) => {
                    let execution = call.execution.clone();
                    self.hashes.insert(execution.clone(), call.hash.clone());
                    // The disk and the runner answer later, so only a call that makes no sense fails here.
                    let taken = self.surfaces().request(Request::Call(call));
                    assert!(taken.is_ok(), "the page only makes calls that fit");
                    self.tally.calls += 1;
                    assert!(self.calls.insert(execution), "one call for one click");
                }
                Effect::Studio(..) | Effect::Notice(_) => {}
            }
        }
    }

    fn page(&mut self, events: Events) {
        for event in events {
            let Event::Surface(reply) = event else {
                continue;
            };
            match reply {
                Reply::Catalog => self.resolve(),
                Reply::Ask {
                    execution,
                    step,
                    command,
                    ..
                } => {
                    let named = STEPS.iter().find(|(id, _)| *id == step).unwrap();
                    assert_eq!(command, ["bun", named.1]);
                    let same = |e: &str, s: &str| e == execution && s == step;
                    // The page shows a question once, whatever a restarted runner asks again.
                    if self.sheet.iter().any(|(e, s)| same(e, s))
                        || self.terminal.iter().any(|(e, s, _)| same(e, s))
                    {
                        continue;
                    }
                    let current = self.engine.pending().any(|p| p.execution == execution);
                    assert!(current, "only a running flow asks");
                    self.sheet.push_back((execution, step));
                }
                Reply::Settled {
                    execution,
                    ok,
                    patch,
                    reason,
                } => {
                    assert!(self.calls.remove(&execution), "a flow ends once");
                    self.note(format!("settled {} {ok}", &execution[..6]));
                    let why = reason.as_deref().unwrap_or_default();
                    if why.contains("could not be saved") {
                        self.tally.unsaved_calls += 1;
                        self.unsaved.insert(execution.clone());
                    } else if why.contains("could not start") {
                        self.tally.failed_calls += 1;
                    }
                    self.sheet.retain(|(e, _)| *e != execution);
                    let effects = self
                        .engine
                        .settle(&execution, ok, &patch, reason.as_deref());
                    self.apply(effects);
                }
                Reply::Saved {
                    instance,
                    rev,
                    result: Ok(()),
                } => {
                    let saved = self.saved.entry(instance).or_default();
                    *saved = rev.max(*saved);
                }
                _ => {}
            }
        }
    }

    /// The next news from the app's other threads.
    fn deliver(&mut self) -> bool {
        let Ok(Message::Surface(inbound)) = self.session().messages.try_recv() else {
            return false;
        };
        let events = self.surfaces().handle(inbound);
        self.page(events);
        true
    }

    /// The person reads the question in front.
    fn decide(&mut self) -> bool {
        let Some((execution, step)) = self.sheet.pop_front() else {
            return false;
        };
        if self.random.one_in(4) {
            self.note(format!("decline {} {step}", &execution[..6]));
            let answer = Answer::Denied("You declined the command.".into());
            self.answer(execution, step, answer);
        } else {
            self.note(format!("run {} {step}", &execution[..6]));
            self.tally.commands += 1;
            let exit = self.random.below(200) as i32;
            let before = self.started.insert((execution.clone(), step.clone()), exit);
            assert!(before.is_none(), "one question never starts two commands");
            self.terminal.push((execution, step, exit));
        }
        true
    }

    fn command_ends(&mut self) -> bool {
        if self.terminal.is_empty() {
            return false;
        }
        let at = self.random.below(self.terminal.len() as u64) as usize;
        let (execution, step, exit) = self.terminal.remove(at);
        self.note(format!("exit {exit} of {} {step}", &execution[..6]));
        let log = format!("Terminal 1 · exit {exit}");
        self.answer(execution, step, Answer::Ran { exit, log });
        true
    }

    fn answer(&mut self, execution: String, step: String, answer: Answer) {
        let request = Request::Answer {
            execution,
            step,
            answer,
        };
        assert!(self.surfaces().request(request).is_ok());
    }

    fn install(&mut self, version: usize, develop: bool) {
        self.note(format!("install {} (develop {develop})", DRAFTS[version]));
        let request = Request::Install {
            source: Source::Draft {
                repo: "orchard".into(),
                name: DRAFTS[version].into(),
            },
            hash: self.ground.hashes[version].clone(),
            develop,
        };
        match self.surfaces().request(request) {
            Ok(events) => {
                if matches!(events.first(), Some(Event::Surface(Reply::Catalog))) {
                    self.tally.updates += 1;
                } else {
                    self.tally.waits += 1;
                }
                self.page(events);
            }
            Err(why) => self.note(why),
        }
    }

    // The app's own threads and its disk.

    fn save(&mut self) -> bool {
        let saver = &self.session().saver;
        let Ok(first) = saver.jobs.try_recv() else {
            return false;
        };
        saver.write(first);
        self.note("save");
        true
    }

    fn disk_state(&self, task: usize) -> Read<states::StateFile> {
        States::new(self.app.join("state"), Disk::default()).read(&instance(task))
    }

    // The runner.

    fn say(&mut self, line: Value) {
        let generation = self.pipe.borrow().generation;
        self.tell(generation, line.to_string());
    }

    fn tell(&mut self, generation: u64, line: String) {
        self.told.push((generation, line.clone()));
        let message = Message::Surface(Inbound::Line { generation, line });
        self.session().inbox.try_send(message).unwrap();
    }

    fn ask(&mut self, execution: &str) {
        let (step, word) = STEPS[self.work[execution].exits.len()];
        self.say(json!({ "t": "ask", "execution": execution, "step": step, "title": step, "command": ["bun", word] }));
    }

    /// The runner stores the end of a flow and then says it, unless it dies in between.
    fn end(&mut self, execution: &str, ok: bool) {
        let work = self.work.remove(execution).unwrap();
        let patch = if ok {
            json!([{ "op": "add", "path": "/ended/-", "value": work.exits }])
        } else {
            json!([])
        };
        let line = json!({ "t": "done", "execution": execution, "ok": ok, "patch": patch, "reason": "No." });
        self.ends
            .insert(execution.to_owned(), (work.call, line.to_string()));
        if self.random.one_in(6) {
            self.runner_dies();
        } else {
            self.say(line);
        }
    }

    fn runner_dies(&mut self) {
        let generation = {
            let mut pipe = self.pipe.borrow_mut();
            if pipe.lines.take().is_none() {
                return;
            }
            pipe.generation
        };
        self.note("the runner dies");
        self.tally.runner_deaths += 1;
        self.work.clear();
        let message = Message::Surface(Inbound::Ended { generation });
        self.session().inbox.try_send(message).unwrap();
    }

    fn runner_reads(&mut self) -> bool {
        let (generation, line) = {
            let pipe = self.pipe.borrow();
            let line = pipe.lines.as_ref().and_then(|lines| lines.try_recv().ok());
            (pipe.generation, line)
        };
        if generation != self.process {
            // Another process knows only what the store kept.
            self.process = generation;
            self.work.clear();
        }
        let Some(line) = line else {
            return false;
        };
        let mut message: Value = serde_json::from_str(&line).unwrap();
        let execution = message["execution"].as_str().unwrap().to_owned();
        if message["t"] == "call" {
            let asked = message.as_object_mut().unwrap().remove("asked");
            self.note(format!("the runner reads {}", &execution[..6]));
            self.check_call(&execution, &message, asked.as_ref());
            if let Some((call, line)) = self.ends.get(&execution) {
                assert_eq!(*call, message, "a stored end answers only its own call");
                let line = serde_json::from_str(line).unwrap();
                self.tally.replays += 1;
                self.say(line);
            } else if !self.work.contains_key(&execution) {
                let work = Work {
                    call: message,
                    exits: Vec::new(),
                };
                self.work.insert(execution.clone(), work);
                self.ask(&execution);
            }
            return true;
        }
        assert_eq!(message["t"], "answer");
        let step = message["step"].as_str().unwrap();
        let approved = message["approved"] == true;
        if approved {
            let ran = self.started.get(&(execution.clone(), step.to_owned()));
            let exit = ran.map(|exit| i64::from(*exit));
            assert_eq!(
                message["exit"].as_i64(),
                exit,
                "only a person's run approves"
            );
        }
        let waits = self
            .work
            .get(&execution)
            .is_some_and(|work| STEPS[work.exits.len()].0 == step);
        if !waits {
            return true;
        }
        if !approved {
            self.end(&execution, false);
            return true;
        }
        let exits = &mut self.work.get_mut(&execution).unwrap().exits;
        exits.push(message["exit"].as_i64().unwrap());
        if exits.len() == STEPS.len() {
            self.end(&execution, true);
        } else {
            self.ask(&execution);
        }
        true
    }

    /// An execution id is one call of one run of the app, and its sequence is on disk before the runner
    /// sees it.
    fn check_call(&mut self, execution: &str, call: &Value, asked: Option<&Value>) {
        let before = self
            .sent
            .entry(execution.to_owned())
            .or_insert_with(|| call.clone());
        assert_eq!(before, call, "an execution id names one call");
        let unsaved = self.unsaved.contains(execution);
        assert!(!unsaved, "a call whose save failed never starts");
        let instance = call["instance"].as_str().unwrap();
        let seq = call["seq"].as_u64().unwrap();
        let task = TASKS.iter().position(|t| instance.ends_with(t)).unwrap();
        let Read::Good(file) = self.disk_state(task) else {
            panic!("a call came before its state");
        };
        assert!(file.stored().seq >= seq, "a call came before its sequence");
        let used = self.used.entry(instance.to_owned()).or_default();
        *used = seq.max(*used);
        for (e, step) in self.started.keys() {
            if e == execution {
                let named = asked.and_then(Value::as_array);
                let named = named.is_some_and(|steps| steps.iter().any(|s| s == step.as_str()));
                assert!(named, "a resent call names each question that was asked");
            }
        }
    }

    // What goes wrong.

    /// Counts an end of the app between a click and the answer of the disk.
    fn count_waiting(&mut self) {
        if self.surfaces().flows.any_waits() {
            self.tally.ends_before_save += 1;
        }
    }

    /// The app is gone, by a kill or a quit. Nothing of its run is left but the disk.
    fn start_again(&mut self) {
        // A quit ended every flow already and counted before it did.
        self.count_waiting();
        with(&self.plan, |plan| plan.crashed = true);
        self.session = None;
        self.engine = Engine::default();
        self.sheet.clear();
        self.terminal.clear();
        self.calls.clear();
        self.unsaved.clear();
        self.work.clear();
        self.told.clear();
        self.process = 0;
        self.open();
        let surfaces = self.surfaces();
        assert!(surfaces.flows.is_empty() && surfaces.runner.is_none());
        assert!(surfaces.staged.is_empty() && surfaces.develop.is_none());
        let catalog = surfaces.catalog();
        assert!(catalog.problems.is_empty(), "{:?}", catalog.problems);
        assert_eq!(catalog.listings.len(), 1, "one whole version is installed");
        assert_eq!(catalog.listings[0].origin, Origin::Installed);
        for task in 0..TASKS.len() {
            let instance = instance(task);
            let used = self.used.get(&instance).copied().unwrap_or_default();
            let saved = self.saved.get(&instance).copied().unwrap_or_default();
            match self.disk_state(task) {
                Read::Good(file) => {
                    let found = file.stored();
                    let key = (found.rev, found.seq);
                    assert!(found.seq >= used, "no used sequence is forgotten");
                    assert!(found.rev >= saved, "what was told as saved is there");
                    let committed = self.committed.get(&(instance, key));
                    assert_eq!(committed, Some(&found.value), "the page committed it");
                }
                Read::Missing => assert_eq!((used, saved), (0, 0), "a state is gone"),
                other => panic!("the app left {other:?}"),
            }
        }
        self.resolve();
    }

    fn quit(&mut self) {
        self.note("quit");
        self.tally.quits += 1;
        if !self.calls.is_empty() {
            self.tally.quits_with_flow += 1;
        }
        self.count_waiting();
        let waiting = self.surfaces().staged.get("work");
        let waiting = waiting.map(|staged| staged.hash().to_owned());
        let healthy = with(&self.plan, |plan| plan.next.is_none());
        self.surfaces().close();
        if let Some(waiting) = waiting {
            self.tally.quits_with_update += 1;
            let lock = Lists::new(self.app.clone(), Disk::default()).lock();
            let installed = lock.surfaces[0].hash == waiting;
            assert!(installed || !healthy, "a quit installs what waited");
        }
    }

    /// One thing that was about to happen anyway. The seed decides which one comes first.
    fn progress(&mut self) {
        let first = self.random.below(5);
        for at in 0..5 {
            let moved = match (first + at) % 5 {
                0 => self.deliver(),
                1 => self.runner_reads(),
                2 => self.decide(),
                3 => self.command_ends(),
                _ => self.save(),
            };
            if moved {
                return;
            }
        }
    }

    fn turn(&mut self) {
        match self.random.below(44) {
            0..=4 => self.click("go"),
            5..=6 => self.click("bump"),
            7 => self.switch(),
            8..=35 => self.progress(),
            36 => self.runner_dies(),
            37..=38 => {
                let version = self.random.below(DRAFTS.len() as u64) as usize;
                let develop = self.random.one_in(4);
                self.install(version, develop);
            }
            39..=40 => {
                let at = self.random.below(16) as u32;
                let fault = if self.random.one_in(3) {
                    Fault::Crash
                } else {
                    Fault::Fail
                };
                self.note(format!("{fault:?} in {at} steps"));
                with(&self.plan, |plan| plan.next = Some((at, fault)));
            }
            41 => {
                // The runner says something twice, or something of a process before this one.
                if !self.told.is_empty() {
                    let at = self.random.below(self.told.len() as u64) as usize;
                    let (generation, line) = self.told[at].clone();
                    self.note("the runner repeats itself");
                    self.tell(generation, line);
                }
            }
            42 => {
                if self.random.one_in(2) {
                    let refuses = self.random.one_in(3);
                    self.note(format!("the runner can start: {}", !refuses));
                    self.pipe.borrow_mut().refuses = refuses;
                } else {
                    self.note("stop developing");
                    let events = self.surfaces().request(Request::StopDeveloping).unwrap();
                    self.page(events);
                }
            }
            _ => {
                if self.random.one_in(2) {
                    self.note("kill");
                    with(&self.plan, |plan| plan.crashed = true);
                } else {
                    self.quit();
                    self.start_again();
                }
            }
        }
        if with(&self.plan, |plan| plan.crashed) {
            self.note("the app is gone");
            self.tally.kills += 1;
            self.start_again();
        }
        self.check();
    }

    /// The version that the window shows is the one on disk, and every open flow runs on it.
    fn check(&mut self) {
        let steps = with(&self.plan, |plan| plan.steps.len());
        if steps == self.checked {
            return;
        }
        self.checked = steps;
        let lock = Lists::new(self.app.clone(), Disk::default()).lock();
        let [locked] = lock.surfaces.as_slice() else {
            panic!("{} layouts are installed", lock.surfaces.len());
        };
        let hash = locked.hash.clone();
        let surfaces = &self.session.as_ref().unwrap().surfaces;
        assert_eq!(surfaces.catalog.listings[0].bundle.hash, hash);
        for execution in surfaces.flows.executions() {
            assert_eq!(self.hashes[execution], hash, "its version left a flow");
        }
    }

    /// Nothing fails any more. Every flow ends, nothing waits, and a quit keeps every state.
    fn finish(mut self) -> (Vec<String>, Tally) {
        with(&self.plan, |plan| plan.next = None);
        self.pipe.borrow_mut().refuses = false;
        let mut left = 10_000;
        while self.save()
            | self.runner_reads()
            | self.deliver()
            | self.decide()
            | self.command_ends()
        {
            left -= 1;
            assert!(left > 0, "the app never comes to rest");
            self.check();
        }
        assert!(self.calls.is_empty(), "a flow never ended");
        assert_eq!(self.engine.pending().count(), 0);
        let surfaces = self.surfaces();
        assert!(surfaces.flows.is_empty(), "the app forgot to end a flow");
        assert!(surfaces.staged.is_empty(), "an update waits for nothing");
        let newest: Vec<Option<Stored>> = (0..TASKS.len())
            .map(|task| self.engine.stored(&instance(task)))
            .collect();
        self.quit();
        self.start_again();
        for (task, newest) in newest.into_iter().enumerate() {
            let Some(newest) = newest.filter(|s| (s.rev, s.seq) != (0, 0)) else {
                continue;
            };
            let Read::Good(file) = self.disk_state(task) else {
                panic!("a quit lost a state");
            };
            // The task in front can have been migrated by the start that followed.
            let found = file.stored();
            assert!((found.rev, found.seq) >= (newest.rev, newest.seq));
            if found.rev == newest.rev {
                assert_eq!(found, newest, "a quit keeps the newest state");
            }
        }
        (
            std::mem::take(&mut self.turns),
            std::mem::take(&mut self.tally),
        )
    }
}

fn run(seed: u64, ground: &Ground) -> (Vec<String>, Tally) {
    let mut world = World::new(seed, ground);
    for _ in 0..TURNS {
        world.turn();
    }
    world.finish()
}

fn number(name: &str) -> Option<u64> {
    std::env::var(name).ok()?.parse().ok()
}

#[test]
fn ten_thousand_schedules_keep_every_promise() {
    if let Some(seed) = number("STUDIO_SCHEDULE_SEED") {
        let (turns, tally) = run(seed, &Ground::new());
        println!("{}\n{tally:?}", turns.join("\n"));
        return;
    }
    let schedules = number("STUDIO_SCHEDULES").unwrap_or(SCHEDULES);
    let (next, total) = (AtomicU64::new(0), Mutex::new(Tally::default()));
    let threads = thread::available_parallelism().map_or(4, |n| n.get().min(8));
    let begun = Instant::now();
    thread::scope(|scope| {
        for _ in 0..threads {
            scope.spawn(|| {
                let ground = Ground::new();
                loop {
                    let seed = next.fetch_add(1, Ordering::Relaxed);
                    if seed >= schedules {
                        break;
                    }
                    let (_, mut tally) = run(seed, &ground);
                    let mut total = total.lock().unwrap();
                    for ((_, sum), (_, more)) in total.rows().into_iter().zip(tally.rows()) {
                        *sum += *more;
                    }
                }
            });
        }
    });
    let mut total = total.into_inner().unwrap();
    println!("{schedules} schedules in {:.1?}", begun.elapsed());
    for (what, count) in total.rows() {
        println!("{count:>9} {what}");
        // A test that never reaches a case proves nothing about it.
        assert!(
            schedules < SCHEDULES || *count >= 200,
            "only {count} {what}"
        );
    }
}

#[test]
fn a_seed_decides_every_turn() {
    let ground = Ground::new();
    for seed in 0..40 {
        let (first, _) = run(seed, &ground);
        let (second, _) = run(seed, &ground);
        assert_eq!(first, second, "seed {seed}");
    }
}
