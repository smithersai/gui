//! Sets Studio up for the first time, so nobody has to write `settings.json` by hand.
//!
//! [`inspect`] only looks. The page shows its whole [`Plan`], and [`create`] writes the settings after
//! the person confirmed them. All of it blocks while a program answers, so call it on another thread.
//! Every [`Problem`] is text for the person. See `protocol/FIRST-RUN.md` for the whole path.
//!
//! - Setup itself uses no network and opens no account file. The host checks the login, the model and
//!   the effort by itself before any prompt.
//! - Only a person who wants Astra has a client started. [`check_codex`] asks it for its version, and
//!   [`create`] asks again before it writes. The program gets no account, settings or variables.
//! - A repository that the host would refuse later is refused here, because setup happens only once.
//! - One plan can hold several repositories. One that cannot be used refuses the whole plan, so none
//!   goes missing in silence.
//! - Claude Code keeps its default profile unless the person names another one. Setup never looks for
//!   profiles, and it checks only the folder of a named one and not what the client keeps in it.
//! - Settings that exist are never replaced.

mod limits;
mod problem;
mod version;

pub use problem::Problem;
pub use version::CODEX_VERSION;

use limits::{Findings, Limit};
use version::Release;

use std::env;
use std::ffi::OsString;
use std::fs::{self, DirBuilder, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};
use std::process::{self, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};

/// The host uses the same one. A repository or a `PATH` can never name another.
const GIT: &str = "/usr/bin/git";
const PATIENCE: Duration = Duration::from_secs(60);
const MAX_OUTPUT: u64 = 64 * 1024 * 1024;
const MAX_LINKS: usize = 16;
/// The host's limit for names, in bytes.
const MAX_TEXT: usize = 200;
/// The host's limit for an id, which has only letters of one byte.
const MAX_ID: usize = 40;
/// The host accepts as many repositories in its settings.
pub const MAX_REPOSITORIES: usize = 32;

/// The only folders that setup ever shares. They include the usual roots of a monorepo, which the
/// `init` command of the host does not offer.
pub const FOLDERS: [&str; 9] = [
    "src/",
    "lib/",
    "app/",
    "apps/",
    "packages/",
    "crates/",
    "test/",
    "tests/",
    "docs/",
];

/// Keeps Git from starting a program, asking a question or using the network.
const CAREFUL: [&str; 9] = [
    "--no-pager",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.attributesFile=/dev/null",
    "-c",
    "credential.helper=",
];
const ENVIRONMENT: [(&str, &str); 7] = [
    ("PATH", "/usr/bin:/bin"),
    ("LC_ALL", "C"),
    ("GIT_TERMINAL_PROMPT", "0"),
    ("GIT_OPTIONAL_LOCKS", "0"),
    ("GIT_NO_LAZY_FETCH", "1"),
    ("GIT_NO_REPLACE_OBJECTS", "1"),
    ("GIT_ALLOW_PROTOCOL", "none"),
];
/// The host reads a repository without the person's own Git settings, so setup does too.
const REPOSITORY_ONLY: [(&str, &str); 5] = [
    ("HOME", "/var/empty"),
    ("GIT_CONFIG_NOSYSTEM", "1"),
    ("GIT_CONFIG_SYSTEM", "/dev/null"),
    ("GIT_CONFIG_GLOBAL", "/dev/null"),
    ("GIT_ATTR_NOSYSTEM", "1"),
];
const PINNED_ENTRIES: [&str; 8] = [
    "HEAD",
    "config",
    "index",
    "info",
    "objects",
    "packed-refs",
    "refs",
    "worktrees",
];

/// How a program for macOS or Linux begins. The host has no Node, so a script cannot stand in.
const NATIVE: [[u8; 4]; 3] = [
    [0xcf, 0xfa, 0xed, 0xfe],
    [0xca, 0xfe, 0xba, 0xbe],
    *b"\x7fELF",
];

/// A folder with one of these is a project.
const REPOSITORY_MARKERS: [&str; 3] = [".git", ".jj", ".hg"];
/// A folder with all of these is a Git repository without a checkout.
const BARE_REPOSITORY: [&str; 3] = ["HEAD", "objects", "refs"];

/// Facts that no program can prove. The person confirms all of them at once in [`Choices`]. They are
/// about the named Claude profile when there is one, and about the default profile otherwise.
const CLAUDE_FACTS: [&str; 4] = [
    "account-names-login",
    "plan-covers-use",
    "extra-usage-off",
    "single-profile",
];
const CODEX_FACTS: [&str; 6] = [
    "account-names-login",
    "plan-covers-use",
    "extra-usage-off",
    "profile-locked",
    "no-local-extensions",
    "no-auto-update",
];
/// Files that change what Codex does. They are looked up by name and never read.
const CODEX_SETTINGS: [&str; 6] = [
    "config.toml",
    "managed_config.toml",
    ".env",
    "hooks.json",
    "AGENTS.md",
    "AGENTS.override.md",
];

