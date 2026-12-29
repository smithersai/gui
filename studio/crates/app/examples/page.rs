//! Draws the native page without a window and uses it with keys, for pictures, films and measurements.
//!
//! ```text
//! cargo run -p studio-app --example page -- --home PATH [--film PATH] [--size WIDTHxHEIGHT]
//!     [--probe-dictation ABSOLUTE_PATH]
//! cargo run --locked --release -p studio-app --example page -- --measure [ROUNDS]
//! ```
//!
//! The page, the fonts and the Metal renderer are the real ones, and so is the host that the folder's settings
//! start. Only the window and its clock belong to the test platform. It needs no permission from macOS.
//!
//! `--size` is the size of the window in points, with sides from 320 to 4096. The app opens at 1280x810 and a
//! person cannot make it smaller than 390x544. A picture has two pixels for each point, in both directions.
//!
//! One command per line goes in and one line of JSON comes out: `type TEXT`, `rewrite TEXT`, `press KEY`,
//! `choose LABEL`, `wait TEXT`, `pause MS`, `page`, `picture PATH` or `quit`. `--film` writes one raw
//! RGBA frame every 100 ms while the page waits. Its path can be a named pipe, so an encoder can read while the
//! page is filmed. The driver then waits for the reader before it opens the page. Without `--size` that is:
//!
//! ```text
//! mkfifo PIPE
//! ffmpeg -f rawvideo -pixel_format rgba -video_size 2560x1620 -framerate 10 -i PIPE -pix_fmt yuv420p FILM.mp4
//! ```
//!
//! # Dictation
//!
//! Without `--probe-dictation` the page has no dictation helper and says so. The option names a real one, such
//! as `Contents/Helpers/StudioDictation` in an app that `mac/bundle.sh` made, and the page shows what it answers
//! about this Mac. Nothing here can ask for permission or record: a gate in front of the helper passes on only
//! `probe`, and a command that would do more gets an error. Every other key and command works as before.
//!
//! The answer takes a moment, so `wait` for `Turn on microphone` or `Dictate` before a picture. macOS may answer
//! for the program that started this one, such as a terminal, so the app itself can have other permissions.
//!
//! # Measurements
//!
//! `--measure` needs macOS and Bun, and takes 20 to 1000 rounds, 200 by default. It makes a repository and a
//! private folder of its own, starts the real host there with a scripted model, and removes both at the end.
//! It reads no settings and asks no real model. The window keeps the size that the app opens with. One line of
//! JSON describes the run and one follows for each measure, with the median, the 95th percentile and the
//! maximum. Each is a measured sample.
//!
//! | `part` | What the time covers |
//! |---|---|
//! | `cpu` | From the input to the end of the frame it causes: the page's work, layout, text shaping and GPUI's drawing. Answers from the host wait until this time is over, except in `open`. No picture is made yet. |
//! | `cpu+host` | From the same input to the end of the frame that shows the host's answer, which comes over its socket. |
//! | `gpu+readback` | From a page that is already drawn to pixels in memory. It is one call that also copies the picture back, so it is not a GPU timer. |
//! | `harness` | How long nobody had looked at the page when the answer was seen. A `cpu+host` time is late by less than this. |
//!
//! | `measure` | What happens |
//! |---|---|
//! | `open`, `first_input` | A new window opens and starts to connect, then takes its first letter. At most 50 rounds. |
//! | `switch_frame`, `switch_change` | Back or Forward shows the other request and a blank follow-up, then its change arrives from the host. |
//! | `scroll_change` | Page Down or Page Up scrolls a change of over 400 lines in the full view. A press that only moves the cursor, as after a turn at either end, is not a sample. |
//! | `page_frame`, `capture` | The whole page of a task is drawn again without an input, then turned into pixels. |
//! | `type_followup`, `delete_followup` | One letter in a follow-up on the current review, starting empty. |
//! | `type_long`, `delete_long` | One letter at the end of an instruction of about 8 KB, after choosing Edit request. |
//! | `type_short`, `delete_short` | One letter at the end of a new request, which grows to one letter for each round. |
//!
//! `cargo test --locked -p studio-app --example page` tests the options, the gate, the arithmetic and the
//! requests. It draws nothing and uses no real helper.
//!
//! After every timed input the last drawn frame must show its result, or the run fails. That look is not timed,
//! except in `switch_change`. The page also builds its accessibility tree in every frame, which a person
//! without a screen reader does not pay for. Nothing here covers the way of a key through macOS, the wait for
//! the display or a scroll wheel, so these are not times from a finger to the screen.

#[cfg(unix)]
#[path = "../tests/support/driver.rs"]
#[allow(dead_code)] // Its other user is the page test.
mod driver;

#[cfg(target_family = "wasm")]
fn main() {}

#[cfg(unix)]
fn main() {
    drive::run();
}

#[cfg(unix)]
mod drive {
    use std::fs::{self, DirBuilder, File, OpenOptions};
    use std::io::{BufRead, Write, stdin, stdout};
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use gpui::{
        HeadlessAppContext, Keystroke, Pixels, Size, TestAppContext, TestDispatcher, VisualContext,
        px, size,
    };
    use serde_json::json;
    use studio_app::{Host, Program};
    use studio_ui::{Microphone, Port, window::Assets};

    use crate::driver::App;

    const USAGE: &str = "usage: page --home PATH [--film PATH] [--size WIDTHxHEIGHT]
            [--probe-dictation ABSOLUTE_PATH]
       page --measure [20 to 1000]";
    const REFUSED: &str = "--probe-dictation never asks for permission and never records";
    const FRAME: Duration = Duration::from_millis(100);
    const PATIENCE: Duration = Duration::from_secs(60);

    /// The command line without `--measure`.
    struct Options {
        home: PathBuf,
        film: Option<PathBuf>,
        size: Option<Size<Pixels>>,
        probe: Option<PathBuf>,
    }

