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
//!
//! State can reach 256 KiB, so the engine copies it only where a change needs a copy of its own:
//! once to work on and once for the save. Drawing shares the committed value. Bindings that waited
//! for a flow run in one batch with one save, and they read the context of the moment they run.

use std::collections::HashMap;
use std::rc::Rc;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::expr::{Fault, Fuel, Outcome, Scope, eval, see, text, truthy};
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

/// Said when a flow ends and nothing of its result reaches the state. A command that the person
/// approved may have run before that, so this names only what is certain and where to see the rest.
/// `UNAPPLIED` in `host/surfaces/runner.ts` has the same words, and a test there compares the two.
pub const UNAPPLIED: &str = "This flow did not change the layout. If you approved a command, it may have run or may still be running. Check its terminal tab and its effects before you try again.";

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

/// The committed state as the engine holds it. The value is shared with what the views draw while
/// no optimistic step covers it.
struct Held {
    surface: String,
    schema_version: u32,
    rev: u64,
    seq: u64,
    value: Rc<Value>,
}

impl Held {
    fn new(stored: Stored) -> Self {
        Self {
            surface: stored.surface,
            schema_version: stored.schema_version,
            rev: stored.rev,
            seq: stored.seq,
            value: Rc::new(stored.value),
        }
    }

    /// A copy for the port. This is the one place that copies the whole committed value.
    fn stored(&self) -> Stored {
        Stored {
            surface: self.surface.clone(),
            schema_version: self.schema_version,
            rev: self.rev,
            seq: self.seq,
            value: (*self.value).clone(),
        }
    }
}

struct Instance {
    bundle: Rc<Bundle>,
    held: Held,
    pending: Vec<Pending>,
    queued: Vec<Queued>,
    shown: Rc<Value>,
}

/// The effects of one or more bindings that run without a pause. They share one save, placed
/// where the first of them committed. A binding that starts a flow ends the batch, so the save
/// always comes before the call and holds its sequence number.
#[derive(Default)]
struct Batch {
    effects: Vec<Effect>,
    unsaved: Option<usize>,
}

impl Batch {
    fn notice(&mut self, text: impl Into<String>) {
        self.effects.push(Effect::Notice(text.into()));
    }

    fn committed(&mut self) {
        self.unsaved.get_or_insert(self.effects.len());
    }

    fn finish(mut self, instance: &str, held: &Held) -> Vec<Effect> {
        if let Some(at) = self.unsaved {
            self.effects.insert(
                at,
                Effect::Save {
                    instance: instance.to_owned(),
                    stored: held.stored(),
                },
            );
        }
        self.effects
    }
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
    /// Shares the committed value with the drawing, and copies it only for an optimistic step.
    fn recompute(&mut self) {
        let mut shown = self.held.value.clone();
        for p in self.pending.iter().filter(|p| !p.locals.is_empty()) {
            let mut next = (*shown).clone();
            let mut fuel = Fuel::default();
            if p.locals
                .iter()
                .all(|op| reduce::apply(op, &mut next, &p.event, &p.context, &mut fuel).is_ok())
            {
                shown = Rc::new(next);
            }
        }
        self.shown = shown;
    }

