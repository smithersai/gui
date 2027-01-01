//! Recipes: typed prompt templates that fill the draft. A recipe never sends, runs or approves.
//!
//! A recipe is a `<name>.recipe.json` file with a template, typed params and optional includes.
//! Definitions come from four sources. From nearest to farthest they are a Package folder
//! (`<package>/.smithers/recipes/**`), the Repo (`.smithers/recipes/**`), the person's Personal
//! folder and Studio's Built-in set. The nearest definition of a name wins, a deeper package beats
//! a shallower one, and the others are listed as shadowed with a line diff against the winner.
//!
//! The caller discovers files, proves that they stay inside the repository root and passes their
//! contents in as [`RecipeFile`]s. Nothing here reads files, so the module builds for wasm. When
//! the folder watcher reports a change, the caller loads a fresh [`Catalog`]. Drafts that were
//! already inserted are plain text and never change.
//!
//! Templates know three kinds of placeholder, expanded in one pass so that values are never
//! expanded again.
//! - `{{name}}` is a declared param.
//! - `$ARGUMENTS` is everything after `/name`, and `$1` to `$9` are its quoted arguments. `$10`
//!   is `$1` followed by `0`.
//! - Everything else is literal, including `!cmd`, which stays text and never runs.
//!
//! Only [`Recipe`] and [`Param`] are a file format. Everything else here is ephemeral.

use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// The most recipe files read.
pub const MAX_FILES: usize = 512;
/// The largest recipe file, in bytes.
pub const MAX_FILE: usize = 64 * 1024;
/// The largest expansion, in bytes.
pub const MAX_OUTPUT: usize = 64 * 1024;
/// The deepest include chain, counted in include steps from the invoked recipe.
pub const MAX_DEPTH: usize = 8;
const MAX_NAME: usize = 64;
const MAX_PARAMS: usize = 32;
const MAX_OPTIONS: usize = 64;
const MAX_INCLUDES: usize = 16;
const MAX_NODES: usize = 256;
const MAX_VALUE: usize = 16 * 1024;
const MAX_ARGS: usize = 64;
const MAX_PATH: usize = 1024;
const MAX_DIFF_LINES: usize = 2000;
const MAX_DIFF_CELLS: usize = 250_000;
const SUFFIX: &str = ".recipe.json";

/// Where a definition comes from, nearest first. The derived order is the precedence.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    Package,
    Repo,
    Personal,
    BuiltIn,
}

impl Source {
    /// The badge shown beside a recipe and each of its includes.
    pub fn badge(self) -> &'static str {
        match self {
            Self::Package => "Package",
            Self::Repo => "Repo",
            Self::Personal => "Personal",
            Self::BuiltIn => "Built-in",
        }
    }
}

/// One discovered recipe file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecipeFile {
    /// Relative to the repository root for Repo and Package, and to its own folder otherwise.
    pub path: String,
    pub source: Source,
    pub contents: String,
    /// The package folder relative to the repository root. Package files need it.
    #[serde(default)]
    pub package: Option<String>,
}

/// What a `binding` param reads from the page when the form opens.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Binding {
    Selection,
    ActiveFile,
    ActiveItem,
}

impl Binding {
    fn noun(self) -> &'static str {
        match self {
            Self::Selection => "the selection",
            Self::ActiveFile => "the active file",
            Self::ActiveItem => "the active item",
        }
    }
}

/// The type of a param with its default.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Kind {
    Text {
        #[serde(skip_serializing_if = "Option::is_none")]
        default: Option<String>,
    },
    Enum {
        options: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        default: Option<String>,
    },
    Bool {
        default: bool,
    },
    /// A repository-relative path.
    File {
        #[serde(skip_serializing_if = "Option::is_none")]
        default: Option<String>,
    },
    Binding {
        binding: Binding,
    },
}

/// One typed param, as written `{"name", "type", "label", "description", "required", "default",
/// "options", "binding"}`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "RawParam")]
pub struct Param {
    pub name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub label: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub description: String,
    pub required: bool,
    #[serde(flatten)]
    pub kind: Kind,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawParam {
    name: String,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    label: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    required: bool,
    #[serde(default)]
    default: Option<Value>,
    #[serde(default)]
    options: Option<Vec<String>>,
    #[serde(default)]
    binding: Option<Binding>,
}

impl TryFrom<RawParam> for Param {
    type Error = String;

    fn try_from(raw: RawParam) -> Result<Self, String> {
        let RawParam {
            name,
            kind,
            label,
            description,
            required,
            default,
            options,
            binding,
        } = raw;
        let wrong = |what: &str| format!("param {name} of type {kind} {what}");
        let text = |value: Option<Value>| match value {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) => Ok(Some(s)),
            Some(_) => Err(wrong("needs a text default")),
        };
        if options.is_some() && kind != "enum" {
            return Err(wrong("cannot have options"));
        }
        if binding.is_some() && kind != "binding" {
            return Err(wrong("cannot have a binding"));
        }
        let typed = match kind.as_str() {
            "text" => Kind::Text {
                default: text(default)?,
            },
            "enum" => Kind::Enum {
                options: options.unwrap_or_default(),
                default: text(default)?,
            },
            "file" => Kind::File {
                default: text(default)?,
            },
            "bool" => match default {
                None | Some(Value::Null) => Kind::Bool { default: false },
                Some(Value::Bool(b)) => Kind::Bool { default: b },
                Some(_) => return Err(wrong("needs true or false as its default")),
            },
            "binding" if default.is_some() => {
                return Err(wrong("takes its value from the page, so it has no default"));
            }
            "binding" => Kind::Binding {
                binding: binding
                    .ok_or_else(|| wrong("needs selection, activeFile or activeItem"))?,
            },
            _ => {
                return Err(format!(
                    "param {name} has type {kind}. Use text, enum, bool, file or binding."
                ));
            }
        };
        Ok(Self {
            name,
            label,
            description,
            required,
            kind: typed,
        })
    }
}

impl Param {
    fn check(&self) -> Result<(), String> {
        let name = &self.name;
        if !valid_param(name) {
            return Err(format!(
                "has a param name that is not 1 to {MAX_NAME} of A-Z, a-z, 0-9, '_' or '-'"
            ));
        }
        if !clean(&self.label, 128, false) || !clean(&self.description, 1024, true) {
            return Err(format!(
                "param {name} has a label or description that is too long or holds control characters"
            ));
        }
        let ok = match &self.kind {
            Kind::Text { default } => default.as_deref().is_none_or(|d| clean(d, MAX_VALUE, true)),
            Kind::File { default } => default.as_deref().is_none_or(safe_path),
            Kind::Bool { .. } | Kind::Binding { .. } => true,
            Kind::Enum { options, default } => {
                let unique: BTreeSet<&String> = options.iter().collect();
                (1..=MAX_OPTIONS).contains(&options.len())
                    && unique.len() == options.len()
                    && options
                        .iter()
                        .all(|o| !o.is_empty() && clean(o, 256, false))
                    && default.as_ref().is_none_or(|d| options.contains(d))
            }
        };
        if ok {
            Ok(())
        } else {
            Err(format!(
                "param {name} has options or a default that its type does not allow"
            ))
        }
    }
}

/// A recipe as written in its file. The name is the file name without `.recipe.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Recipe {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub title: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub params: Vec<Param>,
    /// Recipes expanded before this one, by name, each resolved from the same place.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub include: Vec<String>,
    #[serde(default)]
    pub template: String,
}

impl Recipe {
    /// Parses and checks the contents of a recipe file.
    pub fn parse(contents: &str) -> Result<Self, String> {
        if contents.len() > MAX_FILE {
            return Err(format!("is larger than {} KB", MAX_FILE / 1024));
        }
        let recipe: Self =
            serde_json::from_str(contents).map_err(|e| format!("is not a recipe: {e}"))?;
        recipe.check().map(|()| recipe)
    }