    /// `None` for an unknown option, one without a value or one with a value that means nothing.
    fn options(words: &[String]) -> Option<Options> {
        let (mut home, mut film, mut size, mut probe) = (None, None, None, None);
        for pair in words.chunks(2) {
            let [name, value] = pair else { return None };
            match name.as_str() {
                "--home" => home = Some(PathBuf::from(value)),
                "--film" => film = Some(PathBuf::from(value)),
                "--size" => size = Some(window_size(value)?),
                "--probe-dictation" if Path::new(value).is_absolute() => {
                    probe = Some(PathBuf::from(value));
                }
                _ => return None,
            }
        }
        Some(Options {
            home: home?,
            film,
            size,
            probe,
        })
    }

    /// Reads `390x544`. The limits keep a mistake from asking the renderer for a huge picture.
    fn window_size(text: &str) -> Option<Size<Pixels>> {
        let side = |text: &str| {
            let side = text.parse::<u16>().ok();
            let side = side.filter(|side| (320..=4_096).contains(side));
            side.map(|side| px(f32::from(side)))
        };
        let (width, height) = text.split_once('x')?;
        Some(size(side(width)?, side(height)?))
    }

    /// A named pipe stays one, and this waits until something reads it.
    fn create_film(path: &Path) -> File {
        File::create(path).expect("the film")
    }

    /// A private folder of this process, which goes at the end.
    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            let name = format!("{name}{}", std::process::id());
            let path = std::env::temp_dir().join(name);
            // This fails when the folder exists, so the end never removes what is not its own.
            let made = DirBuilder::new().mode(0o700).create(&path);
            made.expect("a new folder");
            Self(path)
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// Stands in front of the real dictation helper and passes on only `probe`, which never prompts and never
    /// touches the microphone. Whatever the page or this driver does wrong ends here, not at the helper.
    struct Gate {
        program: PathBuf,
        _folder: Folder,
    }

    impl Gate {
        fn new(helper: &Path) -> Self {
            let found = fs::metadata(helper).expect("the dictation helper");
            let runs = found.is_file() && found.permissions().mode() & 0o111 != 0;
            assert!(runs, "the dictation helper is not a program");
            let helper = helper.to_str().expect("a UTF-8 path");
            let helper = helper.replace('\'', r"'\''");
            let probe = format!(r#"[ "$*" = probe ] && exec '{helper}' probe"#);
            let text = format!("#!/bin/sh\n{probe}\nexit 77\n");

            let folder = Folder::new("studio-probe");
            let program = folder.0.join("StudioDictation");
            let mut options = OpenOptions::new();
            options.write(true).create_new(true).mode(0o700);
            let mut file = options.open(&program).expect("a new program");
            file.write_all(text.as_bytes()).expect("the gate");
            Self {
                program,
                _folder: folder,
            }
        }
    }

    /// Whether this key asks for permission or starts a recording. `ready` says that macOS already allows one,
    /// and `focus` is the label of the control that the keyboard is on.
    fn opens_microphone(key: &'static str, ready: bool, focus: &str) -> bool {
        let Ok(stroke) = Keystroke::parse(key) else {
            return false;
        };
        let held = stroke.modifiers;
        match stroke.key.as_str() {
            "enter" | "space" => matches!(focus, "Allow microphone" | "Dictate"),
            // Without permission these two only explain dictation.
            "f8" => ready,
            "m" => ready && held.shift && (held.platform || held.control),
            _ => false,
        }
    }

    struct Stage {
        app: App,
        /// Opens the next window of the same app.
        cx: TestAppContext,
        screen: HeadlessAppContext,
        film: Option<File>,
        /// Only with `--probe-dictation`. It has to outlive the app.
        gate: Option<Gate>,
        next: Instant,
        clock: Instant,
    }

    impl Stage {
        /// Also says how long the window took.
        fn open(host: Host, film: Option<File>, gate: Option<Gate>) -> (Self, Duration) {
            let platform = gpui_platform::current_platform(true);
            let text = platform.text_system();
            let screen = HeadlessAppContext::with_platform(
                text.clone(),
                Arc::new(Assets),
                gpui_platform::current_headless_renderer,
            );
            // The keyboard driver works on a test context. This one shares the app that can be drawn.
            let mut cx = TestAppContext::build_with_text_system(TestDispatcher::new(0), None, text);
            cx.app = screen.app.clone();
            cx.background_executor = screen.background_executor.clone();
            cx.foreground_executor = screen.foreground_executor.clone();
            Self::show(host, cx, screen, film, gate)
        }

        /// A person quits and opens the app again. Only the opening is timed.
        fn reopen(self, host: Host) -> (Self, Duration) {
            let Self {
                app,
                cx,
                screen,
                film,
                gate,
                ..
            } = self;
            app.quit();
            Self::show(host, cx, screen, film, gate)
        }

        fn show(
            host: Host,
            mut cx: TestAppContext,
            screen: HeadlessAppContext,
            film: Option<File>,
            gate: Option<Gate>,
        ) -> (Self, Duration) {
            let began = Instant::now();
            let app = match &gate {
                Some(gate) => App::with_voice(host, Some(gate.program.clone()), &mut cx),
                None => App::open(host, &mut cx),
            };
            let time = began.elapsed();
            cx.simulate_window_scale_factor_change(cx.windows()[0], 2.);
            // The frame for the new scale must not count as part of the first input.
            cx.executor().run_until_parked();
            let now = Instant::now();
            let stage = Self {
                app,
                cx,
                screen,
                film,
                gate,
                next: now,
                clock: now,
            };
            (stage, time)
        }

        /// A person drags the edge of the window.
        fn resize(&mut self, size: Size<Pixels>) {
            self.app.cx.simulate_resize(size);
            self.app.cx.run_until_parked();
            let shown = self.app.cx.update(|window, _| window.viewport_size());
            assert_eq!(shown, size, "the page did not take the size");
        }

