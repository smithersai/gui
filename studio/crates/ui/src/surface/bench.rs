//! How fast a layout near its limits answers, and whether edits survive a long run. Opt in:
//!
//! ```text
//! cargo test --locked --release -p studio-ui --lib bench_surface_latency -- --ignored --nocapture --test-threads=1
//! cargo test --locked --release -p studio-ui --lib bench_surface_sustained -- --ignored --nocapture --test-threads=1
//! ```
//!
//! `protocol/LAYOUT-PRACTICE.md` explains the settings and the output. Times are wall time on the
//! main thread in GPUI's native test window: the page's work, layout and painting into GPUI's
//! scene. That window presents nothing to a screen and may shape text more simply than the app, so
//! these times are a lower bound of what a person sees. The port keeps the last save in memory and
//! writes no file.
//!
//! The two tests without `#[ignore]` run the same steps in small, on a stepped clock and without a
//! terminal. They check every promise of the long run and no time.

use super::*;
use crate::surface::Stored;
use crate::surface::limits::{INSTANCE, LOG, NEAR, sample};
use crate::surface::page::Ask;
use crate::surface::runtime::{Call, Engine};
use std::collections::{HashSet, VecDeque};
use std::path::PathBuf;
use std::time::{Duration, Instant};

/// What a frame may take, and what a key may take until its frame is painted.
const FRAME: Duration = Duration::from_millis(16);
const KEY: Duration = Duration::from_millis(50);

/// How long the benchmark waits for a program or a delay before it gives up.
const PATIENCE: Duration = Duration::from_secs(60);

/// A port that checks each request as it comes and keeps only the last save, so a long run needs
/// no more memory than a short one.
struct Loaded {
    model: Model,
    catalog: Catalog,
    last: Stored,
    saves: u64,
    /// Saves that were older than the save before them.
    backwards: u64,
    /// Calls that wait for their answer.
    open: VecDeque<Call>,
    started: HashSet<String>,
    /// Calls whose id had been called before.
    repeated: u64,
    /// Calls that came before the save of their sequence number.
    unsaved: u64,
    answers: Vec<(String, Answer)>,
}

impl Port for Loaded {
    type Ticket = u64;
    fn model(&self) -> &Model {
        &self.model
    }
    fn send(&mut self, _: Command<'_>) -> Result<u64, String> {
        Err("No commands in this benchmark.".into())
    }
    fn read_text(&mut self, _: &str) -> Result<u64, String> {
        Ok(1)
    }
    fn reconnect(&mut self) -> Result<(), String> {
        Ok(())
    }
    fn restore(&self, _: Option<&str>) -> Option<Draft> {
        None
    }
    fn save(&mut self, _: Option<&str>, _: &Draft, _: u64) -> Result<(), String> {
        Ok(())
    }
    fn microphone(&self) -> Microphone {
        Microphone::Unavailable(String::new())
    }
    fn request_permission(&mut self) -> Result<(), String> {
        Ok(())
    }
    fn start_listening(&mut self, _: u64) -> Result<(), String> {
        Err("No microphone.".into())
    }
    fn stop_listening(&mut self, _: u64) {}
    fn surfaces(&self) -> Catalog {
        self.catalog.clone()
    }
    fn surface_state(&self, instance: &str) -> Option<Stored> {
        (instance == INSTANCE).then(|| self.last.clone())
    }
    fn surface(&mut self, request: Request) -> Result<(), String> {
        match request {
            Request::Save { stored, .. } => {
                if (stored.rev, stored.seq) < (self.last.rev, self.last.seq) {
                    self.backwards += 1;
                }
                self.last = stored;
                self.saves += 1;
            }
            Request::Call(call) => {
                if !self.started.insert(call.execution.clone()) {
                    self.repeated += 1;
                }
                if self.last.seq < call.seq {
                    self.unsaved += 1;
                }
                self.open.push_back(call);
            }
            Request::Answer {
                execution, answer, ..
            } => self.answers.push((execution, answer)),
            _ => {}
        }
        Ok(())
    }
}

/// A private folder that leaves with the run.
struct Folder(PathBuf);