    fn check(&self) -> Result<(), String> {
        if !clean(&self.title, 128, false)
            || !clean(&self.description, 1024, true)
            || !clean(&self.template, MAX_FILE, true)
        {
            return Err(
                "has a title, description or template that is too long or holds control characters"
                    .into(),
            );
        }
        if self.template.trim().is_empty() && self.include.is_empty() {
            return Err("needs a template or an include".into());
        }
        if self.params.len() > MAX_PARAMS || self.include.len() > MAX_INCLUDES {
            return Err(format!(
                "has more than {MAX_PARAMS} params or {MAX_INCLUDES} includes"
            ));
        }
        let mut names = BTreeSet::new();
        for param in &self.params {
            param.check()?;
            if !names.insert(param.name.as_str()) {
                return Err(format!("declares param {} twice", param.name));
            }
        }
        let mut included = BTreeSet::new();
        if let Some(bad) = self
            .include
            .iter()
            .find(|n| !valid_name(n) || !included.insert(n.as_str()))
        {
            return Err(format!(
                "includes {bad:?}, which is not a recipe name or is listed twice"
            ));
        }
        match pieces(&self.template).into_iter().find_map(|p| match p {
            Piece::Param(name) if !names.contains(name) => Some(name),
            _ => None,
        }) {
            Some(name) => Err(format!("uses {{{{{name}}}}} but declares no param {name}")),
            None => Ok(()),
        }
    }
}

/// Recipe names: 1 to 64 of a-z, 0-9, `_` and `-`, starting with a letter or digit.
pub fn valid_name(name: &str) -> bool {
    (1..=MAX_NAME).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
        && name
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_alphanumeric())
}

fn valid_param(name: &str) -> bool {
    (1..=MAX_NAME).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        && name
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
}

/// Text within `max` bytes with no control characters, other than line breaks and tabs when
/// `lines` is set.
fn clean(text: &str, max: usize, lines: bool) -> bool {
    text.len() <= max
        && text
            .chars()
            .all(|c| !c.is_control() || (lines && matches!(c, '\n' | '\r' | '\t')))
}

/// A relative path with no empty, `.` or `..` segment, no backslash and no control character.
fn safe_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= MAX_PATH
        && !path.starts_with('/')
        && !path.contains('\\')
        && !path.chars().any(char::is_control)
        && path
            .split('/')
            .all(|s| !s.is_empty() && s != "." && s != "..")
}

/// A piece of a template.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Piece<'a> {
    Text(&'a str),
    Param(&'a str),
    Arguments,
    /// `$1` to `$9`, as 1 to 9.
    Arg(usize),
}

/// Splits a template in one linear pass. Only ASCII bytes start a placeholder, so every slice
/// boundary is a character boundary.
fn pieces(template: &str) -> Vec<Piece<'_>> {
    let bytes = template.as_bytes();
    let mut out = Vec::new();
    let mut literal = 0;
    let mut i = 0;
    while let Some(&b) = bytes.get(i) {
        let found = match b {
            b'{' => placeholder(&template[i..]).map(|(name, len)| (Piece::Param(name), len)),
            b'$' if template[i + 1..].starts_with("ARGUMENTS") => Some((Piece::Arguments, 10)),
            b'$' => match bytes.get(i + 1) {
                Some(d @ b'1'..=b'9') => Some((Piece::Arg(usize::from(d - b'0')), 2)),
                _ => None,
            },
            _ => None,
        };
        match found {
            Some((piece, len)) => {
                if literal < i {
                    out.push(Piece::Text(&template[literal..i]));
                }
                out.push(piece);
                i += len;
                literal = i;
            }
            None => i += 1,
        }
    }
    if literal < template.len() {
        out.push(Piece::Text(&template[literal..]));
    }
    out
}

/// `{{ name }}` at the start of `text`, with its byte length. The search looks only a short way
/// ahead, so a template full of `{{` stays linear.
fn placeholder(text: &str) -> Option<(&str, usize)> {
    let rest = text.strip_prefix("{{")?;
    let mut end = rest.len().min(MAX_NAME + 16);
    while !rest.is_char_boundary(end) {
        end -= 1;
    }
    let close = rest[..end].find("}}")?;
    let name = rest[..close].trim();
    valid_param(name).then_some((name, close + 4))
}

/// A recipe file that could not be used, with a sentence that says why.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Problem {
    pub path: String,
    pub message: String,
}

/// A checked recipe with where it came from.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Definition {
    pub name: String,
    pub source: Source,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    /// SHA-256 of the file contents, as hex.
    pub digest: String,
    pub recipe: Recipe,
    #[serde(skip)]
    contents: String,
}

impl Definition {
    /// The file contents, held in memory only for the override diff.
    pub fn contents(&self) -> &str {
        &self.contents
    }

    /// Package recipes apply at or beneath their folder. The others apply everywhere.
    fn applies(&self, location: Option<&str>) -> bool {
        match (self.source, self.package.as_deref()) {
            (Source::Package, Some(base)) => location
                .and_then(|l| l.strip_prefix(base))
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/')),
            (Source::Package, None) => false,
            _ => true,
        }
    }

    /// Nearest first: source, then the deeper package, then the path.
    fn rank(&self) -> (Source, Reverse<usize>, &str) {
        let depth = self.package.as_deref().map_or(0, |p| p.split('/').count());
        (self.source, Reverse(depth), &self.path)
    }

    fn shadow(&self) -> Shadow {
        Shadow {
            source: self.source,
            badge: self.source.badge(),
            path: self.path.clone(),
        }
    }
}

/// The recipe name of a discovered file, or why it cannot be used.
fn file_name(file: &RecipeFile) -> Result<String, String> {
    if !safe_path(&file.path) {
        return Err("is not a relative path inside the recipe folder".into());
    }
    let inside = match (file.source, file.package.as_deref()) {
        (Source::Package, Some(base)) if safe_path(base) => file
            .path
            .strip_prefix(base)
            .and_then(|r| r.strip_prefix("/.smithers/recipes/")),
        (Source::Package, _) => return Err("needs a package folder that contains it".into()),
        (_, Some(_)) => return Err("names a package folder but is not a package recipe".into()),
        (Source::Repo, None) => file.path.strip_prefix(".smithers/recipes/"),
        (Source::Personal | Source::BuiltIn, None) => Some(file.path.as_str()),
    };
    let inside = inside.ok_or("is outside .smithers/recipes")?;
    let stem = inside
        .rsplit('/')
        .next()
        .and_then(|n| n.strip_suffix(SUFFIX))
        .ok_or("does not end in .recipe.json")?;
    if valid_name(stem) {
        Ok(stem.to_owned())
    } else {
        Err(format!(
            "has a name that is not 1 to {MAX_NAME} of a-z, 0-9, '_' or '-'"
        ))
    }
}

/// The repository-relative place where the person works, or `None` at the root.
fn place(location: Option<&str>) -> Option<&str> {
    let mut at = location?.trim_end_matches('/');
    while let Some(rest) = at.strip_prefix("./") {
        at = rest;
    }
    safe_path(at).then_some(at)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// A definition that a nearer one hides.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Shadow {
    pub source: Source,
    pub badge: &'static str,
    pub path: String,
}

/// One row of the palette or the `/` list: the winning definition of a name.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub title: String,
    pub description: String,
    pub source: Source,
    pub badge: &'static str,
    pub path: String,
    pub shadowed: Vec<Shadow>,
}

/// Every usable recipe of one repository, its packages, the person and Studio. Ephemeral.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    pub definitions: Vec<Definition>,
    pub problems: Vec<Problem>,
    /// SHA-256 over every definition. It changes whenever a watched recipe changes.
    pub fingerprint: String,
}

