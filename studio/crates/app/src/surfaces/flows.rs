//! The flows that the runner has not ended, for as long as this app runs.
//!
//! A runner can stop at any moment and another one starts the same calls again. This record is what
//! keeps that safe: a question that was asked is asked for the same command or not at all, the first
//! answer to it is the only one, and both end with their flow. Nothing of it is written down, so an
//! app that starts again resumes no flow and no command of the session before.
//!
//! A call is open from the click on, but its line stays here until the disk holds its sequence. Until
//! then a new version waits for it as for any other flow, and no runner hears of it.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde_json::{Value, json};
use studio_ui::surface::runtime::execution_id;
use studio_ui::surface::{Answer, Call, ir};

/// The longest line that the runner reads. A longer call is refused here instead of lost there.
pub(super) const RUNNER_LINE: usize = 1024 * 1024;
/// Room in that line for the steps that a resent call names as asked, at most eight short ids.
const ASKED_ROOM: usize = 1024;
/// Room for the checkout, which is looked up after the length was checked. A path on macOS has at most
/// 1024 bytes, and JSON writes a byte as six at most.
const WORKSPACE_ROOM: usize = 6 * 1024;

/// One call that the runner has not answered yet.
struct Open {
    surface: String,
    hash: String,
    call: Value,
    /// The reservation that this call waits for. The runner may get its line once there is none.
    waits: Option<u64>,
    /// The questions that reached this app, with their commands. A resent call names them, so a runner
    /// that lost its own record of one refuses to ask it again.
    asked: BTreeMap<String, Vec<String>>,
    /// The person's answers as the runner reads them. A runner that stopped before it read one asks
    /// again, and the same answer goes back without a new sheet.
    answers: BTreeMap<String, String>,
}

impl Open {
    fn line(&self) -> String {
        if self.asked.is_empty() {
            return self.call.to_string();
        }
        let mut call = self.call.clone();
        call["asked"] = self.asked.keys().cloned().collect();
        call.to_string()
    }
}

/// What to do with a question of the runner.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Ask {
    /// The person decides. The page shows one sheet for a step, however often it is asked.
    Show,
    /// The person decided before the runner restarted. This line answers again.
    Answered(String),
    /// Nobody can be shown this question, so this line declines it.
    Decline(String),
}

#[derive(Default)]
pub(super) struct Flows {
    open: BTreeMap<String, Open>,
    /// Counts reservations, so the answer to one never counts for another call.
    reservations: u64,
}

impl Flows {
    /// Records a call that waits until its sequence is on disk, and returns the number of its
    /// reservation. `Ok(None)` says that this very call is open already.
    pub fn start(&mut self, call: &Call, session: &str) -> Result<Option<u64>, String> {
        if call.execution != execution_id(&call.instance, call.base, call.seq) {
            return Err("The flow does not match this layout's state, so it did not start.".into());
        }
        let mut line = json!({
            "t": "call",
            "session": session,
            "execution": call.execution,
            "instance": call.instance,
            "surface": call.surface,
            "hash": call.hash,
            "flow": call.flow,
            "base": call.base,
            "seq": call.seq,
            "input": call.input,
            "task": call.task,
            "workspace": null,
        });
        if line.to_string().len() > RUNNER_LINE - ASKED_ROOM - WORKSPACE_ROOM {
            return Err("The flow's input is larger than 1 MiB, so it did not start.".into());
        }
        if let Some(open) = self.open.get(&call.execution) {
            // The page never names a checkout, so it says nothing about which call this is.
            line["workspace"] = open.call["workspace"].clone();
            return if open.call == line {
                Ok(None)
            } else {
                Err("Another flow of this layout uses this step, so it did not start.".into())
            };
        }
        self.reservations += 1;
        let open = Open {
            surface: call.surface.clone(),
            hash: call.hash.clone(),
            call: line,
            waits: Some(self.reservations),
            asked: BTreeMap::new(),
            answers: BTreeMap::new(),
        };
        self.open.insert(call.execution.clone(), open);
        Ok(Some(self.reservations))
    }

    /// Whether this call still waits for this very reservation. One that ended meanwhile does not,
    /// even when the same call was made again.
    pub fn waits(&self, execution: &str, reservation: u64) -> bool {
        self.open
            .get(execution)
            .is_some_and(|open| open.waits == Some(reservation))
    }

    /// The sequence of this call is on disk. From here on a runner may get its line.
    pub fn release(&mut self, execution: &str, workspace: Option<PathBuf>) {
        if let Some(open) = self.open.get_mut(execution) {
            open.call["workspace"] = json!(workspace);
            open.waits = None;
        }
    }

    /// Whether a runner has this call, or gets it when it starts.
    pub fn sent(&self, execution: &str) -> bool {
        self.open
            .get(execution)
            .is_some_and(|open| open.waits.is_none())
    }

