//! What Studio cannot handle in a repository yet, and a safe way around each limit.
//!
//! The host refuses the same repositories before every attempt. Setup collects all limits of one
//! repository first, so nobody removes one only to meet the next.
//!
//! Nothing here changes a repository. A [`Problem`] holds words, and its command is for the person to
//! run. Every command either only lists something or writes a new folder beside the repository.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use super::{Problem, is_present};

/// In the order in which they are named to the person.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Limit {
    Submodules,
    Links,
    /// A committed attribute asks for a filter.
    Filters,
    Partial,
    Sparse,
    WorkFolder,
    WorktreeSettings,
    Bare,
    /// Only the settings of this clone name a filter.
    FilterSettings,
    InnerLinks,
}

impl Limit {
    fn feature(self) -> &'static str {
        match self {
            Self::Submodules => "submodules",
            Self::Links => "symbolic links",
            Self::Filters | Self::FilterSettings => "content filters such as Git LFS",
            Self::Partial => "a partial clone",
            Self::Sparse => "a sparse checkout",
            Self::WorkFolder => "a separate work folder",
            Self::WorktreeSettings => "separate settings for each worktree",
            Self::Bare => "the bare setting",
            Self::InnerLinks => "links inside its .git folder",
        }
    }

    /// Whether the commit itself has it. Then every clone has it as well.
    fn is_committed(self) -> bool {
        matches!(self, Self::Submodules | Self::Links | Self::Filters)
    }
}

/// How many paths there are and the first one that can be shown.
#[derive(Default)]
struct Paths {
    count: usize,
    first: Option<String>,
}

impl Paths {
    fn add(&mut self, path: &[u8]) {
        self.count += 1;
        if self.first.is_none() {
            self.first = std::str::from_utf8(path)
                .ok()
                .filter(|path| path.len() <= 160 && !path.contains(char::is_control))
                .map(str::to_owned);
        }
    }

    fn told(&self) -> String {
        match &self.first {
            Some(first) => format!("{}, such as {first}", self.count),
            None => self.count.to_string(),
        }
    }
}

/// Every limit of one repository.
#[derive(Default)]
pub(super) struct Findings {
    limits: BTreeSet<Limit>,
    links: Paths,
    submodules: Paths,
    /// The remote that still has what a partial clone lacks.
    remote: Option<String>,
}

impl Findings {
    pub(super) fn add(&mut self, limit: Limit) {
        self.limits.insert(limit);
    }

    /// Reads the repository's settings as `git config --null --list` prints them.
    pub(super) fn settings(&mut self, list: &str) {
        for entry in list.split('\0') {
            let Some(limit) = setting(entry) else {
                continue;
            };
            self.add(limit);
            if limit == Limit::Partial && self.remote.is_none() {
                self.remote = remote(entry);
            }
        }
    }

    pub(super) fn link(&mut self, path: &[u8]) {
        self.add(Limit::Links);
        self.links.add(path);
    }

    pub(super) fn submodule(&mut self, path: &[u8]) {
        self.add(Limit::Submodules);
        self.submodules.add(path);
    }

    /// The whole answer for the person, or `None` when the repository has no limit.
    pub(super) fn problem(mut self, repository: &Path) -> Option<Problem> {
        // Git adds the first of each pair by itself for the second, so it would only confuse.
        for (echo, cause) in [
            (Limit::WorktreeSettings, Limit::Sparse),
            (Limit::FilterSettings, Limit::Filters),
        ] {
            if self.limits.contains(&cause) {
                self.limits.remove(&echo);
            }
        }
        if self.limits.is_empty() {
            return None;
        }
        let features: Vec<_> = self.limits.iter().map(|limit| limit.feature()).collect();
        let problem = Problem::from(format!(
            "This repository uses {}, which Studio cannot handle safely yet.",
            listed(&features)
        ));
        Some(if self.limits.iter().any(|limit| limit.is_committed()) {
            self.committed(problem, repository)
        } else if self.limits.contains(&Limit::Partial) {
            self.partial(problem, repository)
        } else {
            copied(problem, repository)
        })
    }