    /// Runs one binding, or lets it wait for the running flow.
    fn act(
        &mut self,
        instance: &str,
        steps: &[Step],
        event: &Value,
        context: &Value,
        preview: bool,
        batch: &mut Batch,
    ) {
        if let Some(running) = self.pending.first()
            && touches_state(steps)
        {
            let title = flow_title(&self.bundle, &running.flow);
            if names_a_position(event) {
                return batch.notice(format!(
                    "“{title}” is still running. Try again when it ends, so your change lands where you see it."
                ));
            }
            if self.queued.len() >= MAX_QUEUED {
                return batch
                    .notice("Too many actions wait for the running flow. Try again when it ends.");
            }
            self.queued.push(Queued {
                steps: steps.to_vec(),
                event: event.clone(),
                context: context.clone(),
                preview,
            });
            return batch.notice(format!(
                "Waiting for “{title}” to finish. Your action runs next."
            ));
        }
        let mut working = self.shown.clone();
        let mut fuel = Fuel::default();
        let mut ran = Ran::default();
        if let Err(fault) = run(
            steps,
            &mut working,
            &self.shown,
            event,
            context,
            &mut fuel,
            &mut ran,
        ) {
            return batch.notice(fault.0);
        }
        // Steps that change nothing leave the state that already fits.
        if !ran.locals.is_empty()
            && let Err(fault) = self.fits(&working, " Nothing changed.")
        {
            return batch.notice(fault.0);
        }
        match ran.flow {
            None => {
                // Nothing runs, so what the person saw is the committed state.
                if !ran.locals.is_empty() && working != self.held.value {
                    self.held.value = working;
                    self.held.rev += 1;
                    self.recompute();
                    batch.committed();
                }
            }
            Some((flow, input)) => {
                if preview {
                    let title = flow_title(&self.bundle, &flow);
                    return batch.notice(format!(
                        "“{title}” is not granted in Preview. Install the surface to run it."
                    ));
                }
                self.held.seq += 1;
                let base = self.held.rev;
                let seq = self.held.seq;
                let execution = execution_id(instance, base, seq);
                let repo = context
                    .get("root")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let manifest = &self.bundle.manifest;
                let call = Call {
                    execution: execution.clone(),
                    instance: instance.to_owned(),
                    surface: manifest.id.clone(),
                    hash: self.bundle.hash.clone(),
                    flow: flow.clone(),
                    base,
                    seq,
                    input,
                    repo: repo.clone(),
                    task: context.get("task").cloned().unwrap_or(Value::Null),
                };
                // The working copy is the committed state with the optimistic steps applied.
                self.shown = working;
                self.pending.push(Pending {
                    execution,
                    instance: instance.to_owned(),
                    flow,
                    hash: self.bundle.hash.clone(),
                    base,
                    repo,
                    surface: manifest.title.clone(),
                    version: manifest.version.clone(),
                    waiting: false,
                    locals: ran.locals.into_iter().cloned().collect(),
                    event: event.clone(),
                    context: context.clone(),
                });
                // The port keeps this save before it sends the call, so no id is ever used twice.
                batch.committed();
                batch.effects.push(Effect::Call(call));
            }
        }
        let mut refused = false;
        let destination = Destination::of(instance, context);
        for (action, argument) in ran.studio {
            if preview && !previewable(action) {
                refused = true;
            } else {
                batch.effects.push(Effect::Studio(
                    action.clone(),
                    argument,
                    destination.clone(),
                ));
            }
        }
        if refused {
            batch.notice(
                "Preview does not open files or terminals, change your request or save choices. Install the layout to use them.",
            );
        }
    }

    /// `then` follows what the schema refuses. Only a binding can say there that nothing changed,
    /// because a flow that settles may have run a command.
    fn fits(&self, value: &Value, then: &str) -> Outcome<()> {
        if too_deep(value) {
            return Err(Fault(
                "The surface state would nest deeper than 64 levels.".into(),
            ));
        }
        if oversized(value) {
            return Err(Fault("The surface state would grow beyond 256 KiB.".into()));
        }
        match reduce::check(&self.bundle.manifest.schema, value).first() {
            Some(m) => Err(Fault(format!("{}{then}", m.message))),
            None => Ok(()),
        }
    }
}

#[derive(Default)]
pub struct Engine {
    instances: HashMap<String, Instance>,
}

/// What a binding did. It borrows the steps, and only a flow keeps copies of its local ones.
#[derive(Default)]
struct Ran<'s> {
    locals: Vec<&'s Local>,
    studio: Vec<(&'s Studio, Value)>,
    flow: Option<(String, Value)>,
}

