//! Every folder, Git setting and client here belongs to the fixture. No test starts a real client or
//! looks at an account of this computer.

use std::os::unix::fs::{PermissionsExt, symlink};
use std::slice;

use super::*;
use crate::testing::{Folder, mode};

const NO_CODEX: &str = "No native Codex program was found on this computer.";
const CODEX_FOLDER: &str =
    "The Codex profile must be a folder that belongs to you and that nobody else can change.";
const CLAUDE_FOLDER: &str =
    "The Claude profile must be a folder that belongs to you and that nobody else can change.";
const CLAUDE_NESTED: &str =
    "Keep the Claude profile outside the repository, the Studio folder and the Codex profile.";
const CLAUDE_DEFAULT: &str = "That folder belongs to the default Claude profile. Leave the profile empty to use it, or choose a separate folder.";

struct Place {
    folder: Folder,
    computer: Computer,
    repository: PathBuf,
    /// The private Studio folder. It does not exist yet.
    studio: PathBuf,
}

/// What one case does to its own fixture before setup looks at it.
type Change = fn(&Place);

impl Place {
    /// A person with a Git name, both clients and a repository with one commit.
    fn new() -> Self {
        let folder = Folder::new();
        let home = folder.0.join("person");
        let programs = home.join(".local/bin");
        fs::create_dir_all(&programs).unwrap();
        fs::write(
            home.join(".gitconfig"),
            "[user]\n\tname = Ada Lovelace\n\temail = ada@example.invalid\n",
        )
        .unwrap();
        native(&home.join("claude-1"));
        symlink(home.join("claude-1"), programs.join("claude")).unwrap();
        native(&home.join("codex-1"));
        symlink("../../codex-1", programs.join("codex")).unwrap();

        let repository = folder.0.join("Orchard App");
        fs::create_dir(&repository).unwrap();
        let place = Self {
            studio: folder.0.join("studio"),
            computer: Computer {
                home,
                programs: vec![programs],
                user: own_user().unwrap(),
                ask: |_| Release::Supported,
            },
            repository,
            folder,
        };
        place.git(&["init", "-q", "-b", "main"]);
        place.commit("src/main.ts", "export const one = 1\n");
        place.commit("docs/guide.md", "guide\n");
        place.commit("notes.md", "notes\n");
        place
    }

    /// Another repository at this path in the folder of the fixture, with one commit in `lib`.
    fn another(&self, path: &str) -> PathBuf {
        let repository = self.folder.0.join(path);
        fs::create_dir_all(repository.join("lib")).unwrap();
        fs::write(repository.join("lib/main.ts"), "export {}\n").unwrap();
        git_in(&repository, &["init", "-q", "-b", "main"]);
        git_in(&repository, &["add", "-A"]);
        git_in(&repository, &["commit", "-q", "-m", "Start"]);
        repository
    }

    fn git(&self, words: &[&str]) -> String {
        git_in(&self.repository, words)
    }

    fn commit(&self, name: &str, text: &str) {
        let path = self.repository.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
        self.commit_all();
    }

    fn commit_all(&self) {
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", "Change"]);
    }

    /// Replaces one client. `None` only removes it.
    fn client(&self, name: &str, target: Option<&Path>) {
        let path = self.computer.programs[0].join(name);
        let _ = fs::remove_file(&path);
        if let Some(target) = target {
            symlink(target, path).unwrap();
        }
    }

    /// The whole problem with this one folder.
    fn problem(&self, repository: &Path) -> Problem {
        let chosen = [repository.to_owned()];
        self.computer.inspect(&chosen).unwrap_err()
    }

    fn inspect(&self) -> Result<Plan, String> {
        let chosen = [self.repository.clone()];
        self.computer.inspect(&chosen).map_err(said)
    }

    fn plan(&self) -> Plan {
        self.inspect().unwrap()
    }

    fn folders(&self) -> Vec<String> {
        self.plan().repositories.remove(0).folders
    }

    fn create(&self, choices: &Choices) -> Result<(), String> {
        self.create_in(&self.studio, &self.plan(), choices)
    }

    fn create_in(&self, home: &Path, plan: &Plan, choices: &Choices) -> Result<(), String> {
        self.computer.create(home, plan, choices).map_err(said)
    }

    /// Runs a suggested command the way that a person does, in a shell, and returns what it prints.
    fn shell(&self, command: &str) -> String {
        let output = Command::new("/bin/sh")
            .args(["-c", command])
            .current_dir(&self.folder.0)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", &self.computer.home)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        let problem = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{command}\n{problem}");
        String::from_utf8(output.stdout).unwrap()
    }

    /// A profile that only Studio uses.
    fn profile(&self) -> PathBuf {
        let path = self.computer.home.join("codex-studio");
        if !path.exists() {
            DirBuilder::new().mode(0o700).create(&path).unwrap();
        }
        path
    }

    fn both(&self) -> Choices {
        Choices {
            codex_profile: Some(self.profile()),
            ..claude_only()
        }
    }

    fn written(&self) -> Value {
        let text = fs::read(self.studio.join("settings.json")).unwrap();
        serde_json::from_slice(&text).unwrap()
    }
}

fn said(problem: Problem) -> String {
    problem.message
}

fn claude_only() -> Choices {
    Choices {
        claude_login: Some("ada@example.invalid".into()),
        claude_profile: None,
        codex_profile: None,
        confirmed: true,
    }
}

fn claude_with(profile: &Path) -> Choices {
    Choices {
        claude_profile: Some(profile.to_owned()),
        ..claude_only()
    }
}

/// Creates a folder that only this person can open, with the folders around it.
fn private(path: PathBuf) -> PathBuf {
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&path)
        .unwrap();
    path
}

fn git_in(folder: &Path, words: &[&str]) -> String {
    let output = Command::new(GIT)
        .current_dir(folder)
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
        .output()
        .unwrap();
    assert!(output.status.success(), "git {words:?}");
    String::from_utf8(output.stdout).unwrap()
}

/// A file that looks like a native program and that nothing here can start.
fn native(path: &Path) {
    fs::write(path, [0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]).unwrap();
    chmod(path, 0o755);
}

fn chmod(path: &Path, mode: u32) {
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
}