        /// Lets the page work and lets its clock follow the real one.
        fn step(&mut self) {
            let now = Instant::now();
            self.screen.advance_clock(now - self.clock);
            self.clock = now;
            self.app.cx.run_until_parked();
            if self.film.is_none() || now < self.next {
                std::thread::sleep(Duration::from_millis(5));
                return;
            }
            // A slow frame is repeated, so the film keeps the real speed.
            let mut count = 0;
            while self.next <= now {
                self.next += FRAME;
                count += 1;
            }
            let image = self.draw();
            for _ in 0..count {
                let film = self.film.as_mut().expect("a film");
                film.write_all(image.as_raw()).expect("the film");
            }
        }

        fn draw(&mut self) -> image::RgbaImage {
            self.app.cx.update(|window, _| window.refresh());
            self.app.cx.run_until_parked();
            let window = self.app.cx.window_handle();
            self.screen.capture_screenshot(window).expect("a picture")
        }

        fn pause(&mut self, time: Duration) {
            let end = Instant::now() + time;
            while Instant::now() < end {
                self.step();
            }
        }

        fn wait(&mut self, text: &str) {
            let end = Instant::now() + PATIENCE;
            while !self.app.page().contains(text) {
                assert!(
                    Instant::now() < end,
                    "waited too long for {text:?}. The page shows:\n{}",
                    self.app.page()
                );
                self.pause(Duration::from_millis(50));
            }
        }

        /// The gate would stop this key as well, but the page would then report a broken helper.
        fn refuses(&mut self, key: &'static str) -> bool {
            if self.gate.is_none() {
                return false;
            }
            let controls = self.app.controls();
            let focus = controls.iter().find(|control| control.focused);
            let focus = focus.map_or("", |control| control.label.as_str());
            let ready = self.app.live.borrow().microphone() == Microphone::Ready;
            opens_microphone(key, ready, focus)
        }

        fn obey(&mut self, line: &str) -> serde_json::Value {
            let (word, rest) = line.split_once(' ').unwrap_or((line, ""));
            let began = Instant::now();
            match word {
                "type" if self.film.is_some() => {
                    // At the speed of a person, so a film shows it.
                    for letter in rest.chars() {
                        self.app.cx.simulate_input(&letter.to_string());
                        self.pause(Duration::from_millis(35));
                    }
                }
                "type" => self.app.cx.simulate_input(rest),
                "rewrite" => self.app.rewrite(rest),
                "press" => {
                    // GPUI keeps the name of a key for the whole run.
                    let key: &'static str = rest.to_owned().leak();
                    if self.refuses(key) {
                        return json!({ "error": REFUSED });
                    }
                    self.app.press(key);
                }
                "choose" => {
                    self.app.reach(rest);
                    self.pause(Duration::from_millis(if self.film.is_some() {
                        600
                    } else {
                        0
                    }));
                    if self.refuses("enter") {
                        return json!({ "error": REFUSED });
                    }
                    self.app.press("enter");
                }
                "wait" => self.wait(rest),
                "pause" => self.pause(Duration::from_millis(rest.parse().expect("milliseconds"))),
                "page" => return json!({ "page": self.app.page() }),
                "picture" => {
                    self.step();
                    let image = self.draw();
                    image.save(Path::new(rest)).expect("a picture file");
                }
                _ => return json!({ "error": "unknown command" }),
            }
            json!({ "ok": word, "ms": began.elapsed().as_secs_f64() * 1_000. })
        }
    }

    fn bun() -> PathBuf {
        let folders = std::env::var_os("PATH").unwrap_or_default();
        std::env::split_paths(&folders)
            .map(|folder| folder.join("bun"))
            .find(|path| path.exists())
            .expect("this needs Bun")
    }

    fn program() -> Program {
        let studio = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        Program {
            bun: bun(),
            entry: studio
                .join("host/src/main.ts")
                .canonicalize()
                .expect("the host"),
        }
    }

    pub fn run() {
        let words: Vec<String> = std::env::args().skip(1).collect();
        if words.first().is_some_and(|word| word == "--measure") {
            let rounds = match &words[1..] {
                [] => Some(200),
                [rounds] => rounds.parse::<usize>().ok(),
                _ => None,
            };
            let rounds = rounds.filter(|rounds| (20..=1_000).contains(rounds));
            return measure::run(rounds.expect(USAGE));
        }
        let options = options(&words).expect(USAGE);
        let gate = options.probe.as_deref().map(Gate::new);
        let film = options.film.as_deref().map(create_film);
        let host = Host {
            home: options.home,
            program: Some(program()),
        };
        let (mut stage, _) = Stage::open(host, film, gate);
        if let Some(size) = options.size {
            stage.resize(size);
        }
        let (send, lines) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for line in stdin().lock().lines().map_while(Result::ok) {
                if send.send(line).is_err() {
                    return;
                }
            }
        });
        loop {
            match lines.try_recv() {
                Ok(line) if line == "quit" => break,
                Ok(line) => {
                    let answer = stage.obey(&line);
                    println!("{answer}");
                    stdout().flush().expect("the answer");
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => stage.step(),
                Err(std::sync::mpsc::TryRecvError::Disconnected) => break,
            }
        }
        stage.app.quit();
    }

    /// How long the page takes to answer a person. The top of this file says what each number covers.
    mod measure {
        use std::fs::{self, DirBuilder};
        use std::os::unix::fs::DirBuilderExt;
        use std::path::{Path, PathBuf};
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        use gpui::{KeyUpEvent, Keystroke, PlatformInput, VisualContext};
        use serde_json::{Value, json};
        use studio_app::{Host, Program};
        use studio_model::Phase;
        use studio_ui::Port;

        use super::{PATIENCE, Stage, bun};

        /// Rounds before the counted ones, so caches are as warm as after a minute of use.
        const WARMUP: usize = 10;
        /// Each opening also waits for the host.
        const OPENINGS: usize = 50;
        /// Enough to fill the list of work.
        const TASKS: usize = 12;
        /// The lines that a large change adds. Its patch also has a few lines of headers.
        const ADDED: usize = 400;
        /// The lines that Page Down moves by.
        const PAGE: usize = 10;
        /// The last line that the measurement scrolls to, counted from zero.
        const LAST: usize = ADDED - PAGE;

