//! The sentences for the failure codes of a host. `protocol/problems.json` holds them for both clients.

use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::LazyLock;

use serde::Deserialize;

use crate::Task;

/// What went wrong, and what a person can do about it.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Problem {
    /// One sentence that names the cause.
    pub what: Cow<'static, str>,
    /// One or two sentences that name the next action.
    pub next: Cow<'static, str>,
}

static PROBLEMS: LazyLock<HashMap<&str, Problem>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../protocol/problems.json"))
        .expect("a test reads every sentence of this bundled file")
});

impl Problem {
    /// Explains a code. A newer host may send a code that this client does not know.
    #[must_use]
    pub fn of(code: &str) -> Self {
        PROBLEMS.get(code).cloned().unwrap_or_else(|| Self {
            what: format!("This step stopped with the code {code}.").into(),
            next: "Send the request again.".into(),
        })
    }
}

impl Task {
    /// The problem of this task as text. The advice to send work again only fits work without a
    /// change. Any other task says what to do through [`Task::blocked`].
    #[must_use]
    pub fn problem_text(&self) -> Option<String> {
        let Problem { what, next } = Problem::of(self.problem.as_deref()?);
        Some(match self.blocked.as_deref() {
            None | Some("no_candidate") => format!("{what} {next}"),
            Some(_) => what.into_owned(),
        })
    }
}