impl Folder {
    fn new() -> Self {
        let path =
            std::env::temp_dir().join(format!("studio-surface-bench-{}", std::process::id()));
        std::fs::create_dir(&path).expect("a private folder");
        Self(path)
    }

    fn read(&self, name: &str) -> String {
        std::fs::read_to_string(self.0.join(name)).unwrap_or_default()
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct Times {
    /// Inside the dispatch of one command, without drawing.
    dispatch: Vec<Duration>,
    /// The same dispatch and the frame it causes.
    dispatch_draw: Vec<Duration>,
    /// A letter or a backspace in the note, and the frame that shows it.
    key: Vec<Duration>,
    /// A shortcut that changes the state, and the frame that shows it.
    shortcut: Vec<Duration>,
}

struct Stage<'a> {
    page: Entity<WorkingPage<Loaded>>,
    port: Rc<RefCell<Loaded>>,
    cx: &'a mut VisualTestContext,
    /// When the page's clock last caught up with the real one. Without it the clock only steps.
    real: Option<Instant>,
    chord: &'static str,
    times: Times,
    next: u64,
    /// The newest edits that the page accepted, as the log of the state must hold them.
    log: VecDeque<u64>,
    accepted: u64,
    refused: u64,
    bumps: u64,
    launches: u64,
    note: String,
}

impl<'a> Stage<'a> {
    /// The sample with `texts` lines and `bytes` bytes of rows, in a window with a task open.
    /// `spoken` also builds the tree that a screen reader reads.
    fn open(
        cx: &'a mut TestAppContext,
        (texts, bytes): (usize, usize),
        spoken: bool,
        real: bool,
    ) -> Self {
        let (bundle, stored) = sample(texts, bytes);
        let mut catalog = Catalog {
            listings: vec![Listing {
                bundle,
                origin: Origin::Installed,
            }],
            ..Catalog::default()
        };
        catalog.defaults.set(Scope::User, Some("sample".into()));
        let port = Rc::new(RefCell::new(Loaded {
            model: live(vec![built_in_pair("a")]),
            catalog,
            last: stored,
            saves: 0,
            backwards: 0,
            open: VecDeque::new(),
            started: HashSet::new(),
            repeated: 0,
            unsaved: 0,
            answers: Vec::new(),
        }));
        let (page, cx) = cx.add_window_view(|w, cx| WorkingPage::new(port.clone(), w, cx));
        if spoken {
            cx.simulate_accessibility_activation();
        }
        cx.update(|w, _| w.activate_window());
        cx.simulate_resize(size(px(1280.), px(900.)));
        cx.run_until_parked();
        page.update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
        cx.run_until_parked();
        let mac = cx.update(|_, cx| cx.platform_info().is_mac());
        let mut stage = Self {
            page,
            port,
            cx,
            real: real.then(Instant::now),
            chord: if mac { "cmd-shift-r" } else { "ctrl-shift-r" },
            times: Times::default(),
            next: 0,
            log: VecDeque::new(),
            accepted: 0,
            refused: 0,
            bumps: 0,
            launches: 0,
            note: String::new(),
        };
        stage.take_keyboard();
        stage
    }

    fn take_keyboard(&mut self) {
        self.page.update_in(self.cx, |p, w, cx| {
            let field = p.surfaces.field(&note_key()).expect("the note is a field");
            w.focus(&field.focus_handle(cx), cx);
        });
        self.cx.run_until_parked();
    }

    /// Lets the page's clock follow the real one, or steps it.
    fn pass(&mut self) {
        let step = match &mut self.real {
            Some(last) => {
                let now = Instant::now();
                let step = now - *last;
                *last = now;
                step
            }
            None => Duration::from_millis(40),
        };
        self.cx.executor().advance_clock(step);
        self.cx.run_until_parked();
    }

    fn until(&mut self, what: &str, ready: impl Fn(&mut Self) -> bool) {
        let end = Instant::now() + PATIENCE;
        while !ready(self) {
            assert!(Instant::now() < end, "waited too long for {what}");
            if self.real.is_some() {
                std::thread::sleep(Duration::from_millis(5));
            }
            self.pass();
        }
    }

