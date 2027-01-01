//! What a person put into layouts and would lose if Studio quit now, and the question before it.
//!
//! Three rules hold for every way out. Words that would only change saved state are saved at once,
//! through the steps and the save that their delay would have used. Nothing that starts a flow or
//! reaches another part of Studio is sent because someone quits. What is left is named, and the
//! person stays or leaves it behind. Half-filled forms and words that wait for Return are never
//! written to disk, because the person did not hand them to the layout yet.

use gpui::{Div, FontWeight, div, px, rgb};

use super::*;
use crate::controls::{EDGE, RED, RULE, button, column, control, note, primary, row, words};
use crate::surface::ir::Step;

/// Characters of a task's title in the question.
const TITLE: usize = 80;

/// One layout in one task or repository, and what it would lose. It never holds what was typed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Unsaved {
    pub(crate) place: String,
    pub(crate) what: Vec<String>,
}

/// A preview says above its views that it saves nothing, so quitting asks nothing about it.
fn preview(instance: &str) -> bool {
    instance.starts_with("preview:")
}

/// Whether these steps can only change the layout's own state.
fn saves_only(steps: &[Step]) -> bool {
    steps.iter().all(|step| match step {
        Step::Local(_) => true,
        Step::When {
            then, otherwise, ..
        } => saves_only(then) && saves_only(otherwise),
        Step::Studio(_) | Step::Flow { .. } => false,
    })
}

/// The first flow that these steps can start.
fn flow_in(steps: &[Step]) -> Option<&str> {
    steps.iter().find_map(|step| match step {
        Step::Flow { name, .. } => Some(name.as_str()),
        Step::When {
            then, otherwise, ..
        } => flow_in(then).or_else(|| flow_in(otherwise)),
        Step::Local(_) | Step::Studio(_) => None,
    })
}

fn flow_title<'a>(bundle: &'a Bundle, flow: &'a str) -> &'a str {
    bundle.flows.get(flow).map_or(flow, |f| f.title.as_str())
}

/// The name of the input or form with this key, as the person sees it. Nothing when this version
/// of the layout has no such element, because then its words have no place to come back to.
fn named(bundle: &Bundle, key: &str) -> Option<String> {
    let (view, el, _) = split_key(key);
    let Some(Ok(view)) = bundle.views.get(&view) else {
        return None;
    };
    let mut found = None;
    view.root.walk(&mut |node| {
        if node.key == el {
            found = match &node.kind {
                Kind::Input { label, .. } => Some((label, "“", "”", "A field")),
                Kind::Form { label, .. } => Some((label, "The form “", "”", "A form")),
                _ => None,
            };
        }
    });
    found.map(|(label, before, after, unnamed)| {
        if label.trim().is_empty() {
            unnamed.to_owned()
        } else {
            format!("{before}{label}{after}")
        }
    })
}

fn field_line(bundle: &Bundle, key: &str) -> Option<String> {
    Some(format!(
        "{} has a change that you did not send.",
        named(bundle, key)?
    ))
}

fn form_line(bundle: &Bundle, key: &str) -> Option<String> {
    Some(format!(
        "{} is filled in and not sent.",
        named(bundle, key)?
    ))
}

/// What these drafts hold that was never sent, in an order that stays the same between frames.
fn drafted(
    bundle: &Bundle,
    forms: &HashMap<String, Form>,
    unsent: &HashMap<String, String>,
) -> Vec<String> {
    let forms = forms
        .iter()
        .filter(|(_, form)| form.changed())
        .filter_map(|(key, _)| form_line(bundle, key));
    let fields = unsent.keys().filter_map(|key| field_line(bundle, key));
    let mut lines: Vec<String> = forms.chain(fields).collect();
    lines.sort();
    lines
}

fn short(text: &str) -> String {
    let text = text.trim();
    match text.char_indices().nth(TITLE) {
        Some((at, _)) => format!("{}…", text[..at].trim_end()),
        None => text.to_owned(),
    }
}

impl Form {
    /// Whether the person changed a value since the form started or was last sent.
    fn changed(&self) -> bool {
        // A stepper can turn 2 into 2.0, which is no change.
        let same = |a: &Value, b: &Value| {
            a == b || a.as_f64().is_some_and(|number| b.as_f64() == Some(number))
        };
        self.value.iter().any(|(name, value)| {
            let sent = self.sent.get(name);
            sent.is_none_or(|sent| !same(value, sent))
        })
    }
}

impl Surfaces {
    /// The steps that the text of this field runs. Nothing when its layout or version is gone.
    pub(super) fn steps_of(&self, typed: &Typed) -> Option<Vec<Step>> {
        let bundle = self
            .engine
            .bundle(&typed.instance)
            .filter(|open| open.hash == typed.hash)?;
        let trigger = Trigger::Element {
            view: typed.view.clone(),
            key: typed.el.clone(),
            handler: Handler::Submit,
        };
        let mounted = BTreeSet::from([typed.view.clone()]);
        crate::surface::steps_for(bundle, &trigger, &mounted)
    }

