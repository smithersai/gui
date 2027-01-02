//! The native app. It needs no options.
//!
//! `--home PATH` selects another private folder, which tests and demonstrations use.

#[cfg(target_family = "wasm")]
fn main() {}

#[cfg(unix)]
fn main() -> std::process::ExitCode {
    app::run()
}

#[cfg(unix)]
mod welcome;

#[cfg(all(unix, test))]
#[path = "welcome_fixture.rs"]
mod fixture;

#[cfg(unix)]
mod app {
    use std::cell::RefCell;
    use std::env;
    use std::ffi::OsString;
    use std::fs::{DirBuilder, File, OpenOptions};
    use std::io;
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    use std::path::{Path, PathBuf};
    use std::process::ExitCode;
    use std::rc::Rc;

    use gpui::{App, KeyBinding, Menu, MenuItem, actions};
    use studio_app::{Host, Limits, Live, Program, show, usual_home};
    use studio_ui::window::{self, Assets};

    #[cfg(test)]
    mod quit_tests;

    actions!(studio, [CloseWindow, Quit]);

    pub fn run() -> ExitCode {
        let Some(home) = home() else {
            eprintln!("Usage: smithers-studio [--home PATH]");
            return ExitCode::from(2);
        };
        let opened = prepare(&home);
        let (live, inbox, _lock) = match opened {
            Ok(opened) => opened,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                eprintln!("Smithers Studio is already open.");
                return ExitCode::FAILURE;
            }
            Err(error) => {
                eprintln!("The Studio folder cannot be used ({}).", error.kind());
                return ExitCode::FAILURE;
            }
        };
        let first_run = settings_absent(&home);
        gpui_platform::application()
            .with_assets(Assets)
            .run(move |cx| {
                menus(cx);
                let port = Rc::new(RefCell::new(live));
                leaving(cx, port.clone());
                cx.on_window_closed(|cx, _| cx.quit()).detach();
                let shown = if first_run {
                    super::welcome::open(cx, home, port, inbox)
                } else {
                    show(cx, port, inbox)
                };
                cx.spawn(async move |cx| {
                    if let Err(error) = shown.await {
                        eprintln!("The Studio window could not be shown: {error}");
                        cx.update(|cx| cx.quit());
                    }
                })
                .detach();
                cx.activate(true);
            });
        ExitCode::SUCCESS
    }

    // Only a genuinely absent file opens a local draft. With existing settings
    // (including a link or an unreadable file) the host owns validation.
    fn settings_absent(home: &Path) -> bool {
        std::fs::symlink_metadata(home.join("settings.json"))
            .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
    }

    #[test]
    fn an_existing_settings_entry_always_uses_the_configured_path() {
        let folder = env::temp_dir().join(format!("studio-path-{}", std::process::id()));
        std::fs::create_dir(&folder).unwrap();
        let file = folder.join("settings.json");
        assert!(settings_absent(&folder));
        std::fs::write(&file, b"").unwrap();
        assert!(!settings_absent(&folder));
        std::fs::remove_file(&file).unwrap();
        std::os::unix::fs::symlink(folder.join("missing"), &file).unwrap();
        assert!(!settings_absent(&folder));
        std::fs::remove_dir_all(folder).unwrap();
    }

    type Opened = (Live, async_channel::Receiver<studio_app::Message>, File);

    fn prepare(home: &Path) -> io::Result<Opened> {
        let folder = home.join("app");
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&folder)?;
        // Two windows over one draft folder would overwrite each other's text.
        let lock = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(folder.join("lock"))?;
        lock.try_lock()?;
        let (program, helper) = parts();
        let host = Host {
            home: home.to_owned(),
            program,
        };
        let (live, inbox) = Live::open(host, folder, helper, Limits::HELPER)?;
        Ok((live, inbox, lock))
    }

    fn home() -> Option<PathBuf> {
        choose(
            env::args_os().skip(1),
            usual_home(),
            cfg!(feature = "development-bundle"),
        )
    }

    /// Finder and the Dock pass no words, so a development bundle has its own folder beside the usual
    /// one. The command line does not know that folder and needs `--home` to reach it.
    fn choose(
        mut words: impl Iterator<Item = OsString>,
        usual: Option<PathBuf>,
        development: bool,
    ) -> Option<PathBuf> {
        let home = match (words.next(), words.next(), words.next()) {
            (None, ..) if development => usual?.with_file_name("Smithers Studio Development"),
            (None, ..) => usual?,
            (Some(name), Some(path), None) if name == "--home" => PathBuf::from(path),
            _ => return None,
        };
        home.is_absolute().then_some(home)
    }

    #[test]
    fn only_the_default_folder_depends_on_the_development_bundle() {
        for (development, default) in [
            (false, "/data/Smithers Studio"),
            (true, "/data/Smithers Studio Development"),
        ] {
            let pick = |words: &[&str]| {
                let words = words.iter().map(OsString::from);
                choose(words, Some("/data/Smithers Studio".into()), development)
            };
            assert_eq!(pick(&[]), Some(PathBuf::from(default)));
            let named = pick(&["--home", "/data/own"]);
            assert_eq!(named, Some(PathBuf::from("/data/own")));
            for wrong in [
                &["--home"][..],
                &["--home", "own"],
                &["--other", "/data/own"],
                &["--home", "/data/own", "more"],
            ] {
                assert_eq!(pick(wrong), None);
            }
        }
    }

    /// The host and the dictation helper. A bundle carries its own, and a development build uses the
    /// checkout that it was built from.
    fn parts() -> (Option<Program>, Option<PathBuf>) {
        let exists = |path: PathBuf| path.exists().then_some(path);
        let contents = env::current_exe()
            .ok()
            .and_then(|path| Some(path.canonicalize().ok()?.parent()?.parent()?.to_owned()))
            .filter(|path| path.join("Info.plist").exists());
        if let Some(contents) = contents {
            let program = Program {
                bun: contents.join("Helpers/bun"),
                entry: contents.join("Resources/studio/host/src/main.js"),
            };
            return (
                Some(program),
                exists(contents.join("Helpers/StudioDictation")),
            );
        }
        let entry = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../host/src/main.ts");
        let bun = env::home_dir()
            .map(|home| home.join(".bun/bin/bun"))
            .and_then(exists);
        let bun = bun.or_else(|| {
            let folders = env::var_os("PATH")?;
            env::split_paths(&folders).find_map(|folder| exists(folder.join("bun")))
        });
        let entry = entry.canonicalize().ok();
        (
            bun.zip(entry).map(|(bun, entry)| Program { bun, entry }),
            None,
        )
    }

    /// The last step of every quit, also of one that nobody was asked about, such as a log out.
    /// Words that only wait for a delay reach the port first, because it takes nothing after it
    /// closed. Then the port writes what is left and installs a layout version that waited.
    fn leaving(cx: &mut App, port: Rc<RefCell<Live>>) {
        cx.on_app_quit(move |cx| {
            window::keep_words::<Live>(cx);
            port.borrow_mut().close();
            async {}
        })
        .detach();
    }

    fn menus(cx: &mut App) {
        // An action arrives while its window is being updated. The window can answer after that.
        cx.on_action(|_: &Quit, cx| {
            cx.defer(|cx| {
                if window::may_quit::<Live>(cx) {
                    cx.quit();
                }
            });
        });
        cx.on_action(|_: &CloseWindow, cx| {
            cx.defer(|cx| {
                if let Some(window) = cx.active_window() {
                    window::close::<Live>(window, cx);
                }
            });
        });
        cx.bind_keys([
            KeyBinding::new("cmd-q", Quit, None),
            KeyBinding::new("cmd-shift-p", studio_ui::OpenCommands, None),
            KeyBinding::new("cmd-w", CloseWindow, None),
            KeyBinding::new("cmd-w", studio_ui::CloseTerminal, Some("Terminal")),
        ]);
        cx.set_menus([
            Menu::new("Smithers").items([MenuItem::action("Quit Smithers", Quit)]),
            Menu::new("View").items([MenuItem::action(
                "Command Palette…",
                studio_ui::OpenCommands,
            )]),
            Menu::new("Window").items([MenuItem::action("Close Window", CloseWindow)]),
        ]);
    }
}