    /// Forgets the last notice and frame, so the next step shows its own.
    fn clear(&mut self) {
        self.page.update(self.cx, |p, _| {
            p.surfaces.notice = None;
            p.surfaces.drawn.borrow_mut().clear();
        });
    }

    /// Whether the page accepted the last action: it changed the state at once, or the page said
    /// that it waits for the running flow. Every frame draws the terminal part, so a step that
    /// drew nothing measured nothing, and the run stops.
    fn taken(&mut self) -> bool {
        let (drew, notice) = self.page.update(self.cx, |p, _| {
            let drew = !p.surfaces.drawn.borrow().is_empty();
            (drew, p.surfaces.notice.clone())
        });
        assert!(drew, "the step ended without a frame");
        match notice {
            None => true,
            Some(text) if text.contains("runs next") => true,
            Some(text) => {
                assert!(text.contains("Too many actions wait"), "{text}");
                false
            }
        }
    }

    /// Runs a command, draws, and returns whether the page accepted it.
    fn act(&mut self, command: &str, event: serde_json::Value) -> bool {
        self.clear();
        let trigger = Trigger::Command { id: command.into() };
        let began = Instant::now();
        let dispatch = self.page.update_in(self.cx, |p, w, cx| {
            let began = Instant::now();
            p.surface_dispatch(trigger, event, w, cx);
            began.elapsed()
        });
        self.cx.run_until_parked();
        self.times.dispatch_draw.push(began.elapsed());
        self.times.dispatch.push(dispatch);
        self.taken()
    }

    /// One numbered edit. Once it is accepted, the state must hold it after the next flow ends.
    fn edit(&mut self) {
        let n = self.next;
        self.next += 1;
        if self.act("add", json!({ "n": n })) {
            self.accepted += 1;
            self.log.push_back(n);
            if self.log.len() > LOG {
                self.log.pop_front();
            }
        } else {
            self.refused += 1;
        }
    }

    /// One key in the note. It types up to 120 letters, then takes as many back.
    fn key(&mut self) {
        let erase = !self.note.is_empty() && (self.times.key.len() / 120) % 2 == 1;
        self.clear();
        let began = Instant::now();
        if erase {
            press(self.cx, "backspace");
            self.note.pop();
        } else {
            let letter = char::from(b'a' + (self.times.key.len() % 26) as u8);
            self.cx.simulate_input(&letter.to_string());
            self.note.push(letter);
        }
        self.cx.run_until_parked();
        self.times.key.push(began.elapsed());
        self.taken();
    }

    fn shortcut(&mut self) {
        self.clear();
        let began = Instant::now();
        press(self.cx, self.chord);
        self.cx.run_until_parked();
        self.times.shortcut.push(began.elapsed());
        if self.taken() {
            self.bumps += 1;
        }
    }

    fn launch(&mut self) {
        if self.act("launch", json!({})) {
            self.launches += 1;
        }
    }

    fn reply(&mut self, reply: Reply) {
        self.page
            .update_in(self.cx, |p, w, cx| p.observe(Event::Surface(reply), w, cx));
        self.cx.run_until_parked();
    }

    /// Ends every flow in turn, also those that start meanwhile. Each answer comes twice, as from
    /// a runner that restarted.
    fn settle_all(&mut self) {
        loop {
            let call = self.port.borrow_mut().open.pop_front();
            let Some(call) = call else {
                break;
            };
            let settled = Reply::Settled {
                execution: call.execution,
                ok: true,
                patch: vec![json!({ "op": "replace", "path": "/done", "value": call.seq })],
                reason: None,
            };
            self.reply(settled.clone());
            self.reply(settled);
            self.pass();
        }
    }

    fn state(&mut self) -> Rc<serde_json::Value> {
        self.page
            .update(self.cx, |p, _| p.surfaces.engine.shared(INSTANCE))
            .expect("the sample is open")
    }

    /// Edits, letters and a second launch wait behind a running flow. Then every flow ends, and
    /// everything that was accepted must be there. Every 25th round asks for more than the 64
    /// places of the queue.
    fn round(&mut self, n: u64) {
        self.launch();
        let edits = if n % 25 == 24 { 70 } else { 12 };
        for i in 0..edits {
            self.edit();
            if i % 2 == 0 {
                self.key();
            }
            self.pass();
        }
        if n.is_multiple_of(3) {
            self.launch();
            self.edit();
        }
        self.shortcut();
        self.settle_all();
        self.verify();
    }

