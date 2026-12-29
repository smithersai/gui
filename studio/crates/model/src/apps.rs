//! Personal views that a person installed on their host.
//!
//! A view is data. It holds literal text and names live sections that this app draws itself, so it
//! can never run code, load anything or state a result of its own.

/// A host with at least one installed view lists this capability as proven. No other host is asked.
pub const APPS_CAPABILITY: &str = "studio.apps";
/// The most views in one answer.
pub const MAX_APPS: usize = 8;
/// The most blocks in one view.
pub const MAX_APP_BLOCKS: usize = 8;
/// The longest title in UTF-8 bytes.
pub const MAX_APP_TITLE_BYTES: usize = 64;
/// The longest text block in UTF-8 bytes.
pub const MAX_APP_TEXT_BYTES: usize = 384;

/// One installed view. The debug output contains its text, so do not log it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AppView {
    /// Unique within an answer, such as `release/today`.
    pub id: String,
    /// Show this as literal text.
    pub title: String,
    /// At least one block, in the order to show them. A block may appear more than once.
    pub blocks: Vec<AppBlock>,
}

/// One part of a view. Everything except the text comes from the task on screen.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AppBlock {
    /// Words of the view's author. Show them as literal text, and never as evidence.
    Text {
        text: String,
    },
    Request,
    Branch,
    Runs,
    Proofs,
    /// Opens the changes in this app.
    Changes,
    /// Opens the activity in this app.
    Activity,
    /// Opens the evidence in this app.
    Evidence,
}
