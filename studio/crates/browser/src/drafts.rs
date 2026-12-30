//! Unsent edits and task selection stay in this origin and tab. The caller supplies a domain-separated
//! digest of the authenticated person pairing, never a credential or a URL.

use std::ops::Range;

use async_channel::Sender;
use serde::{Deserialize, Serialize};
use studio_link::Ticket;
use studio_model::Route;
use studio_ui::{Draft, Event, Reference};

#[cfg(target_family = "wasm")]
pub(crate) use browser::Drafts;

// A full composer buffer can expand sixfold in JSON. Bound the whole record,
// including the exact model terms and repository binding.
const MAX_RECORD: usize = 512 * 1024;
const MAX_PENDING: usize = 8;

type Key = Option<String>;

fn selection_name(prefix: &str) -> String {
    format!("{prefix}/selected")
}

fn name(prefix: &str, task: Option<&str>) -> String {
    match task {
        Some(id) => format!("{prefix}/task/{id}"),
        None => format!("{prefix}/new"),
    }
}

// Serde normally accepts missing optional fields. Require even the nulls
// so an incomplete record cannot silently change the person's choices.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Stored {
    #[serde(deserialize_with = "Option::deserialize")]
    task: Key,
    text: String,
    // Required even when false. An incomplete message must never be
    // interpreted as a replacement instruction.
    follow_up: bool,
    selection: Range<usize>,
    reversed: bool,
    #[serde(deserialize_with = "Option::deserialize")]
    revision: Option<u64>,
    #[serde(deserialize_with = "Option::deserialize")]
    target: Option<(String, String)>,
    #[serde(deserialize_with = "Option::deserialize")]
    route: Option<Route>,
    #[serde(deserialize_with = "Option::deserialize")]
    line: Option<(String, usize)>,
}

impl Stored {
    fn new(task: Key, draft: Draft) -> Self {
        Self {
            task,
            text: draft.text,
            follow_up: draft.follow_up,
            selection: draft.selection,
            reversed: draft.reversed,
            revision: draft.revision,
            target: draft.target,
            route: draft.route,
            line: draft.line.map(|at| (at.digest, at.line)),
        }
    }

    fn read(task: Option<&str>, json: &str) -> Option<Draft> {
        if json.len() > MAX_RECORD {
            return None;
        }
        let saved: Self = serde_json::from_str(json).ok()?;
        let from = saved.selection.start;
        let to = saved.selection.end;
        if saved.task.as_deref() != task
            || saved.text.len() > studio_composer::MAX_BYTES
            || task.is_some() != saved.revision.is_some()
            || (saved.follow_up && task.is_none())
            || from > to
            || to > saved.text.encode_utf16().count()
            || saved.text.encode_utf16().enumerate().any(|(index, unit)| {
                (index == from || index == to) && (0xdc00..=0xdfff).contains(&unit)
            })
            || saved.line.as_ref().is_some_and(|(digest, line)| {
                *line == 0 || digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit())
            })
        {
            return None;
        }
        Some(Draft {
            text: saved.text,
            follow_up: saved.follow_up,
            selection: saved.selection,
            reversed: saved.reversed,
            revision: saved.revision,
            target: saved.target,
            route: saved.route,
            line: saved.line.map(|(digest, line)| Reference { digest, line }),
        })
    }
}

struct Save {
    task: Key,
    sequence: u64,
    draft: Draft,
}

#[derive(Default)]
struct Pending(Vec<Save>);

impl Pending {
    fn get(&self, task: Option<&str>) -> Option<&Draft> {
        self.0
            .iter()
            .find(|s| s.task.as_deref() == task)
            .map(|s| &s.draft)
    }

    // Keep the newest edit per key in sequence order. Only the surviving
    // write gets a receipt.
    fn push(&mut self, task: Option<&str>, draft: &Draft, sequence: u64) -> bool {
        self.0.retain(|old| old.task.as_deref() != task);
        self.0.push(Save {
            task: task.map(str::to_owned),
            sequence,
            draft: draft.clone(),
        });
        self.0.len() == MAX_PENDING
    }

    fn flush(
        self,
        tx: &Sender<Event<Ticket>>,
        mut write: impl FnMut(&Key, Draft) -> Result<(), String>,
    ) {
        for save in self.0 {
            let result = write(&save.task, save.draft);
            let _ = tx.try_send(Event::Saved {
                task: save.task,
                sequence: save.sequence,
                result,
            });
        }
    }
}

