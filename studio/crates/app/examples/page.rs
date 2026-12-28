//! Draws the native page without a window and uses it with keys, for pictures, films and measurements.
//!
//! ```text
//! cargo run -p studio-app --example page -- --home PATH [--film PATH]
//! ```
//!
//! The page, the fonts and the Metal renderer are the real ones, and so is the host that the folder's settings
//! start. Only the window and its clock belong to the test platform. It needs no permission from macOS.
//!
//! One command per line goes in and one line of JSON comes out: `type TEXT`, `rewrite TEXT`, `press KEY`,
//! `choose LABEL`, `wait TEXT`, `pause MS`, `page`, `picture PATH` or `quit`. `--film` writes one raw
//! RGBA frame every 100 ms while the page waits.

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
    use std::fs::File;
    use std::io::{BufRead, Write, stdin, stdout};
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use gpui::{HeadlessAppContext, TestAppContext, TestDispatcher, VisualContext};
    use serde_json::json;
    use studio_app::{Host, Program};
    use studio_ui::window::Assets;

    use crate::driver::App;

    const FRAME: Duration = Duration::from_millis(100);
    const PATIENCE: Duration = Duration::from_secs(300);

    struct Stage {
        app: App,
        screen: HeadlessAppContext,
        film: Option<File>,
        next: Instant,
        clock: Instant,
    }

    impl Stage {
        fn open(host: Host, film: Option<File>) -> Self {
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
            let app = App::open(host, &mut cx);
            cx.simulate_window_scale_factor_change(cx.windows()[0], 2.);
            let now = Instant::now();
            Self {
                app,
                screen,
                film,
                next: now,
                clock: now,
            }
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
                // GPUI keeps the name of a key for the whole run.
                "press" => self.app.press(rest.to_owned().leak()),
                "choose" => {
                    self.app.reach(rest);
                    self.pause(Duration::from_millis(if self.film.is_some() {
                        600
                    } else {
                        0
                    }));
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

    fn program() -> Program {
        let studio = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let folders = std::env::var_os("PATH").unwrap_or_default();
        let bun = std::env::split_paths(&folders)
            .map(|folder| folder.join("bun"))
            .find(|path| path.exists());
        Program {
            bun: bun.expect("this needs Bun"),
            entry: studio
                .join("host/src/main.ts")
                .canonicalize()
                .expect("the host"),
        }
    }

    pub fn run() {
        let words: Vec<String> = std::env::args().skip(1).collect();
        let value = |name: &str| {
            let at = words.iter().position(|word| word == name)?;
            words.get(at + 1).map(PathBuf::from)
        };
        let home = value("--home").expect("usage: page --home PATH [--film PATH]");
        let film = value("--film").map(|path| File::create(path).expect("the film"));
        let host = Host {
            home,
            program: Some(program()),
        };
        let mut stage = Stage::open(host, film);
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
}
