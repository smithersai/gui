//! What stands in the way of setup, in words for the person, and what they can do about it.

use std::fmt;
use std::path::{Path, PathBuf};

/// Setup only tells this. It never follows a step or runs a command by itself.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Problem {
    pub message: String,
    /// The repository that it is about, when there is one.
    pub repository: Option<PathBuf>,
    /// What helps, in the order to do it. Empty when the message already says enough.
    pub steps: Vec<String>,
    /// One line for Terminal that belongs to the steps. Every path in it is quoted for a shell.
    pub command: Option<String>,
}

impl Problem {
    pub(super) fn step(mut self, text: impl Into<String>) -> Self {
        self.steps.push(text.into());
        self
    }

    pub(super) fn run(mut self, command: impl Into<String>) -> Self {
        self.command = Some(command.into());
        self
    }

    pub(super) fn about(mut self, repository: &Path) -> Self {
        self.repository = Some(repository.to_owned());
        self
    }
}

impl From<String> for Problem {
    fn from(message: String) -> Self {
        Self {
            message,
            repository: None,
            steps: Vec::new(),
            command: None,
        }
    }
}

impl From<&str> for Problem {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}

impl fmt::Display for Problem {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(&self.message)
    }
}