const GIT_NEEDED: &str = "Studio needs Git 2.32 or later at /usr/bin/git.";
const NOT_A_CHECKOUT: &str = "That folder is not the main checkout of a Git repository.";
const UNREADABLE: &str = "Git could not read this repository.";
const NO_COMMIT: &str = "This repository has no commit yet.";
const NO_FOLDERS: &str =
    "The last commit of this repository has none of the folders that setup can share.";
const OTHER_AUTHOR: &str = "Your commits in this repository carry another Git author.";
const CHANGED: &str =
    "A repository, your Git name or a client changed after you reviewed them. Nothing was saved.";
const ALREADY: &str = "Studio is already set up. Nothing was changed.";
const NOT_PRIVATE: &str = "The Studio folder must be a private directory that belongs to you.";

/// One repository of a [`Plan`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Repository {
    /// Canonical path of the main checkout.
    pub path: PathBuf,
    /// The names of the repository in Studio and in the settings. No other one in the plan has them.
    pub name: String,
    pub id: String,
    /// Models may read and change source files in these folders only. There is always at least one.
    pub folders: Vec<String>,
}

/// What setup found and would allow. Show all of it before the person confirms.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    /// In the order in which the person chose them. There is always at least one.
    pub repositories: Vec<Repository>,
    /// The commits in every repository carry this name and address.
    pub author_name: String,
    pub author_email: String,
    /// A native Claude Code. This may be a link, because its updates move the link.
    pub claude: Option<PathBuf>,
    /// The native Codex program itself and never a link to it.
    pub codex: Option<PathBuf>,
}

/// What the person decided about one [`Plan`]. A client without a value is not used.
#[derive(Clone, Debug)]
pub struct Choices {
    /// The address that is signed in to Claude Code with a Max plan.
    pub claude_login: Option<String>,
    /// The settings folder of one Claude Code profile, for a person who keeps more than one.
    ///
    /// `None` leaves Claude Code on its default profile. A named one also needs `claude_login`, and
    /// the host starts Claude Code only when that address is signed in there. It must be the real
    /// path of a folder that only this person can change, away from every repository, the Studio
    /// folder and other profiles.
    pub claude_profile: Option<PathBuf>,
    /// A Codex profile folder that is signed in with ChatGPT and that only Studio uses.
    pub codex_profile: Option<PathBuf>,
    /// The person agreed to the folders and to every fact about each chosen client.
    pub confirmed: bool,
}

/// Reads the repositories and finds the clients. It changes nothing and starts no client.
///
/// The first repository that cannot be used refuses all of them, and the problem names it.
pub fn inspect(repositories: &[PathBuf]) -> Result<Plan, Problem> {
    Computer::this()?.inspect(repositories)
}

/// Asks the Codex on this computer for its version and returns the program that gave the right answer.
///
/// It looks for the program again, because the person may have installed another one since the plan. Only
/// a program that nobody else can change is started, with `--version` as its single argument.
pub fn check_codex(plan: &Plan) -> Result<PathBuf, Problem> {
    Computer::this()?.check_codex(plan)
}

/// A line for Terminal that makes an empty profile for Studio alone and signs in there. Only the person
/// runs it, because it uses the network and their account. It stops when the folder exists.
pub fn codex_profile_command(program: &Path) -> String {
    format!(
        "mkdir -m 700 ~/codex-studio && CODEX_HOME=~/codex-studio {} login",
        limits::quoted(program)
    )
}

/// Writes the settings in `home`, the private Studio folder, once and as a whole.
///
/// It looks again first and refuses a plan that no longer describes this computer.
pub fn create(home: &Path, plan: &Plan, choices: &Choices) -> Result<(), Problem> {
    Computer::this()?.create(home, plan, choices)
}

/// The places that setup depends on, so a test can use its own.
struct Computer {
    /// The home folder of the person, which holds their Git settings.
    home: PathBuf,
    /// Where clients are looked for, in order. `PATH` does not count, because anything can change it.
    programs: Vec<PathBuf>,
    user: u32,
    /// Starts a Codex that passed every rule and reads its version.
    ask: fn(&Path) -> Release,
}

impl Computer {
    fn this() -> Result<Self, Problem> {
        let home = env::home_dir()
            .filter(|home| home.is_absolute())
            .and_then(|home| home.canonicalize().ok())
            .ok_or("Your home folder could not be found.")?;
        let mut programs = vec![home.join(".local/bin")];
        programs.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
        Ok(Self {
            home,
            programs,
            user: own_user()?,
            ask: version::ask,
        })
    }

    fn inspect(&self, chosen: &[PathBuf]) -> Result<Plan, Problem> {
        if chosen.len() > MAX_REPOSITORIES {
            return Err(format!("Studio can hold at most {MAX_REPOSITORIES} repositories.").into());
        }
        let mut repositories = Vec::new();
        let mut author = None;
        for path in chosen {
            let own = self
                .add(&mut repositories, author.as_ref(), path)
                .map_err(|problem| problem.about(path))?;
            author = Some(own);
        }
        let Some((author_name, author_email)) = author else {
            return Err("Choose a repository first.".into());
        };
        let inside = folders_of(&repositories)?;
        let claude = self.find("claude", &inside);
        let codex = self.find("codex", &inside);
        Ok(Plan {
            repositories,
            author_name,
            author_email,
            claude: claude.map(|(path, _)| path),
            // The host starts exactly this file and refuses a link.
            codex: codex.map(|(_, file)| file),
        })
    }