        /// The real host with a model that adds the table a request names. The first line of the file,
        /// which `Place::host` writes, defines `root`, `home` and `project`.
        const SCRIPT: &str = r#"
const { openStudio } = await import(`${root}/host/src/app.ts`)
const { loadBrowser } = await import(`${root}/host/src/assets.ts`)
const { judge, makeSettings, scripted } = await import(`${root}/host/test/support/scripted.ts`)
const { replyTo } = await import(`${root}/host/test/support/reply.ts`)

const build = (prompt) => {
  const [, name, count] = /Add table ([a-z0-9]+) with ([0-9]+) limits/.exec(prompt)
  const line = (_, i) => `export const ${name}${i} = { id: ${i}, label: "Limit ${i}", most: ${i * 40} }\n`
  const content = Array.from({ length: Number(count) }, line).join("")
  return replyTo(prompt, [{ path: `src/${name}.ts`, kind: "create", content }], `I added \`src/${name}.ts\`.`)
}
const studio = await openStudio({
  home, settings: makeSettings(project), assets: await loadBrowser(root),
  connect: ({ route }) => scripted(route, (prompt) => route.id === "builder" ? build(prompt) : judge(prompt))
})
process.on("SIGTERM", () => void studio.close().then(() => process.exit(0)))
console.log(JSON.stringify({ url: studio.url, socket: studio.socket }))
"#;

        /// A new repository and the private folder of a host. Both go at the end, and so does the host.
        struct Place {
            root: PathBuf,
            home: PathBuf,
            project: PathBuf,
        }

        impl Place {
            fn new() -> Self {
                // The path stays short, because macOS limits a socket path to 103 bytes.
                let folder = std::env::temp_dir().canonicalize();
                let root = folder.expect("a temporary folder");
                let root = root.join(format!("sm{}", std::process::id()));
                let private = |path: &Path| DirBuilder::new().mode(0o700).create(path);
                // This fails when the folder exists, so the end never removes what is not its own.
                private(&root).expect("a new folder");
                let place = Self {
                    home: root.join("home"),
                    project: root.join("orchard"),
                    root,
                };
                private(&place.home).expect("a folder for the host");
                fs::create_dir_all(place.project.join("src")).expect("a project");
                let source = place.project.join("src/slug.ts");
                fs::write(source, "export const slug = 1\n").expect("a source file");
                place.git(&["init", "-q", "-b", "main"]);
                place.git(&["add", "."]);
                place.git(&["commit", "-q", "-m", "Start"]);
                place
            }

            fn git(&self, words: &[&str]) {
                let status = Command::new("/usr/bin/git")
                    .current_dir(&self.project)
                    .env_clear()
                    .envs([
                        ("GIT_CONFIG_NOSYSTEM", "1"),
                        ("GIT_CONFIG_GLOBAL", "/dev/null"),
                        ("GIT_AUTHOR_NAME", "Fixture"),
                        ("GIT_AUTHOR_EMAIL", "fixture@example.invalid"),
                        ("GIT_COMMITTER_NAME", "Fixture"),
                        ("GIT_COMMITTER_EMAIL", "fixture@example.invalid"),
                    ])
                    .args(words)
                    .stdout(Stdio::null())
                    .status();
                assert!(status.expect("Git").success(), "git {words:?}");
            }

            /// The app starts this host itself, as it starts the usual one.
            fn host(&self) -> Host {
                let studio = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
                let studio = studio.canonicalize().expect("the checkout");
                let paths = [&studio, &self.home, &self.project];
                let paths = json!(paths.map(|path| path.to_str().expect("a UTF-8 path")));
                let entry = self.root.join("entry.ts");
                let text = format!("const [root, home, project] = {paths}\n{SCRIPT}");
                fs::write(&entry, text).expect("the host's entry");
                // The scripted host needs no settings, and the app only checks that a person made some.
                fs::write(self.home.join("settings.json"), "{}").expect("the settings");
                Host {
                    home: self.home.clone(),
                    program: Some(Program { bun: bun(), entry }),
                }
            }

            fn pid(&self) -> Option<u64> {
                let session = fs::read_to_string(self.home.join("run/session.json")).ok()?;
                serde_json::from_str::<Value>(&session).ok()?["pid"].as_u64()
            }
        }

        impl Drop for Place {
            fn drop(&mut self) {
                // The host outlives the app on purpose, so the measurement ends the one it caused.
                if let Some(pid) = self.pid() {
                    let _ = Command::new("/bin/kill")
                        .args(["-9", &pid.to_string()])
                        .stderr(Stdio::null())
                        .status();
                }
                let _ = fs::remove_dir_all(&self.root);
            }
        }

        /// Two tasks with a large change, one with a long instruction and enough others to fill the list.
        /// The first two are one line long, because a longer request moves its change out of view.
        fn requests() -> Vec<String> {
            let mut long = "Add table gamma with 10 limits".to_owned();
            for row in 1..=150 {
                long += &format!("\nKeep row {row} readable and say in one line why it exists.");
            }
            let mut requests = vec![
                format!("Add table alpha with {ADDED} limits"),
                format!("Add table beta with {ADDED} limits"),
                long,
            ];
            requests.extend((3..TASKS).map(|n| format!("Add table other{n} with 10 limits")));
            requests
        }

        /// The next line to scroll to and whether it is further down. It turns around at both ends.
        fn turn(line: usize, down: bool) -> (usize, bool) {
            let down = line == 0 || (down && line < LAST);
            (if down { line + PAGE } else { line - PAGE }, down)
        }

        /// The place of a percentile in sorted samples, by nearest rank. It is always a real sample.
        fn rank(count: usize, percent: usize) -> usize {
            (count * percent).div_ceil(100).max(1) - 1
        }

        fn ms(time: Duration) -> f64 {
            time.as_secs_f64() * 1_000.
        }

        fn report(measure: &str, part: &str, mut times: Vec<Duration>) {
            times.sort_unstable();
            let at = |percent| ms(times[rank(times.len(), percent)]);
            let line = json!({
                "measure": measure,
                "part": part,
                "samples": times.len(),
                "median_ms": at(50),
                "p95_ms": at(95),
                "max_ms": at(100),
            });
            println!("{line}");
        }