#[cfg(target_family = "wasm")]
mod browser {
    use std::cell::{Cell, RefCell};
    use std::rc::Rc;

    use wasm_bindgen::{JsCast, closure::Closure};
    use web_sys::{Storage, window};

    use super::*;

    const WRITE_MS: i32 = 200;
    const UNSAVED: &str = "Keep this tab open or copy your text. The browser could not save it.";

    struct Queue {
        tx: Sender<Event<Ticket>>,
        storage: Option<Storage>,
        prefix: String,
        pending: RefCell<Pending>,
        timer: Cell<Option<i32>>,
    }

    impl Queue {
        fn write(&self, task: &Key, draft: Draft) -> Result<(), String> {
            let storage = self.storage.as_ref().ok_or(UNSAVED)?;
            let name = name(&self.prefix, task.as_deref());
            // WorkingPage saves a default draft when the original task is current.
            // An empty new request can still carry a route and target.
            if draft == Draft::default() {
                return storage.remove_item(&name).map_err(|_| UNSAVED.into());
            }
            let json =
                serde_json::to_string(&Stored::new(task.clone(), draft)).map_err(|_| UNSAVED)?;
            if json.len() > MAX_RECORD {
                return Err(UNSAVED.into());
            }
            storage.set_item(&name, &json).map_err(|_| UNSAVED.into())
        }

        fn flush(&self) {
            if let Some(id) = self.timer.take()
                && let Some(window) = window()
            {
                window.clear_timeout_with_handle(id);
            }
            self.pending
                .take()
                .flush(&self.tx, |key, draft| self.write(key, draft));
        }
    }

    pub(crate) struct Drafts {
        queue: Rc<Queue>,
        write: Closure<dyn Fn()>,
        visibility: Closure<dyn Fn()>,
    }

    impl Drafts {
        pub(crate) fn new(tx: Sender<Event<Ticket>>, scope: [u8; 32]) -> Self {
            let prefix: String = scope.iter().map(|byte| format!("{byte:02x}")).collect();
            let queue = Rc::new(Queue {
                tx,
                storage: window().and_then(|w| w.session_storage().ok().flatten()),
                prefix: format!("studio.gpui.draft.v1/{prefix}"),
                pending: RefCell::default(),
                timer: Cell::default(),
            });
            let scheduled = queue.clone();
            let write = Closure::<dyn Fn()>::new(move || scheduled.flush());
            let on_hide = queue.clone();
            let visibility = Closure::<dyn Fn()>::new(move || {
                if window()
                    .and_then(|w| w.document())
                    .is_some_and(|d| d.hidden())
                {
                    on_hide.flush();
                }
            });
            if let Some(doc) = window().and_then(|w| w.document()) {
                let _ = doc.add_event_listener_with_callback(
                    "visibilitychange",
                    visibility.as_ref().unchecked_ref(),
                );
            }
            Self {
                queue,
                write,
                visibility,
            }
        }

        pub(crate) fn selected_task(&self) -> Key {
            let queue = &self.queue;
            queue
                .storage
                .as_ref()?
                .get_item(&selection_name(&queue.prefix))
                .ok()?
        }

        // Navigation is immediate, independent of pending edits and their receipts.
        // New work has no entry. If a write fails, don't keep an older selection.
        pub(crate) fn remember_task(&self, task: Option<&str>) {
            let queue = &self.queue;
            let Some(storage) = &queue.storage else {
                return;
            };
            let name = selection_name(&queue.prefix);
            if task.is_none_or(|id| storage.set_item(&name, id).is_err()) {
                let _ = storage.remove_item(&name);
            }
        }

        pub(crate) fn restore(&self, task: Option<&str>) -> Option<Draft> {
            let queue = &self.queue;
            if let Some(draft) = queue.pending.borrow().get(task) {
                return (*draft != Draft::default()).then(|| draft.clone());
            }
            let json = queue
                .storage
                .as_ref()?
                .get_item(&name(&queue.prefix, task))
                .ok()??;
            Stored::read(task, &json)
        }

        pub(crate) fn save(
            &mut self,
            task: Option<&str>,
            draft: &Draft,
            sequence: u64,
        ) -> Result<(), String> {
            let queue = &self.queue;
            if queue.storage.is_none() || draft.text.len() > studio_composer::MAX_BYTES {
                return Err(UNSAVED.into());
            }
            // Schedule from the first edit so that continuous typing still saves.
            let full = queue.pending.borrow_mut().push(task, draft, sequence);
            if full {
                queue.flush();
            } else if queue.timer.get().is_none() {
                let timer = window().and_then(|w| {
                    w.set_timeout_with_callback_and_timeout_and_arguments_0(
                        self.write.as_ref().unchecked_ref(),
                        WRITE_MS,
                    )
                    .ok()
                });
                if timer.is_some() {
                    queue.timer.set(timer);
                } else {
                    queue.flush();
                }
            }
            Ok(())
        }