    /// Adds one repository to those that were already accepted and returns the Git author there.
    fn add(
        &self,
        accepted: &mut Vec<Repository>,
        author: Option<&(String, String)>,
        chosen: &Path,
    ) -> Result<(String, String), Problem> {
        let path = chosen
            .canonicalize()
            .map_err(|_| "That folder does not exist or cannot be opened.")?;
        // Two names can mean one folder, and the host accepts each repository once.
        if accepted
            .iter()
            .any(|other| is_one_folder(&other.path, &path))
        {
            return Err("That repository is already in this setup.".into());
        }
        self.require_main_checkout(&path)?;
        let folders = shared_folders(&path)?;
        let own = (
            self.identity(&path, "name", "Your Name")?,
            self.identity(&path, "email", "you@example.com")?,
        );
        // The settings hold one author. Another one here would put the wrong name on commits.
        if let Some(author) = author.filter(|author| **author != own) {
            return Err(Problem::from(OTHER_AUTHOR)
                .step(format!("This repository uses {} <{}>.", own.0, own.1))
                .step(format!(
                    "The repositories before it use {} <{}>, and Studio signs all commits with one author.",
                    author.0, author.1
                ))
                .step("Continue without this repository, or set up only repositories that share an author."));
        }
        let (name, id) = name_and_id_among(&path, accepted);
        accepted.push(Repository {
            path,
            name,
            id,
            folders,
        });
        Ok(own)
    }

    fn check_codex(&self, plan: &Plan) -> Result<PathBuf, Problem> {
        let inside = folders_of(&plan.repositories)?;
        let (_, program) = self.find("codex", &inside).ok_or_else(version::missing)?;
        let before = stamp(&program);
        let release = (self.ask)(&program);
        if before.is_none() || stamp(&program) != before {
            return Err("Codex changed while setup checked it. Check again.".into());
        }
        match release {
            Release::Supported => Ok(program),
            Release::Other(found) => Err(version::other(&found)),
            Release::Unknown => Err(version::unknown(&program)),
        }
    }

    fn create(&self, home: &Path, plan: &Plan, choices: &Choices) -> Result<(), Problem> {
        if !choices.confirmed {
            return Err("Confirm what you reviewed before Studio is set up.".into());
        }
        // Dropping the profile in silence would leave out a client that the person chose.
        if choices.claude_login.is_none() && choices.claude_profile.is_some() {
            return Err("Enter the email address that this Claude profile uses.".into());
        }
        if choices.claude_login.is_none() && choices.codex_profile.is_none() {
            return Err("Choose Claude, Codex or both.".into());
        }
        let file = home.join("settings.json");
        if file.symlink_metadata().is_ok() {
            return Err(already());
        }
        let paths: Vec<_> = plan
            .repositories
            .iter()
            .map(|one| one.path.clone())
            .collect();
        if *plan != self.inspect(&paths)? {
            return Err(
                Problem::from(CHANGED).step("Check again, then review what is different now.")
            );
        }
        let place = private_place(home, &plan.repositories)?;
        let mut models = Vec::new();
        if let Some(login) = &choices.claude_login {
            let profile = self.claude_profile(plan, choices, &place)?;
            models.push(claude(plan, login, profile.as_deref())?);
        }
        if let Some(profile) = &choices.codex_profile {
            // Codex builds only when nobody else does.
            let role = if models.is_empty() { "build" } else { "ui" };
            models.push(self.codex(plan, profile, &place, role)?);
        }
        let settings = settings(plan, models);
        self.write(home, &file, &format!("{settings:#}\n"))
    }

    fn require_main_checkout(&self, path: &Path) -> Result<(), Problem> {
        if !is_printable(path) {
            return Err("The path of that folder has characters that Studio cannot use.".into());
        }
        let no_checkout = || {
            Problem::from(NOT_A_CHECKOUT).step(
                "Choose the top folder of the project, which holds the .git folder, and not a folder inside it.",
            )
        };
        let git = path.join(".git");
        let info = fs::symlink_metadata(&git).map_err(|_| no_checkout())?;
        if info.is_file() || (info.is_dir() && is_present(&git.join("commondir"))) {
            return Err(Problem::from(
                "That folder is a linked worktree or submodule. Choose the main checkout.",
            )
            .step("For a linked worktree, the command below lists the main checkout first. For a submodule, clone its project on its own and choose that clone.")
            .run(format!("git -C {} worktree list", limits::quoted(path))));
        }
        if !info.is_dir() {
            return Err(no_checkout());
        }
        if fs::metadata(path).map_err(|_| UNREADABLE)?.uid() != self.user {
            return Err("That folder belongs to another user of this computer.".into());
        }
        if PINNED_ENTRIES
            .iter()
            .any(|name| git.join(name).is_symlink())
        {
            // Git would follow the link, so nothing else is read here.
            let mut found = Findings::default();
            found.add(Limit::InnerLinks);
            return Err(found.problem(path).unwrap_or_else(|| UNREADABLE.into()));
        }
        Ok(())
    }