        /// A review keeps the submitted request in the heading while its draft changes.
        #[derive(Clone, Copy)]
        enum Editor<'a> {
            New,
            FollowUp(&'a str),
            Full(&'a str),
        }

        /// What a screen reader gets from the last drawn frame.
        struct Tree(Value);

        impl Tree {
            fn controls(&self) -> impl Iterator<Item = &Value> {
                let nodes = self.0["nodes"].as_object().expect("nodes");
                nodes.values().map(|node| &node["aria"])
            }

            fn labels(&self) -> impl Iterator<Item = &str> {
                self.controls().filter_map(|aria| aria["label"].as_str())
            }

            fn shows(&self, editor: Editor<'_>, text: &str) -> bool {
                let (label, request) = match editor {
                    Editor::New => ("Work request", None),
                    Editor::FollowUp(request) => ("Follow-up message", Some(request)),
                    Editor::Full(request) => ("Correction to running work", Some(request)),
                };
                let is_editor = |aria: &&Value| aria["role"] == "MultilineTextInput";
                let field = self.controls().find(is_editor).expect("an editor");
                field["label"] == label
                    && field["value"].as_str().unwrap_or_default() == text
                    && request.is_none_or(|request| {
                        self.controls()
                            .any(|aria| aria["role"] == "Heading" && aria["label"] == request)
                    })
            }

            fn expect_editor(&self, editor: Editor<'_>, text: &str) {
                assert!(
                    self.shows(editor, text),
                    "the last frame has the wrong request, composer or draft"
                );
            }

            /// Whether the change is shown that adds this table.
            fn adds(&self, name: &str) -> bool {
                let line = format!("export const {name}");
                self.labels()
                    .any(|label| label.starts_with("Diff line ") && label.contains(&line))
            }

            /// Whether a full view covers the conversation.
            fn has_full_view(&self) -> bool {
                self.labels().any(|label| label == "Back to previous view")
            }

            fn expect_reader(&self, request: &str) {
                assert!(self.has_full_view(), "the full view is not open");
                // The reader repeats the first line. Both switched requests fit on one line.
                assert!(
                    self.controls()
                        .any(|aria| aria["role"] == "Label" && aria["value"] == request),
                    "the full view has another task"
                );
            }

            /// The row that the keyboard is on. Only a list that has the focus has one.
            fn row(&self) -> Option<&str> {
                let id = self.0["active_descendant_focus"].as_str()?;
                self.0["nodes"][id]["aria"]["label"].as_str()
            }

            /// The top line of the change on the page and the line that the keyboard is on.
            fn lines(&self) -> Option<(usize, usize)> {
                let number = |label: &str| {
                    let (number, _) = label.strip_prefix("Diff line ")?.split_once(". ")?;
                    number.parse::<usize>().ok()
                };
                let top = self.labels().filter_map(number).min()?;
                Some((top, number(self.row()?)?))
            }

            /// GPUI counts the frames of a window.
            fn frame(&self) -> u64 {
                let number = &self.0["frame"]["frame_number"];
                number.as_u64().expect("the number of the frame")
            }
        }

        impl Stage {
            /// The driver's `controls` draws a new frame first, which would hide an input that caused none.
            fn tree(&mut self) -> Tree {
                let cx = &mut self.app.cx;
                let tree = cx.update(|window, _| window.debug_a11y_tree_json());
                let tree = tree.expect("an accessibility tree");
                Tree(serde_json::from_str(&tree).expect("a readable tree"))
            }

            /// Lets saved drafts and other late answers arrive between two samples.
            fn rest(&mut self) {
                self.pause(Duration::from_millis(5));
                self.app.cx.run_until_parked();
            }

            /// One key goes down, and GPUI draws the frame that it causes before the update ends. Answers
            /// from other threads need `run_until_parked`, so none can arrive in this time or before the
            /// caller has looked at the frame. The release of the key is not timed.
            fn strike(&mut self, keystroke: Keystroke) -> Duration {
                let down = keystroke.clone();
                let up = PlatformInput::KeyUp(KeyUpEvent { keystroke });
                let page = &mut self.app.cx;
                let began = Instant::now();
                page.update(|window, cx| window.dispatch_keystroke(down, cx));
                let time = began.elapsed();
                page.update(|window, cx| window.dispatch_event(up, cx));
                time
            }

            fn key(&mut self, key: &'static str) -> Duration {
                self.strike(Keystroke::parse(key).expect("a key"))
            }

            /// `simulate_input` would also send an empty key before the letter and another one after it.
            fn letter(&mut self, letter: char) -> Duration {
                let key = if letter == ' ' {
                    "space".to_owned()
                } else {
                    letter.to_string()
                };
                self.strike(Keystroke {
                    key,
                    key_char: Some(letter.to_string()),
                    ..Keystroke::default()
                })
            }

            /// Types the first letter into a new window and takes it back.
            fn first_input(&mut self) -> Duration {
                self.tree().expect_editor(Editor::New, "");
                let time = self.letter('x');
                self.tree().expect_editor(Editor::New, "x");
                self.key("backspace");
                self.tree().expect_editor(Editor::New, "");
                time
            }

            /// Starts every task on the host, as another surface does, and waits for its change.
            fn fill(&mut self, requests: &[String]) {
                self.app.until("the host is ready", |live| {
                    let model = live.model();
                    model.is_live()
                        && model.repos().iter().any(|repo| repo.ready)
                        && model.route("builder").is_some_and(|route| route.ready)
                });
                let base = self.app.live.borrow().model().repos()[0].base.clone();
                for (index, text) in requests.iter().enumerate() {
                    let start = studio_model::Command::Start {
                        repo: "orchard",
                        base: &base,
                        route: "builder",
                        text,
                    };
                    let sent = self.app.live.borrow_mut().send(start);
                    assert!(sent.is_ok(), "the host takes no task");
                    self.app.until("a change waits for review", |live| {
                        let task = live.model().tasks().get(index);
                        task.is_some_and(|task| task.phase == Phase::Review)
                    });
                }
            }

            /// Opens a task from the list of work and waits for its change.
            fn visit(&mut self, text: &str, name: &str) {
                let place = {
                    let live = self.app.live.borrow();
                    let mut tasks = live.model().tasks().iter();
                    tasks.position(|task| task.text == text)
                };
                let place = place.expect("the task is listed");
                self.app.reach("Work");
                for _ in 0..TASKS {
                    self.key("up");
                }
                for _ in 0..place {
                    self.key("down");
                }
                let title = format!("{}, ", text.lines().next().expect("a first line"));
                let tree = self.tree();
                let row = tree.row().expect("a row of the list of work");
                assert!(row.starts_with(&title), "the keyboard is on {row:?}");
                self.key("enter");
                self.tree().expect_editor(Editor::FollowUp(text), "");
                self.change(name, text, Instant::now(), Duration::ZERO);
            }

            /// Waits until a frame shows the change that adds this table. The page was without it at
            /// `before`, which counts from `began` like both results: when a frame showed the change, and
            /// how long before that the page was last without it.
            fn change(
                &mut self,
                name: &str,
                request: &str,
                began: Instant,
                mut before: Duration,
            ) -> (Duration, Duration) {
                loop {
                    self.app.cx.run_until_parked();
                    let now = began.elapsed();
                    let tree = self.tree();
                    if tree.adds(name) {
                        tree.expect_editor(Editor::FollowUp(request), "");
                        return (now, now - before);
                    }
                    assert!(now < PATIENCE, "the change of {name} did not arrive");
                    before = now;
                    std::thread::sleep(Duration::from_micros(200));
                }
            }

            /// Goes back to the first task and forward to the second.
            fn switch<'a>(&mut self, rounds: usize, requests: &'a [String]) -> &'a str {
                let (mut frames, mut changes, mut gaps) = (Vec::new(), Vec::new(), Vec::new());
                let tasks = [
                    ("cmd-[", "alpha", requests[0].as_str()),
                    ("cmd-]", "beta", requests[1].as_str()),
                ];
                let mut current = 1;
                for round in 0..WARMUP + rounds {
                    current = 1 - current;
                    let (key, name, request) = tasks[current];
                    let began = Instant::now();
                    let frame = self.key(key);
                    let tree = self.tree();
                    tree.expect_editor(Editor::FollowUp(request), "");
                    assert!(
                        !tree.adds(name),
                        "the page kept the change of {name}, so its time is not the host's"
                    );
                    let (change, gap) = self.change(name, request, began, frame);
                    if round >= WARMUP {
                        frames.push(frame);
                        changes.push(change);
                        gaps.push(gap);
                    }
                    self.rest();
                }
                report("switch_frame", "cpu", frames);
                report("switch_change", "cpu+host", changes);
                report("switch_change_gap", "harness", gaps);
                tasks[current].2
            }