    /// Whether sending this text can only change the layout's own state.
    pub(super) fn only_saves(&self, typed: &Typed) -> bool {
        self.steps_of(typed).is_none_or(|steps| saves_only(&steps))
    }

    fn bundle_of(&self, instance: &str) -> Option<&Rc<Bundle>> {
        let id = instance.split('@').next().unwrap_or_default();
        let open = self.engine.bundle(instance);
        open.or_else(|| self.catalog.get(id).map(|listing| &listing.bundle))
    }
}

impl<P: Port> WorkingPage<P> {
    /// Ends the delay of every text that would only be saved, so leaving keeps it. Text behind a
    /// running flow stays where it is, and so does text that starts something.
    pub(crate) fn surface_keep_typed(&mut self, cx: &mut Cx<P>) {
        let s = &self.surfaces;
        let keep: Vec<(String, String)> = s
            .typed
            .iter()
            .filter(|t| {
                !preview(&t.instance) && s.engine.running(&t.instance) == 0 && s.only_saves(t)
            })
            .map(|t| (t.instance.clone(), t.key.clone()))
            .collect();
        for (instance, key) in keep {
            self.surface_typed(&instance, &key, true, cx);
        }
    }

    /// Everything in the layouts of this window that quitting would lose, the open place first.
    pub(crate) fn surface_unsaved(&self, cx: &Cx<P>) -> Vec<Unsaved> {
        let s = &self.surfaces;
        let here = s.active.instance.as_str();
        let mut found: BTreeMap<&str, Vec<String>> = BTreeMap::new();
        let mut add = |instance, what: String| {
            let lines: &mut Vec<String> = found.entry(instance).or_default();
            if !lines.contains(&what) {
                lines.push(what);
            }
        };
        for typed in s.typed.iter().filter(|t| !preview(&t.instance)) {
            let (Some(bundle), Some(steps)) = (s.bundle_of(&typed.instance), s.steps_of(typed))
            else {
                continue;
            };
            let field = named(bundle, &typed.key).unwrap_or_else(|| "A field".into());
            let running = s.engine.pending().find(|p| p.instance == typed.instance);
            let what = if let Some(running) = running {
                let flow = flow_title(bundle, &running.flow);
                format!("{field} has words that wait for “{flow}” to finish.")
            } else if let Some(flow) = flow_in(&steps) {
                let flow = flow_title(bundle, flow);
                format!("{field} has words that are not sent yet. Sending them can start “{flow}”.")
            } else {
                format!("{field} has words that are not sent yet.")
            };
            add(typed.instance.as_str(), what);
        }
        for running in s.engine.pending().filter(|p| !preview(&p.instance)) {
            let flow = s
                .engine
                .bundle(&running.instance)
                .map_or(running.flow.as_str(), |b| flow_title(b, &running.flow));
            let what = match s.engine.waiting(&running.instance) {
                0 => {
                    format!("“{flow}” is still running. Quitting ends it, and its result is lost.")
                }
                1 => format!(
                    "“{flow}” is still running, and 1 action waits for it. Quitting ends both."
                ),
                n => format!(
                    "“{flow}” is still running, and {n} actions wait for it. Quitting ends them all."
                ),
            };
            add(running.instance.as_str(), what);
        }
        if !s.previewing() {
            let bundle = s.bundle();
            let state = s.state();
            for wanted in &s.index.fields {
                let Some(field) = s.fields.get(&wanted.key) else {
                    continue;
                };
                let text = field.entity.read(cx).text();
                let line = match &wanted.from {
                    Origins::State(bind) => {
                        let holds = expr::shown(state.pointer(bind).unwrap_or(&NOTHING));
                        let unsent = text != field.loaded
                            && *text != *holds
                            && s.typing(&wanted.key).is_none();
                        unsent.then(|| field_line(bundle, &wanted.key))
                    }
                    // A phrase that an input method still composes is not in the form yet.
                    Origins::Form { form, name } => {
                        let value = s.forms.get(form).and_then(|f| f.value.get(name));
                        let holds = expr::shown(value.unwrap_or(&NOTHING));
                        (*text != *holds).then(|| form_line(bundle, form))
                    }
                };
                if let Some(line) = line.flatten() {
                    add(here, line);
                }
            }
            for line in drafted(bundle, &s.forms, &s.unsent) {
                add(here, line);
            }
        }
        for (instance, drafts) in &s.parked {
            // A preview leaves its drafts for the layout that the person may install. Until then
            // there is no layout that they belong to.
            let id = instance.split('@').next().unwrap_or_default();
            if s.catalog.get(id).is_some()
                && let Some(bundle) = s.bundle_of(instance)
            {
                for line in drafted(bundle, &drafts.forms, &drafts.unsent) {
                    add(instance.as_str(), line);
                }
            }
        }
        for instance in &s.failed {
            add(
                instance.as_str(),
                "Its last change could not be saved to this Mac.".into(),
            );
        }
        let first = found.remove_entry(here);
        first
            .into_iter()
            .chain(found)
            .map(|(instance, what)| Unsaved {
                place: self.surface_place_of(instance),
                what,
            })
            .collect()
    }

