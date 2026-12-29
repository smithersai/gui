//! Sets Studio up for the first time, so nobody has to write `settings.json` by hand.
//!
//! [`inspect`] only looks. The page shows its whole [`Plan`], and [`create`] writes the settings after
//! the person confirmed them. Both block while Git answers, so call them on another thread. Every
//! error is text for the person.
//!
//! - No client is started, nothing uses the network and no account file is opened. The host checks
//!   the login, the model and the effort by itself before any prompt.
//! - A repository that the host would refuse later is refused here, because setup happens only once.
//! - Claude Code keeps its default profile unless the person names another one. Setup never looks for
//!   profiles, and it checks only the folder of a named one and not what the client keeps in it.
//! - Settings that exist are never replaced.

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

/// The only folders that setup ever shares. They include the usual roots of a monorepo, which the
/// `init` command of the host does not offer.
const FOLDERS: [&str; 9] = [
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

const GIT_NEEDED: &str = if cfg!(target_os = "macos") {
    "Studio needs Git 2.32 or later. Run xcode-select --install, then choose the folder again."
} else {
    "Studio needs Git 2.32 or later at /usr/bin/git. Install it, then choose the folder again."
};
const NOT_A_CHECKOUT: &str = "That folder is not the main checkout of a Git repository.";
const UNREADABLE: &str = "Git could not read this repository.";
const ALREADY: &str = "Studio is already set up. Nothing was changed.";
const NOT_PRIVATE: &str = "The Studio folder must be a private directory that belongs to you.";

/// What setup found and would allow. Show all of it before the person confirms.
#[derive(Clone, Debug)]
pub struct Plan {
    /// Canonical path of the main checkout.
    pub repository: PathBuf,
    /// Models may read and change source files in these folders only. There is always at least one.
    pub folders: Vec<String>,
    /// The commits carry this name and address.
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

/// Reads the repository and finds the clients. It changes nothing.
pub fn inspect(repository: &Path) -> Result<Plan, String> {
    Computer::this()?.inspect(repository)
}

/// Writes the settings in `home`, the private Studio folder, once and as a whole.
///
/// It looks again first and refuses a plan that no longer describes this computer.
pub fn create(home: &Path, plan: &Plan, choices: &Choices) -> Result<(), String> {
    Computer::this()?.create(home, plan, choices)
}

/// The places that setup depends on, so a test can use its own.
struct Computer {
    /// The home folder of the person, which holds their Git settings.
    home: PathBuf,
    /// Where clients are looked for, in order. `PATH` does not count, because anything can change it.
    programs: Vec<PathBuf>,
    user: u32,
}

impl Computer {
    fn this() -> Result<Self, String> {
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
        })
    }

    fn inspect(&self, repository: &Path) -> Result<Plan, String> {
        let repository = repository
            .canonicalize()
            .map_err(|_| "That folder does not exist or cannot be opened.")?;
        self.require_main_checkout(&repository)?;
        let folders = shared_folders(&repository)?;
        let itself = fs::metadata(&repository).map_err(|_| UNREADABLE)?;
        let claude = self.find("claude", &itself);
        let codex = self.find("codex", &itself);
        Ok(Plan {
            folders,
            author_name: self.identity(&repository, "name", "Your Name")?,
            author_email: self.identity(&repository, "email", "you@example.com")?,
            claude: claude.map(|(path, _)| path),
            // The host starts exactly this file and refuses a link.
            codex: codex.map(|(_, file)| file),
            repository,
        })
    }

    fn create(&self, home: &Path, plan: &Plan, choices: &Choices) -> Result<(), String> {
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
            return Err(ALREADY.into());
        }
        if !is_same(plan, &self.inspect(&plan.repository)?) {
            return Err(
                "The repository, your Git name or a client changed after you reviewed them. Choose the folder again."
                    .into(),
            );
        }
        let place = private_place(home, &plan.repository)?;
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

    fn require_main_checkout(&self, path: &Path) -> Result<(), String> {
        if !is_printable(path) {
            return Err("The path of that folder has characters that Studio cannot use.".into());
        }
        let git = path.join(".git");
        let info = fs::symlink_metadata(&git).map_err(|_| NOT_A_CHECKOUT)?;
        if info.is_file() || (info.is_dir() && is_present(&git.join("commondir"))) {
            return Err(
                "That folder is a linked worktree or submodule. Choose the main checkout.".into(),
            );
        }
        if !info.is_dir() {
            return Err(NOT_A_CHECKOUT.into());
        }
        if fs::metadata(path).map_err(|_| UNREADABLE)?.uid() != self.user {
            return Err("That folder belongs to another user of this computer.".into());
        }
        if PINNED_ENTRIES
            .iter()
            .any(|name| git.join(name).is_symlink())
        {
            return Err(unsupported("links inside its .git folder"));
        }
        Ok(())
    }

    /// The name or the email that this person's commits carry in this repository.
    fn identity(&self, repository: &Path, what: &str, example: &str) -> Result<String, String> {
        let key = format!("user.{what}");
        let words = ["config", "--null", "--get", &key];
        git(repository, Some(&self.home), &words, Vec::new())?
            .and_then(|out| String::from_utf8(out).ok())
            .map(|text| trimmed(text.trim_end_matches('\0')).to_owned())
            .filter(|text| is_plain(text) && !text.contains(['<', '>']))
            .ok_or_else(|| {
                format!(
                    "Git has no usable {what} for your commits. Run git config --global {key} \"{example}\", then choose the folder again."
                )
            })
    }

    /// The first program of this name that is safe to start, with the file that its path leads to.
    fn find(&self, name: &str, repository: &Metadata) -> Option<(PathBuf, PathBuf)> {
        self.programs.iter().find_map(|folder| {
            let path = folder.join(name);
            let file = self.follow(&path, repository)?;
            let info = fs::symlink_metadata(&file).ok()?;
            let closed = info.mode() & 0o022 == 0 && info.mode() & 0o111 != 0;
            let usable = info.is_file() && closed && is_native(&file);
            (usable && is_printable(&path) && is_printable(&file)).then_some((path, file))
        })
    }

    /// Walks to the file that a path leads to, one step at a time.
    ///
    /// Any step inside the repository ends the walk. An edit there, even to a link in the middle,
    /// could otherwise choose the program that Studio starts.
    fn follow(&self, path: &Path, repository: &Metadata) -> Option<PathBuf> {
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
            let inside = (info.dev(), info.ino()) == (repository.dev(), repository.ino());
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
    ) -> Result<Option<PathBuf>, String> {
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
        let mut others = vec![plan.repository.as_path(), studio];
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
    ) -> Result<Value, String> {
        let program = plan.codex.as_deref().and_then(Path::to_str);
        let program = program.ok_or("No native Codex program was found on this computer.")?;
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
        if overlap(&profile, &plan.repository) || overlap(&profile, studio) {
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
            ));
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

    fn write(&self, home: &Path, file: &Path, text: &str) -> Result<(), String> {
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
            return Err(ALREADY.into());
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

fn settings(plan: &Plan, models: Vec<Value>) -> Value {
    let (name, id) = name_and_id(&plan.repository);
    json!({
        "version": 1,
        "author": { "name": plan.author_name, "email": plan.author_email },
        "repositories": [{
            "id": id, "name": name, "path": plan.repository.to_string_lossy(), "folders": plan.folders
        }],
        "models": models,
        "checks": ["merge-markers"],
        "reviewer": null,
        "agents": []
    })
}

fn claude(plan: &Plan, login: &str, profile: Option<&Path>) -> Result<Value, String> {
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
fn private_place(home: &Path, repository: &Path) -> Result<PathBuf, String> {
    let place = resolved(home).ok_or("The Studio folder needs a complete path.")?;
    if overlap(&place, repository) {
        return Err(
            "The Studio folder and this repository cannot be inside each other. Choose another repository."
                .into(),
        );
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
fn shared_folders(repository: &Path) -> Result<Vec<String>, String> {
    let ask = |words: &[&str], input| git(repository, None, words, input);
    if ask(&["version"], Vec::new())?.is_none_or(|out| !is_supported(&out)) {
        return Err(GIT_NEEDED.into());
    }
    let config = ask(&["config", "--null", "--list"], Vec::new())?.ok_or(UNREADABLE)?;
    let config = String::from_utf8_lossy(&config);
    if let Some(feature) = config.split('\0').find_map(refused_setting) {
        return Err(unsupported(feature));
    }
    let head = ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"];
    if ask(&head, Vec::new())?.is_none() {
        return Err(
            "This repository has no commit yet. Make the first one, then choose the folder again."
                .into(),
        );
    }

    let tree = ["ls-tree", "-r", "-z", "--full-tree", "HEAD"];
    let tree = ask(&tree, Vec::new())?.ok_or(UNREADABLE)?;
    let mut paths = Vec::new();
    for entry in tree.split(|byte| *byte == 0) {
        let Some(tab) = entry.iter().position(|byte| *byte == b'\t') else {
            continue;
        };
        let path = &entry[tab + 1..];
        if entry.starts_with(b"160000") || path == b".gitmodules" {
            return Err(unsupported("submodules"));
        }
        if entry.starts_with(b"120000") {
            return Err(unsupported("symbolic links"));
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
    let found = ask(&attributes, paths)?.ok_or(UNREADABLE)?;
    let fields: Vec<&[u8]> = found.split(|byte| *byte == 0).collect();
    // Git answers with the path, the attribute and its value for each question. Every one of them ends
    // with a zero byte, so only the empty text after the last one is left over.
    let (answers, _) = fields.as_chunks::<3>();
    if answers
        .iter()
        .any(|[_, _, value]| *value != b"unspecified" && *value != b"unset")
    {
        return Err(unsupported("content filters such as Git LFS"));
    }
    if folders.is_empty() {
        return Err(
            "Studio shares only the folders src, lib, app, apps, packages, crates, test, tests and docs, and the last commit of this repository has none of them. Choose another repository."
                .into(),
        );
    }
    Ok(folders)
}

/// The feature behind one `key\nvalue` line of the repository's settings, when the host refuses it.
fn refused_setting(entry: &str) -> Option<&'static str> {
    let (key, value) = entry.split_once('\n').unwrap_or((entry, ""));
    let off = value == "false";
    match key {
        "core.worktree" => Some("a separate work folder"),
        "extensions.partialclone" => Some("a partial clone"),
        "core.bare" if !off => Some("the bare setting"),
        "core.sparsecheckout" | "index.sparse" if !off => Some("a sparse checkout"),
        "extensions.worktreeconfig" if !off => Some("separate settings for each worktree"),
        _ if key.starts_with("filter.") => Some("content filters such as Git LFS"),
        _ if key.starts_with("remote.")
            && (key.ends_with(".promisor") || key.ends_with(".partialclonefilter")) =>
        {
            Some("a partial clone")
        }
        _ => None,
    }
}

fn unsupported(feature: &str) -> String {
    format!(
        "This repository uses {feature}, which Studio cannot handle safely yet. Choose another one."
    )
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
) -> Result<Option<Vec<u8>>, String> {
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
            io::ErrorKind::NotFound => GIT_NEEDED.into(),
            io::ErrorKind::TimedOut => "Git did not answer in time. Try again.".into(),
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

fn is_same(one: &Plan, other: &Plan) -> bool {
    one.repository == other.repository
        && one.folders == other.folders
        && one.author_name == other.author_name
        && one.author_email == other.author_email
        && one.claude == other.claude
        && one.codex == other.codex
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
    id.truncate(40);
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
