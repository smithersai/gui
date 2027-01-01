//! Connects the native page to the Studio host on this computer.
//!
//! [`Live`] implements [`studio_ui::Port`] with one [`studio_link::Session`]. Everything that can
//! wait runs on another thread and answers through one channel of [`Message`]s, so no call from the
//! page blocks. [`show`] opens the window and carries every answer back to it.
//!
//! The host is a separate process. It keeps working when this app quits.

#![cfg(unix)]
#![forbid(unsafe_code)]

mod chatgpt;
mod drafts;
mod host;
mod live;
mod proposal;
mod read_aloud;
pub mod setup;
mod surfaces;
mod voice;
mod working_set;

#[cfg(test)]
mod testing;

use std::cell::RefCell;
use std::rc::Rc;

use async_channel::Receiver;
use gpui::{App, AsyncApp, Result, Task, WindowHandle};
use studio_ui::{Event, WorkingPage};

pub use drafts::Drafts;
pub use host::{Host, Program, usual_home};
pub use live::{Live, Message};
pub use voice::{Limits, Voice};

type Page = WindowHandle<WorkingPage<Live>>;
type Events = Vec<Event<studio_link::Ticket>>;

/// Opens the window and starts the connection. The task ends when the window is gone.
pub fn show(cx: &mut App, port: Rc<RefCell<Live>>, inbox: Receiver<Message>) -> Task<Result<()>> {
    let opening = studio_ui::window::open(cx, port.clone());
    run_window(cx, port, inbox, opening)
}

/// Start the same host session after opening Studio directly or replacing
/// the setup view in the existing native window.
pub fn run_window(
    cx: &mut App,
    port: Rc<RefCell<Live>>,
    inbox: Receiver<Message>,
    opening: Task<Result<WindowHandle<WorkingPage<Live>>>>,
) -> Task<Result<()>> {
    port.borrow_mut().begin();
    carry(cx, port, inbox, opening)
}

/// Like [`run_window`], for a person who drafts before there are settings. It neither looks for the
/// host nor starts it. After the settings are saved, [`studio_ui::Port::reconnect`] does both, and
/// its answers reach this same window.
pub fn run_draft_window(
    cx: &mut App,
    port: Rc<RefCell<Live>>,
    inbox: Receiver<Message>,
    opening: Task<Result<WindowHandle<WorkingPage<Live>>>>,
) -> Task<Result<()>> {
    port.borrow().begin_draft();
    carry(cx, port, inbox, opening)
}

/// Carries every answer to the page until the window is gone.
fn carry(
    cx: &mut App,
    port: Rc<RefCell<Live>>,
    inbox: Receiver<Message>,
    opening: Task<Result<Page>>,
) -> Task<Result<()>> {
    cx.spawn(async move |cx| {
        let page = opening.await?;
        while let Ok(message) = inbox.recv().await {
            // The borrow must end first, because the page reads the port while it observes.
            let (events, link) = port.borrow_mut().handle(message);
            deliver(page, events, cx)?;
            if let Some(link) = link {
                let port = port.clone();
                cx.spawn(async move |cx| follow(link, &port, page, cx).await)
                    .detach();
            }
        }
        Ok(())
    })
}

/// Carries the events of one connection. A later connection has its own loop.
async fn follow(
    mut link: studio_link::Events,
    port: &RefCell<Live>,
    page: Page,
    cx: &mut AsyncApp,
) {
    while let Some(event) = link.recv().await {
        let events = port.borrow_mut().receive(event);
        if deliver(page, events, cx).is_err() {
            return;
        }
    }
}

fn deliver(page: Page, events: Events, cx: &mut AsyncApp) -> Result<()> {
    if events.is_empty() {
        return Ok(());
    }
    page.update(cx, |page, window, cx| {
        for event in events {
            page.observe(event, window, cx);
        }
    })
}
