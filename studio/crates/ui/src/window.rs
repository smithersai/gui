//! Native and browser windows for the working page.
//!
//! Register [`Assets`] with `Application::with_assets` before launch. Keep the
//! task from [`open`] alive and use its typed window handle to deliver events.

use std::{borrow::Cow, cell::RefCell, rc::Rc};

use gpui::{
    AnyWindowHandle, App, AppContext, AssetSource, Result, SharedString, Task, WindowBounds,
    WindowHandle, WindowOptions,
};

use crate::{Port, WorkingPage};

const TITLE: &str = "Smithers";
const MARK: &str = "mark.svg";
const MARK_BYTES: &[u8] = include_bytes!("../../../../site/paper/mark.svg");

/// Embedded artwork for `img("mark.svg")`. Preserve the colors of the site SVG.
pub struct Assets;

impl AssetSource for Assets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        match path {
            MARK => Ok(Some(Cow::Borrowed(MARK_BYTES))),
            _ => Ok(None),
        }
    }

    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        match path {
            "" | "." | "/" => Ok(vec![MARK.into()]),
            _ => Ok(Vec::new()),
        }
    }
}

struct FontsInstalled;
impl gpui::Global for FontsInstalled {}

/// Register Geist and Geist Mono once per GPUI application, before text layout.
/// [`open`] does this automatically. Custom window builders can call it directly.
pub fn install_fonts(cx: &mut App) -> Result<()> {
    if !cx.has_global::<FontsInstalled>() {
        cx.text_system().add_fonts(vec![
            Cow::Borrowed(include_bytes!("../fonts/Geist-Regular.ttf").as_slice()),
            Cow::Borrowed(include_bytes!("../fonts/Geist-Medium.ttf").as_slice()),
            Cow::Borrowed(include_bytes!("../fonts/Geist-SemiBold.ttf").as_slice()),
            Cow::Borrowed(include_bytes!("../fonts/GeistMono-Regular.ttf").as_slice()),
        ])?;
        cx.set_global(FontsInstalled);
    }
    Ok(())
}

/// Keep native traffic lights and tiling. The 44px Studio title row reserves
/// the first 82px for AppKit. Its empty space owns dragging and double-clicks.
#[cfg(not(target_family = "wasm"))]
pub fn options(cx: &App) -> WindowOptions {
    use gpui::{TitlebarOptions, px, size};

    let bounds = WindowBounds::centered(None, size(px(1280.), px(810.)), cx);
    // Allow the compact layout, including the composer with a keyboard open.
    let minimum = size(px(390.), px(544.)).min(&bounds.get_bounds().size);
    WindowOptions {
        window_bounds: Some(bounds),
        window_min_size: Some(minimum),
        titlebar: Some(TitlebarOptions {
            title: Some(TITLE.into()),
            appears_transparent: cfg!(target_os = "macos"),
            traffic_light_position: cfg!(target_os = "macos")
                .then(|| gpui::point(px(14.), px(15.))),
        }),
        app_owns_titlebar_drag: cfg!(target_os = "macos"),
        ..Default::default()
    }
}

/// Fill the browser viewport, including when it is smaller than a native window.
#[cfg(target_family = "wasm")]
pub fn options(cx: &App) -> WindowOptions {
    WindowOptions {
        window_bounds: cx
            .primary_display()
            .map(|display| WindowBounds::Windowed(display.visible_bounds())),
        titlebar: None,
        ..Default::default()
    }
}

/// Open a working page on the UI thread. The caller retains the host session.
pub fn open<P: Port>(
    cx: &mut App,
    port: Rc<RefCell<P>>,
) -> Task<Result<WindowHandle<WorkingPage<P>>>> {
    if let Err(error) = install_fonts(cx) {
        return Task::ready(Err(error));
    }
    cx.open_window(options(cx), move |window, cx| {
        // The browser ignores native title bar options. Set the document and
        // accessibility titles through GPUI after the canvas has been created.
        #[cfg(target_family = "wasm")]
        window.set_window_title(TITLE);
        cx.new(|cx| WorkingPage::new(port, window, cx))
    })
}

fn pages<P: Port>(cx: &App) -> Vec<WindowHandle<WorkingPage<P>>> {
    cx.windows()
        .into_iter()
        .filter_map(|window| window.downcast())
        .collect()
}

/// Whether the app may quit now. A page whose layouts hold something that quitting would lose
/// comes to the front with a question, and this returns false. Call it outside of any window
/// update, for example from `App::defer`, because a window that is being updated cannot answer.
pub fn may_quit<P: Port>(cx: &mut App) -> bool {
    pages::<P>(cx).into_iter().all(|page| {
        page.update(cx, |page, window, cx| page.may_leave(window, cx))
            .unwrap_or(true)
    })
}

/// Closes this window unless its page has a question first, as the window's own close button does.
/// The same rule as for [`may_quit`] applies to where it is called.
pub fn close<P: Port>(window: AnyWindowHandle, cx: &mut App) {
    let may_close = window.downcast::<WorkingPage<P>>().is_none_or(|page| {
        page.update(cx, |page, window, cx| page.may_leave(window, cx))
            .unwrap_or(true)
    });
    if may_close {
        let _ = window.update(cx, |_, window, _| window.remove_window());
    }
}

/// Hands over the words that only wait for a delay, for a quit that nobody can be asked about, such
/// as a log out. Call it before the port closes. It starts no flow and no other action.
pub fn keep_words<P: Port>(cx: &mut App) {
    for page in pages::<P>(cx) {
        let _ = page.update(cx, |page, _, cx| page.surface_keep_typed(cx));
    }
}