fn names(folder: &Path) -> Vec<String> {
    let mut names: Vec<_> = fs::read_dir(folder)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

#[test]
fn a_person_sees_exactly_what_setup_would_allow() {
    let place = Place::new();
    // Work that is not committed is never shared, so its folder is not listed.
    fs::create_dir(place.repository.join("lib")).unwrap();
    fs::write(place.repository.join("lib/draft.ts"), "draft\n").unwrap();
    let before = place.git(&["status", "--porcelain"]);
    let config = fs::read(place.repository.join(".git/config")).unwrap();
    let link = place.folder.0.join("link");
    symlink(&place.repository, &link).unwrap();

    let plan = place.computer.inspect(&[link]).unwrap();
    assert_eq!(
        plan.repositories,
        [Repository {
            path: place.repository.clone(),
            name: "Orchard App".into(),
            id: "orchard-app".into(),
            folders: vec!["src/".into(), "docs/".into()],
        }]
    );
    assert_eq!(plan.author_name, "Ada Lovelace");
    assert_eq!(plan.author_email, "ada@example.invalid");
    // An update moves the link of Claude Code, and the host refuses a link to Codex.
    let home = &place.computer.home;
    assert_eq!(plan.claude, Some(home.join(".local/bin/claude")));
    assert_eq!(plan.codex, Some(home.join("codex-1")));

    assert_eq!(place.git(&["status", "--porcelain"]), before);
    assert_eq!(
        fs::read(place.repository.join(".git/config")).unwrap(),
        config
    );
    assert!(!place.studio.exists());
}

#[test]
fn a_repository_without_a_known_folder_is_never_shared_as_a_whole() {
    let place = Place::new();
    fs::remove_dir_all(place.repository.join("src")).unwrap();
    fs::remove_dir_all(place.repository.join("docs")).unwrap();
    // A known name counts only at the root.
    place.commit("modules/packages/src/main.ts", "export {}\n");
    // Names that only look like a known folder do not count, and neither does a file.
    place.commit("source/main.ts", "export {}\n");
    place.commit("packages-old/main.ts", "export {}\n");
    place.commit("lib", "a file\n");
    place.commit("crates", "a file\n");
    let problem = place.problem(&place.repository);
    assert_eq!(problem.message, NO_FOLDERS);
    for folder in FOLDERS {
        assert!(problem.steps[0].contains(folder), "{folder}");
    }
}

#[test]
fn the_roots_of_a_monorepo_are_shared_once_they_are_committed() {
    let place = Place::new();
    fs::create_dir(place.repository.join("apps")).unwrap();
    fs::write(place.repository.join("apps/draft.ts"), "draft\n").unwrap();
    assert_eq!(place.folders(), ["src/", "docs/"]);

    fs::remove_dir_all(place.repository.join("apps")).unwrap();
    place.commit("packages/core/src/main.ts", "export {}\n");
    place.commit("crates/core/src/lib.rs", "//! Core\n");
    let folders = ["src/", "packages/", "crates/", "docs/"];
    assert_eq!(place.folders(), folders);
    place.commit("apps/site/main.ts", "export {}\n");
    let folders = ["src/", "apps/", "packages/", "crates/", "docs/"];
    assert_eq!(place.folders(), folders);

    // The person confirms the same folders that the settings then hold.
    place.create(&claude_only()).unwrap();
    let written = place.written();
    assert_eq!(written["repositories"][0]["folders"], json!(folders));
}

#[test]
fn a_folder_that_is_no_main_checkout_is_explained() {
    let place = Place::new();
    let problem = |path: PathBuf| place.problem(&path).message;
    assert_eq!(
        problem(place.folder.0.join("none")),
        "That folder does not exist or cannot be opened."
    );
    for path in ["", "src", "notes.md"] {
        let path = match path {
            "" => place.folder.0.clone(),
            path => place.repository.join(path),
        };
        assert_eq!(problem(path), NOT_A_CHECKOUT);
    }

    let linked = place.folder.0.join("linked");
    place.git(&["worktree", "add", "-q", linked.to_str().unwrap()]);
    let found = place.problem(&linked);
    assert_eq!(
        found.message,
        "That folder is a linked worktree or submodule. Choose the main checkout."
    );
    assert_eq!(found.repository.as_deref(), Some(linked.as_path()));
    // The command that it offers leads to the checkout that setup accepts.
    let listed = place.shell(&found.command.unwrap());
    let first = listed.lines().next().unwrap();
    assert!(first.starts_with(place.repository.to_str().unwrap()));

    let strange = place.folder.0.join("line\nbreak");
    fs::create_dir(&strange).unwrap();
    assert_eq!(
        problem(strange),
        "The path of that folder has characters that Studio cannot use."
    );

    let empty = place.folder.0.join("empty");
    fs::create_dir(&empty).unwrap();
    git_in(&empty, &["init", "-q"]);
    assert_eq!(problem(empty), NO_COMMIT);
}

#[test]
fn a_repository_that_the_host_would_refuse_never_gets_settings() {
    let cases: [(&str, Change); 9] = [
        ("symbolic links", |place| {
            symlink("main.ts", place.repository.join("src/again.ts")).unwrap();
            place.commit_all();
        }),
        ("submodules", |place| place.commit(".gitmodules", "")),
        ("submodules", |place| {
            let head = place.git(&["rev-parse", "HEAD"]);
            let entry = format!("160000,{},vendor", head.trim());
            place.git(&["update-index", "--add", "--cacheinfo", &entry]);
            place.git(&["commit", "-q", "-m", "Change"]);
        }),
        ("content filters such as Git LFS", |place| {
            place.commit("src/.gitattributes", "*.ts filter=lfs\n");
        }),
        ("content filters such as Git LFS", |place| {
            place.git(&["config", "filter.own.clean", "cat"]);
        }),
        ("a sparse checkout", |place| {
            place.git(&["config", "core.sparseCheckout", "true"]);
        }),
        ("a partial clone", |place| {
            place.git(&["config", "remote.origin.promisor", "true"]);
        }),
        ("a separate work folder", |place| {
            place.git(&["config", "core.worktree", "/tmp"]);
        }),
        ("links inside its .git folder", |place| {
            let info = place.repository.join(".git/info");
            fs::rename(&info, place.folder.0.join("info")).unwrap();
            symlink(place.folder.0.join("info"), info).unwrap();
        }),
    ];
    for (feature, change) in cases {
        let place = Place::new();
        change(&place);
        let problem = place.problem(&place.repository);
        assert_eq!(problem.message, unsupported(feature));
        assert!(!problem.steps.is_empty(), "{feature} needs a way out");
        assert_eq!(problem.repository, Some(place.repository.clone()));
    }
}

fn unsupported(features: &str) -> String {
    format!("This repository uses {features}, which Studio cannot handle safely yet.")
}

#[test]
fn every_limit_of_a_repository_is_told_at_once() {
    let place = Place::new();
    symlink("main.ts", place.repository.join("src/again.ts")).unwrap();
    symlink("main.ts", place.repository.join("src/more.ts")).unwrap();
    place.commit("src/.gitattributes", "*.ts filter=lfs\n");
    place.commit(".gitmodules", "");
    place.git(&["config", "core.sparseCheckout", "true"]);
    // Git adds this one by itself for a sparse checkout, so naming it would only confuse.
    place.git(&["config", "extensions.worktreeConfig", "true"]);
    let problem = place.problem(&place.repository);
    assert_eq!(
        problem.message,
        unsupported(
            "submodules, symbolic links, content filters such as Git LFS and a sparse checkout"
        )
    );
    let steps = problem.steps.join("\n");
    assert!(steps.contains("2, such as src/again.ts"), "{steps}");
    // A new clone would have the same commit, so none is suggested.
    assert!(!problem.command.unwrap().contains("git clone"));
}

#[test]
fn a_sparse_checkout_has_a_safe_way_around_it() {
    let place = Place::new();
    place.git(&["sparse-checkout", "set", "src"]);
    let before = (
        place.git(&["status", "--porcelain"]),
        fs::read(place.repository.join(".git/config")).unwrap(),
    );
    let problem = place.problem(&place.repository);
    assert_eq!(problem.message, unsupported("a sparse checkout"));
    // The fixture has a space in its path, so this also proves the quoting.
    place.shell(&problem.command.unwrap());
    let copy = place.folder.0.join("Orchard App-studio");
    let plan = place.computer.inspect(slice::from_ref(&copy)).unwrap();
    assert_eq!(plan.repositories[0].path, copy);
    assert_eq!(plan.repositories[0].folders, ["src/", "docs/"]);
    let after = (
        place.git(&["status", "--porcelain"]),
        fs::read(place.repository.join(".git/config")).unwrap(),
    );
    assert_eq!(before, after);
    // The next suggestion never names a folder that exists.
    let again = place.problem(&place.repository).command.unwrap();
    assert!(again.ends_with("Orchard App-studio-2'"), "{again}");
}

#[test]
fn a_partial_clone_has_a_safe_way_around_it() {
    let place = Place::new();
    let upstream = place.folder.0.join("upstream");
    place.git(&["clone", "-q", "--bare", ".", upstream.to_str().unwrap()]);
    place.git(&["config", "remote.origin.url", upstream.to_str().unwrap()]);
    place.git(&["config", "remote.origin.promisor", "true"]);
    place.git(&["config", "remote.origin.partialCloneFilter", "blob:none"]);
    let command = place.problem(&place.repository).command.unwrap();
    // An address can hold a password, so it stays out of sight.
    assert!(!command.contains("upstream"), "{command}");
    place.shell(&command);
    let copy = place.folder.0.join("Orchard App-studio");
    let plan = place.computer.inspect(&[copy]).unwrap();
    assert_eq!(plan.repositories[0].folders, ["src/", "docs/"]);

    // A name that a shell could take for something else gets no command at all.
    let strange = Place::new();
    strange.git(&["config", "remote.$(touch x).promisor", "true"]);
    let problem = strange.problem(&strange.repository);
    assert_eq!(problem.message, unsupported("a partial clone"));
    assert_eq!(problem.command, None);
}

#[test]
fn odd_file_names_never_hide_or_fake_an_attribute() {
    let place = Place::new();
    // Git repeats every name next to its attributes, so a name must never be taken for a value.
    place.commit("src/filter\n\tlfs", "text\n");
    place.commit("src/\"quoted\".ts", "text\n");
    // This name is the last one in the tree, so its last attribute is also the last answer.
    place.commit("zz\tunset\nfilter", "text\n");
    assert_eq!(place.folders(), ["src/", "docs/"]);

    place.commit(".gitattributes", "zz* working-tree-encoding=UTF-8\n");
    let said = place.inspect().unwrap_err();
    assert_eq!(said, unsupported("content filters such as Git LFS"));
}

#[test]
fn odd_names_and_values_in_git_settings_are_read_as_they_are() {
    let place = Place::new();
    let name = "Zo\u{eb} \"Z\" O'Brien; #1 \\ co";
    // A refused key means nothing when it is only part of a value or of another name.
    for (key, value) in [
        ("user.name", name),
        ("branch.main.description", "one\ncore.worktree\ntrue"),
        ("branch.filter.own.merge", "refs/heads/main"),
        ("remote.core.worktree.url", "https://example.invalid/app"),
    ] {
        place.git(&["config", key, value]);
    }
    let plan = place.plan();
    assert_eq!(plan.author_name, name);
    assert_eq!(plan.repositories[0].folders, ["src/", "docs/"]);

    place.git(&["config", "remote.Acme \"2.0\".promisor", "true"]);
    let said = place.inspect().unwrap_err();
    assert_eq!(said, unsupported("a partial clone"));
}

#[test]
fn the_settings_of_a_repository_start_no_program() {
    let place = Place::new();
    let trap = place.folder.program("trap", "touch \"$0.ran\"");
    let trap = trap.to_str().unwrap();
    let alias = format!("!{trap}");
    let hooks = place.folder.0.join("hooks");
    fs::create_dir(&hooks).unwrap();
    symlink(trap, hooks.join("post-index-change")).unwrap();
    for (key, value) in [
        ("core.pager", trap),
        ("core.editor", trap),
        ("credential.helper", trap),
        ("alias.config", alias.as_str()),
        ("core.hooksPath", hooks.to_str().unwrap()),
        ("core.fsmonitor", trap),
    ] {
        place.git(&["config", key, value]);
    }
    assert_eq!(place.folders(), ["src/", "docs/"]);
    assert!(!place.folder.0.join("trap.ran").exists());
    assert!(!hooks.join("post-index-change.ran").exists());
}

#[test]
fn commits_need_a_name_and_an_address() {
    let place = Place::new();
    place.git(&["config", "user.email", "ada@work.invalid"]);
    let plan = place.plan();
    assert_eq!(plan.author_name, "Ada Lovelace");
    assert_eq!(plan.author_email, "ada@work.invalid");

    let long = "a".repeat(MAX_TEXT + 1);
    for name in ["Ada <ada>", "Ada\nLovelace", " ", &long] {
        place.git(&["config", "user.name", name]);
        let problem = place.problem(&place.repository);
        assert_eq!(problem.message, "Git has no usable name for your commits.");
        assert_eq!(
            problem.command.as_deref(),
            Some("git config --global user.name \"Your Name\"")
        );
    }
    place.git(&["config", "user.name", "Ada"]);
    place.git(&["config", "--unset", "user.email"]);
    fs::remove_file(place.computer.home.join(".gitconfig")).unwrap();
    let problem = place.problem(&place.repository);
    assert_eq!(problem.message, "Git has no usable email for your commits.");
    assert_eq!(
        problem.command.as_deref(),
        Some("git config --global user.email \"you@example.com\"")
    );
}

#[test]
fn several_repositories_share_one_review_and_one_file() {
    let place = Place::new();
    let other = place.another("work/orchard-app");
    let same_name = place.another("play/Orchard App");
    let chosen = [place.repository.clone(), other.clone(), same_name.clone()];
    let plan = place.computer.inspect(&chosen).unwrap();
    let seen: Vec<_> = plan
        .repositories
        .iter()
        .map(|one| (one.name.as_str(), one.id.as_str(), one.folders.join(" ")))
        .collect();
    // Studio shows only names later, so equal ones get the folder around the repository.
    assert_eq!(
        seen,
        [
            ("Orchard App", "orchard-app", "src/ docs/".to_owned()),
            ("orchard-app", "orchard-app-2", "lib/".to_owned()),
            ("Orchard App (play)", "orchard-app-3", "lib/".to_owned()),
        ]
    );
    place
        .create_in(&place.studio, &plan, &claude_only())
        .unwrap();
    assert_eq!(
        place.written()["repositories"],
        json!([
            {
                "id": "orchard-app", "name": "Orchard App", "path": place.repository,
                "folders": ["src/", "docs/"]
            },
            { "id": "orchard-app-2", "name": "orchard-app", "path": other, "folders": ["lib/"] },
            {
                "id": "orchard-app-3", "name": "Orchard App (play)", "path": same_name,
                "folders": ["lib/"]
            }
        ])
    );
}

#[test]
fn one_repository_that_cannot_be_used_refuses_all_and_is_named() {
    let place = Place::new();
    let other = place.another("other");
    let chosen = [place.repository.clone(), other.clone()];
    let plan = place.computer.inspect(&chosen).unwrap();
    git_in(&other, &["config", "core.sparseCheckout", "true"]);
    let problem = place.computer.inspect(&chosen).unwrap_err();
    assert_eq!(problem.message, unsupported("a sparse checkout"));
    assert_eq!(problem.repository, Some(other));
    // The same holds when it changes between the review and the save.
    let said = place.create_in(&place.studio, &plan, &claude_only());
    assert_eq!(said, Err(unsupported("a sparse checkout")));
    assert!(!place.studio.exists());

    assert_eq!(
        place.computer.inspect(&[]).unwrap_err().message,
        "Choose a repository first."
    );
    let many = vec![place.repository.clone(); MAX_REPOSITORIES + 1];
    assert_eq!(
        place.computer.inspect(&many).unwrap_err().message,
        "Studio can hold at most 32 repositories."
    );
    let host = include_str!("../../../host/src/settings.ts");
    let limit = format!("const MAX_ENTRIES = {MAX_REPOSITORIES}");
    assert!(host.lines().any(|line| line == limit));
}

#[test]
fn a_repository_counts_once_under_any_name() {
    let place = Place::new();
    let link = place.folder.0.join("link");
    symlink(&place.repository, &link).unwrap();
    for again in [place.repository.clone(), link] {
        let chosen = [place.repository.clone(), again.clone()];
        let problem = place.computer.inspect(&chosen).unwrap_err();
        assert_eq!(problem.message, "That repository is already in this setup.");
        assert_eq!(problem.repository, Some(again));
    }
}

#[test]
fn repositories_with_different_git_authors_never_share_one() {
    let place = Place::new();
    let other = place.another("work");
    git_in(&other, &["config", "user.email", "ada@work.invalid"]);
    let chosen = [place.repository.clone(), other.clone()];
    let problem = place.computer.inspect(&chosen).unwrap_err();
    assert_eq!(problem.message, OTHER_AUTHOR);
    assert_eq!(problem.repository, Some(other.clone()));
    let steps = problem.steps.join("\n");
    assert!(steps.contains("ada@work.invalid") && steps.contains("ada@example.invalid"));
    // Alone it keeps its own author.
    let plan = place.computer.inspect(&[other]).unwrap();
    assert_eq!(plan.author_email, "ada@work.invalid");
}

#[test]
fn no_repository_of_the_plan_can_hold_a_program_or_a_profile() {
    let place = Place::new();
    let other = place.another("other");
    native(&other.join("claude"));
    native(&other.join("codex"));
    place.client("claude", Some(&other.join("claude")));
    place.client("codex", Some(&other.join("codex")));
    let first = place.plan();
    assert!(first.claude.is_some() && first.codex.is_some());
    let chosen = [place.repository.clone(), other.clone()];
    let plan = place.computer.inspect(&chosen).unwrap();
    assert!(plan.claude.is_none() && plan.codex.is_none());

    let home = &place.computer.home;
    place.client("claude", Some(&home.join("claude-1")));
    place.client("codex", Some(&home.join("codex-1")));
    let plan = place.computer.inspect(&chosen).unwrap();
    let inside = private(other.join("profile"));
    let said = place.create_in(&place.studio, &plan, &claude_with(&inside));
    assert_eq!(said, Err(CLAUDE_NESTED.into()));
    let choices = Choices {
        codex_profile: Some(inside),
        ..claude_only()
    };
    assert_eq!(
        place.create_in(&place.studio, &plan, &choices),
        Err("Keep the Codex profile outside the repository and the Studio folder.".into())
    );
    assert!(!place.studio.exists());
}

#[test]
fn only_the_exact_codex_release_gets_astra() {
    let mut place = Place::new();
    let plan = place.plan();
    let program = place.computer.home.join("codex-1");
    assert_eq!(place.computer.check_codex(&plan), Ok(program.clone()));

    // The version can change after the person saw it, so saving asks again.
    place.computer.ask = |_| Release::Other("0.170.0".into());
    let problem = place.computer.check_codex(&plan).unwrap_err();
    assert!(problem.message.contains("Codex CLI 0.170.0"));
    assert!(problem.message.contains(CODEX_VERSION));
    assert_eq!(place.create(&place.both()), Err(problem.message));

    place.computer.ask = |_| Release::Unknown;
    let problem = place.computer.check_codex(&plan).unwrap_err();
    assert_eq!(
        problem.command,
        Some(format!("{} --version", program.display()))
    );
    assert_eq!(place.create(&place.both()), Err(problem.message));

    // An update in the middle of the question leaves open which program answered.
    place.computer.ask = |program| {
        fs::write(program, [0xcf, 0xfa, 0xed, 0xfe, 1]).unwrap();
        Release::Supported
    };
    assert_eq!(
        place.computer.check_codex(&plan).unwrap_err().message,
        "Codex changed while setup checked it. Check again."
    );
    assert!(!place.studio.exists());

    // A person who works with Claude alone never has Codex started.
    place.computer.ask = |_| panic!("Codex was started without being chosen");
    place.create(&claude_only()).unwrap();
}

#[test]
fn a_codex_that_others_can_change_is_never_started() {
    let mut place = Place::new();
    let plan = place.plan();
    place.computer.ask = |_| panic!("an unsafe program was started");
    let real = place.computer.home.join("codex-1");
    for wrong in [0o775, 0o757, 0o644] {
        chmod(&real, wrong);
        assert_eq!(
            place.computer.check_codex(&plan).unwrap_err().message,
            NO_CODEX
        );
    }
    let script = place.folder.program("launcher", "exit 0");
    place.client("codex", Some(&script));
    let problem = place.computer.check_codex(&plan).unwrap_err();
    assert_eq!(problem.message, NO_CODEX);
    assert!(problem.steps.join("\n").contains(CODEX_VERSION));

    // A person who installs the right one can go on without choosing the repository again.
    place.computer.ask = |_| Release::Supported;
    let fixed = place.computer.home.join("codex-2");
    native(&fixed);
    place.client("codex", Some(&fixed));
    assert_eq!(place.computer.check_codex(&plan), Ok(fixed));
}

#[test]
fn the_command_for_a_new_profile_keeps_it_private_and_quotes_the_program() {
    assert_eq!(
        codex_profile_command(Path::new("/opt/it's here/codex")),
        r"mkdir -m 700 ~/codex-studio && CODEX_HOME=~/codex-studio '/opt/it'\''s here/codex' login"
    );
}

#[test]
fn only_a_program_that_nobody_else_controls_is_offered() {
    let place = Place::new();
    let home = place.computer.home.clone();
    let real = home.join("claude-1");
    let offered = || place.plan().claude.is_some();
    assert!(offered());

    // Another person could change it, or it cannot start.
    for wrong in [0o775, 0o757, 0o644] {
        chmod(&real, wrong);
        assert!(!offered(), "{wrong:o}");
    }
    chmod(&real, 0o755);
    let open = place.folder.0.join("open");
    fs::create_dir(&open).unwrap();
    native(&open.join("claude"));
    chmod(&open, 0o777);
    place.client("claude", Some(&open.join("claude")));
    assert!(!offered());

    // The host has no Node, so a launcher script cannot work there.
    let script = place.folder.program("launcher", "exit 0");
    place.client("claude", Some(&script));
    assert!(!offered());

    // A link that leads to itself, to a folder or to nothing.
    let itself = place.computer.programs[0].join("claude");
    for wrong in [itself, home.clone(), home.join("none")] {
        place.client("claude", Some(&wrong));
        assert!(!offered(), "{}", wrong.display());
    }
    place.client("claude", None);
    assert!(!offered());
    place.client("claude", Some(&real));
    assert!(offered());
}

#[test]
fn nothing_inside_the_repository_can_choose_a_program() {
    let place = Place::new();
    let real = place.computer.home.join("claude-1");
    let tools = place.repository.join("tools");
    fs::create_dir(&tools).unwrap();
    native(&tools.join("claude"));
    place.client("claude", Some(&tools.join("claude")));
    assert!(place.plan().claude.is_none());

    // A link in the middle is enough, even when it leads to the real program today.
    symlink(&real, tools.join("link")).unwrap();
    place.client("claude", Some(&tools.join("link")));
    assert!(place.plan().claude.is_none());
    symlink(&place.computer.home, tools.join("home")).unwrap();
    place.client("claude", Some(&tools.join("home/claude-1")));
    assert!(place.plan().claude.is_none());
    place.client("claude", Some(&real));
    assert!(place.plan().claude.is_some());
}

#[test]
fn the_next_folder_counts_when_the_first_holds_no_usable_program() {
    let mut place = Place::new();
    let other = place.folder.0.join("other");
    fs::create_dir(&other).unwrap();
    native(&other.join("codex"));
    place.computer.programs.push(other.clone());
    assert_eq!(
        place.plan().codex,
        Some(place.computer.home.join("codex-1"))
    );
    let script = place.folder.program("launcher", "exit 0");
    place.client("codex", Some(&script));
    assert_eq!(place.plan().codex, Some(other.join("codex")));
}

#[test]
fn a_confirmed_plan_becomes_private_settings() {
    let place = Place::new();
    let choices = Choices {
        claude_login: Some("  Ada@example.invalid ".into()),
        ..place.both()
    };
    place.create(&choices).unwrap();
    assert_eq!(mode(&place.studio), 0o700);
    assert_eq!(mode(&place.studio.join("settings.json")), 0o600);
    assert_eq!(names(&place.studio), ["settings.json"]);
    let home = &place.computer.home;
    assert_eq!(
        place.written(),
        json!({
            "version": 1,
            "author": { "name": "Ada Lovelace", "email": "ada@example.invalid" },
            "repositories": [{
                "id": "orchard-app", "name": "Orchard App", "path": place.repository,
                "folders": ["src/", "docs/"]
            }],
            "models": [
                {
                    "id": "opus", "name": "Claude Opus", "role": "build", "family": "opus",
                    "model": "claude-opus-5-6", "effort": "xhigh", "account": "Personal Max",
                    "client": {
                        "kind": "claude-max", "program": home.join(".local/bin/claude"),
                        "login": "Ada@example.invalid"
                    },
                    "confirmed": [
                        "account-names-login", "plan-covers-use", "extra-usage-off", "single-profile"
                    ]
                },
                {
                    "id": "astra", "name": "Codex Astra", "role": "ui", "family": "astra",
                    "model": "gpt-6.3-astra", "effort": "xhigh", "account": "Personal ChatGPT",
                    "client": {
                        "kind": "codex-chatgpt", "program": home.join("codex-1"),
                        "profile": home.join("codex-studio")
                    },
                    "confirmed": [
                        "account-names-login", "plan-covers-use", "extra-usage-off",
                        "profile-locked", "no-local-extensions", "no-auto-update"
                    ]
                }
            ],
            "checks": ["merge-markers"],
            "reviewer": null,
            "agents": []
        })
    );
}

#[test]
fn one_client_alone_builds() {
    let place = Place::new();
    place.create(&claude_only()).unwrap();
    let written = place.written();
    assert_eq!(written["models"].as_array().unwrap().len(), 1);
    assert_eq!(written["models"][0]["id"], "opus");

    let place = Place::new();
    let choices = Choices {
        claude_login: None,
        ..place.both()
    };
    place.create(&choices).unwrap();
    let written = place.written();
    assert_eq!(written["models"].as_array().unwrap().len(), 1);
    assert_eq!(written["models"][0]["id"], "astra");
    assert_eq!(written["models"][0]["role"], "build");
}

#[test]
fn nothing_is_written_before_every_choice_is_valid() {
    let place = Place::new();
    let refused = |choices: Choices| place.create(&choices).unwrap_err();
    assert_eq!(
        refused(Choices {
            confirmed: false,
            ..place.both()
        }),
        "Confirm what you reviewed before Studio is set up."
    );
    assert_eq!(
        refused(Choices {
            claude_login: None,
            ..claude_only()
        }),
        "Choose Claude, Codex or both."
    );
    let long = format!("{}@example.invalid", "a".repeat(MAX_TEXT));
    for login in [
        "",
        " ",
        "ada",
        "@example.invalid",
        "ada@",
        "a@b@c",
        "a da@example.invalid",
        &long,
    ] {
        assert_eq!(
            refused(Choices {
                claude_login: Some(login.into()),
                ..claude_only()
            }),
            "Enter the email address that is signed in to Claude Code."
        );
    }
    place.client("claude", None);
    assert_eq!(
        refused(claude_only()),
        "No native Claude Code program was found on this computer."
    );
    place.client("codex", None);
    let choices = Choices {
        claude_login: None,
        ..place.both()
    };
    assert_eq!(refused(choices), NO_CODEX);
    assert!(!place.studio.exists());
}

#[test]
fn a_claude_profile_counts_only_when_the_person_names_it() {
    let place = Place::new();
    let profile = private(place.computer.home.join("claude-second"));
    // What the client keeps there is never opened, so a file that nobody can read changes nothing.
    let account = profile.join("account");
    fs::write(&account, "private").unwrap();
    chmod(&account, 0o000);
    // The host accepts a folder that others can look into but not change.
    chmod(&profile, 0o755);

    place.create(&claude_only()).unwrap();
    let mut expected = place.written();
    assert_eq!(
        expected["models"][0]["client"],
        json!({
            "kind": "claude-max", "program": place.computer.home.join(".local/bin/claude"),
            "login": "ada@example.invalid"
        })
    );

    // Everything else stays the same, which includes what the person confirmed.
    fs::remove_file(place.studio.join("settings.json")).unwrap();
    place.create(&claude_with(&profile.join(""))).unwrap();
    expected["models"][0]["client"]["profile"] = json!(profile);
    assert_eq!(place.written(), expected);
    assert_eq!(names(&profile), ["account"]);
    assert_eq!(mode(&profile), 0o755);
    assert_eq!(mode(&account), 0o000);
}

#[test]
fn a_claude_profile_never_replaces_a_login_or_a_confirmation() {
    let place = Place::new();
    let profile = private(place.computer.home.join("claude-second"));
    let refused = |choices: Choices| place.create(&choices).unwrap_err();
    // Codex alone would be enough, but the person also chose a Claude profile.
    for codex_profile in [None, Some(place.profile())] {
        assert_eq!(
            refused(Choices {
                claude_login: None,
                codex_profile,
                ..claude_with(&profile)
            }),
            "Enter the email address that this Claude profile uses."
        );
    }
    assert_eq!(
        refused(Choices {
            claude_login: Some(" ".into()),
            ..claude_with(&profile)
        }),
        "Enter the email address that is signed in to Claude Code."
    );
    assert_eq!(
        refused(Choices {
            confirmed: false,
            ..claude_with(&profile)
        }),
        "Confirm what you reviewed before Studio is set up."
    );
    assert!(!place.studio.exists());
}

#[test]
fn a_claude_profile_must_be_a_real_folder_that_nobody_else_can_change() {
    let place = Place::new();
    let home = &place.computer.home;
    let profile = private(home.join("claude-second"));
    let refused = |profile: &Path| place.create(&claude_with(profile)).unwrap_err();

    let missing = "The Claude profile folder does not exist or cannot be opened.";
    for wrong in ["", "claude-second", "~/claude-second", "/none/claude"] {
        assert_eq!(refused(Path::new(wrong)), missing);
    }
    assert_eq!(refused(&private(home.join("line\nbreak"))), missing);

    // A link to the profile, a link around it and a step back all name it in a second way.
    let around = place.folder.0.join("around");
    symlink(home, &around).unwrap();
    let link = home.join("link");
    symlink(&profile, &link).unwrap();
    for wrong in [
        link,
        around.join("claude-second"),
        profile.join("../claude-second"),
    ] {
        assert_eq!(
            refused(&wrong),
            "Choose the Claude profile folder itself and not a link to it."
        );
    }

    for wrong in [0o770, 0o702] {
        chmod(&profile, wrong);
        assert_eq!(refused(&profile), CLAUDE_FOLDER);
    }
    chmod(&profile, 0o700);
    assert_eq!(
        refused(&home.join("claude-1")),
        CLAUDE_FOLDER,
        "a file is no profile"
    );
    // The folder itself is closed, but anybody could put another one in its place.
    let open = place.folder.0.join("open");
    let inside = private(open.join("claude"));
    chmod(&open, 0o777);
    assert_eq!(refused(&inside), CLAUDE_FOLDER);

    let stranger = Computer {
        home: home.clone(),
        programs: Vec::new(),
        user: place.computer.user + 1,
        ask: |_| Release::Unknown,
    };
    let said = stranger.claude_profile(&place.plan(), &claude_with(&profile), &place.studio);
    assert_eq!(said, Err(CLAUDE_FOLDER.into()));
    assert!(!place.studio.exists());
}

#[test]
fn a_claude_profile_stays_apart_from_work_and_from_other_profiles() {
    let place = Place::new();
    let home = &place.computer.home;
    let refused = |profile: &Path| place.create(&claude_with(profile)).unwrap_err();
    for wrong in [home, &place.folder.0] {
        assert_eq!(
            refused(wrong),
            "Choose a folder of its own for the Claude profile, not your home folder."
        );
    }
    for wrong in [&place.repository, &place.repository.join("src")] {
        assert_eq!(refused(wrong), CLAUDE_NESTED);
    }

    let codex = private(home.join("profiles"));
    let below = private(codex.join("claude"));
    let link = place.folder.0.join("link");
    symlink(&codex, &link).unwrap();
    for (claude, codex) in [(&codex, &codex), (&below, &codex), (&below, &link)] {
        let choices = Choices {
            codex_profile: Some(codex.clone()),
            ..claude_with(claude)
        };
        assert_eq!(place.create(&choices).unwrap_err(), CLAUDE_NESTED);
    }

    // The Studio folder would be inside the profile, although it does not exist yet.
    let profile = private(home.join("claude-second"));
    let studio = profile.join("studio");
    let choices = claude_with(&profile);
    let said = place.create_in(&studio, &place.plan(), &choices);
    assert_eq!(said, Err(CLAUDE_NESTED.into()));
    assert!(!studio.exists());
    assert!(!place.studio.exists());
    let within = private(place.studio.join("claude"));
    assert_eq!(refused(&within), CLAUDE_NESTED);
    assert_eq!(names(&place.studio), ["claude"]);
}

#[test]
fn the_default_claude_profile_is_chosen_only_by_naming_none() {
    let place = Place::new();
    let home = &place.computer.home;
    let refused = |profile: &Path| place.create(&claude_with(profile)).unwrap_err();
    let usual = private(home.join(".claude"));
    let below = private(usual.join("second"));
    for wrong in [&usual, &below] {
        assert_eq!(refused(wrong), CLAUDE_DEFAULT);
    }

    // The default profile can live elsewhere, and then that folder is the default one.
    let elsewhere = home.join("elsewhere");
    fs::rename(&usual, &elsewhere).unwrap();
    symlink(&elsewhere, &usual).unwrap();
    assert_eq!(refused(&elsewhere), CLAUDE_DEFAULT);
    assert!(!place.studio.exists());

    // Setup does not judge the default profile, even when a named one like it would be refused.
    chmod(&elsewhere, 0o777);
    place.create(&claude_only()).unwrap();
    let written = place.written();
    assert!(written["models"][0]["client"].get("profile").is_none());
}

#[test]
fn a_claude_profile_is_never_part_of_a_repository() {
    let place = Place::new();
    let refused = |profile: &Path| place.create(&claude_with(profile)).unwrap_err();
    let repository = "The Claude profile cannot be inside a repository. Choose another folder.";
    for name in REPOSITORY_MARKERS {
        let project = place.folder.0.join(format!("project{name}"));
        let profile = private(project.join("state/claude"));
        // A linked checkout has a file here instead of a folder.
        fs::write(project.join(name), "elsewhere").unwrap();
        assert_eq!(refused(&project), repository, "{name}");
        assert_eq!(refused(&profile), repository, "{name}");
    }
    let bare = private(place.folder.0.join("bare"));
    git_in(&bare, &["init", "-q", "--bare"]);
    assert_eq!(refused(&bare), repository);
    assert!(!place.studio.exists());
}

#[test]
fn a_codex_profile_must_be_closed_and_without_settings() {
    let place = Place::new();
    let refused = |profile: &Path| {
        let choices = Choices {
            codex_profile: Some(profile.to_owned()),
            ..claude_only()
        };
        place.create(&choices).unwrap_err()
    };
    let missing = "The Codex profile folder does not exist or cannot be opened.";
    for profile in ["", "codex-studio", "/none/codex"] {
        assert_eq!(refused(Path::new(profile)), missing);
    }
    let profile = place.profile();
    for wrong in [0o770, 0o702] {
        chmod(&profile, wrong);
        assert_eq!(refused(&profile), CODEX_FOLDER);
    }
    chmod(&profile, 0o700);
    assert_eq!(
        refused(&place.computer.home.join("codex-1")),
        CODEX_FOLDER,
        "a file is no profile"
    );
    for name in CODEX_SETTINGS {
        // Even a link to nothing is a name that Codex would follow later.
        symlink("nothing", profile.join(name)).unwrap();
        assert_eq!(
            refused(&profile),
            format!(
                "That Codex profile has its own {name}, which can change what Codex does. Choose a profile that only Studio uses."
            )
        );
        fs::remove_file(profile.join(name)).unwrap();
    }
    for profile in [&place.repository.join("src"), &place.folder.0] {
        assert_eq!(
            refused(profile),
            "Keep the Codex profile outside the repository and the Studio folder."
        );
    }
    assert!(!place.studio.exists());

    // The settings name the folder itself, because the host refuses a link.
    let link = place.folder.0.join("profile");
    symlink(&profile, &link).unwrap();
    let choices = Choices {
        codex_profile: Some(link),
        ..claude_only()
    };
    place.create(&choices).unwrap();
    assert_eq!(
        place.written()["models"][1]["client"]["profile"],
        json!(profile)
    );
}

#[test]
fn a_plan_that_no_longer_holds_is_refused() {
    let changes: [fn(&Place, &mut Plan); 6] = [
        |place, _| place.commit("tests/main.ts", "export {}\n"),
        |place, _| {
            place.git(&["config", "user.name", "Grace"]);
        },
        |place, _| {
            place.git(&["config", "user.email", "grace@example.invalid"]);
        },
        |place, _| place.client("codex", None),
        // The caller cannot allow more than setup found.
        |_, plan| plan.repositories[0].folders = vec!["./".into()],
        |place, plan| plan.claude = Some(place.repository.join("tools/claude")),
    ];
    for (number, change) in changes.into_iter().enumerate() {
        let place = Place::new();
        let mut plan = place.plan();
        change(&place, &mut plan);
        let said = place.create_in(&place.studio, &plan, &claude_only());
        assert_eq!(said, Err(CHANGED.into()), "change {number}");
        assert!(!place.studio.exists());
    }

    let place = Place::new();
    let plan = place.plan();
    fs::rename(&place.repository, place.folder.0.join("moved")).unwrap();
    let said = place.create_in(&place.studio, &plan, &claude_only());
    assert_eq!(
        said,
        Err("That folder does not exist or cannot be opened.".into())
    );
}

#[test]
fn settings_that_exist_are_never_replaced() {
    let place = Place::new();
    DirBuilder::new().mode(0o700).create(&place.studio).unwrap();
    let file = place.studio.join("settings.json");
    fs::write(&file, "mine").unwrap();
    assert_eq!(place.create(&claude_only()), Err(ALREADY.into()));
    assert_eq!(fs::read_to_string(&file).unwrap(), "mine");

    // A link counts as well, and nothing is written where it leads.
    fs::remove_file(&file).unwrap();
    symlink("elsewhere", &file).unwrap();
    assert_eq!(place.create(&claude_only()), Err(ALREADY.into()));
    assert_eq!(names(&place.studio), ["settings.json"]);
}

#[test]
fn a_file_that_appears_at_the_last_moment_is_kept() {
    let place = Place::new();
    let (partial, file) = (place.folder.0.join("part"), place.folder.0.join("file"));
    fs::write(&file, "mine").unwrap();
    assert!(!publish(&partial, &file, "other").unwrap());
    assert_eq!(fs::read_to_string(&file).unwrap(), "mine");
    // The same name for unfinished text is an error and never a success.
    assert!(publish(&partial, &place.folder.0.join("new"), "other").is_err());

    let plan = place.plan();
    let outcomes: Vec<_> = thread::scope(|scope| {
        let create = || place.create_in(&place.studio, &plan, &claude_only());
        let all: Vec<_> = (0..6).map(|_| scope.spawn(create)).collect();
        all.into_iter().map(|one| one.join().unwrap()).collect()
    });
    let successes = outcomes.iter().filter(|one| one.is_ok()).count();
    assert_eq!(successes, 1);
    let mut refusals = outcomes.into_iter().filter_map(Result::err);
    assert!(refusals.all(|refusal| refusal == ALREADY));
    assert_eq!(names(&place.studio), ["settings.json"]);
    assert_eq!(place.written()["models"][0]["id"], "opus");
}

#[test]
fn the_studio_folder_stays_private_and_away_from_repositories() {
    let place = Place::new();
    let plan = place.plan();
    let refused = |home: &Path| {
        let said = place.create_in(home, &plan, &claude_only());
        said.unwrap_err()
    };
    let nested = "The Studio folder and this repository cannot be inside each other. Choose another repository.";
    let inside = place.repository.join("private/studio");
    assert_eq!(refused(&inside), nested);
    assert!(!place.repository.join("private").exists());
    assert_eq!(refused(&place.folder.0), nested);

    let other = place.folder.0.join("other");
    fs::create_dir(&other).unwrap();
    git_in(&other, &["init", "-q"]);
    assert_eq!(
        refused(&other.join("studio")),
        "The Studio folder is inside another Git repository, so it cannot hold private work."
    );
    for path in ["studio", "/tmp/../studio"] {
        assert_eq!(
            refused(Path::new(path)),
            "The Studio folder needs a complete path."
        );
    }

    fs::create_dir(&place.studio).unwrap();
    chmod(&place.studio, 0o755);
    assert_eq!(refused(&place.studio), NOT_PRIVATE);
    // Setup never closes an open folder by itself, because it cannot know who relies on it.
    assert_eq!(mode(&place.studio), 0o755);
    chmod(&place.studio, 0o700);
    let link = place.folder.0.join("link");
    symlink(&place.studio, &link).unwrap();
    assert_eq!(refused(&link), NOT_PRIVATE);
    assert!(names(&place.studio).is_empty());
    place.create(&claude_only()).unwrap();
}

#[test]
fn any_folder_name_becomes_a_name_and_an_id_that_the_host_accepts() {
    let long = "ab ".repeat(80);
    let cases = [
        ("Orchard", "Orchard", "orchard"),
        ("  My_App (2) ", "My_App (2)", "my-app-2"),
        ("\u{e9}t\u{e9}", "\u{e9}t\u{e9}", "t"),
        ("\u{679c}\u{6811}", "\u{679c}\u{6811}", "repository"),
        (" ", "Repository", "repository"),
        ("--", "--", "repository"),
    ];
    for (folder, name, id) in cases {
        let found = name_and_id(&Path::new("/work").join(folder));
        assert_eq!(found, (name.to_owned(), id.to_owned()));
    }
    let (name, id) = name_and_id(&Path::new("/work").join(&long));
    assert!(is_plain(&name) && name.len() <= MAX_TEXT);
    assert_eq!(id, "ab-".repeat(13) + "a");
    // The limit falls inside a letter that takes three bytes.
    let (name, _) = name_and_id(&Path::new("/work").join("\u{679c}".repeat(80)));
    assert_eq!(name, "\u{679c}".repeat(66));
}

#[test]
fn old_and_strange_versions_of_git_are_refused() {
    for good in ["git version 2.32.0", "git version 3.0.1 (Apple Git-155)"] {
        assert!(is_supported(good.as_bytes()), "{good}");
    }
    for bad in ["git version 2.31.9", "git version two", "2.50.1", ""] {
        assert!(!is_supported(bad.as_bytes()), "{bad}");
    }
}

#[test]
fn the_host_accepts_the_settings_as_they_are() {
    let place = Place::new();
    // Without a named profile, the client must not even see an empty one.
    let condition = r#"[ -z "${CLAUDE_CONFIG_DIR+set}" ]"#;
    host_accepts(&place, &place.plan(), &place.both(), condition);
}

#[test]
fn the_host_accepts_the_settings_for_several_repositories() {
    let place = Place::new();
    let other = place.another("play/Orchard App");
    let chosen = [place.repository.clone(), other];
    let plan = place.computer.inspect(&chosen).unwrap();
    host_accepts(&place, &plan, &place.both(), "true");
}

#[test]
fn the_host_starts_claude_with_the_named_profile() {
    let place = Place::new();
    let profile = private(place.computer.home.join("claude-second"));
    let condition = format!(r#"[ "$CLAUDE_CONFIG_DIR" = "{}" ]"#, profile.display());
    let choices = Choices {
        claude_profile: Some(profile),
        ..place.both()
    };
    host_accepts(&place, &place.plan(), &choices, &condition);
}

/// The real host reads the file and checks its models, as it does before any work. Needs Bun and the
/// installed host dependencies, like the page tests. The program that stands in for Claude Code fails
/// unless the shell condition holds.
fn host_accepts(place: &Place, plan: &Plan, choices: &Choices, condition: &str) {
    place.create_in(&place.studio, plan, choices).unwrap();
    // The link of Claude Code now leads to a program that answers like one.
    let answers = r#"if [ "$1" = auth ]; then
  echo '{"loggedIn":true,"subscriptionType":"max","email":"ada@example.invalid"}'
else
  cat > /dev/null
  echo '{"type":"control_response","response":{"subtype":"success","request_id":"catalog","response":{"models":[{"resolvedModel":"claude-opus-5-6","supportedEffortLevels":["xhigh"]}]}}}'
fi"#;
    let body = format!("{condition} || exit 1\n{answers}");
    let answers = place.folder.program("answers", &body);
    place.client("claude", Some(&answers));

    let main = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../host/src/main.ts");
    let output = Command::new(bun())
        .arg("--no-install")
        .arg(main.canonicalize().unwrap())
        .args(["check", "--home"])
        .arg(&place.studio)
        .current_dir(&place.studio)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", &place.computer.home)
        .env("TMPDIR", env::temp_dir())
        .output()
        .unwrap();
    let said = String::from_utf8(output.stdout).unwrap();
    let problem = String::from_utf8(output.stderr).unwrap();
    assert!(output.status.success(), "{said}{problem}");
    let mut expected = String::new();
    for one in &plan.repositories {
        expected += &format!(
            "{} at {}\n  models may read and change: {}\n",
            one.name,
            one.path.display(),
            one.folders.join(" ")
        );
    }
    expected += "Claude Opus (build) claude-opus-5-6 at xhigh on Personal Max, paid by claude-max-subscription
  ready: the account, model and effort were confirmed. No prompt was sent.
Codex Astra (ui) gpt-6.3-astra at xhigh on Personal ChatGPT, paid by chatgpt-subscription
  not ready: ";
    // The file that stands in for Codex cannot start, so the host stops there.
    assert!(said.starts_with(&expected), "{said}");
}

fn bun() -> PathBuf {
    let folders = env::var_os("PATH").unwrap_or_default();
    let own = env::home_dir().map(|home| home.join(".bun/bin"));
    env::split_paths(&folders)
        .chain(own)
        .map(|folder| folder.join("bun"))
        .find(|path| path.exists())
        .expect("this test needs Bun")
}