    /// No clone helps here, so the steps say what the commit has and what would.
    fn committed(&self, mut problem: Problem, repository: &Path) -> Problem {
        let here = quoted(repository);
        if self.limits.contains(&Limit::Submodules) {
            let names = if self.submodules.count == 0 {
                "The last commit has a .gitmodules file.".to_owned()
            } else {
                format!("Submodules in the last commit: {}.", self.submodules.told())
            };
            problem = problem
                .step(format!("Studio never enters a submodule. {names}"))
                .step("To change the code of a submodule, clone its project on its own and choose that clone here. The command below lists where each one comes from.")
                .run(format!(
                    "git -C {here} config --file .gitmodules --get-regexp '\\.url$'"
                ));
        }
        if self.limits.contains(&Limit::Links) {
            problem = problem
                .step(format!(
                    "Studio never follows or changes a link. Links in the last commit: {}.",
                    self.links.told()
                ))
                .step("If your project can do without them, replace them with ordinary files in a commit of your own, then check again. Ask first if others rely on them.");
            if problem.command.is_none() {
                problem = problem.run(format!("git -C {here} ls-tree -r HEAD | grep '^120000'"));
            }
        }
        if self.limits.contains(&Limit::Filters) {
            problem = problem.step("A filter stores other content than your files show, so a review could not prove what a branch changes.");
        }
        problem.step("Otherwise leave this repository out for now. Setup changed nothing in it.")
    }

    fn partial(&self, problem: Problem, repository: &Path) -> Problem {
        let problem = problem
            .step("A partial clone lacks some content, and Studio never downloads it by itself.")
            .step("Make a full clone beside it, without --filter. That uses your network and your own access. It holds only what was pushed, so push the commits you need first.")
            .step("Choose the new folder here. This one stays as it is.");
        match &self.remote {
            // The shell fills in the address, because it can hold a password.
            Some(remote) => problem.run(format!(
                "git clone -- \"$(git -C {} remote get-url {remote})\" {}",
                quoted(repository),
                quoted(&beside(repository))
            )),
            None => problem,
        }
    }
}

/// The settings of a clone are its own, so a new clone has none of these limits.
fn copied(problem: Problem, repository: &Path) -> Problem {
    problem
        .step("Studio needs every committed file in an ordinary checkout. Make one beside this folder with the command below. It copies committed work only, and this folder stays as it is.")
        .step("Choose the new folder here and check the Git author, because settings of this folder are not copied.")
        .step("Branches from Studio then appear in that copy. Use git fetch to bring one back.")
        .run(format!(
            "git clone --no-local {} {}",
            quoted(repository),
            quoted(&beside(repository))
        ))
}

/// The limit behind one `key\nvalue` entry, when the host refuses it.
fn setting(entry: &str) -> Option<Limit> {
    let (key, value) = entry.split_once('\n').unwrap_or((entry, ""));
    let off = value == "false";
    match key {
        "core.worktree" => Some(Limit::WorkFolder),
        "extensions.partialclone" => Some(Limit::Partial),
        "core.bare" if !off => Some(Limit::Bare),
        "core.sparsecheckout" | "index.sparse" if !off => Some(Limit::Sparse),
        "extensions.worktreeconfig" if !off => Some(Limit::WorktreeSettings),
        _ if key.starts_with("filter.") => Some(Limit::FilterSettings),
        _ if key.starts_with("remote.")
            && (key.ends_with(".promisor") || key.ends_with(".partialclonefilter")) =>
        {
            Some(Limit::Partial)
        }
        _ => None,
    }
}

/// The remote that a setting of a partial clone names. Only a plain name goes into a command.
fn remote(entry: &str) -> Option<String> {
    let (key, value) = entry.split_once('\n')?;
    let name = if key == "extensions.partialclone" {
        value
    } else {
        key.strip_prefix("remote.")?.rsplit_once('.')?.0
    };
    let plain = |byte: u8| byte.is_ascii_alphanumeric() || b"_-.".contains(&byte);
    let usable = !name.is_empty() && !name.starts_with('-') && name.bytes().all(plain);
    usable.then(|| name.to_owned())
}

/// A name beside the repository that is still free.
fn beside(repository: &Path) -> PathBuf {
    let name = repository.file_name().unwrap_or_default().to_string_lossy();
    let named = |end: &str| repository.with_file_name(format!("{name}-studio{end}"));
    (2..10)
        .map(|number| named(&format!("-{number}")))
        .fold(
            named(""),
            |free, next| {
                if is_present(&free) { next } else { free }
            },
        )
}

fn listed(words: &[&str]) -> String {
    match words {
        [] => String::new(),
        [only] => (*only).to_owned(),
        [first @ .., last] => format!("{} and {last}", first.join(", ")),
    }
}

/// One word of a command that a person pastes into a shell.
pub(super) fn quoted(path: &Path) -> String {
    let path = path.display().to_string();
    let plain = |letter: char| letter.is_ascii_alphanumeric() || "/._-@+".contains(letter);
    if path.chars().all(plain) {
        return path;
    }
    format!("'{}'", path.replace('\'', r"'\''"))
}