            /// Opens the change of this task in the full view, reads it page by page and goes back.
            fn scroll(&mut self, rounds: usize, request: &str) {
                self.key("cmd-shift-d");
                self.tree().expect_reader(request);
                self.key("home");
                let lines = self.tree().lines();
                let (mut top, first) = lines.expect("the keyboard is in the change");
                let mut times = Vec::new();
                let mut picture = None;
                let (mut line, mut down) = (0, true);
                for round in 0..WARMUP + rounds {
                    (line, down) = turn(line, down);
                    let time = self.key(if down { "pagedown" } else { "pageup" });
                    let tree = self.tree();
                    tree.expect_reader(request);
                    let lines = tree.lines();
                    let (now, cursor) = lines.expect("the keyboard is in the change");
                    assert_eq!(cursor, first + line, "the keyboard is on another line");
                    let scrolled = now != top;
                    top = now;
                    // The tree can list a line that nobody sees. By now the cursor stays on the bottom row,
                    // so two pictures differ only when the text moves in view.
                    match round {
                        5 => picture = Some(self.draw()),
                        6 => assert!(
                            scrolled && picture.take() != Some(self.draw()),
                            "the change is out of view, so scrolling it measures nothing"
                        ),
                        _ => {}
                    }
                    if round >= WARMUP && scrolled {
                        times.push(time);
                    }
                    self.rest();
                }
                self.key("escape");
                let tree = self.tree();
                assert!(!tree.has_full_view(), "the full view did not close");
                tree.expect_editor(Editor::FollowUp(request), "");
                report("scroll_change", "cpu", times);
            }

            /// Draws the whole page again and turns the same frame into pixels.
            fn render(&mut self, rounds: usize, request: &str) {
                let (mut frames, mut captures) = (Vec::new(), Vec::new());
                for round in 0..WARMUP + rounds {
                    let before = self.tree().frame();
                    let began = Instant::now();
                    self.app.cx.update(|window, _| window.refresh());
                    let frame = began.elapsed();
                    let tree = self.tree();
                    let drawn = tree.frame() - before;
                    assert_eq!(drawn, 1, "the time is not that of one frame");
                    tree.expect_editor(Editor::FollowUp(request), "");

                    let window = self.app.cx.window_handle();
                    let began = Instant::now();
                    let image = self.screen.capture_screenshot(window).expect("a picture");
                    let capture = began.elapsed();

                    let first = image.get_pixel(0, 0);
                    let blank = image.pixels().all(|pixel| pixel == first);
                    assert!(!blank, "the picture is empty");
                    if round >= WARMUP {
                        frames.push(frame);
                        captures.push(capture);
                    }
                    self.rest();
                }
                report("page_frame", "cpu", frames);
                report("capture", "gpu+readback", captures);
            }

