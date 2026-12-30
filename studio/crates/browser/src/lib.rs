//! A single embedded GPUI window. The pairing page initializes Wasm first and
//! calls `launch` once with the code the person supplied. No automatic startup.

#![forbid(unsafe_code)]
#![cfg(any(target_family = "wasm", test))]

mod drafts;
mod port;
#[cfg(any(target_family = "wasm", test))]
#[cfg_attr(not(target_family = "wasm"), allow(dead_code))]
mod socket;
mod speech;

#[cfg(target_family = "wasm")]
mod browser {
    use std::cell::RefCell;
    use std::rc::Rc;

    use async_channel::{Receiver, bounded};
    use gpui::{App, ApplicationHandle, AsyncApp, QuitMode, Task, WindowHandle};
    use js_sys::Function;
    use studio_link::Ticket;
    use studio_ui::{Event, WorkingPage, window};
    use studio_wire::Token;
    use wasm_bindgen::prelude::*;

    use crate::port::live::{Inbox, Live};

    type Page = WindowHandle<WorkingPage<Live>>;
    type Port = Rc<RefCell<Live>>;

    struct Studio {
        app: ApplicationHandle,
        pump: Task<()>,
    }

    thread_local! {
        static STUDIO: RefCell<Option<Studio>> = const { RefCell::new(None) };
    }

    /// Report only the outcome of startup. Reconnect and later connection
    /// failures belong to the working page, which stays open with its drafts.
    #[wasm_bindgen]
    pub fn launch(token: String, notify: Function) -> Result<(), JsValue> {
        if STUDIO.with_borrow(Option::is_some) {
            return Err(JsValue::from_str("Studio is already open."));
        }
        if web_sys::window().is_none() {
            let _ = notify.call1(&JsValue::UNDEFINED, &"error".into());
            return Err(JsValue::from_str("Studio needs a browser window."));
        }

        gpui_platform::web_init();
        // GPUI drops the launch callback if both graphics backends fail.
        // Closing this channel then wakes the same failure path as a bad pairing.
        let (started, graphics) = bounded(1);
        let app = gpui_platform::single_threaded_web()
            .with_assets(window::Assets)
            .with_quit_mode(QuitMode::Explicit)
            .run_embedded(move |_| {
                let _ = started.try_send(());
            });
        let pump = app.update(|cx| {
            cx.spawn(async move |cx| {
                let Some((page, port, mut inbox)) = open(cx, graphics, Token(token)).await else {
                    let _ = notify.call1(&JsValue::UNDEFINED, &"error".into());
                    return;
                };
                let _ = notify.call1(&JsValue::UNDEFINED, &"ready".into());
                drop(notify);
                while let Some(events) = inbox.next(&port).await {
                    if !deliver(page, events, cx) {
                        break;
                    }
                }
            })
        });
        STUDIO.set(Some(Studio { app, pump }));
        Ok(())
    }

    /// Invoked on pagehide, including if startup is still in progress.
    #[wasm_bindgen]
    pub fn shutdown() {
        if let Some(Studio { app, pump }) = STUDIO.take() {
            drop(pump);
            app.update(App::shutdown);
        }
    }

    async fn open(
        cx: &mut AsyncApp,
        graphics: Receiver<()>,
        token: Token,
    ) -> Option<(Page, Port, Inbox)> {
        graphics.recv().await.ok()?;
        let (live, inbox) = Live::open(token).await?;
        let port = Rc::new(RefCell::new(live));
        let closing = port.clone();
        let opening = cx.update(|cx| {
            cx.on_app_quit(move |_| {
                closing.borrow_mut().close();
                async {}
            })
            .detach();
            window::open(cx, port.clone())
        });
        let page = opening.await.ok()?;
        // The page uses Updated to reconcile a restored selection and choose
        // the sole repository or model, even when the snapshot preceded it.
        deliver(page, vec![Event::Updated], cx).then_some((page, port, inbox))
    }

    fn deliver(page: Page, events: Vec<Event<Ticket>>, cx: &mut AsyncApp) -> bool {
        events.is_empty()
            || page
                .update(cx, |page, window, cx| {
                    for event in events {
                        page.observe(event, window, cx);
                    }
                })
                .is_ok()
    }
}