impl Catalog {
    /// Checks every file. Bad files become problems, and a name repeated within one folder keeps
    /// the first path. At most [`MAX_FILES`] files are read per source, so a large repository
    /// never crowds out the person's own recipes or Studio's.
    pub fn load(files: &[RecipeFile]) -> Self {
        let mut order: Vec<&RecipeFile> = files.iter().collect();
        order.sort_by(|a, b| (a.source, &a.package, &a.path).cmp(&(b.source, &b.package, &b.path)));
        let mut catalog = Self::default();
        let mut seen = BTreeSet::new();
        let mut counts = BTreeMap::<Source, usize>::new();
        for file in order {
            let problem = |message: String| Problem {
                path: file.path.chars().take(MAX_PATH).collect(),
                message,
            };
            let n = counts.entry(file.source).or_default();
            *n += 1;
            if *n > MAX_FILES {
                if *n == MAX_FILES + 1 {
                    let badge = file.source.badge();
                    catalog.problems.push(problem(format!(
                        "Only the first {MAX_FILES} {badge} recipes are read."
                    )));
                }
                continue;
            }
            let parsed = file_name(file)
                .and_then(|name| Recipe::parse(&file.contents).map(|recipe| (name, recipe)));
            match parsed {
                Ok((name, _))
                    if !seen.insert((file.source, file.package.clone(), name.clone())) =>
                {
                    catalog.problems.push(problem(format!(
                        "defines {name} again in the same folder, so it is ignored."
                    )));
                }
                Ok((name, recipe)) => catalog.definitions.push(Definition {
                    name,
                    source: file.source,
                    path: file.path.clone(),
                    package: file.package.clone(),
                    digest: hex(&Sha256::digest(file.contents.as_bytes())),
                    recipe,
                    contents: file.contents.clone(),
                }),
                Err(message) => catalog.problems.push(problem(message)),
            }
        }
        let mut hash = Sha256::new();
        hash.update(b"smithers.recipes.v1\n");
        for d in &catalog.definitions {
            let where_ =
                serde_json::to_string(&(d.source, &d.package, &d.path)).unwrap_or_default();
            hash.update(format!("{where_} {}\n", d.digest).as_bytes());
        }
        catalog.fingerprint = hex(&hash.finalize());
        catalog
    }

    /// Loads a JSON array of [`RecipeFile`]s. Entries that do not parse become problems.
    pub fn from_json(value: &Value) -> Self {
        let mut files = Vec::new();
        let mut problems = Vec::new();
        for (i, entry) in value.as_array().into_iter().flatten().enumerate() {
            match serde_json::from_value::<RecipeFile>(entry.clone()) {
                Ok(file) => files.push(file),
                Err(e) => problems.push(Problem {
                    path: format!("#{i}"),
                    message: format!("is not a recipe file entry: {e}"),
                }),
            }
        }
        let mut catalog = Self::load(&files);
        problems.append(&mut catalog.problems);
        catalog.problems = problems;
        catalog
    }

    /// Every definition of `name` that applies at `location`, nearest first.
    pub fn candidates(&self, name: &str, location: Option<&str>) -> Vec<&Definition> {
        let location = place(location);
        let mut found: Vec<&Definition> = self
            .definitions
            .iter()
            .filter(|d| d.name == name && d.applies(location))
            .collect();
        found.sort_by(|a, b| a.rank().cmp(&b.rank()));
        found
    }

    /// The definition of `name` that wins at `location`.
    pub fn resolve(&self, name: &str, location: Option<&str>) -> Option<&Definition> {
        self.candidates(name, location).into_iter().next()
    }

    /// One entry per name that applies at `location`, sorted by name.
    pub fn list(&self, location: Option<&str>) -> Vec<Entry> {
        let names: BTreeSet<&str> = self.definitions.iter().map(|d| d.name.as_str()).collect();
        names
            .into_iter()
            .filter_map(|name| {
                let found = self.candidates(name, location);
                let (winner, rest) = found.split_first()?;
                Some(Entry {
                    name: winner.name.clone(),
                    title: winner.recipe.title.clone(),
                    description: winner.recipe.description.clone(),
                    source: winner.source,
                    badge: winner.source.badge(),
                    path: winner.path.clone(),
                    shadowed: rest.iter().map(|d| d.shadow()).collect(),
                })
            })
            .collect()
    }

    /// How the winning definition differs from the one it hides, old lines first.
    pub fn override_diff(&self, name: &str, location: Option<&str>) -> Option<Diff> {
        match self.candidates(name, location).as_slice() {
            [winner, hidden, ..] => Some(diff_lines(&hidden.contents, &winner.contents)),
            _ => None,
        }
    }

    /// Resolves `name` and its includes at `location`. `None` when no definition applies.
    pub fn plan(&self, name: &str, location: Option<&str>) -> Option<Plan> {
        let found = self.candidates(name, location);
        let (&winner, rest) = found.split_first()?;
        let mut walk = Walk {
            catalog: self,
            location,
            stack: Vec::new(),
            done: BTreeSet::new(),
            plan: Plan::default(),
            owners: Vec::new(),
            nodes: 0,
            hash: Sha256::new(),
        };
        walk.hash.update(b"smithers.recipe.plan.v1\n");
        let root = walk.visit(winner);
        let Walk { mut plan, hash, .. } = walk;
        plan.name = winner.name.clone();
        plan.root = root;
        plan.shadowed = rest.iter().map(|d| d.shadow()).collect();
        plan.digest = hex(&hash.finalize());
        Some(plan)
    }
}

/// A recipe and the recipes it includes, as the preview shows them.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    pub name: String,
    pub badge: &'static str,
    pub path: String,
    /// Already expanded earlier or already on the chain, so it is not expanded again here.
    pub repeated: bool,
    pub children: Vec<Node>,
}

/// A resolved recipe with its includes. Insert stays disabled while `blockers` is not empty.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub name: String,
    pub root: Node,
    pub shadowed: Vec<Shadow>,
    /// Every param of the recipe and its includes, first declaration first.
    pub params: Vec<Param>,
    /// Such as "ship → test → ship" for a cycle.
    pub blockers: Vec<String>,
    /// SHA-256 over the definitions used, in expansion order.
    pub digest: String,
    /// Templates in expansion order: includes first, each once.
    #[serde(skip)]
    parts: Vec<String>,
}

struct Walk<'a> {
    catalog: &'a Catalog,
    location: Option<&'a str>,
    stack: Vec<&'a str>,
    done: BTreeSet<&'a str>,
    plan: Plan,
    /// The recipe that declared each param, parallel to `plan.params`.
    owners: Vec<&'a str>,
    nodes: usize,
    hash: Sha256,
}

impl<'a> Walk<'a> {
    fn block(&mut self, reason: String) {
        if !self.plan.blockers.contains(&reason) {
            self.plan.blockers.push(reason);
        }
    }

    fn node(def: &Definition, repeated: bool) -> Node {
        Node {
            name: def.name.clone(),
            badge: def.source.badge(),
            path: def.path.clone(),
            repeated,
            children: Vec::new(),
        }
    }