            /// Types at the end of the text in the editor and deletes the same letters again.
            fn edit(&mut self, rounds: usize, editor: Editor<'_>) {
                let (name, given) = match editor {
                    Editor::New => ("short", ""),
                    Editor::FollowUp(_) => ("followup", ""),
                    Editor::Full(request) => ("long", request),
                };
                self.tree().expect_editor(editor, given);
                let mut text = given.to_owned();
                let (mut typed, mut deleted) = (Vec::new(), Vec::new());
                let letters = "the quick brown fox ".chars().cycle();
                for letter in letters.take(WARMUP + rounds) {
                    typed.push(self.letter(letter));
                    text.push(letter);
                    self.tree().expect_editor(editor, &text);
                    self.rest();
                }
                while text != given {
                    deleted.push(self.key("backspace"));
                    text.pop();
                    self.tree().expect_editor(editor, &text);
                    self.rest();
                }
                report(&format!("type_{name}"), "cpu", typed.split_off(WARMUP));
                report(&format!("delete_{name}"), "cpu", deleted.split_off(WARMUP));
            }
        }

        pub fn run(rounds: usize) {
            if !cfg!(target_os = "macos") {
                eprintln!("The measurements need macOS, because they draw with Metal.");
                std::process::exit(2);
            }
            if cfg!(debug_assertions) {
                eprintln!("This is a debug build. Add --release for times that mean something.");
            }
            let requests = requests();
            let place = Place::new();
            let host = place.host();

            // The first window of the process also loads the fonts, while the host starts beside it.
            let (mut stage, cold_open) = Stage::open(host.clone(), None, None);
            let cold_input = stage.first_input();
            stage.fill(&requests);
            let line = json!({
                "measure": "setup",
                "rounds": rounds,
                "warmup": WARMUP,
                "build": if cfg!(debug_assertions) { "debug" } else { "release" },
                "system": [std::env::consts::OS, std::env::consts::ARCH],
                "picture": stage.draw().dimensions(),
                "tasks": TASKS,
                "added_lines": ADDED,
                "long_bytes": requests[2].len(),
                "cold_open_ms": ms(cold_open),
                "cold_first_input_ms": ms(cold_input),
            });
            println!("{line}");

            let (mut opened, mut inputs) = (Vec::new(), Vec::new());
            for _ in 0..rounds.min(OPENINGS) {
                let (next, time) = stage.reopen(host.clone());
                stage = next;
                opened.push(time);
                inputs.push(stage.first_input());
                stage.app.until("the host lists the work", |live| {
                    live.model().is_live() && live.model().tasks().len() == TASKS
                });
            }
            report("open", "cpu", opened);
            report("first_input", "cpu", inputs);

            stage.visit(&requests[0], "alpha");
            stage.visit(&requests[1], "beta");
            let request = stage.switch(rounds, &requests);
            stage.scroll(rounds, request);
            stage.render(rounds, request);
            stage.edit(rounds, Editor::FollowUp(request));
            stage.visit(&requests[2], "gamma");
            stage.app.choose("Edit request");
            stage.edit(rounds, Editor::Full(&requests[2]));
            stage.app.choose("+   New work");
            stage.edit(rounds, Editor::New);
            stage.app.quit();
        }

        #[cfg(test)]
        mod tests {
            use super::*;

            #[test]
            fn a_percentile_is_the_nearest_sample_that_was_measured() {
                for (count, percent, place) in [
                    (1, 50, 0),
                    (1, 95, 0),
                    (20, 50, 9),
                    (20, 95, 18),
                    (21, 50, 10),
                    (200, 95, 189),
                    (200, 100, 199),
                ] {
                    assert_eq!(rank(count, percent), place, "{percent}% of {count}");
                }
            }

            #[test]
            fn scrolling_reaches_both_ends_and_never_leaves_the_change() {
                let mut lines = vec![0];
                let (mut line, mut down) = (0, true);
                for _ in 0..4 * LAST / PAGE {
                    let before = line;
                    (line, down) = turn(line, down);
                    assert_eq!(line.abs_diff(before), PAGE);
                    lines.push(line);
                }
                assert_eq!(lines.iter().max(), Some(&LAST));
                assert_eq!(lines.iter().filter(|line| **line == 0).count(), 3);
            }

            #[test]
            fn the_host_accepts_every_request_and_none_of_the_switched_ones_folds() {
                let requests = requests();
                assert_eq!(requests.len(), TASKS);
                // Typing adds at most one byte for each round.
                let most = studio_model::MAX_TEXT_BYTES - WARMUP - 1_000;
                assert!(requests.iter().all(|text| text.len() <= most));
                assert!(requests[2].len() > 8 * 1024);
                assert!(requests[..2].iter().all(|text| text.lines().count() == 1));
            }

            #[test]
            fn a_blank_follow_up_identifies_its_task_by_the_heading() {
                let mut frame = json!({
                    "nodes": {
                        "scope": { "aria": { "role": "Heading", "label": "alpha" } },
                        "other": { "aria": { "role": "ListItem", "label": "beta" } },
                        "draft": { "aria": {
                            "role": "MultilineTextInput", "label": "Follow-up message", "value": ""
                        } }
                    }
                });
                let shown = Tree(frame.clone());
                assert!(shown.shows(Editor::FollowUp("alpha"), ""));
                assert!(!shown.shows(Editor::FollowUp("beta"), ""));
                assert!(!shown.shows(Editor::New, ""));
                assert!(!shown.shows(Editor::FollowUp("alpha"), "a"));

                let draft = &mut frame["nodes"]["draft"]["aria"];
                draft["label"] = json!("Correction to running work");
                draft["value"] = json!("alpha!");
                let shown = Tree(frame);
                assert!(shown.shows(Editor::Full("alpha"), "alpha!"));
                assert!(!shown.shows(Editor::FollowUp("alpha"), "alpha!"));
            }