    /// The name or the email that this person's commits carry in this repository.
    fn identity(&self, repository: &Path, what: &str, example: &str) -> Result<String, Problem> {
        let key = format!("user.{what}");
        let words = ["config", "--null", "--get", &key];
        git(repository, Some(&self.home), &words, Vec::new())?
            .and_then(|out| String::from_utf8(out).ok())
            .map(|text| trimmed(text.trim_end_matches('\0')).to_owned())
            .filter(|text| is_plain(text) && !text.contains(['<', '>']))
            .ok_or_else(|| {
                Problem::from(format!("Git has no usable {what} for your commits."))
                    .step(format!(
                        "Run the command below in Terminal with your own {what} instead of {example}. Then check again."
                    ))
                    .run(format!("git config --global {key} \"{example}\""))
            })
    }

    /// The first program of this name that is safe to start, with the file that its path leads to.
    fn find(&self, name: &str, repositories: &[Metadata]) -> Option<(PathBuf, PathBuf)> {
        self.programs.iter().find_map(|folder| {
            let path = folder.join(name);
            let file = self.follow(&path, repositories)?;
            let info = fs::symlink_metadata(&file).ok()?;
            let closed = info.mode() & 0o022 == 0 && info.mode() & 0o111 != 0;
            let usable = info.is_file() && closed && is_native(&file);
            (usable && is_printable(&path) && is_printable(&file)).then_some((path, file))
        })
    }

    /// Walks to the file that a path leads to, one step at a time.
    ///
    /// Any step inside one of the repositories ends the walk. An edit there, even to a link in the
    /// middle, could otherwise choose the program that Studio starts.
    fn follow(&self, path: &Path, repositories: &[Metadata]) -> Option<PathBuf> {
        let mut left = steps(path);
        let mut at = PathBuf::from("/");
        let mut links = 0;
        while let Some(step) = left.pop() {
            if step == ".." {
                at.pop();
                continue;
            }
            let next = at.join(step);
            let info = fs::symlink_metadata(&next).ok()?;
            // Names can differ in case and still mean one folder, so the folder itself is compared.
            let inside = repositories
                .iter()
                .any(|one| (info.dev(), info.ino()) == (one.dev(), one.ino()));
            if inside || !self.is_guarded(&info) {
                return None;
            }
            if !info.is_symlink() {
                at = next;
                continue;
            }
            links += 1;
            if links > MAX_LINKS {
                return None;
            }
            let target = fs::read_link(&next).ok()?;
            if target.is_absolute() {
                at = PathBuf::from("/");
            }
            left.extend(steps(&target));
        }
        Some(at)
    }

    /// Whether no other person can replace what is here. Homebrew lets administrators write to its
    /// folders, and they could change any program anyway.
    fn is_guarded(&self, info: &Metadata) -> bool {
        let closed = info.is_symlink() || info.mode() & 0o002 == 0 || info.mode() & 0o1000 != 0;
        closed && (info.uid() == 0 || info.uid() == self.user)
    }

    /// The host's rule for the folder of a profile. It checks the same again for every attempt.
    fn is_own_folder(&self, path: &Path) -> bool {
        fs::symlink_metadata(path).is_ok_and(|info| {
            let closed = info.mode() & 0o022 == 0;
            info.is_dir() && info.uid() == self.user && closed
        })
    }

    /// The folder of the Claude profile that the person named. `None` means the default profile, and
    /// then nothing is looked at.
    fn claude_profile(
        &self,
        plan: &Plan,
        choices: &Choices,
        studio: &Path,
    ) -> Result<Option<PathBuf>, Problem> {
        let Some(named) = choices.claude_profile.as_deref() else {
            return Ok(None);
        };
        let profile = named
            .is_absolute()
            .then(|| named.canonicalize().ok())
            .flatten()
            .filter(|profile| is_printable(profile))
            .ok_or("The Claude profile folder does not exist or cannot be opened.")?;
        // A second name leaves open which login was meant, so it is refused and not followed.
        if profile != named {
            return Err("Choose the Claude profile folder itself and not a link to it.".into());
        }
        // Whoever can replace a folder around the profile can replace the profile.
        let guarded = profile.ancestors().all(|folder| {
            let info = fs::symlink_metadata(folder);
            info.is_ok_and(|info| self.is_guarded(&info))
        });
        if !guarded || !self.is_own_folder(&profile) {
            return Err(
                "The Claude profile must be a folder that belongs to you and that nobody else can change."
                    .into(),
            );
        }
        if holds(&profile, &self.home) {
            return Err(
                "Choose a folder of its own for the Claude profile, not your home folder.".into(),
            );
        }
        // Naming the default folder is not the same as naming none, so only one of them is allowed.
        let default = resolved(&self.home.join(".claude"));
        if default.is_some_and(|default| is_nested(&profile, &default)) {
            return Err(
                "That folder belongs to the default Claude profile. Leave the profile empty to use it, or choose a separate folder."
                    .into(),
            );
        }
        let codex = choices.codex_profile.as_deref().and_then(resolved);
        let mut others = vec![studio];
        others.extend(plan.repositories.iter().map(|one| one.path.as_path()));
        others.extend(codex.as_deref());
        if others.iter().any(|other| is_nested(&profile, other)) {
            return Err(
                "Keep the Claude profile outside the repository, the Studio folder and the Codex profile."
                    .into(),
            );
        }
        if profile.ancestors().any(is_repository) {
            return Err(
                "The Claude profile cannot be inside a repository. Choose another folder.".into(),
            );
        }
        Ok(Some(profile))
    }