    fn verify(&mut self) {
        let note = self.note.clone();
        self.until("the last words to reach the state", |s| {
            s.state()["note"] == note.as_str()
        });
        let state = self.state();
        assert_eq!(
            state["log"],
            json!(self.log),
            "every accepted edit, in order, once"
        );
        let expected = [self.accepted, self.bumps, self.launches];
        let found = ["edits", "bumps", "launches"].map(|key| state[key].as_u64().unwrap());
        assert_eq!(found, expected, "accepted edits, shortcuts and launches");
        let (waiting, running, field, rev) = self.page.update(self.cx, |p, cx| {
            let engine = &p.surfaces.engine;
            let field = p.surfaces.field(&note_key()).expect("the note is a field");
            (
                engine.waiting(INSTANCE),
                engine.running(INSTANCE),
                field.read(cx).text().to_owned(),
                engine.committed(INSTANCE).expect("the sample is open").0,
            )
        });
        assert_eq!((waiting, running), (0, 0));
        assert_eq!(field, self.note, "the field shows what was typed");
        let port = self.port.borrow();
        assert_eq!(port.last.rev, rev, "the newest state is saved");
        assert_eq!(port.last.value, *state, "as the page shows it");
        assert_eq!(port.started.len() as u64, self.launches);
        assert_eq!(
            (port.repeated, port.unsaved, port.backwards),
            (0, 0, 0),
            "launched twice, launched before its save, saved backwards"
        );
    }

    /// Opens the last save as after a restart.
    fn reopen(&self) {
        let port = self.port.borrow();
        let bundle = port.catalog.listings[0].bundle.clone();
        let mut engine = Engine::default();
        engine
            .open(INSTANCE, bundle, Some(port.last.clone()))
            .expect("the save opens again");
        assert_eq!(engine.view(INSTANCE), Some(&port.last.value));
    }

    /// Closes the window, so its timers and frames never count in the next measurement.
    fn close(self) {
        let Self { page, cx, .. } = self;
        cx.update(|w, _| w.remove_window());
        drop(page);
        cx.run_until_parked();
    }

    fn running_command(&self, execution: &str, command: [&str; 4]) -> Ask {
        let bundle = self.port.borrow().catalog.listings[0].bundle.clone();
        Ask {
            execution: execution.to_owned(),
            step: "run".into(),
            title: "Live output".into(),
            command: command.map(str::to_owned).into(),
            instance: INSTANCE.into(),
            surface: bundle.manifest.title.clone(),
            version: bundle.manifest.version.clone(),
            hash: bundle.hash.clone(),
            base: 0,
            repo: Some("orchard".into()),
        }
    }