    /// Depth-first. The depth is bounded by [`MAX_DEPTH`] and the node count by `MAX_NODES`.
    fn visit(&mut self, def: &'a Definition) -> Node {
        self.nodes += 1;
        self.stack.push(&def.name);
        self.add_params(def);
        let mut node = Self::node(def, false);
        for include in &def.recipe.include {
            let chain = |from: usize| {
                let names = self.stack.get(from..).unwrap_or_default();
                names
                    .iter()
                    .copied()
                    .chain([include.as_str()])
                    .collect::<Vec<_>>()
                    .join(" → ")
            };
            let Some(child) = self.catalog.resolve(include, self.location) else {
                let reason = format!(
                    "{} includes {include}, which is not defined here.",
                    def.name
                );
                self.block(reason);
                continue;
            };
            if let Some(at) = self.stack.iter().position(|n| *n == include.as_str()) {
                let cycle = chain(at);
                self.block(cycle);
                node.children.push(Self::node(child, true));
            } else if self.done.contains(include.as_str()) {
                node.children.push(Self::node(child, true));
            } else if self.stack.len() > MAX_DEPTH {
                let reason = format!("Includes nest deeper than {MAX_DEPTH}: {}", chain(0));
                self.block(reason);
            } else if self.nodes >= MAX_NODES {
                self.block(format!("Includes reach more than {MAX_NODES} recipes."));
            } else {
                node.children.push(self.visit(child));
            }
        }
        self.stack.pop();
        self.done.insert(&def.name);
        self.plan.parts.push(def.recipe.template.clone());
        let where_ =
            serde_json::to_string(&(def.source, &def.package, &def.path)).unwrap_or_default();
        self.hash
            .update(format!("{where_} {}\n", def.digest).as_bytes());
        node
    }

    /// Merges a recipe's params into the plan. Two declarations of one name must agree on the
    /// type, on enum options and on what a binding reads, or Insert is blocked. When they agree
    /// the first declaration's label and default stay, and the param is required if either
    /// declaration requires it.
    fn add_params(&mut self, def: &'a Definition) {
        for param in &def.recipe.params {
            let Some(at) = self.plan.params.iter().position(|p| p.name == param.name) else {
                self.plan.params.push(param.clone());
                self.owners.push(&def.name);
                continue;
            };
            let (name, here) = (&param.name, &def.name);
            let first = self.owners.get(at).copied().unwrap_or_default();
            let Some(kept) = self.plan.params.get(at) else {
                continue;
            };
            let conflict = match (&kept.kind, &param.kind) {
                (Kind::Enum { options: a, .. }, Kind::Enum { options: b, .. })
                    if a.iter().collect::<BTreeSet<_>>() != b.iter().collect::<BTreeSet<_>>() =>
                {
                    Some(format!(
                        "Param {name} offers different options in {first} and {here}."
                    ))
                }
                (Kind::Binding { binding: a }, Kind::Binding { binding: b }) if a != b => {
                    Some(format!(
                        "Param {name} reads {} in {first} and {} in {here}.",
                        a.noun(),
                        b.noun()
                    ))
                }
                (a, b) if std::mem::discriminant(a) != std::mem::discriminant(b) => Some(format!(
                    "Param {name} has one type in {first} and another in {here}."
                )),
                _ => None,
            };
            if let Some(reason) = conflict {
                self.block(reason);
            } else if let Some(kept) = self.plan.params.get_mut(at) {
                kept.required |= param.required;
            }
        }
    }
}

/// A typed `/name args` line from the composer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invocation {
    pub name: String,
    /// Everything after the name, trimmed, for `$ARGUMENTS`.
    pub arguments: String,
    /// The quoted arguments, for `$1` to `$9`.
    pub args: Vec<String>,
}

impl Invocation {
    pub fn parse(text: &str) -> Result<Self, String> {
        let rest = text
            .trim()
            .strip_prefix('/')
            .ok_or("A recipe starts with /.")?;
        let (name, arguments) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
        if !valid_name(name) {
            return Err("A recipe name is a-z, 0-9, '_' or '-'.".into());
        }
        let arguments = arguments.trim();
        Ok(Self {
            name: name.to_owned(),
            arguments: arguments.to_owned(),
            args: split_args(arguments)?,
        })
    }
}

/// Splits arguments on whitespace. Double or single quotes group words, and inside double quotes
/// a backslash escapes `"` or `\`. Nothing is interpolated.
pub fn split_args(text: &str) -> Result<Vec<String>, String> {
    if text.len() > MAX_VALUE {
        return Err(format!(
            "The arguments are longer than {} KB.",
            MAX_VALUE / 1024
        ));
    }
    let mut args = Vec::new();
    let mut word: Option<String> = None;
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        match c {
            c if c.is_whitespace() => args.extend(word.take()),
            '"' => {
                let word = word.get_or_insert_with(String::new);
                loop {
                    match chars.next().ok_or("A double quote is not closed.")? {
                        '"' => break,
                        '\\' => match chars.next().ok_or("A double quote is not closed.")? {
                            e @ ('"' | '\\') => word.push(e),
                            other => word.extend(['\\', other]),
                        },
                        other => word.push(other),
                    }
                }
            }
            '\'' => {
                let word = word.get_or_insert_with(String::new);
                loop {
                    match chars.next().ok_or("A single quote is not closed.")? {
                        '\'' => break,
                        other => word.push(other),
                    }
                }
            }
            c => word.get_or_insert_with(String::new).push(c),
        }
        if args.len() > MAX_ARGS {
            return Err(format!("There are more than {MAX_ARGS} arguments."));
        }
    }
    args.extend(word);
    if args.len() > MAX_ARGS {
        return Err(format!("There are more than {MAX_ARGS} arguments."));
    }
    Ok(args)
}

/// What the page knows when a form opens. Ephemeral and read fresh at every invocation, so a
/// second invocation never reuses an earlier file or selection.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Context {
    /// The repository-relative folder or file where the person works. Package recipes apply at or
    /// beneath their folder.
    pub location: Option<String>,
    pub selection: Option<String>,
    pub active_file: Option<String>,
    pub active_item: Option<String>,
}

impl Context {
    fn bound(&self, binding: Binding) -> Option<&str> {
        match binding {
            Binding::Selection => self.selection.as_deref(),
            Binding::ActiveFile => self.active_file.as_deref(),
            Binding::ActiveItem => self.active_item.as_deref(),
        }
    }
}

/// A param value. Bools render as `true` or `false`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ParamValue {
    Bool(bool),
    Text(String),
}

/// The form sheet for one invocation. Ephemeral. Insert returns draft text and changes nothing else.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Form {
    pub plan: Plan,
    pub values: BTreeMap<String, ParamValue>,
    pub arguments: String,
    pub args: Vec<String>,
    /// Required params that are still empty, in declaration order.
    pub missing: Vec<String>,
    /// Why Insert is disabled, or `None` when it can insert.
    pub blocked: Option<String>,
}

impl Form {
    /// Fills defaults and bindings from the context. Nothing carries over from an earlier form.
    pub fn new(plan: Plan, context: &Context, invocation: Option<&Invocation>) -> Self {
        let mut values = BTreeMap::new();
        for param in &plan.params {
            let value = match &param.kind {
                Kind::Text { default } | Kind::File { default } | Kind::Enum { default, .. } => {
                    default.clone().map(ParamValue::Text)
                }
                Kind::Bool { default } => Some(ParamValue::Bool(*default)),
                Kind::Binding { binding } => context
                    .bound(*binding)
                    .filter(|v| clean(v, MAX_VALUE, true))
                    .map(|v| ParamValue::Text(v.to_owned())),
            };
            if let Some(value) = value {
                values.insert(param.name.clone(), value);
            }
        }
        let (arguments, args) = invocation
            .map(|i| (i.arguments.clone(), i.args.clone()))
            .unwrap_or_default();
        let mut form = Self {
            plan,
            values,
            arguments,
            args,
            missing: Vec::new(),
            blocked: None,
        };
        form.refresh();
        form
    }