    fn codex(
        &self,
        plan: &Plan,
        profile: &Path,
        studio: &Path,
        role: &str,
    ) -> Result<Value, Problem> {
        let program = plan.codex.as_deref().and_then(Path::to_str);
        let program = program.ok_or_else(version::missing)?;
        let profile = profile
            .is_absolute()
            .then(|| profile.canonicalize().ok())
            .flatten()
            .filter(|profile| is_printable(profile))
            .ok_or("The Codex profile folder does not exist or cannot be opened.")?;
        if !self.is_own_folder(&profile) {
            return Err(
                "The Codex profile must be a folder that belongs to you and that nobody else can change."
                    .into(),
            );
        }
        let mut others = plan.repositories.iter().map(|one| one.path.as_path());
        if overlap(&profile, studio) || others.any(|other| overlap(&profile, other)) {
            return Err(
                "Keep the Codex profile outside the repository and the Studio folder.".into(),
            );
        }
        if let Some(name) = CODEX_SETTINGS
            .iter()
            .find(|name| is_present(&profile.join(name)))
        {
            return Err(format!(
                "That Codex profile has its own {name}, which can change what Codex does. Choose a profile that only Studio uses."
            )
            .into());
        }
        // The program could have changed since the person saw its version, so it is asked once more.
        if Some(self.check_codex(plan)?) != plan.codex {
            return Err(
                Problem::from(CHANGED).step("Check again, then review what is different now.")
            );
        }
        Ok(json!({
            "id": "astra", "name": "Codex Astra", "role": role, "family": "astra",
            "model": "gpt-6.3-astra", "effort": "xhigh", "account": "Personal ChatGPT",
            "client": {
                "kind": "codex-chatgpt", "program": program, "profile": profile.to_string_lossy()
            },
            "confirmed": CODEX_FACTS
        }))
    }

    fn write(&self, home: &Path, file: &Path, text: &str) -> Result<(), Problem> {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(home)
            .map_err(save_problem)?;
        let info = fs::symlink_metadata(home).map_err(save_problem)?;
        if !info.is_dir() || info.uid() != self.user || info.mode() & 0o077 != 0 {
            return Err(NOT_PRIVATE.into());
        }
        let number = NEXT.fetch_add(1, Ordering::Relaxed);
        let partial = home.join(format!("settings.{}-{number}.part", process::id()));
        let published = publish(&partial, file, text);
        let _ = fs::remove_file(&partial);
        if !published.map_err(save_problem)? {
            return Err(already());
        }
        // The settings count from here on. A failure would only mean that a power cut can undo them.
        let _ = File::open(home).and_then(|folder| folder.sync_all());
        Ok(())
    }
}

/// Gives the finished file its name. `false` means that the name is taken, and then nothing changes.
fn publish(partial: &Path, file: &Path, text: &str) -> io::Result<bool> {
    let mut out = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(partial)?;
    out.write_all(text.as_bytes())?;
    out.sync_all()?;
    // Unlike a rename, a link never replaces a file that appeared in the meantime.
    match fs::hard_link(partial, file) {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(false),
        linked => linked.map(|()| true),
    }
}

fn save_problem(error: io::Error) -> String {
    match error.kind() {
        io::ErrorKind::StorageFull => {
            "This disk is full, so Studio was not set up. Free some space and try again.".into()
        }
        _ => "The settings could not be saved in the Studio folder.".into(),
    }
}

/// The settings that exist were not part of this review, so setup does not simply continue with them.
fn already() -> Problem {
    Problem::from(ALREADY)
        .step("Quit Studio and open it again to work with the settings that exist.")
}

fn settings(plan: &Plan, models: Vec<Value>) -> Value {
    let repositories: Vec<_> = plan
        .repositories
        .iter()
        .map(|one| {
            json!({
                "id": one.id, "name": one.name, "path": one.path.to_string_lossy(),
                "folders": one.folders
            })
        })
        .collect();
    json!({
        "version": 1,
        "author": { "name": plan.author_name, "email": plan.author_email },
        "repositories": repositories,
        "models": models,
        "checks": ["merge-markers"],
        "reviewer": null,
        "agents": []
    })
}