            #[test]
            fn a_line_counts_only_while_the_keyboard_is_in_the_change() {
                let mut tree = json!({
                    "active_descendant_focus": "c",
                    "nodes": {
                        "a": { "aria": { "role": "List", "label": "Exact change." } },
                        "b": { "aria": { "label": "Diff line 11. +export const alpha4 = 1" } },
                        "c": { "aria": { "label": "Diff line 20. " } },
                        "d": { "aria": { "role": "Label", "value": "export const beta0" } }
                    }
                });
                let shown = Tree(tree.clone());
                assert_eq!(shown.lines(), Some((11, 20)));
                assert!(shown.adds("alpha") && !shown.adds("beta"));
                tree["active_descendant_focus"] = Value::Null;
                assert_eq!(Tree(tree).lines(), None);
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use std::process::Command;
        use std::sync::mpsc::channel;

        use studio_app::{Limits, Voice};
        use studio_ui::Speech;

        use super::*;

        #[test]
        fn a_probed_helper_hears_nothing_but_the_probe() {
            let folder = Folder::new("studio-page-test");
            // The path of an app can have a space and a quote.
            let helper = folder.0.join("it's $HOME");
            let calls = folder.0.join("it's $HOME.calls");
            let script = r#"#!/bin/sh
echo "$*" >> "$0.calls"
echo '{"type":"ready"}'
"#;
            fs::write(&helper, script).expect("a helper");
            fs::set_permissions(&helper, fs::Permissions::from_mode(0o700)).expect("a program");
            let gate = Gate::new(&helper);
            for words in ["allow", "listen", "probe listen", ""] {
                let mut command = Command::new(&gate.program);
                let output = command.args(words.split_whitespace()).output();
                let output = output.expect("the gate");
                assert_eq!(output.status.code(), Some(77), "{words:?}");
                assert!(output.stdout.is_empty(), "{words:?}");
            }
            assert!(!calls.exists());

            // The app gets the real answer. Even an app that then records does not reach the helper.
            let (sender, reports) = channel();
            let mut voice = Voice::new(
                Some(gate.program.clone()),
                Limits::HELPER,
                Arc::new(move |report| drop(sender.send(report))),
            );
            voice.probe();
            voice.accept(reports.recv().expect("an answer"));
            assert!(voice.microphone() == Microphone::Ready);
            voice.listen(1).expect("a start");
            let heard = voice.accept(reports.recv().expect("an end"));
            assert!(matches!(heard, Some(Some((1, Speech::Failed(_))))));
            assert_eq!(fs::read_to_string(&calls).expect("the calls"), "probe\n");

            let program = gate.program.clone();
            drop(gate);
            assert!(!program.exists() && helper.exists());
        }

        #[test]
        fn only_a_key_that_asks_or_records_is_refused() {
            for (key, ready, focus) in [
                ("enter", false, "Allow microphone"),
                ("space", false, "Allow microphone"),
                ("enter", true, "Dictate"),
                ("space", true, "Dictate"),
                ("f8", true, ""),
                ("cmd-shift-m", true, ""),
                ("ctrl-shift-m", true, ""),
            ] {
                assert!(opens_microphone(key, ready, focus), "{key} on {focus:?}");
            }
            for (key, ready, focus) in [
                ("enter", false, "Turn on microphone"),
                ("enter", true, "Start"),
                ("tab", true, "Dictate"),
                ("escape", false, "Allow microphone"),
                ("f8", false, ""),
                ("cmd-shift-m", false, ""),
                ("m", true, ""),
                ("shift-m", true, ""),
                ("cmd-k", true, ""),
            ] {
                assert!(!opens_microphone(key, ready, focus), "{key} on {focus:?}");
            }
        }

        #[test]
        fn a_helper_is_used_only_when_its_absolute_path_is_given() {
            let read = |words: &[&str]| {
                let words: Vec<String> = words.iter().map(|word| word.to_string()).collect();
                options(&words)
            };
            let probed = read(&["--home", "/h", "--probe-dictation", "/My App/d"]);
            let probed = probed.expect("options").probe;
            assert_eq!(probed.as_deref(), Some(Path::new("/My App/d")));
            let usual = read(&["--home", "/h", "--film", "/f"]).expect("options");
            assert!(usual.probe.is_none());
            for words in [
                &["--probe-dictation", "/d"][..],
                &["--home", "/h", "--probe-dictation"],
                &["--home", "/h", "--probe-dictation", ""],
                &["--home", "/h", "--probe-dictation", "StudioDictation"],
                &["--home", "/h", "--probe-dictation", "./StudioDictation"],
                &["--home", "/h", "--dictation", "/d"],
            ] {
                assert!(read(words).is_none(), "{words:?}");
            }
        }

        #[test]
        fn a_film_can_go_through_a_named_pipe() {
            let folder = Folder::new("studio-film-test");
            let pipe = folder.0.join("film");
            let made = Command::new("mkfifo").arg(&pipe).status();
            assert!(made.expect("mkfifo").success());
            let source = pipe.clone();
            let reader = std::thread::spawn(move || fs::read(source));
            // Like every frame, this is more than a pipe holds.
            let frame = vec![7_u8; 300_000];
            let mut film = create_film(&pipe);
            film.write_all(&frame).expect("a frame");
            drop(film);
            let seen = reader.join().expect("a reader").expect("a film");
            assert!(seen == frame);
        }

        #[test]
        fn a_window_size_has_two_sides_that_a_screen_can_have() {
            let smallest = size(px(390.), px(544.));
            assert_eq!(window_size("390x544"), Some(smallest));
            for text in [
                "",
                "390",
                "390x",
                "x544",
                "390X544",
                "390x544x2",
                "390.5x544",
                "-390x544",
                "319x544",
                "390x4097",
                "390x99999",
            ] {
                assert_eq!(window_size(text), None, "{text:?}");
            }
        }

        #[test]
        fn an_option_that_cannot_be_followed_is_refused() {
            let read = |line: &str| {
                let words: Vec<String> = line.split_whitespace().map(str::to_owned).collect();
                options(&words)
            };
            let all = read("--size 390x544 --home /h --film /f").expect("options");
            assert_eq!(all.home, Path::new("/h"));
            assert_eq!(all.film.as_deref(), Some(Path::new("/f")));
            assert_eq!(all.size, Some(size(px(390.), px(544.))));
            let least = read("--home /h").expect("options");
            assert!(least.film.is_none() && least.size.is_none());
            for line in [
                "",
                "--size 390x544",
                "--home",
                "--home /h --size",
                "--home /h --size big",
                "--home /h --sise 390x544",
                "--home /h --measure 20",
            ] {
                assert!(read(line).is_none(), "{line:?}");
            }
        }
    }
}