    /// Whether any open call is with a runner. The others still wait for the disk.
    pub fn any_sent(&self) -> bool {
        self.open.values().any(|open| open.waits.is_none())
    }

    /// The line that starts this flow, or starts it again. A call that waits for the disk has none.
    pub fn line(&self, execution: &str) -> Option<String> {
        self.open
            .get(execution)
            .filter(|open| open.waits.is_none())
            .map(Open::line)
    }

    /// Every open call that the disk answered, for a runner that just started.
    pub fn lines(&self) -> Vec<String> {
        self.open
            .values()
            .filter(|open| open.waits.is_none())
            .map(Open::line)
            .collect()
    }

    /// A question of the runner. An approval holds for one literal command of one step.
    pub fn ask(&mut self, execution: &str, step: &str, command: Option<Vec<String>>) -> Ask {
        let declined = || {
            let reason = "Studio cannot show this command, so it did not run.";
            Ask::Decline(answer_line(execution, step, &Answer::Denied(reason.into())))
        };
        let sent = self
            .open
            .get_mut(execution)
            .filter(|open| open.waits.is_none());
        let (Some(open), Some(command)) = (sent, command) else {
            return declined();
        };
        if !ir::valid_command(&command) {
            return declined();
        }
        match open.asked.get(step) {
            Some(before) if *before != command => return declined(),
            Some(_) => {}
            None => {
                open.asked.insert(step.to_owned(), command);
            }
        }
        open.answers
            .get(step)
            .map_or(Ask::Show, |kept| Ask::Answered(kept.clone()))
    }

    /// Keeps the person's answer and returns the line for the runner. An answer to a flow that ended,
    /// to a question that was never asked or to one that was answered before says nothing.
    pub fn answer(&mut self, execution: &str, step: &str, answer: &Answer) -> Option<String> {
        let open = self.open.get_mut(execution)?;
        if !open.asked.contains_key(step) || open.answers.contains_key(step) {
            return None;
        }
        let line = answer_line(execution, step, answer);
        open.answers.insert(step.to_owned(), line.clone());
        Some(line)
    }

    /// Forgets a flow that ended, with its questions and answers. Returns its layout.
    pub fn end(&mut self, execution: &str) -> Option<String> {
        self.open.remove(execution).map(|open| open.surface)
    }

    /// Forgets every flow. Returns each execution with its layout.
    pub fn end_all(&mut self) -> Vec<(String, String)> {
        std::mem::take(&mut self.open)
            .into_iter()
            .map(|(execution, open)| (execution, open.surface))
            .collect()
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.open.is_empty()
    }

    /// Whether a call waits for the disk.
    #[cfg(test)]
    pub fn any_waits(&self) -> bool {
        self.open.values().any(|open| open.waits.is_some())
    }

    pub fn running(&self, surface: &str) -> bool {
        self.open.values().any(|open| open.surface == surface)
    }

    /// Whether a flow of another version of this layout is open. Its version must stay installed until
    /// it ends, because the runner admits only the version that the lock names.
    pub fn busy(&self, surface: &str, hash: &str) -> bool {
        self.open
            .values()
            .any(|open| open.surface == surface && open.hash != hash)
    }

    #[cfg(test)]
    pub fn executions(&self) -> Vec<&str> {
        self.open.keys().map(String::as_str).collect()
    }

    /// Stands in for a running flow, as the page's call would start it.
    #[cfg(test)]
    pub fn stand_in(&mut self, execution: &str, surface: &str, hash: &str) {
        let open = Open {
            surface: surface.to_owned(),
            hash: hash.to_owned(),
            call: json!({ "t": "call", "execution": execution }),
            waits: None,
            asked: BTreeMap::new(),
            answers: BTreeMap::new(),
        };
        self.open.insert(execution.to_owned(), open);
    }
}