    /// The layout of an instance and the repository or task that it belongs to.
    fn surface_place_of(&self, instance: &str) -> String {
        let (id, scope) = instance.split_once('@').unwrap_or((instance, ""));
        let title = self
            .surfaces
            .bundle_of(instance)
            .map_or(id, |bundle| bundle.manifest.title.as_str());
        let live = self.port.borrow();
        let model = live.model();
        let place = if let Some(task) = scope.strip_prefix("task:") {
            Some(
                model
                    .task(task)
                    .map_or("a task that is not listed now", |task| {
                        self.workspace.task_title(task, model)
                    }),
            )
        } else {
            scope
                .strip_prefix("repo:")
                .map(|repo| model.repo(repo).map_or(repo, |found| found.name.as_str()))
        };
        match place {
            Some(place) => format!("{title} · {}", short(place)),
            None => title.to_owned(),
        }
    }

    /// Whether the window may close now. When layouts hold something that closing would lose, this
    /// shows what it is and returns false. Asking again while the question is open never counts as
    /// an answer. Only its own button leaves.
    pub(crate) fn may_leave(&mut self, w: &mut Window, cx: &mut Cx<P>) -> bool {
        self.surface_keep_typed(cx);
        if self.surface_unsaved(cx).is_empty() {
            return true;
        }
        w.activate_window();
        cx.notify();
        if matches!(self.sheet, Some(Sheet::Leave(_))) {
            return false;
        }
        let before = if self.sheet.is_none() {
            w.focused(cx)
        } else {
            None
        };
        // The palette gives way, also in the middle of a phrase. Its search is no work to lose.
        if matches!(self.sheet, Some(Sheet::Commands(_))) {
            self.sheet = None;
        }
        // A sheet never covers a phrase that an input method still composes.
        if self.editing_phrase(cx) {
            self.notice = Some(
                "Finish the phrase you are typing, then quit again. A layout still holds something that is not saved."
                    .into(),
            );
            w.play_system_bell();
            return false;
        }
        self.show(Some(Sheet::Leave(before)), w, cx);
        false
    }

    /// Keeps working. The keyboard returns to where it was, such as a half-filled field.
    pub(crate) fn surface_stay(&mut self, w: &mut Window, cx: &mut Cx<P>) {
        let Some(Sheet::Leave(before)) = self.sheet.take_if(|s| matches!(s, Sheet::Leave(_)))
        else {
            return;
        };
        self.show(None, w, cx);
        if let Some(before) = before {
            w.focus(&before, cx);
        }
    }

    /// Closes the window. `loses` says that the person saw what is lost. Without it, something
    /// that came up since the last frame is shown first.
    fn surface_leave(&mut self, loses: bool, w: &mut Window, cx: &mut Cx<P>) {
        self.surface_keep_typed(cx);
        if loses || self.surface_unsaved(cx).is_empty() {
            w.remove_window();
        }
        cx.notify();
    }

    /// The question before Studio quits. It follows what the layouts do meanwhile, so a flow that
    /// ends takes its line away.
    pub(crate) fn leave_sheet(&self, cx: &Cx<P>) -> Div {
        let unsaved = self.surface_unsaved(cx);
        let loses = !unsaved.is_empty();
        let lead = if loses {
            "Your layouts hold something that is not saved. If you quit now, it is lost."
        } else {
            "Nothing in your layouts waits any more. You can quit."
        };
        let places = unsaved.iter().enumerate().map(|(index, item)| {
            column()
                .id(("unsaved", index))
                .pt(px(16.))
                .border_t_1()
                .border_color(rgb(RULE))
                .child(
                    div()
                        .font_weight(FontWeight::MEDIUM)
                        .text_size(px(17.))
                        .child(words(&item.place)),
                )
                .children(item.what.iter().map(|line| note(line.as_str())))
        });
        let stay = primary(
            control(
                "leave-stay",
                "Keep working",
                true,
                cx.listener(|page, _, w, cx| page.surface_stay(w, cx)),
            ),
            true,
        )
        .debug_selector(|| "leave-stay".into());
        // Two names, so a press that began on one of them never ends on the other.
        let (id, label) = if loses {
            ("leave-lose", "Quit and lose it")
        } else {
            ("leave-quit", "Quit")
        };
        let quit = button(
            id,
            label,
            true,
            cx.listener(move |page, _, w, cx| page.surface_leave(loses, w, cx)),
        )
        .debug_selector(move || id.into())
        .border_color(rgb(EDGE))
        .when(loses, |s| s.text_color(rgb(RED)));
        column()
            .gap(px(16.))
            .child(
                div()
                    .text_size(px(16.))
                    .line_height(px(25.))
                    .child(words(lead)),
            )
            .children(places)
            .when(loses, |s| {
                s.child(note(
                    "To keep a form or words that wait for Return, go back and send them. Quitting sends nothing and starts nothing.",
                ))
            })
            .child(row().flex_wrap().child(stay).child(quit))
    }
}