        pub(crate) fn flush(&self) {
            self.queue.flush();
        }
    }

    impl Drop for Drafts {
        fn drop(&mut self) {
            if let Some(doc) = window().and_then(|w| w.document()) {
                let _ = doc.remove_event_listener_with_callback(
                    "visibilitychange",
                    self.visibility.as_ref().unchecked_ref(),
                );
            }
            self.flush();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use studio_model::Role;

    #[test]
    fn new_requests_and_task_ids_are_scoped_to_the_pairing() {
        assert_ne!(selection_name("a"), selection_name("b"));
        assert_ne!(selection_name("a"), name("a", None));
        assert_ne!(selection_name("a"), name("a", Some("selected")));
        assert_ne!(name("a", None), name("b", None));
        assert_ne!(name("a", Some("new")), name("a", None));
        assert_ne!(name("a", Some("task")), name("b", Some("task")));
        let draft = Draft {
            text: "New task".into(),
            ..Draft::default()
        };
        let json = serde_json::to_string(&Stored::new(None, draft.clone())).unwrap();
        assert!(Stored::read(None, &json) == Some(draft));
        assert!(Stored::read(None, &json.replace("\"route\":null,", "")).is_none());
        assert!(
            Stored::read(
                None,
                &json.replace("\"follow_up\":false", "\"follow_up\":true")
            )
            .is_none()
        );
    }

    #[test]
    fn message_keeps_its_binding_and_direction_across_reload() {
        let draft = Draft {
            text: "Try 🚲".into(),
            follow_up: true,
            selection: 4..6,
            reversed: true,
            revision: Some(9),
            target: Some(("orchard".into(), "a".repeat(40))),
            route: Some(Route {
                id: "fast".into(),
                name: "Fast".into(),
                provider: "vendor".into(),
                model: "model".into(),
                effort: "high".into(),
                account: "Personal".into(),
                payer: "subscription".into(),
                destination: "local".into(),
                role: Role::Build,
                ready: true,
                reason: None,
            }),
            line: Some(Reference {
                digest: "d".repeat(64),
                line: 2,
            }),
        };
        let json = serde_json::to_string(&Stored::new(Some("a".into()), draft.clone())).unwrap();
        assert!(Stored::read(Some("a"), &json) == Some(draft));
        assert!(Stored::read(Some("b"), &json).is_none());
        assert!(Stored::read(None, &json).is_none());
        assert!(Stored::read(Some("a"), &json.replace("\"follow_up\":true,", "")).is_none());
        assert!(
            Stored::read(
                Some("a"),
                &json.replace("\"revision\":9", "\"revision\":null")
            )
            .is_none()
        );
        assert!(Stored::read(Some("a"), &json.replace("\"end\":6", "\"end\":7")).is_none());
        assert!(Stored::read(Some("a"), &json.replace("\"end\":6", "\"end\":5")).is_none());
    }

    #[test]
    fn only_the_last_edit_per_task_is_written_and_acknowledged_after_storage() {
        let mut pending = Pending::default();
        let (tx, rx) = async_channel::unbounded();
        for sequence in 1..=501 {
            let task = (sequence % 2 == 0).then_some("a");
            let draft = Draft {
                text: sequence.to_string(),
                ..Draft::default()
            };
            assert!(!pending.push(task, &draft, sequence));
            assert!(pending.get(task) == Some(&draft));
        }
        let mut writes = Vec::new();
        pending.flush(&tx, |key, draft| {
            assert_eq!(rx.len(), writes.len());
            writes.push(draft.text);
            if key.is_some() {
                Err("full".into())
            } else {
                Ok(())
            }
        });
        assert_eq!(writes, ["500", "501"]);
        assert!(matches!(
            rx.try_recv(),
            Ok(Event::Saved {
                task: Some(_),
                sequence: 500,
                result: Err(_)
            })
        ));
        assert!(matches!(
            rx.try_recv(),
            Ok(Event::Saved {
                task: None,
                sequence: 501,
                result: Ok(())
            })
        ));
        assert!(rx.is_empty());
    }
}