fn claude(plan: &Plan, login: &str, profile: Option<&Path>) -> Result<Value, Problem> {
    let program = plan.claude.as_deref().and_then(Path::to_str);
    let program = program.ok_or("No native Claude Code program was found on this computer.")?;
    let login = trimmed(login);
    if !is_address(login) {
        return Err("Enter the email address that is signed in to Claude Code.".into());
    }
    let mut client = json!({ "kind": "claude-max", "program": program, "login": login });
    // Without this field the host leaves Claude Code on its default profile.
    if let Some(profile) = profile {
        client["profile"] = json!(profile.to_string_lossy());
    }
    Ok(json!({
        "id": "opus", "name": "Claude Opus", "role": "build", "family": "opus",
        "model": "claude-opus-5-6", "effort": "xhigh", "account": "Personal Max",
        "client": client,
        "confirmed": CLAUDE_FACTS
    }))
}

/// Where the private folder is or will be. The host never works inside or around a repository.
fn private_place(home: &Path, repositories: &[Repository]) -> Result<PathBuf, Problem> {
    let place = resolved(home).ok_or("The Studio folder needs a complete path.")?;
    if let Some(one) = repositories.iter().find(|one| overlap(&place, &one.path)) {
        return Err(Problem::from(
            "The Studio folder and this repository cannot be inside each other. Choose another repository.",
        )
        .about(&one.path));
    }
    if place
        .ancestors()
        .any(|folder| is_present(&folder.join(".git")))
    {
        return Err(
            "The Studio folder is inside another Git repository, so it cannot hold private work."
                .into(),
        );
    }
    Ok(place)
}

/// Refuses what the host cannot handle and returns the known folders that hold committed files.
///
/// It looks for every limit before it answers, so that the person learns all of them at once. Git only
/// reads settings and objects that are already here, whatever the limit is.
fn shared_folders(repository: &Path) -> Result<Vec<String>, Problem> {
    let ask = |words: &[&str], input| git(repository, None, words, input);
    if ask(&["version"], Vec::new())?.is_none_or(|out| !is_supported(&out)) {
        return Err(git_needed());
    }
    let config = ask(&["config", "--null", "--list"], Vec::new())?.ok_or(UNREADABLE)?;
    let mut found = Findings::default();
    found.settings(&String::from_utf8_lossy(&config));
    // A limit can also be the reason that the rest is unreadable, and then only the limit helps.
    let stopped = |found: Findings, otherwise: Problem| {
        let limit = found.problem(repository);
        limit.unwrap_or(otherwise)
    };

    let head = ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"];
    if ask(&head, Vec::new())?.is_none() {
        let none = Problem::from(NO_COMMIT).step("Make the first commit, then check again.");
        return Err(stopped(found, none));
    }

    let tree = ["ls-tree", "-r", "-z", "--full-tree", "HEAD"];
    let Some(tree) = ask(&tree, Vec::new())? else {
        return Err(stopped(found, UNREADABLE.into()));
    };
    let mut paths = Vec::new();
    for entry in tree.split(|byte| *byte == 0) {
        let Some(tab) = entry.iter().position(|byte| *byte == b'\t') else {
            continue;
        };
        let path = &entry[tab + 1..];
        if entry.starts_with(b"160000") {
            found.submodule(path);
            continue;
        }
        if entry.starts_with(b"120000") {
            found.link(path);
            continue;
        }
        if path == b".gitmodules" {
            found.add(Limit::Submodules);
        }
        paths.extend_from_slice(path);
        paths.push(0);
    }
    let holds_files = |folder: &&str| {
        paths
            .split(|byte| *byte == 0)
            .any(|path| path.starts_with(folder.as_bytes()))
    };
    let folders: Vec<String> = FOLDERS
        .into_iter()
        .filter(holds_files)
        .map(str::to_owned)
        .collect();

    let attributes = [
        "check-attr",
        "--cached",
        "--stdin",
        "-z",
        "filter",
        "ident",
        "working-tree-encoding",
    ];
    let Some(answers) = ask(&attributes, paths)? else {
        return Err(stopped(found, UNREADABLE.into()));
    };
    let fields: Vec<&[u8]> = answers.split(|byte| *byte == 0).collect();
    // Git answers with the path, the attribute and its value for each question. Every one of them ends
    // with a zero byte, so only the empty text after the last one is left over.
    let (answers, _) = fields.as_chunks::<3>();
    if answers
        .iter()
        .any(|[_, _, value]| *value != b"unspecified" && *value != b"unset")
    {
        found.add(Limit::Filters);
    }
    if let Some(problem) = found.problem(repository) {
        return Err(problem);
    }
    if folders.is_empty() {
        return Err(Problem::from(NO_FOLDERS)
            .step(format!(
                "Setup shares only these folders at the top of a repository: {}",
                FOLDERS.join(" ")
            ))
            .step("It never shares a whole repository by itself. Choose another repository for now. Other folders need a settings file that you write by hand, as the first-run guide describes."));
    }
    Ok(folders)
}