    fn refresh(&mut self) {
        self.missing = self
            .plan
            .params
            .iter()
            .filter(|p| {
                p.required
                    && match self.values.get(&p.name) {
                        None => true,
                        Some(ParamValue::Text(t)) => t.trim().is_empty(),
                        Some(ParamValue::Bool(_)) => false,
                    }
            })
            .map(|p| p.name.clone())
            .collect();
        self.blocked = match (self.plan.blockers.first(), self.missing.is_empty()) {
            (Some(reason), _) => Some(reason.clone()),
            (None, false) => Some(format!("Fill in {}.", self.missing.join(", "))),
            (None, true) => None,
        };
    }

    /// Sets a param after checking it against its type.
    pub fn set(&mut self, name: &str, value: ParamValue) -> Result<(), String> {
        let param = self
            .plan
            .params
            .iter()
            .find(|p| p.name == name)
            .ok_or_else(|| format!("{name} is not a param of this recipe."))?;
        let ok = match (&param.kind, &value) {
            (Kind::Bool { .. }, ParamValue::Bool(_)) => true,
            (Kind::Enum { options, .. }, ParamValue::Text(t)) => options.contains(t),
            (Kind::File { .. }, ParamValue::Text(t)) => safe_path(t),
            (Kind::Text { .. } | Kind::Binding { .. }, ParamValue::Text(t)) => {
                clean(t, MAX_VALUE, true)
            }
            _ => false,
        };
        if !ok {
            return Err(format!("{name} does not accept that value."));
        }
        self.values.insert(name.to_owned(), value);
        self.refresh();
        Ok(())
    }

    /// Sets a param from a JSON string or bool, as the page sends it.
    pub fn set_json(&mut self, name: &str, value: &Value) -> Result<(), String> {
        match value {
            Value::Bool(b) => self.set(name, ParamValue::Bool(*b)),
            Value::String(s) => self.set(name, ParamValue::Text(s.clone())),
            _ => Err(format!("{name} takes text or true or false.")),
        }
    }

    pub fn clear(&mut self, name: &str) {
        self.values.remove(name);
        self.refresh();
    }

    /// The draft text. Includes come first, each once, then the recipe, separated by a blank line.
    /// Values are inserted as they are and never expanded again. An empty value takes one of the
    /// spaces around it along, so `Review {{file}} for` without a file reads `Review for`.
    pub fn insert(&self) -> Result<String, String> {
        if let Some(reason) = &self.blocked {
            return Err(reason.clone());
        }
        let mut out = String::new();
        for template in self.plan.parts.iter().filter(|t| !t.trim().is_empty()) {
            if !out.is_empty() {
                out.push_str("\n\n");
            }
            // An empty value came right after a space, so the template's next space goes.
            let mut gap = false;
            for piece in pieces(template.trim_end()) {
                let text = match piece {
                    Piece::Text(t) if gap => t.strip_prefix(' ').unwrap_or(t),
                    Piece::Text(t) => t,
                    Piece::Param(name) => match self.values.get(name) {
                        Some(ParamValue::Text(t)) => t.as_str(),
                        Some(ParamValue::Bool(b)) => {
                            if *b {
                                "true"
                            } else {
                                "false"
                            }
                        }
                        None => "",
                    },
                    Piece::Arguments => self.arguments.as_str(),
                    Piece::Arg(n) => self.args.get(n - 1).map_or("", String::as_str),
                };
                if out.len() + text.len() > MAX_OUTPUT {
                    return Err(format!("The recipe expands past {} KB.", MAX_OUTPUT / 1024));
                }
                gap = !matches!(piece, Piece::Text(_)) && text.is_empty() && out.ends_with(' ');
                out.push_str(text);
            }
            if gap {
                out.pop();
            }
        }
        Ok(out)
    }

    /// Whether the recipe or one of its includes changed since the form opened.
    pub fn is_stale(&self, catalog: &Catalog, location: Option<&str>) -> bool {
        catalog
            .plan(&self.plan.name, location)
            .is_none_or(|p| p.digest != self.plan.digest)
    }
}

impl Catalog {
    /// Opens the form for a typed `/name args` line or a palette choice such as `/name`.
    pub fn open(&self, line: &str, context: &Context) -> Result<Form, String> {
        let invocation = Invocation::parse(line)?;
        let plan = self
            .plan(&invocation.name, context.location.as_deref())
            .ok_or_else(|| format!("/{} is not a recipe here.", invocation.name))?;
        Ok(Form::new(plan, context, Some(&invocation)))
    }

