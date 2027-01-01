//! Context that a person attached beside a message, shown wherever its request is read, queued or
//! approved. The host's row names it. Its exact text is read by digest only when a person asks,
//! in the same reader as a log. It never becomes a draft, a reference or part of the request.

use super::*;
use crate::working_set::tray::{framed, thousands};
use studio_model::{Queued, TrayContents, TrayFacts, TrayRow};

/// Said once beside every list of attachments, because they outlive the message they came with.
const CARRIED_ON: &str = "Later requests of this task keep it.";

/// What a correction says about the context it cannot drop. `carriedAlong` in web/surface.mjs has
/// the same words. See protocol/TRAY.md.
const CARRIED: &str = "Goes along with this correction";
const WORDS_ONLY: &str = "A correction replaces only the words. Removing a file reference does not remove an attachment.";
const FRESH_START: &str = "Only new work leaves this behind. It has a draft of its own, so copy the words you want first. Opening it sends nothing, and this correction stays here.";

fn count(n: u64, one: &str, many: &str) -> Option<String> {
    match n {
        0 => None,
        1 => Some(format!("1 {one}")),
        n => Some(format!("{} {many}", thousands(n as usize))),
    }
}

/// `2 files · 1 text · 4 KiB`. A size rounds up, so nothing ever reads as empty.
fn measure(files: u64, blocks: u64, bytes: u64) -> String {
    [
        count(files, "file", "files"),
        count(blocks, "text", "texts"),
        Some(format!("{} KiB", bytes.div_ceil(1024))),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(" · ")
}

fn names(facts: &TrayFacts<'_>) -> String {
    let named = facts.names.join(", ");
    match facts.unnamed() {
        0 => named,
        more => format!("{named} and {more} more"),
    }
}

/// One sentence for the place where a person approves or replaces something.
pub(super) fn sentence(row: &TrayRow) -> Option<String> {
    let (files, blocks, bytes) = row.sent.iter().fold((0, 0, 0), |(f, b, n), sent| {
        (f + sent.files, b + sent.blocks, n + sent.bytes)
    });
    let sent = count(row.sent.len() as u64, "attachment", "attachments")?;
    Some(format!(
        "The worker and every model review also read {sent} · {}",
        measure(files, blocks, bytes)
    ))
}

/// The change that the next worker gets beside the new words. The host starts a correction from the
/// latest change of the task, or from an earlier one when this revision made none.
fn continued(task: &Task) -> Option<String> {
    let change = match (&task.candidate, &task.seed) {
        (Some(_), _) => format!("The change from r{}", task.revision),
        (None, Some(_)) => "An earlier change of this task".to_owned(),
        (None, None) => return None,
    };
    Some(format!(
        "{change} goes along, and the worker continues from it."
    ))
}

/// What the reader shows for a stored text. A text that this client cannot take apart is shown
/// as it is, because context that a model reads must never be hidden.
pub(super) fn readable(text: String) -> String {
    TrayContents::read(&text).map_or(text, |contents| framed(&contents))
}

/// Where a digest stands in the row now, as the title of its reader.
pub(super) fn title(row: &TrayRow, digest: &str) -> Option<String> {
    if let Some(sent) = row.sent.iter().find(|sent| sent.digest == digest) {
        return Some(format!("Attached context · r{}", sent.revision));
    }
    row.queued
        .as_ref()
        .filter(|next| next.digest == digest)
        .map(|_| "Attached context · queued follow-up".to_owned())
}

impl<P: Port> WorkingPage<P> {
    pub(super) fn reads_attached(&self) -> bool {
        let output = self.workspace.output.as_ref();
        output.is_some_and(Output::is_attached)
    }

    pub(crate) fn open_attached(&mut self, digest: String, w: &mut Window, cx: &mut Cx<P>) {
        // The sheet of a correction lists the same attachments. Reading one leaves the sheet.
        let correcting = matches!(&self.sheet, Some(Sheet::Confirm(open)) if open.corrects());
        if self.editor.marked(cx)
            || (self.sheet.is_some() && !correcting)
            || self.recording.is_some()
        {
            return;
        }
        let live = self.port.borrow();
        let model = live.model();
        let Some(task) = self.current(model).filter(|_| model.is_live()) else {
            return;
        };
        let Some(id) = model.trays(&task.id).and_then(|row| title(row, &digest)) else {
            return;
        };
        let subject = task.binding();
        drop(live);
        if correcting {
            // The correction stays as an unsent draft, and only a new review can send it.
            self.show(None, w, cx);
            if self.sheet.is_some() {
                return;
            }
        }
        let back = match self.workspace.view {
            View::Activity => View::Activity,
            View::Output => self
                .workspace
                .output
                .as_ref()
                .map_or(View::Thread, |out| out.back),
            _ => View::Thread,
        };
        let ticket = self.port.borrow_mut().read_text(&digest);
        self.workspace.output = Some(Output {
            subject,
            source: Source::Attached,
            excerpt: None,
            id,
            digest,
            ticket: ticket.as_ref().ok().copied(),
            error: ticket.err(),
            data: None,
            scroll: UniformListScrollHandle::new(),
            cursor: 0,
            indexing: None,
            back,
        });
        self.inspect(View::Output, w, cx);
    }

    fn view_attached(
        &self,
        (place, at): (&'static str, usize),
        when: &str,
        facts: &TrayFacts<'_>,
        model: &Model,
        cx: &Cx<P>,
    ) -> Stateful<Div> {
        let digest = facts.digest.to_owned();
        button(
            "read-attached",
            "View",
            model.is_live() && self.recording.is_none(),
            cx.listener(move |p, _, w, cx| p.open_attached(digest.clone(), w, cx)),
        )
        .debug_selector(move || format!("{place}-{at}"))
        .aria_label(format!("View attached context, {when}: {}", names(facts)))
        .tooltip(tip("Read the exact text that the models get"))
        .px(px(5.))
        .flex_none()
    }

    fn attachment(
        &self,
        (place, at): (&'static str, usize),
        when: String,
        facts: &TrayFacts<'_>,
        model: &Model,
        cx: &Cx<P>,
    ) -> Stateful<Div> {
        let size = measure(facts.files, facts.blocks, facts.bytes);
        let named = names(facts);
        row()
            .id((place, at))
            .gap(px(6.))
            .child(icon(Glyph::File).size(px(14.)).flex_none())
            .child(note(format!("{when} · {size}")).flex_none())
            .child(
                small()
                    .id("attached-names")
                    .role(Aria::Label)
                    .aria_value(named.clone())
                    .min_w_0()
                    .flex_1()
                    .truncate()
                    .child(named),
            )
            .child(self.view_attached((place, at), &when, facts, model, cx))
    }

    /// The context beside a request. The conversation names what came with this message and
    /// counts the rest. Activity lists all of it.
    pub(super) fn attached_context(
        &self,
        task: &Task,
        model: &Model,
        all: bool,
        cx: &Cx<P>,
    ) -> Option<Div> {
        let row = model.trays(&task.id)?;
        let (here, earlier): (Vec<_>, Vec<_>) = row
            .sent
            .iter()
            .enumerate()
            .partition(|(_, sent)| all || sent.revision == task.revision);
        if here.is_empty() && earlier.is_empty() {
            return None;
        }
        let mut body = column().gap(px(3.));
        if all {
            body = body.child(label("Attached context"));
        }
        for (at, sent) in here {
            let when = if all {
                format!("r{}", sent.revision)
            } else {
                "Attached".into()
            };
            body = body.child(self.attachment(("attached", at), when, &sent.facts(), model, cx));
        }
        if !earlier.is_empty() {
            let bytes = earlier.iter().map(|(_, sent)| sent.bytes).sum::<u64>();
            let sent = count(
                earlier.len() as u64,
                "earlier attachment",
                "earlier attachments",
            )?;
            return Some(body.child(note(format!(
                "Also goes along: {sent} · {} KiB. Activity lists them.",
                bytes.div_ceil(1024)
            ))));
        }
        Some(if all {
            body.child(note(CARRIED_ON))
        } else {
            body
        })
    }

    /// Everything that a correction sends besides its words, and the one way to leave it behind.
    /// A request that names fewer files must not look as if it removed what the task already holds.
    pub(crate) fn correction_carries(
        &self,
        task: &Task,
        model: &Model,
        cx: &Cx<P>,
    ) -> Option<Stateful<Div>> {
        let tray = model.trays(&task.id);
        let attached = tray.and_then(sentence);
        let change = continued(task);
        if attached.is_none() && change.is_none() {
            return None;
        }
        let mut body = column()
            .id("carried")
            .debug_selector(|| "carried".into())
            .role(Aria::Group)
            .aria_label(CARRIED)
            .w_full()
            .border_t_1()
            .border_color(rgb(RULE))
            .pt(px(14.))
            .child(
                div()
                    .id("carried-heading")
                    .role(Aria::Heading)
                    .aria_level(2)
                    .aria_label(CARRIED)
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(CARRIED),
            );
        if let Some(attached) = attached {
            body = body.child(note(format!("{attached}. {WORDS_ONLY}")));
        }
        for (at, sent) in tray.iter().flat_map(|tray| tray.sent.iter().enumerate()) {
            let facts = sent.facts();
            let when = format!("r{}", sent.revision);
            let size = measure(facts.files, facts.blocks, facts.bytes);
            body = body.child(
                column()
                    .id(("carried-attachment", at))
                    .w_full()
                    .gap(px(2.))
                    .child(
                        row()
                            .gap(px(6.))
                            .child(icon(Glyph::File).size(px(14.)).flex_none())
                            .child(note(format!("{when} · {size}")).flex_1())
                            .child(self.view_attached(("carried", at), &when, &facts, model, cx)),
                    )
                    // The sheet wraps the names, so nothing that goes along is cut off here.
                    .child(
                        div()
                            .w_full()
                            .min_w_0()
                            .whitespace_normal()
                            .text_size(px(14.))
                            .line_height(px(21.))
                            .child(words(names(&facts))),
                    ),
            );
        }
        let fresh = button(
            "open-new-work",
            "Open New work",
            true,
            cx.listener(|p, _, w, cx| p.go(None, w, cx)),
        )
        .debug_selector(|| "open-new-work".into());
        Some(
            body.children(change.map(note))
                .child(note(FRESH_START))
                .child(row().child(fresh)),
        )
    }

    /// What an approval still rests on.
    pub(crate) fn attached_line(&self, task: &Task, model: &Model) -> Option<Div> {
        Some(note(sentence(model.trays(&task.id)?)?))
    }

    /// The context that waits with this exact queued follow-up.
    pub(crate) fn attached_to_queue(
        &self,
        task: &Task,
        queued: &Queued,
        model: &Model,
        cx: &Cx<P>,
    ) -> Option<Div> {
        let waiting = model
            .trays(&task.id)?
            .queued
            .as_ref()
            .filter(|next| next.ticket == queued.id)?;
        let line = self.attachment(
            ("attached-queued", 0),
            "Attached".into(),
            &waiting.facts(),
            model,
            cx,
        );
        Some(
            column()
                .gap_0()
                .pb(px(3.))
                .child(line)
                .when(queued.held, |s| {
                    s.child(note(
                        "Use in draft and Copy take the words alone. Removing the message removes this too, so view it first if you still need it.",
                    ))
                }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use studio_model::{SentTray, TrayEntry, TrayRole, WaitingTray};

    fn sent(digest: &str, revision: u64) -> SentTray {
        SentTray {
            digest: digest.repeat(64),
            bytes: 1_025,
            files: 9,
            blocks: 1,
            names: (0..8).map(|i| format!("src/{i}.rs")).collect(),
            revision,
        }
    }

    #[test]
    fn a_row_says_how_much_it_names_and_how_much_it_does_not() {
        let one = sent("a", 1);
        assert!(names(&one.facts()).ends_with("src/7.rs and 2 more"));
        assert_eq!(measure(1, 1, 1), "1 file · 1 text · 1 KiB");
        assert_eq!(measure(0, 2, 1_025), "2 texts · 2 KiB");

        let mut row = TrayRow {
            id: "t".into(),
            rev: 1,
            sent: vec![one, sent("b", 3)],
            queued: Some(WaitingTray {
                digest: "c".repeat(64),
                bytes: 10,
                files: 1,
                blocks: 0,
                names: vec!["src/0.rs".into()],
                ticket: "q1".into(),
            }),
        };
        assert_eq!(
            sentence(&row).as_deref(),
            Some(
                "The worker and every model review also read 2 attachments · 18 files · 2 texts · 3 KiB"
            ),
            "a waiting attachment has not reached a model"
        );
        let named = |digest: &str| title(&row, &digest.repeat(64));
        assert_eq!(named("b").as_deref(), Some("Attached context · r3"));
        assert_eq!(
            named("c").as_deref(),
            Some("Attached context · queued follow-up")
        );
        assert_eq!(named("d"), None, "only a digest of the row can be opened");
        row.sent.clear();
        assert_eq!(sentence(&row), None);
    }

    #[test]
    fn the_reader_shows_every_entry_and_never_hides_a_text_it_cannot_take_apart() {
        let text = "a ``` fence\n[Source src/b.ts:1 · orchard@abc]";
        let contents = TrayContents::new(vec![
            TrayEntry::File {
                role: TrayRole::Editable,
                path: "src/a.ts".into(),
                text: "export {}\n".into(),
            },
            TrayEntry::Note {
                label: "Review notes".into(),
                text: text.into(),
            },
        ]);
        let stored = serde_json::to_string(&contents).unwrap();
        assert_eq!(
            readable(stored),
            format!(
                "Editable: src/a.ts\n```\nexport {{}}\n```\n\nNote: Review notes\n````\n{text}\n````\n"
            )
        );
        for odd in [
            "",
            "plain",
            r#"{"version":2,"entries":[]}"#,
            r#"{"version":1,"entries":[]}"#,
        ] {
            assert_eq!(readable(odd.into()), odd);
        }
    }
}