fn git_needed() -> Problem {
    let problem = Problem::from(GIT_NEEDED);
    if cfg!(target_os = "macos") {
        problem
            .step("Install or update Apple's Command Line Tools with the command below. Then check again.")
            .run("xcode-select --install")
    } else {
        problem.step("Install it with the package manager of your system. Then check again.")
    }
}

fn is_supported(version: &[u8]) -> bool {
    let text = String::from_utf8_lossy(version);
    let numbers = text.strip_prefix("git version ").unwrap_or_default();
    let mut numbers = numbers.split('.').map(|part| part.parse::<u32>().ok());
    let version = (numbers.next().flatten(), numbers.next().flatten());
    matches!(version, (Some(major), Some(minor)) if (major, minor) >= (2, 32))
}

/// Asks Git about one repository. `None` means that Git answered no or could not answer.
///
/// With `person`, a home folder, the person's own Git settings count as well.
fn git(
    repository: &Path,
    person: Option<&Path>,
    words: &[&str],
    input: Vec<u8>,
) -> Result<Option<Vec<u8>>, Problem> {
    let mut command = Command::new(GIT);
    command.env_clear().envs(ENVIRONMENT).args(CAREFUL);
    match person {
        Some(home) => command.env("HOME", home),
        None => command.envs(REPOSITORY_ONLY),
    };
    command
        .arg("--git-dir")
        .arg(repository.join(".git"))
        .args(words);
    match run(&mut command, input) {
        Ok((Some(0), out)) => Ok(Some(out)),
        Ok(_) => Ok(None),
        Err(error) => Err(match error.kind() {
            io::ErrorKind::NotFound => git_needed(),
            io::ErrorKind::TimedOut => "Git did not answer in time. Check again.".into(),
            _ => UNREADABLE.into(),
        }),
    }
}

/// Runs one program of the system to its end and returns its exit code and its output.
fn run(command: &mut Command, input: Vec<u8>) -> io::Result<(Option<i32>, Vec<u8>)> {
    let mut child = command
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let (sender, receiver) = mpsc::channel();
    if let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) {
        // Git answers while it still reads, so each direction needs a thread of its own.
        thread::spawn(move || stdin.write_all(&input));
        thread::spawn(move || {
            let mut out = Vec::new();
            let read = stdout.take(MAX_OUTPUT + 1).read_to_end(&mut out);
            let _ = sender.send(read.map(|_| out));
        });
    }
    let out = match receiver.recv_timeout(PATIENCE) {
        Ok(Ok(out)) if out.len() as u64 <= MAX_OUTPUT => Ok(out),
        Ok(Ok(_)) => Err(io::ErrorKind::FileTooLarge.into()),
        Ok(Err(error)) => Err(error),
        Err(_) => Err(io::ErrorKind::TimedOut.into()),
    };
    if out.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    Ok((status.code(), out?))
}

/// The standard library does not tell which user runs this app. The system's own tool does.
fn own_user() -> Result<u32, String> {
    run(
        Command::new("/usr/bin/id").arg("-u").env_clear(),
        Vec::new(),
    )
    .ok()
    .filter(|(code, _)| *code == Some(0))
    .and_then(|(_, out)| String::from_utf8(out).ok()?.trim().parse().ok())
    .ok_or_else(|| "This computer did not tell which user runs Studio.".into())
}

/// The folders themselves, because two paths can lead to one of them.
fn folders_of(repositories: &[Repository]) -> Result<Vec<Metadata>, Problem> {
    let info = |one: &Repository| {
        fs::metadata(&one.path).map_err(|_| Problem::from(UNREADABLE).about(&one.path))
    };
    repositories.iter().map(info).collect()
}

/// Tells one state of a file from any later one, as the host does for a client that it checked.
fn stamp(file: &Path) -> Option<[i128; 7]> {
    let info = fs::symlink_metadata(file).ok()?;
    Some([
        info.dev().into(),
        info.ino().into(),
        info.size().into(),
        info.mtime().into(),
        info.mtime_nsec().into(),
        info.ctime().into(),
        info.ctime_nsec().into(),
    ])
}

/// Like [`name_and_id`], with an ending when another repository already has one of them.
///
/// The name gets the folder around the repository, so that a person can still tell them apart.
fn name_and_id_among(repository: &Path, others: &[Repository]) -> (String, String) {
    let (name, id) = name_and_id(repository);
    let parent = repository.parent().map(|parent| name_and_id(parent).0);
    let parent = parent.unwrap_or_default();
    let parent = trimmed(&parent[..parent.floor_char_boundary(60)]);
    let names = [
        name.clone(),
        ended(&name, &format!(" ({parent})"), MAX_TEXT),
    ];
    let ids = [id.clone()];
    let numbers = || 2..=MAX_REPOSITORIES + 1;
    let free_name = names
        .into_iter()
        .chain(numbers().map(|number| ended(&name, &format!(" ({number})"), MAX_TEXT)))
        .find(|name| others.iter().all(|other| other.name != *name));
    let free_id = ids
        .into_iter()
        .chain(numbers().map(|number| ended(&id, &format!("-{number}"), MAX_ID)))
        .find(|id| others.iter().all(|other| other.id != *id));
    (free_name.unwrap_or(name), free_id.unwrap_or(id))
}

