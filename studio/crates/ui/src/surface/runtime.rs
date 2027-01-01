//! The state of every open Surface instance in one window.
//!
//! Committed state has a revision. A binding that only changes local state commits at once. A
//! binding that ends in a flow keeps its local steps as an optimistic overlay until the flow
//! settles: success replays them and applies the flow's patch, failure applies the failure patch
//! to the committed state, so the optimistic change rolls back. Either way the result must apply
//! cleanly and fit the schema, or nothing changes.
//!
//! While a flow of an instance runs, its version stays open: a new version waits for it, and a
//! binding whose event names a position, such as a card of a board or a cell of a grid, is refused,
//! because the settled flow may put something else at that position.

use std::collections::HashMap;
use std::rc::Rc;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::expr::{Fault, Fuel, Outcome, Scope, eval, text, truthy};
use super::ir::{Bundle, Step, Studio};
use super::reduce::{self, Local};

/// The committed state of one instance, as the port stores it.
#[derive(Clone, Debug, PartialEq)]
pub struct Stored {
    pub surface: String,
    pub schema_version: u32,
    pub rev: u64,
    /// Counts bindings that started a flow. It never goes back, so execution ids stay unique.
    pub seq: u64,
    pub value: Value,
}

/// `sha256(instance, baseRevision, eventSeq)`. The host runner computes the same digest.
pub fn execution_id(instance: &str, base: u64, seq: u64) -> String {
    let digest = Sha256::digest(format!("{instance}\n{base}\n{seq}").as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// One flow request for the port.
#[derive(Clone, Debug, PartialEq)]
pub struct Call {
    pub execution: String,
    pub instance: String,
    pub surface: String,
    pub hash: String,
    pub flow: String,
    pub base: u64,
    pub seq: u64,
    pub input: Value,
    /// The repository of the place. The native app resolves its checkout from its own settings.
    pub repo: Option<String>,
    /// The open task's summary, present only with the task.read grant.
    pub task: Value,
}

/// Where a binding ran: its instance and the task and repository that were open when it started.
/// A Studio action runs only while that same place is open, so an action that waited for a flow
/// never writes into, opens for or chooses for another task.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Destination {
    pub instance: String,
    pub task: Option<String>,
    pub root: Option<String>,
}

impl Destination {
    fn of(instance: &str, context: &Value) -> Self {
        let named = |key: &str| context.get(key).and_then(Value::as_str).map(str::to_owned);
        Self {
            instance: instance.to_owned(),
            task: named("focusedItem"),
            root: named("root"),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Effect {
    Save {
        instance: String,
        stored: Stored,
    },
    Call(Call),
    /// A Studio action with its evaluated argument, a path, a text, a target or nothing, and the
    /// place where its binding started.
    Studio(Studio, Value, Destination),
    Notice(String),
}

/// A running flow and everything that its questions need, captured when it started. A question
/// that arrives later names this instance, repository and version, wherever the person is then.
#[derive(Clone, Debug)]
pub struct Pending {
    pub execution: String,
    pub instance: String,
    pub flow: String,
    pub hash: String,
    pub base: u64,
    /// The repository that the call named. A command runs there or nowhere.
    pub repo: Option<String>,
    /// The title and version of the Surface that started the flow.
    pub surface: String,
    pub version: String,
    /// Set after the runner was lost, until the call is sent again.
    pub waiting: bool,
    locals: Vec<Local>,
    event: Value,
    context: Value,
}

/// A binding that waits for the running flow of its instance. Its event names no position, so it
/// means the same after the flow settles, and it runs then on the same version.
#[derive(Clone, Debug)]
struct Queued {
    steps: Vec<Step>,
    event: Value,
    context: Value,
    preview: bool,
}

const MAX_QUEUED: usize = 64;

/// Keys of Studio's own events that name a place in the state by its position: a row of a list or
/// table, a card of a board or a cell of a grid.
const POSITIONS: [&str; 8] = [
    "index",
    "lane",
    "fromLane",
    "fromIndex",
    "toLane",
    "toIndex",
    "row",
    "column",
];

fn names_a_position(event: &Value) -> bool {
    event
        .as_object()
        .is_some_and(|members| POSITIONS.iter().any(|key| members.contains_key(*key)))
}

/// Studio actions that Preview runs: moving between tabs and focus. Opening a shell or a file,
/// writing the request, stashing a prompt or saving a choice waits until the person installs.
fn previewable(action: &Studio) -> bool {
    matches!(action, Studio::FocusPart { target } if target != "part:terminal" && target != "part:editor")
}

struct Instance {
    bundle: Rc<Bundle>,
    stored: Stored,
    pending: Vec<Pending>,
    queued: Vec<Queued>,
    shown: Value,
}

/// True when a binding can change state. Bindings that only use Studio actions never wait.
fn touches_state(steps: &[Step]) -> bool {
    steps.iter().any(|s| !matches!(s, Step::Studio(_)))
}

fn flow_title(bundle: &Bundle, flow: &str) -> String {
    bundle
        .flows
        .get(flow)
        .map_or_else(|| flow.to_owned(), |f| f.title.clone())
}

fn oversized(value: &Value) -> bool {
    reduce::larger_than(value, reduce::MAX_STATE)
}

fn too_deep(value: &Value) -> bool {
    reduce::deeper_than(value, reduce::MAX_NESTING)
}

impl Instance {
    fn recompute(&mut self) {
        let mut value = self.stored.value.clone();
        for p in &self.pending {
            let mut next = value.clone();
            let mut fuel = Fuel::default();
            if p.locals
                .iter()
                .all(|op| reduce::apply(op, &mut next, &p.event, &p.context, &mut fuel).is_ok())
            {
                value = next;
            }
        }
        self.shown = value;
    }

    fn fits(&self, value: &Value) -> Outcome<()> {
        if too_deep(value) {
            return Err(Fault(
                "The surface state would nest deeper than 64 levels.".into(),
            ));
        }
        if oversized(value) {
            return Err(Fault("The surface state would grow beyond 256 KiB.".into()));
        }
        match reduce::check(&self.bundle.manifest.schema, value).first() {
            Some(m) => Err(Fault(format!("{} Nothing changed.", m.message))),
            None => Ok(()),
        }
    }
}

#[derive(Default)]
pub struct Engine {
    instances: HashMap<String, Instance>,
}

#[derive(Default)]
struct Ran {
    locals: Vec<Local>,
    studio: Vec<(Studio, Value)>,
    flow: Option<(String, Value)>,
}

/// `before` is the state that the person saw when the binding started. A flow's input reads it,
/// so a failure patch can name the places that the optimistic steps moved things from.
fn run(
    steps: &[Step],
    working: &mut Value,
    before: &Value,
    event: &Value,
    context: &Value,
    fuel: &mut Fuel,
    ran: &mut Ran,
) -> Outcome<()> {
    for step in steps {
        match step {
            Step::Local(op) => {
                reduce::apply(op, working, event, context, fuel)?;
                ran.locals.push(op.clone());
            }
            Step::When {
                test,
                then,
                otherwise,
            } => {
                let hit = truthy(&eval(test, Scope::new(working, event, context), fuel)?);
                run(
                    if hit { then } else { otherwise },
                    working,
                    before,
                    event,
                    context,
                    fuel,
                    ran,
                )?;
            }
            Step::Studio(action) => {
                let scope = Scope::new(working, event, context);
                let argument = match action {
                    Studio::OpenFile { path } | Studio::MentionFile { path } => {
                        Value::String(text(&eval(path, scope, fuel)?))
                    }
                    Studio::SendToComposer { text: words } => {
                        Value::String(text(&eval(words, scope, fuel)?))
                    }
                    Studio::FocusPart { target } => Value::String(target.clone()),
                    Studio::SwitchSurface { id } => Value::String(id.clone()),
                    _ => Value::Null,
                };
                ran.studio.push((action.clone(), argument));
            }
            Step::Flow { name, input } => {
                let input = eval(input, Scope::new(before, event, context), fuel)?;
                ran.flow = Some((name.clone(), input));
            }
        }
    }
    Ok(())
}

impl Engine {
    pub fn is_open(&self, instance: &str) -> bool {
        self.instances.contains_key(instance)
    }

    pub fn bundle(&self, instance: &str) -> Option<&Rc<Bundle>> {
        self.instances.get(instance).map(|i| &i.bundle)
    }

    /// What the views draw: committed state plus every optimistic overlay.
    pub fn view(&self, instance: &str) -> Option<&Value> {
        self.instances.get(instance).map(|i| &i.shown)
    }

    pub fn stored(&self, instance: &str) -> Option<&Stored> {
        self.instances.get(instance).map(|i| &i.stored)
    }

    pub fn pending(&self) -> impl Iterator<Item = &Pending> {
        self.instances.values().flat_map(|i| i.pending.iter())
    }

    pub fn running(&self, instance: &str) -> usize {
        self.instances.get(instance).map_or(0, |i| i.pending.len())
    }

    pub fn forget(&mut self, instance: &str) {
        self.instances.remove(instance);
    }

    /// Closes every instance that `closes` names, with its running flows. Returns those flows, so
    /// the caller can decline their questions. A later answer for them changes nothing.
    pub fn forget_where(&mut self, closes: impl Fn(&str, &Bundle) -> bool) -> Vec<Pending> {
        let gone: Vec<String> = self
            .instances
            .iter()
            .filter(|(id, open)| closes(id, &open.bundle))
            .map(|(id, _)| id.clone())
            .collect();
        gone.iter()
            .filter_map(|id| self.instances.remove(id))
            .flat_map(|open| open.pending)
            .collect()
    }

    /// Opens an instance from saved state, migrating it when its schema is older.
    /// An error leaves nothing open, so the caller keeps the previous bundle.
    pub fn open(
        &mut self,
        instance: &str,
        bundle: Rc<Bundle>,
        saved: Option<Stored>,
    ) -> Result<Vec<Effect>, String> {
        if let Some(open) = self.instances.get(instance) {
            if open.bundle.hash == bundle.hash {
                return Ok(Vec::new());
            }
            // A running flow settles on the version that started it, never on a replacement.
            if !open.pending.is_empty() {
                return Err(format!(
                    "{} is still running a flow.",
                    open.bundle.manifest.title
                ));
            }
        }
        let manifest = &bundle.manifest;
        let same = |s: &Stored| s.surface == manifest.id;
        // What this window holds is newest. Saved state counts only when the window has none.
        let current = self
            .instances
            .get(instance)
            .map(|i| i.stored.clone())
            .filter(same);
        let base = current.or_else(|| saved.filter(same));
        let start = || Stored {
            surface: manifest.id.clone(),
            schema_version: manifest.schema_version,
            rev: 0,
            seq: 0,
            value: manifest.initial.clone(),
        };
        let mut effects = Vec::new();
        let stored = match base {
            None => start(),
            Some(s) if s.schema_version == manifest.schema_version => s,
            Some(s) if s.schema_version < manifest.schema_version => {
                let migrated = migrate(&bundle, &s)?;
                effects.push(Effect::Save {
                    instance: instance.to_owned(),
                    stored: migrated.clone(),
                });
                migrated
            }
            Some(_) => {
                return Err("The saved state comes from a newer version of this surface.".into());
            }
        };
        if too_deep(&stored.value) {
            return Err("The saved state nests deeper than 64 levels.".into());
        }
        if oversized(&stored.value) {
            return Err("The saved state is larger than 256 KiB.".into());
        }
        let mismatch = reduce::check(&manifest.schema, &stored.value);
        let stored = match mismatch.first() {
            None => stored,
            Some(m) if stored.rev == 0 => return Err(m.message.clone()),
            Some(m) => {
                return Err(format!(
                    "The saved state no longer fits the schema at {}. {}",
                    m.pointer, m.message
                ));
            }
        };
        let mut open = Instance {
            bundle,
            shown: stored.value.clone(),
            stored,
            pending: Vec::new(),
            queued: Vec::new(),
        };
        open.recompute();
        self.instances.insert(instance.to_owned(), open);
        Ok(effects)
    }

    /// Runs a binding. `preview` refuses every flow, which then rolls back the binding, and every
    /// Studio action that reaches beyond the layout.
    pub fn dispatch(
        &mut self,
        instance: &str,
        steps: &[Step],
        event: &Value,
        context: &Value,
        preview: bool,
    ) -> Vec<Effect> {
        let Some(open) = self.instances.get_mut(instance) else {
            return vec![Effect::Notice("This surface is not open.".into())];
        };
        if !open.pending.is_empty() && touches_state(steps) {
            let title = flow_title(&open.bundle, &open.pending[0].flow);
            if names_a_position(event) {
                return vec![Effect::Notice(format!(
                    "“{title}” is still running. Try again when it ends, so your change lands where you see it."
                ))];
            }
            if open.queued.len() >= MAX_QUEUED {
                return vec![Effect::Notice(
                    "Too many actions wait for the running flow. Try again when it ends.".into(),
                )];
            }
            open.queued.push(Queued {
                steps: steps.to_vec(),
                event: event.clone(),
                context: context.clone(),
                preview,
            });
            return vec![Effect::Notice(format!(
                "Waiting for “{title}” to finish. Your action runs next."
            ))];
        }
        let mut working = open.shown.clone();
        let mut fuel = Fuel::default();
        let mut ran = Ran::default();
        if let Err(fault) = run(
            steps,
            &mut working,
            &open.shown,
            event,
            context,
            &mut fuel,
            &mut ran,
        ) {
            return vec![Effect::Notice(fault.0)];
        }
        if let Err(fault) = open.fits(&working) {
            return vec![Effect::Notice(fault.0)];
        }
        let mut effects = Vec::new();
        match ran.flow {
            None => {
                // Nothing runs, so what the person saw is the committed state.
                if !ran.locals.is_empty() && working != open.stored.value {
                    open.stored.value = working;
                    open.stored.rev += 1;
                    open.recompute();
                    effects.push(Effect::Save {
                        instance: instance.to_owned(),
                        stored: open.stored.clone(),
                    });
                }
            }
            Some((flow, input)) => {
                let title = flow_title(&open.bundle, &flow);
                if preview {
                    return vec![Effect::Notice(format!(
                        "“{title}” is not granted in Preview. Install the surface to run it."
                    ))];
                }
                open.stored.seq += 1;
                let base = open.stored.rev;
                let seq = open.stored.seq;
                let execution = execution_id(instance, base, seq);
                let repo = context
                    .get("root")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let manifest = &open.bundle.manifest;
                open.pending.push(Pending {
                    execution: execution.clone(),
                    instance: instance.to_owned(),
                    flow: flow.clone(),
                    hash: open.bundle.hash.clone(),
                    base,
                    repo: repo.clone(),
                    surface: manifest.title.clone(),
                    version: manifest.version.clone(),
                    waiting: false,
                    locals: ran.locals,
                    event: event.clone(),
                    context: context.clone(),
                });
                open.recompute();
                // The port keeps this save before it sends the call, so no id is ever used twice.
                effects.push(Effect::Save {
                    instance: instance.to_owned(),
                    stored: open.stored.clone(),
                });
                effects.push(Effect::Call(Call {
                    execution,
                    instance: instance.to_owned(),
                    surface: open.bundle.manifest.id.clone(),
                    hash: open.bundle.hash.clone(),
                    flow,
                    base,
                    seq,
                    input,
                    repo,
                    task: context.get("task").cloned().unwrap_or(Value::Null),
                }));
            }
        }
        let mut refused = false;
        let destination = Destination::of(instance, context);
        for (action, argument) in ran.studio {
            if preview && !previewable(&action) {
                refused = true;
            } else {
                effects.push(Effect::Studio(action, argument, destination.clone()));
            }
        }
        if refused {
            effects.push(Effect::Notice(
                "Preview does not open files or terminals, change your request or save choices. Install the layout to use them."
                    .into(),
            ));
        }
        effects
    }

    /// Applies the answer of a flow. Unknown executions are ignored, so a replay is harmless.
    pub fn settle(
        &mut self,
        execution: &str,
        ok: bool,
        patch: &[Value],
        reason: Option<&str>,
    ) -> Vec<Effect> {
        let Some((instance, open)) = self
            .instances
            .iter_mut()
            .find(|(_, i)| i.pending.iter().any(|p| p.execution == execution))
        else {
            return Vec::new();
        };
        let index = open
            .pending
            .iter()
            .position(|p| p.execution == execution)
            .unwrap_or_default();
        let pending = open.pending.remove(index);
        let title = flow_title(&open.bundle, &pending.flow);
        let mut fuel = Fuel::default();
        let result = (|| -> Outcome<Value> {
            let mut next = open.stored.value.clone();
            if ok {
                for op in &pending.locals {
                    reduce::apply(op, &mut next, &pending.event, &pending.context, &mut fuel)?;
                }
            }
            let next = reduce::patch(&next, patch)?;
            open.fits(&next)?;
            Ok(next)
        })();
        let mut effects = Vec::new();
        match result {
            Ok(next) => {
                if next != open.stored.value {
                    open.stored.value = next;
                    open.stored.rev += 1;
                    effects.push(Effect::Save {
                        instance: instance.clone(),
                        stored: open.stored.clone(),
                    });
                }
            }
            Err(fault) => effects.push(Effect::Notice(format!(
                "{title}: {} Nothing was applied.",
                fault.0
            ))),
        }
        open.recompute();
        if !ok {
            let why = reason
                .filter(|r| !r.trim().is_empty())
                .unwrap_or("The flow did not finish.");
            effects.push(Effect::Notice(format!("{title}: {why}")));
        }
        // Bindings that waited run now, in order. One that starts a flow makes the rest wait again.
        if open.pending.is_empty() && !open.queued.is_empty() {
            let (instance, queued) = (instance.clone(), std::mem::take(&mut open.queued));
            for q in queued {
                effects.extend(self.dispatch(&instance, &q.steps, &q.event, &q.context, q.preview));
            }
        }
        effects
    }

    /// Bindings that wait for a running flow, for the page to show.
    pub fn waiting(&self, instance: &str) -> usize {
        self.instances.get(instance).map_or(0, |i| i.queued.len())
    }

    /// Marks every running call as waiting for the runner to come back.
    pub fn lost(&mut self) {
        for open in self.instances.values_mut() {
            for p in &mut open.pending {
                p.waiting = true;
            }
        }
    }

    pub fn resent(&mut self) {
        for open in self.instances.values_mut() {
            for p in &mut open.pending {
                p.waiting = false;
            }
        }
    }
}

/// Runs the manifest's `migrate` steps on saved state with `{from, to}` as the event.
pub fn migrate(bundle: &Bundle, saved: &Stored) -> Result<Stored, String> {
    let manifest = &bundle.manifest;
    let event = json!({ "from": saved.schema_version, "to": manifest.schema_version });
    let mut value = saved.value.clone();
    let mut fuel = Fuel::default();
    let mut ran = Ran::default();
    let before = value.clone();
    run(
        &manifest.migrate,
        &mut value,
        &before,
        &event,
        &Value::Null,
        &mut fuel,
        &mut ran,
    )
    .map_err(|fault| format!("The migration stopped: {}", fault.0))?;
    if too_deep(&value) {
        return Err("After migration the state nests deeper than 64 levels.".into());
    }
    if oversized(&value) {
        return Err("After migration the state is larger than 256 KiB.".into());
    }
    if let Some(m) = reduce::check(&manifest.schema, &value).first() {
        return Err(format!(
            "After migration the state does not fit at {}. {}",
            m.pointer, m.message
        ));
    }
    Ok(Stored {
        surface: saved.surface.clone(),
        schema_version: manifest.schema_version,
        rev: saved.rev + 1,
        seq: saved.seq,
        value,
    })
}