    /// Three flows that each run one approved command in a real terminal. The question comes
    /// three times and the approval twice. The command writes a line to a file, so the file counts
    /// how often it really ran.
    fn approve_commands(&mut self, folder: &Folder) {
        let command = ["sh", "-c", r#"echo ran >>"$0""#, "launched"].map(str::to_owned);
        for n in 1..=3 {
            self.launch();
            let call = self.port.borrow_mut().open.pop_front();
            let call = call.expect("the flow started");
            let ask = Reply::Ask {
                execution: call.execution.clone(),
                step: "run".into(),
                title: "Run the work".into(),
                command: command.to_vec(),
            };
            self.reply(ask.clone());
            self.reply(ask.clone());
            for _ in 0..2 {
                self.page
                    .update_in(self.cx, |p, w, cx| p.surface_answer(true, w, cx));
            }
            self.reply(ask);
            let execution = call.execution.clone();
            self.until("the approved command to end", |s| {
                let port = s.port.borrow();
                port.answers.iter().any(|(e, _)| *e == execution)
            });
            for _ in 0..20 {
                self.pass();
            }
            let answers: Vec<Answer> = self
                .port
                .borrow()
                .answers
                .iter()
                .filter(|(e, _)| *e == call.execution)
                .map(|(_, answer)| answer.clone())
                .collect();
            assert!(
                matches!(answers.as_slice(), [Answer::Ran { exit: 0, .. }]),
                "one answer for one approval: {answers:?}"
            );
            assert_eq!(folder.read("launched").lines().count(), n, "and one run");
            self.port.borrow_mut().open.push_front(call);
            self.settle_all();
        }
        self.take_keyboard();
        self.verify();
    }

    /// Starts a command that prints lines until the window closes. It writes how many it printed
    /// to a file. A terminal that nobody reads blocks the command, so the number shows that the
    /// page kept reading.
    fn flood(&mut self, folder: &Folder) {
        let script = r#"i=0; while :; do i=$((i+1)); echo "studio load line $i of live output"; [ $((i%1000)) -eq 0 ] && echo $i >"$0"; done"#;
        let ask = self.running_command("flood", ["sh", "-c", script, "lines"]);
        self.page
            .update_in(self.cx, |p, w, cx| p.surface_run(&ask, w, cx));
        self.until("live output", |_| printed(folder) > 0);
        self.take_keyboard();
    }
}

/// How many lines the live command has printed. It empties the file before it writes the next
/// number, so an empty read tries again.
fn printed(folder: &Folder) -> u64 {
    for _ in 0..1_000 {
        if let Ok(lines) = folder.read("lines").trim().parse() {
            return lines;
        }
        std::thread::yield_now();
    }
    0
}

fn setting(name: &str, default: u64) -> u64 {
    std::env::var(name).map_or(default, |value| {
        value
            .parse()
            .unwrap_or_else(|_| panic!("{name} is a whole number"))
    })
}

/// A percentile of sorted times by nearest rank. It is always a real sample.
fn rank(times: &[Duration], percent: usize) -> Duration {
    let place = (times.len() * percent).div_ceil(100).max(1) - 1;
    times[place]
}

fn ms(time: Duration) -> f64 {
    (time.as_secs_f64() * 1e6).round() / 1e3
}

/// Prints one line of JSON. Returns whether the 99th percentile meets the goal, if there is one.
fn report(run: &str, part: &str, times: &[Duration], goal: Option<Duration>) -> bool {
    let mut sorted = times.to_vec();
    sorted.sort_unstable();
    let p99 = rank(&sorted, 99);
    let met = goal.is_none_or(|goal| p99 <= goal);
    let line = json!({
        "run": run,
        "part": part,
        "samples": sorted.len(),
        "median_ms": ms(rank(&sorted, 50)),
        "p95_ms": ms(rank(&sorted, 95)),
        "p99_ms": ms(p99),
        "max_ms": ms(rank(&sorted, 100)),
        "goal_p99_ms": goal.map(ms),
        "met": goal.map(|_| met),
    });
    println!("{line}");
    met
}

fn report_all(run: &str, times: &Times) -> bool {
    // Every part prints, also after one that missed its goal.
    [
        report(run, "dispatch", &times.dispatch, None),
        report(run, "dispatch+draw", &times.dispatch_draw, Some(FRAME)),
        report(run, "key-to-paint", &times.key, Some(KEY)),
        report(run, "shortcut-to-paint", &times.shortcut, Some(KEY)),
    ]
    .iter()
    .all(|met| *met)
}

/// A missed goal is printed. It fails the run only when asked, because it depends on the computer.
fn enforce(met: bool) {
    if setting("STUDIO_BENCH_ENFORCE", 0) == 1 {
        assert!(met, "a 99th percentile missed its goal");
    }
}

fn describe(run: &str) {
    let build = if cfg!(debug_assertions) {
        "debug, its times say nothing about the app"
    } else {
        "release"
    };
    let line = json!({
        "run": run,
        "build": build,
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "window": "GPUI native test window, 1280 × 900, nothing presented to a screen",
    });
    println!("{line}");
}

/// Three sizes of one layout, with no flow and no terminal output: a small one, one near every
/// limit, and the same with the tree for a screen reader.
#[gpui::test]
#[ignore = "a benchmark, see protocol/LAYOUT-PRACTICE.md"]
fn bench_surface_latency(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    describe("latency");
    let samples = setting("STUDIO_BENCH_SAMPLES", 1_000);
    let mut met = true;
    for (run, size, spoken) in [
        ("small", (60, 6 * 1024), false),
        ("near-limit", NEAR, false),
        ("near-limit, screen reader", NEAR, true),
    ] {
        let mut stage = Stage::open(cx, size, spoken, true);
        for _ in 0..20 {
            stage.edit();
            stage.key();
            stage.shortcut();
        }
        stage.times = Times::default();
        for _ in 0..samples {
            stage.edit();
            stage.key();
            stage.shortcut();
            stage.pass();
        }
        stage.verify();
        met &= report_all(run, &stage.times);
        stage.close();
    }
    enforce(met);
}

/// Thirty minutes of edits, letters and shortcuts behind running flows, near every limit, beside
/// a terminal that prints without a pause. Every round checks that no accepted edit is lost and
/// that no launch happens twice.
#[gpui::test]
#[ignore = "a benchmark of 30 minutes, see protocol/LAYOUT-PRACTICE.md"]
fn bench_surface_sustained(cx: &mut TestAppContext) {
    cx.executor().allow_parking();
    describe("sustained");
    let seconds = setting("STUDIO_BENCH_SECONDS", 30 * 60);
    let folder = Folder::new();
    let mut stage = Stage::open(cx, NEAR, false, true);
    let root = folder.0.clone();
    stage.page.update(stage.cx, |p, _| {
        p.terminal = crate::terminal::Dock::new(Some(std::sync::Arc::new(
            move |_: Option<&str>| -> Option<PathBuf> { Some(root.clone()) },
        )));
    });
    stage.approve_commands(&folder);
    stage.flood(&folder);

    stage.times = Times::default();
    let (began, lines) = (Instant::now(), printed(&folder));
    let mut rounds = 0;
    while began.elapsed() < Duration::from_secs(seconds) {
        stage.round(rounds);
        rounds += 1;
    }
    let time = began.elapsed();
    let lines = printed(&folder) - lines;
    assert!(lines > 0, "the terminal printed during the run");
    stage.reopen();

    let met = report_all("sustained", &stage.times);
    // A run that slows down shows it here, even when the whole still meets the goal.
    let tenth = (stage.times.dispatch_draw.len() / 10).max(1);
    let (first, last) = (
        &stage.times.dispatch_draw[..tenth],
        &stage.times.dispatch_draw[stage.times.dispatch_draw.len() - tenth..],
    );
    report("sustained", "dispatch+draw, first tenth", first, None);
    report("sustained", "dispatch+draw, last tenth", last, None);
    let port = stage.port.borrow();
    let line = json!({
        "run": "sustained",
        "seconds": time.as_secs(),
        "rounds": rounds,
        "accepted_edits": stage.accepted,
        "refused_edits": stage.refused,
        "saved_edits": port.last.value["edits"],
        "launches": stage.launches,
        "repeated_launches": port.repeated,
        "approved_commands": 3,
        "saves": port.saves,
        "state_bytes": surface::reduce::size(&port.last.value),
        "terminal_lines": lines,
    });
    println!("{line}");
    drop(port);
    // Closing the terminal ends the command that prints.
    stage.page.update(stage.cx, |p, _| {
        p.terminal = crate::terminal::Dock::new(None)
    });
    stage.close();
    enforce(met);
}

/// The rounds of the long run in small: waiting edits, a queue that is full, a launch that waits
/// behind another one, letters, timers and answers that come twice.
#[gpui::test]
fn accepted_edits_survive_queued_flows_and_launch_once(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx, (60, 16 * 1024), false, false);
    for n in [0, 1, 24, 3] {
        stage.round(n);
    }
    assert!(stage.refused > 0, "one round filled the queue");
    assert!(stage.launches > 4, "launches also waited behind others");
    stage.reopen();
}

/// A layout near every limit still draws whole, with the tree for a screen reader.
#[gpui::test]
fn a_layout_near_its_limits_draws_in_full(cx: &mut TestAppContext) {
    let mut stage = Stage::open(cx, NEAR, true, false);
    stage.edit();
    stage.verify();
    let shown = tree(stage.cx);
    assert!(
        shown.contains("Row 0 of the sample") && !shown.contains("Studio stopped drawing"),
        "the whole view is drawn"
    );
}