/// Shortens the text so that the ending still fits.
fn ended(text: &str, end: &str, most: usize) -> String {
    let text = &text[..text.floor_char_boundary(most - end.len())];
    format!("{}{end}", trimmed(text))
}

/// The name of the folder and an id made from it, both in the form that the host accepts.
fn name_and_id(repository: &Path) -> (String, String) {
    let folder = repository.file_name().unwrap_or_default();
    let folder = folder.to_string_lossy();
    let name = trimmed(&folder[..folder.floor_char_boundary(MAX_TEXT)]);
    let mut id = String::new();
    for letter in name.to_lowercase().chars() {
        if letter.is_ascii_lowercase() || letter.is_ascii_digit() {
            id.push(letter);
        } else if !id.is_empty() && !id.ends_with('-') {
            id.push('-');
        }
    }
    id.truncate(MAX_ID);
    let id = id.trim_end_matches('-');
    let id = if id.is_empty() { "repository" } else { id };
    let name = if name.is_empty() { "Repository" } else { name };
    (name.to_owned(), id.to_owned())
}

/// Where a path leads, even when its last folders do not exist yet.
fn resolved(path: &Path) -> Option<PathBuf> {
    let climbs = path
        .components()
        .any(|part| matches!(part, Component::ParentDir));
    if !path.is_absolute() || climbs {
        return None;
    }
    path.ancestors().find_map(|known| {
        let rest = path.strip_prefix(known).ok()?;
        Some(known.canonicalize().ok()?.join(rest))
    })
}

fn is_one_folder(one: &Path, other: &Path) -> bool {
    let id = |path: &Path| fs::metadata(path).ok().map(|info| (info.dev(), info.ino()));
    one == other || id(one).is_some_and(|one| id(other) == Some(one))
}

fn overlap(one: &Path, other: &Path) -> bool {
    one.starts_with(other) || other.starts_with(one)
}

fn is_nested(one: &Path, other: &Path) -> bool {
    holds(one, other) || holds(other, one)
}

/// Whether `inner` is `outer` or below it, even when `inner` does not exist yet.
///
/// Two names can mean one folder, so the folders themselves are compared.
fn holds(outer: &Path, inner: &Path) -> bool {
    let id = |path: &Path| {
        let info = fs::metadata(path).ok()?;
        Some((info.dev(), info.ino()))
    };
    let outer = id(outer);
    outer.is_some() && inner.ancestors().any(|folder| id(folder) == outer)
}

fn is_repository(folder: &Path) -> bool {
    let has = |name: &&str| is_present(&folder.join(name));
    REPOSITORY_MARKERS.iter().any(has) || BARE_REPOSITORY.iter().all(has)
}

/// The parts of a path with the first one last, so that `pop` takes them in order.
fn steps(path: &Path) -> Vec<OsString> {
    path.components()
        .rev()
        .filter(|part| matches!(part, Component::Normal(_) | Component::ParentDir))
        .map(|part| part.as_os_str().to_owned())
        .collect()
}

/// A place that cannot be looked at counts as present, because then nothing proves it absent.
fn is_present(path: &Path) -> bool {
    use io::ErrorKind::{NotADirectory, NotFound};
    match path.symlink_metadata() {
        Ok(_) => true,
        Err(error) => !matches!(error.kind(), NotFound | NotADirectory),
    }
}

fn is_native(path: &Path) -> bool {
    let mut start = [0; 4];
    let read = File::open(path).and_then(|mut file| file.read_exact(&mut start));
    read.is_ok() && NATIVE.contains(&start)
}

/// Whether the path fits in the settings, which are text.
fn is_printable(path: &Path) -> bool {
    path.to_str()
        .is_some_and(|path| !path.contains(char::is_control))
}

/// The host reads the settings in JavaScript, which also counts the byte order mark as space.
fn is_space(letter: char) -> bool {
    letter.is_whitespace() || letter == '\u{feff}'
}

fn trimmed(text: &str) -> &str {
    text.trim_matches(is_space)
}

/// The host's rule for a line of text in the settings.
fn is_plain(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= MAX_TEXT
        && text == trimmed(text)
        && !text.contains(char::is_control)
}

fn is_address(text: &str) -> bool {
    let parts = text.split_once('@');
    let whole = |(name, server): (&str, &str)| {
        !name.is_empty() && !server.is_empty() && !server.contains('@')
    };
    is_plain(text) && !text.contains(is_space) && parts.is_some_and(whole)
}

#[cfg(test)]
#[path = "setup_tests.rs"]
mod tests;