    /// Opens a form from page JSON `{"line": "/review a", "context": {...}}`.
    pub fn open_json(&self, request: &Value) -> Result<Form, String> {
        let line = request
            .get("line")
            .and_then(Value::as_str)
            .ok_or("The request needs a line.")?;
        let context = match request.get("context") {
            None | Some(Value::Null) => Context::default(),
            Some(value) => serde_json::from_value(value.clone())
                .map_err(|e| format!("The context is not valid: {e}"))?,
        };
        self.open(line, &context)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Op {
    Same,
    Add,
    Remove,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Line {
    pub op: Op,
    pub text: String,
}

/// A line diff from a hidden definition to the one that overrides it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Diff {
    pub lines: Vec<Line>,
    /// Only the first 2,000 lines were compared, or the changed middle was too large to align.
    pub truncated: bool,
}

impl Diff {
    pub fn changed(&self) -> bool {
        self.lines.iter().any(|l| l.op != Op::Same)
    }

    /// `  `, `+ ` and `- ` prefixed lines.
    pub fn render(&self) -> String {
        let mut out = String::new();
        for line in &self.lines {
            out.push_str(match line.op {
                Op::Same => "  ",
                Op::Add => "+ ",
                Op::Remove => "- ",
            });
            out.push_str(&line.text);
            out.push('\n');
        }
        out
    }
}

/// A longest-common-subsequence line diff. It trims the common head and tail first and aligns the
/// middle only within a fixed cell budget, so the work is bounded for any input.
pub fn diff_lines(old: &str, new: &str) -> Diff {
    let a: Vec<&str> = old.lines().take(MAX_DIFF_LINES + 1).collect();
    let b: Vec<&str> = new.lines().take(MAX_DIFF_LINES + 1).collect();
    let mut truncated = a.len() > MAX_DIFF_LINES || b.len() > MAX_DIFF_LINES;
    let (a, b) = (
        &a[..a.len().min(MAX_DIFF_LINES)],
        &b[..b.len().min(MAX_DIFF_LINES)],
    );
    let head = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let tail = a[head..]
        .iter()
        .rev()
        .zip(b[head..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let (am, bm) = (&a[head..a.len() - tail], &b[head..b.len() - tail]);
    let line = |op, text: &&str| Line {
        op,
        text: (*text).to_owned(),
    };
    let mut lines: Vec<Line> = a[..head].iter().map(|t| line(Op::Same, t)).collect();
    if am.len().saturating_mul(bm.len()) <= MAX_DIFF_CELLS {
        let w = bm.len() + 1;
        let mut table = vec![0u32; (am.len() + 1) * w];
        for (i, x) in am.iter().enumerate().rev() {
            for (j, y) in bm.iter().enumerate().rev() {
                table[i * w + j] = if x == y {
                    table[(i + 1) * w + j + 1] + 1
                } else {
                    table[(i + 1) * w + j].max(table[i * w + j + 1])
                };
            }
        }
        let (mut i, mut j) = (0, 0);
        while i < am.len() || j < bm.len() {
            if i < am.len() && j < bm.len() && am[i] == bm[j] {
                lines.push(line(Op::Same, &am[i]));
                i += 1;
                j += 1;
            } else if j == bm.len()
                || (i < am.len() && table[(i + 1) * w + j] >= table[i * w + j + 1])
            {
                lines.push(line(Op::Remove, &am[i]));
                i += 1;
            } else {
                lines.push(line(Op::Add, &bm[j]));
                j += 1;
            }
        }
    } else {
        truncated = true;
        lines.extend(am.iter().map(|t| line(Op::Remove, t)));
        lines.extend(bm.iter().map(|t| line(Op::Add, t)));
    }
    lines.extend(a[a.len() - tail..].iter().map(|t| line(Op::Same, t)));
    Diff { lines, truncated }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn at(source: Source, path: &str, package: Option<&str>, contents: &str) -> RecipeFile {
        RecipeFile {
            path: path.into(),
            source,
            contents: contents.into(),
            package: package.map(str::to_owned),
        }
    }

    fn repo(name: &str, contents: &str) -> RecipeFile {
        at(
            Source::Repo,
            &format!(".smithers/recipes/{name}.recipe.json"),
            None,
            contents,
        )
    }

    fn pkg(base: &str, name: &str, contents: &str) -> RecipeFile {
        at(
            Source::Package,
            &format!("{base}/.smithers/recipes/{name}.recipe.json"),
            Some(base),
            contents,
        )
    }

    fn personal(name: &str, contents: &str) -> RecipeFile {
        at(
            Source::Personal,
            &format!("{name}.recipe.json"),
            None,
            contents,
        )
    }

    fn body(template: &str) -> String {
        json!({ "template": template }).to_string()
    }

    fn file_context(path: &str) -> Context {
        Context {
            active_file: Some(path.into()),
            ..Context::default()
        }
    }

    const REVIEW_API: &str = r#"{
        "title": "Review API",
        "params": [
            {"name": "target", "type": "binding", "binding": "activeFile", "required": true},
            {"name": "policy", "type": "enum", "options": ["default", "strict"], "default": "default"},
            {"name": "tests", "type": "bool"}
        ],
        "template": "Review {{target}} with the {{ policy }} policy. Tests: {{tests}}."
    }"#;

    #[test]
    fn goose_forms_bind_fresh_values_at_every_invocation() {
        let catalog = Catalog::load(&[repo("review-api", REVIEW_API)]);
        let mut on_a = catalog
            .open("/review-api", &file_context("src/a.rs"))
            .expect("opens");
        on_a.set("policy", ParamValue::Text("strict".into()))
            .expect("an option");
        assert_eq!(
            on_a.insert().as_deref(),
            Ok("Review src/a.rs with the strict policy. Tests: false.")
        );
        let on_b = catalog
            .open("/review-api", &file_context("src/b.rs"))
            .expect("opens");
        assert_eq!(
            on_b.insert().as_deref(),
            Ok("Review src/b.rs with the default policy. Tests: false.")
        );

        let mut blank = catalog
            .open("/review-api", &Context::default())
            .expect("opens");
        assert_eq!(blank.missing, ["target"]);
        assert_eq!(blank.blocked.as_deref(), Some("Fill in target."));
        assert!(blank.insert().is_err());
        assert!(
            blank
                .set("policy", ParamValue::Text("lenient".into()))
                .is_err()
        );
        assert!(blank.set("tests", ParamValue::Text("yes".into())).is_err());
        assert!(blank.set("unknown", ParamValue::Bool(true)).is_err());
        assert!(blank.set_json("tests", &json!(1)).is_err());
        blank.set_json("tests", &json!(true)).expect("a bool");
        blank.set_json("target", &json!("src/c.rs")).expect("text");
        assert_eq!(blank.blocked, None);
        assert_eq!(
            blank.insert().as_deref(),
            Ok("Review src/c.rs with the default policy. Tests: true.")
        );
        blank.clear("target");
        assert_eq!(blank.missing, ["target"]);
    }

    #[test]
    fn opencode_quoted_args_bind_in_a_package_and_the_override_diff_shows() {
        let repo_review = body("Review $ARGUMENTS.");
        let pkg_review =
            body("Focus on $1.\nSpeed: $2.\nRun !cargo test yourself.\nAll: $ARGUMENTS");
        let files = vec![
            repo("review", &repo_review),
            pkg("crates/ui", "review", &pkg_review),
        ];
        let catalog = Catalog::load(&files);
        let here = Context {
            location: Some("crates/ui/src/lib.rs".into()),
            ..Context::default()
        };
        let form = catalog
            .open(r#"/review "retry handling" fast"#, &here)
            .expect("opens");
        assert_eq!(form.args, ["retry handling", "fast"]);
        let draft = form.insert().expect("inserts");
        assert_eq!(
            draft,
            "Focus on retry handling.\nSpeed: fast.\nRun !cargo test yourself.\nAll: \"retry handling\" fast"
        );
        assert_eq!(form.plan.root.badge, "Package");
        assert_eq!(
            form.plan
                .shadowed
                .iter()
                .map(|s| s.path.as_str())
                .collect::<Vec<_>>(),
            [".smithers/recipes/review.recipe.json"]
        );
        let diff = catalog
            .override_diff("review", here.location.as_deref())
            .expect("a diff");
        assert_eq!(diff.render(), format!("- {repo_review}\n+ {pkg_review}\n"));
        let outside = catalog
            .open("/review x", &Context::default())
            .and_then(|f| f.insert());
        assert_eq!(outside.as_deref(), Ok("Review x."));
        assert!(catalog.override_diff("review", None).is_none());

        let mut edited = files.clone();
        edited[1].contents = pkg_review.replace("Focus on", "Look at");
        let reloaded = Catalog::load(&edited);
        assert_ne!(reloaded.fingerprint, catalog.fingerprint);
        assert!(!form.is_stale(&catalog, here.location.as_deref()));
        assert!(form.is_stale(&reloaded, here.location.as_deref()));
        let fresh = reloaded
            .open(r#"/review "retry handling" fast"#, &here)
            .and_then(|f| f.insert())
            .expect("inserts");
        assert!(fresh.starts_with("Look at retry handling."));
        assert!(
            draft.starts_with("Focus on retry handling."),
            "an earlier draft never changes"
        );
    }

    #[test]
    fn windsurf_includes_preview_with_badges_and_cycles_disable_insert() {
        let ship = r#"{"include": ["test"], "template": "Ship it."}"#;
        let catalog = Catalog::load(&[
            repo("ship", ship),
            personal("test", &body("Run the tests.")),
        ]);
        let plan = catalog.plan("ship", None).expect("ship");
        assert_eq!(
            (
                plan.root.badge,
                plan.root.children[0].name.as_str(),
                plan.root.children[0].badge
            ),
            ("Repo", "test", "Personal")
        );
        let form = Form::new(plan, &Context::default(), None);
        assert_eq!(form.insert().as_deref(), Ok("Run the tests.\n\nShip it."));

        let looped = r#"{"include": ["ship"], "template": "Run the tests."}"#;
        let cyclic = Catalog::load(&[repo("ship", ship), personal("test", looped)]);
        let form = cyclic.open("/ship", &Context::default()).expect("opens");
        assert_eq!(form.blocked.as_deref(), Some("ship → test → ship"));
        assert!(form.insert().is_err());
        assert!(form.plan.root.children[0].children[0].repeated);

        let missing = Catalog::load(&[repo("ship", ship)])
            .open("/ship", &Context::default())
            .expect("opens");
        assert_eq!(
            missing.blocked.as_deref(),
            Some("ship includes test, which is not defined here.")
        );
    }

    #[test]
    fn includes_nest_to_depth_eight_and_no_deeper() {
        let files: Vec<RecipeFile> = (0..=9)
            .map(|i| {
                let include: Vec<String> = if i < 9 {
                    vec![format!("r{}", i + 1)]
                } else {
                    Vec::new()
                };
                repo(
                    &format!("r{i}"),
                    &json!({ "include": include, "template": format!("step {i}") }).to_string(),
                )
            })
            .collect();
        let catalog = Catalog::load(&files);
        let deep = catalog.plan("r1", None).expect("r1");
        assert!(deep.blockers.is_empty());
        let draft = Form::new(deep, &Context::default(), None)
            .insert()
            .expect("inserts");
        assert!(draft.starts_with("step 9\n\nstep 8") && draft.ends_with("step 1"));
        let too_deep = catalog.plan("r0", None).expect("r0");
        assert_eq!(too_deep.blockers.len(), 1);
        assert!(too_deep.blockers[0].starts_with("Includes nest deeper than 8: r0 → r1 → "));
        assert!(too_deep.blockers[0].ends_with("r8 → r9"));
    }

    #[test]
    fn diamond_includes_expand_once_and_param_types_must_agree() {
        let c = json!({"params": [{"name": "n", "type": "text", "required": true}], "template": "c {{n}}"}).to_string();
        let files = [
            repo("all", r#"{"include": ["a", "b"], "template": "all"}"#),
            repo("a", r#"{"include": ["c"], "template": "a"}"#),
            repo("b", r#"{"include": ["c"], "template": "b"}"#),
            repo("c", &c),
        ];
        let catalog = Catalog::load(&files);
        let mut form = catalog.open("/all", &Context::default()).expect("opens");
        assert_eq!(form.missing, ["n"]);
        form.set("n", ParamValue::Text("hi".into())).expect("text");
        assert_eq!(form.insert().as_deref(), Ok("c hi\n\na\n\nb\n\nall"));
        assert!(form.plan.root.children[1].children[0].repeated);

        let mut conflicting = files.to_vec();
        conflicting[2] = repo(
            "b",
            r#"{"include": ["c"], "params": [{"name": "n", "type": "bool"}], "template": "b {{n}}"}"#,
        );
        let form = Catalog::load(&conflicting)
            .open("/all", &Context::default())
            .expect("opens");
        assert_eq!(
            form.plan.blockers,
            ["Param n has one type in c and another in b."]
        );
    }

    #[test]
    fn includes_agree_on_each_param_and_keep_it_required() {
        let ship = json!({"include": ["deploy"], "params": [{"name": "env", "type": "text"}], "template": "Ship {{env}}"});
        let deploy = json!({"params": [{"name": "env", "type": "text", "required": true}], "template": "Deploy {{env}}"});
        let catalog = Catalog::load(&[
            repo("ship", &ship.to_string()),
            repo("deploy", &deploy.to_string()),
        ]);
        let mut form = catalog.open("/ship", &Context::default()).expect("opens");
        assert!(form.plan.blockers.is_empty());
        assert_eq!(form.missing, ["env"], "the include still requires env");
        assert_eq!(form.blocked.as_deref(), Some("Fill in env."));
        assert!(form.insert().is_err());
        form.set("env", ParamValue::Text("prod".into()))
            .expect("text");
        assert_eq!(form.insert().as_deref(), Ok("Deploy prod\n\nShip prod"));

        let blockers = |parent: Value, child: Value| {
            let files = [
                repo("parent", &parent.to_string()),
                repo("child", &child.to_string()),
            ];
            let form = Catalog::load(&files)
                .open("/parent", &Context::default())
                .expect("opens");
            assert_eq!(form.insert().is_err(), !form.plan.blockers.is_empty());
            form.plan.blockers
        };
        let write = json!({"include": ["child"], "params": [{"name": "mode", "type": "enum", "options": ["write"], "default": "write"}], "template": "{{mode}}"});
        let read = json!({"params": [{"name": "mode", "type": "enum", "options": ["read"], "required": true}], "template": "{{mode}}"});
        assert_eq!(
            blockers(write, read),
            ["Param mode offers different options in parent and child."]
        );

        let ab = json!({"include": ["child"], "params": [{"name": "mode", "type": "enum", "options": ["a", "b"], "default": "a"}], "template": "{{mode}}"});
        let ba = json!({"params": [{"name": "mode", "type": "enum", "options": ["b", "a"]}], "template": "{{mode}}"});
        assert!(
            blockers(ab, ba).is_empty(),
            "the same options in another order agree"
        );

        let file = json!({"include": ["child"], "params": [{"name": "target", "type": "binding", "binding": "activeFile"}], "template": "{{target}}"});
        let selection = json!({"params": [{"name": "target", "type": "binding", "binding": "selection", "required": true}], "template": "{{target}}"});
        assert_eq!(
            blockers(file, selection),
            ["Param target reads the active file in parent and the selection in child."]
        );
    }

    #[test]
    fn a_large_repository_never_crowds_out_personal_or_built_in_recipes() {
        let mut files: Vec<RecipeFile> = (0..=MAX_FILES)
            .map(|i| repo(&format!("r{i:03}"), &body("x")))
            .collect();
        files.push(personal("mine", &body("mine")));
        files.push(at(
            Source::BuiltIn,
            "studio.recipe.json",
            None,
            &body("studio"),
        ));
        let catalog = Catalog::load(&files);
        assert_eq!(
            catalog
                .definitions
                .iter()
                .filter(|d| d.source == Source::Repo)
                .count(),
            MAX_FILES
        );
        assert_eq!(
            catalog.resolve("mine", None).map(|d| d.source),
            Some(Source::Personal)
        );
        assert_eq!(
            catalog.resolve("studio", None).map(|d| d.source),
            Some(Source::BuiltIn)
        );
        let said: Vec<&str> = catalog
            .problems
            .iter()
            .map(|p| p.message.as_str())
            .collect();
        assert_eq!(
            said,
            [format!("Only the first {MAX_FILES} Repo recipes are read.")]
        );
    }

    #[test]
    fn nearer_definitions_win_and_the_rest_are_listed() {
        let files = [
            at(Source::BuiltIn, "fix.recipe.json", None, &body("built-in")),
            personal("fix", &body("personal")),
            repo("fix", &body("repo")),
            pkg("crates", "fix", &body("crates")),
            pkg("crates/ui", "fix", &body("ui")),
        ];
        let catalog = Catalog::load(&files);
        let draft_at = |location: Option<&str>| {
            let context = Context {
                location: location.map(str::to_owned),
                ..Context::default()
            };
            catalog.open("/fix", &context).and_then(|f| f.insert())
        };
        assert_eq!(draft_at(Some("crates/ui/src/lib.rs")).as_deref(), Ok("ui"));
        assert_eq!(draft_at(Some("./crates/ui/")).as_deref(), Ok("ui"));
        assert_eq!(draft_at(Some("crates/api")).as_deref(), Ok("crates"));
        assert_eq!(draft_at(Some("crates-extra/x")).as_deref(), Ok("repo"));
        assert_eq!(draft_at(Some("../crates/ui")).as_deref(), Ok("repo"));
        assert_eq!(draft_at(None).as_deref(), Ok("repo"));
        assert_eq!(
            Catalog::load(&files[..2])
                .open("/fix", &Context::default())
                .and_then(|f| f.insert())
                .as_deref(),
            Ok("personal")
        );
        let list = catalog.list(Some("crates/ui"));
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].path, "crates/ui/.smithers/recipes/fix.recipe.json");
        let badges: Vec<&str> = list[0].shadowed.iter().map(|s| s.badge).collect();
        assert_eq!(badges, ["Package", "Repo", "Personal", "Built-in"]);
        assert!(catalog.open("/nope", &Context::default()).is_err());
    }

    #[test]
    fn values_are_never_expanded_again() {
        let contents = json!({
            "params": [{"name": "note", "type": "text"}],
            "template": "{{note}} $10 {{ not a name }} {{x $ARGS $"
        });
        let catalog = Catalog::load(&[repo("lit", &contents.to_string())]);
        let mut form = catalog
            .open("/lit first", &Context::default())
            .expect("opens");
        form.set("note", ParamValue::Text("{{note}} $1 $ARGUMENTS".into()))
            .expect("text");
        assert_eq!(
            form.insert().as_deref(),
            Ok("{{note}} $1 $ARGUMENTS first0 {{ not a name }} {{x $ARGS $")
        );
    }

    #[test]
    fn an_empty_value_leaves_no_double_space_and_touches_nothing_else() {
        let contents = json!({
            "params": [{"name": "a", "type": "text"}, {"name": "b", "type": "text"}],
            "template": "Review {{a}} for {{b}}.\n\n  Two  spaces {{a}} $ARGUMENTS"
        });
        let catalog = Catalog::load(&[repo("gap", &contents.to_string())]);
        let mut form = catalog.open("/gap", &Context::default()).expect("opens");
        assert_eq!(
            form.insert().as_deref(),
            Ok("Review for .\n\n  Two  spaces"),
            "each empty value takes one space"
        );
        form.set("a", ParamValue::Text(" x ".into())).expect("text");
        form.set("b", ParamValue::Text("speed".into()))
            .expect("text");
        assert_eq!(
            form.insert().as_deref(),
            Ok("Review  x  for speed.\n\n  Two  spaces  x "),
            "a value keeps its own spaces, and only the empty arguments go"
        );
    }

    #[test]
    fn expansion_stops_at_64_kb() {
        let contents = json!({"params": [{"name": "v", "type": "text"}], "template": "{{v}}{{v}}{{v}}{{v}}{{v}}"});
        let catalog = Catalog::load(&[repo("big", &contents.to_string())]);
        let mut form = catalog.open("/big", &Context::default()).expect("opens");
        assert!(
            form.set("v", ParamValue::Text("x".repeat(MAX_VALUE + 1)))
                .is_err()
        );
        form.set("v", ParamValue::Text("x".repeat(MAX_VALUE)))
            .expect("fits one value");
        assert_eq!(form.insert(), Err("The recipe expands past 64 KB.".into()));
        let huge = Context {
            selection: Some("y".repeat(MAX_VALUE + 1)),
            ..Context::default()
        };
        let bound = Catalog::load(&[repo(
            "sel",
            r#"{"params": [{"name": "s", "type": "binding", "binding": "selection", "required": true}], "template": "{{s}}"}"#,
        )]);
        assert_eq!(bound.open("/sel", &huge).expect("opens").missing, ["s"]);
    }

    #[test]
    fn malformed_files_become_problems() {
        let catalog = Catalog::load(&[
            repo("ok", &body("fine")),
            at(
                Source::Repo,
                ".smithers/recipes/nested/ok.recipe.json",
                None,
                &body("again"),
            ),
            repo(
                "typo",
                r#"{"params": [{"name": "name", "type": "text"}], "template": "Hi {{nmae}}"}"#,
            ),
            repo(
                "kind",
                r#"{"params": [{"name": "x", "type": "number"}], "template": "x"}"#,
            ),
            repo(
                "opts",
                r#"{"params": [{"name": "x", "type": "text", "options": ["a"]}], "template": "x"}"#,
            ),
            repo(
                "enum",
                r#"{"params": [{"name": "x", "type": "enum", "options": ["a"], "default": "b"}], "template": "x"}"#,
            ),
            repo("empty", r#"{"title": "nothing"}"#),
            repo("Bad", &body("x")),
            at(Source::Personal, "../escape.recipe.json", None, &body("x")),
            at(
                Source::Package,
                "crates/ui/.smithers/recipes/p.recipe.json",
                None,
                &body("x"),
            ),
            at(
                Source::Package,
                "crates/ui/.smithers/recipes/p.recipe.json",
                Some("crates/api"),
                &body("x"),
            ),
            at(Source::Repo, ".smithers/recipes/x.json", None, &body("x")),
            repo("huge", &" ".repeat(MAX_FILE + 1)),
        ]);
        assert_eq!(catalog.definitions.len(), 1);
        assert_eq!(catalog.problems.len(), 12);
        assert!(catalog.problems.iter().any(|p| {
            p.message
                .contains("uses {{nmae}} but declares no param nmae")
        }));
    }

    #[test]
    fn arguments_split_on_quotes_without_interpolation() {
        let args = split_args(r#"a "b c" 'd "e"' f"g h"i "" "x\"y\\z" $HOME \n"#).expect("splits");
        assert_eq!(
            args,
            [
                "a", "b c", "d \"e\"", "fg hi", "", "x\"y\\z", "$HOME", "\\n"
            ]
        );
        assert!(split_args("\"open").is_err());
        assert!(split_args("'open").is_err());
        assert!(split_args(&"a ".repeat(MAX_ARGS + 2)).is_err());
        assert_eq!(
            split_args(&["a"; MAX_ARGS].join(" ")).map(|a| a.len()),
            Ok(MAX_ARGS)
        );
        assert!(
            split_args(&["a"; MAX_ARGS + 1].join(" ")).is_err(),
            "the last word counts too"
        );
        assert_eq!(Invocation::parse("/review").map(|i| i.args.len()), Ok(0));
        assert!(Invocation::parse("review").is_err());
        assert!(Invocation::parse("/Review").is_err());
        assert_eq!(
            Invocation::parse("/fix\t 'a b'").map(|i| i.arguments),
            Ok("'a b'".into())
        );
    }

    #[test]
    fn recipes_round_trip_as_json() {
        let recipe = Recipe::parse(REVIEW_API).expect("valid");
        let text = serde_json::to_string(&recipe).expect("serializes");
        assert_eq!(Recipe::parse(&text), Ok(recipe));
        let binding_default = r#"{"params": [{"name": "s", "type": "binding", "binding": "selection", "default": "x"}], "template": "{{s}}"}"#;
        assert!(Recipe::parse(binding_default).is_err());
    }

    #[test]
    fn line_diffs_align_and_stay_bounded() {
        let d = diff_lines("a\nb\nc\nd", "a\nx\nc\nd\ne");
        assert_eq!(d.render(), "  a\n- b\n+ x\n  c\n  d\n+ e\n");
        assert!(d.changed() && !d.truncated);
        assert!(!diff_lines("same\n", "same").changed());
        let lines = |p: &str| {
            (0..600)
                .map(|i| format!("{p}{i}"))
                .collect::<Vec<_>>()
                .join("\n")
        };
        let wide = diff_lines(&lines("o"), &lines("n"));
        assert!(wide.truncated);
        assert_eq!(wide.lines.len(), 1200);
        let long = "z\n".repeat(MAX_DIFF_LINES + 500);
        let capped = diff_lines(&long, &long);
        assert!(capped.truncated);
        assert_eq!(capped.lines.len(), MAX_DIFF_LINES);
    }

    #[test]
    fn the_page_opens_forms_from_json() {
        let files = json!([
            {"path": ".smithers/recipes/review-api.recipe.json", "source": "repo", "contents": REVIEW_API},
            {"path": "x.recipe.json", "source": "somewhere", "contents": "{}"},
        ]);
        let catalog = Catalog::from_json(&files);
        assert_eq!(catalog.definitions.len(), 1);
        assert_eq!(catalog.problems[0].path, "#1");
        let form = catalog
            .open_json(&json!({"line": "/review-api", "context": {"activeFile": "src/z.rs"}}))
            .expect("opens");
        assert_eq!(
            form.insert().as_deref(),
            Ok("Review src/z.rs with the default policy. Tests: false.")
        );
        let view = serde_json::to_value(&form).expect("serializes");
        assert_eq!(view["plan"]["params"][0]["type"], "binding");
        assert_eq!(view["plan"]["root"]["badge"], "Repo");
        assert!(view["blocked"].is_null());
        assert!(catalog.open_json(&json!({"context": {}})).is_err());
        assert!(
            catalog
                .open_json(&json!({"line": "/review-api", "context": {"activeFile": 3}}))
                .is_err()
        );
    }
}