/// `before` is the state that the person saw when the binding started. A flow's input reads it,
/// so a failure patch can name the places that the optimistic steps moved things from. The first
/// local step copies the shared state, so a binding that changes nothing copies nothing.
fn run<'s>(
    steps: &'s [Step],
    working: &mut Rc<Value>,
    before: &Value,
    event: &Value,
    context: &Value,
    fuel: &mut Fuel,
    ran: &mut Ran<'s>,
) -> Outcome<()> {
    for step in steps {
        match step {
            Step::Local(op) => {
                reduce::apply(op, Rc::make_mut(working), event, context, fuel)?;
                ran.locals.push(op);
            }
            Step::When {
                test,
                then,
                otherwise,
            } => {
                let hit = truthy(&*see(test, Scope::new(working, event, context), fuel)?);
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
                ran.studio.push((action, argument));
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
        self.instances.get(instance).map(|i| &*i.shown)
    }

    /// The same value as [`Self::view`], shared. A frame keeps it without a copy.
    pub fn shared(&self, instance: &str) -> Option<Rc<Value>> {
        self.instances.get(instance).map(|i| i.shown.clone())
    }

    /// A copy of the committed state. [`Self::committed`] shares the value instead.
    pub fn stored(&self, instance: &str) -> Option<Stored> {
        self.instances.get(instance).map(|i| i.held.stored())
    }

    /// The revision and the committed value, without a copy.
    pub fn committed(&self, instance: &str) -> Option<(u64, &Value)> {
        self.instances
            .get(instance)
            .map(|i| (i.held.rev, &*i.held.value))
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
            .map(|i| i.held.stored())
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
        let held = Held::new(stored);
        let open = Instance {
            bundle,
            shown: held.value.clone(),
            held,
            pending: Vec::new(),
            queued: Vec::new(),
        };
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
        let mut batch = Batch::default();
        open.act(instance, steps, event, context, preview, &mut batch);
        batch.finish(instance, &open.held)
    }

    /// The contexts that the bindings waiting for this flow captured, oldest first.
    pub fn waited(&self, execution: &str) -> Vec<&Value> {
        self.instances
            .values()
            .find(|i| i.pending.iter().any(|p| p.execution == execution))
            .map(|i| i.queued.iter().map(|q| &q.context).collect())
            .unwrap_or_default()
    }

    /// Replaces those contexts, in the same order, just before the flow settles. A binding that
    /// waited then reads what is true when it runs, not what was true when it was queued.
    pub fn refresh(&mut self, execution: &str, fresh: Vec<Value>) {
        if let Some(open) = self
            .instances
            .values_mut()
            .find(|i| i.pending.iter().any(|p| p.execution == execution))
            && open.queued.len() == fresh.len()
        {
            for (waiting, context) in open.queued.iter_mut().zip(fresh) {
                waiting.context = context;
            }
        }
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
            let mut next = (*open.held.value).clone();
            if ok {
                for op in &pending.locals {
                    reduce::apply(op, &mut next, &pending.event, &pending.context, &mut fuel)?;
                }
            }
            let next = reduce::patch_owned(next, patch)?;
            open.fits(&next, "")?;
            Ok(next)
        })();
        let mut settled = Batch::default();
        match result {
            Ok(next) => {
                if next != *open.held.value {
                    open.held.value = Rc::new(next);
                    open.held.rev += 1;
                    settled.committed();
                }
            }
            Err(fault) => settled.notice(format!("{title}: {} {UNAPPLIED}", fault.0)),
        }
        open.recompute();
        if !ok {
            let why = reason
                .filter(|r| !r.trim().is_empty())
                .unwrap_or("The flow did not finish.");
            settled.notice(format!("{title}: {why}"));
        }
        // The flow's own result has its own save, so it is never mixed with what waited behind it.
        let mut effects = settled.finish(instance, &open.held);
        // Bindings that waited run now, in order. One that starts a flow makes the rest wait again.
        let mut batch = Batch::default();
        let mut waiting = std::mem::take(&mut open.queued).into_iter();
        while open.pending.is_empty()
            && let Some(q) = waiting.next()
        {
            open.act(
                instance, &q.steps, &q.event, &q.context, q.preview, &mut batch,
            );
        }
        open.queued = waiting.collect();
        if let Some(running) = open.pending.first()
            && !open.queued.is_empty()
        {
            let title = flow_title(&open.bundle, &running.flow);
            batch.notice(match open.queued.len() {
                1 => format!("Waiting for “{title}” to finish. Your action runs next."),
                n => {
                    format!("Waiting for “{title}” to finish. Your {n} actions run next, in order.")
                }
            });
        }
        effects.extend(batch.finish(instance, &open.held));
        effects
    }

    /// Bindings that wait for a running flow, for the page to show.
    pub fn waiting(&self, instance: &str) -> usize {
        self.instances.get(instance).map_or(0, |i| i.queued.len())
    }

    /// True when the next binding of this instance would be refused, because too many wait.
    pub fn full(&self, instance: &str) -> bool {
        self.running(instance) > 0 && self.waiting(instance) >= MAX_QUEUED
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
    let mut value = Rc::new(saved.value.clone());
    let mut fuel = Fuel::default();
    let mut ran = Ran::default();
    run(
        &manifest.migrate,
        &mut value,
        &saved.value,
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
        value: Rc::unwrap_or_clone(value),
    })
}