fn answer_line(execution: &str, step: &str, answer: &Answer) -> String {
    match answer {
        Answer::Ran { exit, log } => json!({ "t": "answer", "execution": execution, "step": step, "approved": true, "exit": exit, "log": log }),
        Answer::Denied(reason) => json!({ "t": "answer", "execution": execution, "step": step, "approved": false, "reason": reason }),
    }
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(seq: u64) -> Call {
        let instance = "board@repo:orchard".to_owned();
        Call {
            execution: execution_id(&instance, 2, seq),
            instance,
            surface: "board".into(),
            hash: "a".repeat(64),
            flow: "checks".into(),
            base: 2,
            seq,
            input: json!({}),
            repo: Some("orchard".into()),
            task: Value::Null,
        }
    }

    /// Starts a call as if the disk answered at once.
    fn started(flows: &mut Flows, call: &Call) {
        let reservation = flows.start(call, "s1").unwrap().expect("a new call");
        assert!(flows.waits(&call.execution, reservation));
        flows.release(&call.execution, None);
    }

    fn words(text: &str) -> Option<Vec<String>> {
        Some(text.split(' ').map(str::to_owned).collect())
    }

    fn ran(exit: i32) -> Answer {
        Answer::Ran {
            exit,
            log: "Terminal 1".into(),
        }
    }

    #[test]
    fn one_question_has_one_command_and_one_answer() {
        let mut flows = Flows::default();
        let call = call(1);
        let id = call.execution.as_str();
        started(&mut flows, &call);
        assert_eq!(flows.answer(id, "tests", &ran(0)), None, "never asked");
        assert_eq!(flows.ask(id, "tests", words("bun test")), Ask::Show);
        assert_eq!(flows.ask(id, "tests", words("bun test")), Ask::Show);
        assert!(matches!(
            flows.ask(id, "tests", words("bun publish")),
            Ask::Decline(_)
        ));
        let line = flows.answer(id, "tests", &ran(0)).unwrap();
        assert_eq!(
            flows.answer(id, "tests", &ran(1)),
            None,
            "the first one counts"
        );
        let late = Answer::Denied("This layout was removed.".into());
        assert_eq!(flows.answer(id, "tests", &late), None);
        assert_eq!(
            flows.ask(id, "tests", words("bun test")),
            Ask::Answered(line)
        );
        // An approval of one command never answers for another, whatever the runner says.
        assert!(matches!(
            flows.ask(id, "tests", words("bun publish")),
            Ask::Decline(_)
        ));
        assert!(matches!(flows.ask(id, "tests", None), Ask::Decline(_)));
        assert!(matches!(
            flows.ask("gone", "tests", words("bun test")),
            Ask::Decline(_)
        ));
        assert_eq!(flows.end(id).as_deref(), Some("board"));
        assert_eq!(flows.end(id), None);
        assert!(flows.is_empty() && flows.lines().is_empty());
    }

    #[test]
    fn a_resent_call_is_the_same_call_and_names_what_was_asked() {
        let mut flows = Flows::default();
        let call = call(1);
        started(&mut flows, &call);
        let first: Value = serde_json::from_str(&flows.line(&call.execution).unwrap()).unwrap();
        assert_eq!(first["session"], "s1");
        assert!(first.get("asked").is_none());
        flows.ask(&call.execution, "tests", words("bun test"));
        let mut again: Value = serde_json::from_str(&flows.lines()[0]).unwrap();
        assert_eq!(again["asked"], json!(["tests"]));
        again.as_object_mut().unwrap().remove("asked");
        assert_eq!(again, first);
    }

    #[test]
    fn a_call_that_reuses_an_execution_never_replaces_the_open_one() {
        let mut flows = Flows::default();
        let first = call(1);
        let reservation = flows.start(&first, "s1").unwrap().unwrap();
        let other = Call {
            input: json!({ "n": 2 }),
            ..first.clone()
        };
        let forged = Call {
            seq: 9,
            ..first.clone()
        };
        for waits in [true, false] {
            assert_eq!(flows.start(&first, "s1"), Ok(None), "it is open already");
            assert!(flows.start(&other, "s1").is_err());
            assert!(flows.start(&forged, "s1").is_err());
            assert_eq!(flows.waits(&first.execution, reservation), waits);
            flows.release(&first.execution, Some("/orchard".into()));
        }
        assert_eq!(flows.executions(), [first.execution.as_str()]);
        assert!(flows.running("board") && !flows.running("gauge"));
        assert!(flows.busy("board", "b") && !flows.busy("board", &first.hash));
    }

    #[test]
    fn a_call_that_waits_for_the_disk_is_open_and_no_runner_hears_of_it() {
        let mut flows = Flows::default();
        let call = call(1);
        let id = call.execution.as_str();
        let reservation = flows.start(&call, "s1").unwrap().unwrap();
        assert!(flows.running("board") && flows.busy("board", "b"));
        assert!(!flows.sent(id) && !flows.any_sent());
        assert!(flows.line(id).is_none() && flows.lines().is_empty());
        let early = flows.ask(id, "tests", words("bun test"));
        assert!(matches!(early, Ask::Decline(_)), "nobody can ask for it");

        // It ends, and the very same call is made again. Only its own reservation releases it.
        assert_eq!(flows.end(id).as_deref(), Some("board"));
        let again = flows.start(&call, "s1").unwrap().unwrap();
        assert!(!flows.waits(id, reservation) && flows.waits(id, again));
        flows.release(id, Some("/orchard".into()));
        assert!(flows.sent(id) && !flows.waits(id, again));
        let line: Value = serde_json::from_str(&flows.line(id).unwrap()).unwrap();
        assert_eq!(line["workspace"], "/orchard");
    }
}
