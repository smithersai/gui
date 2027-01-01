//! Where the Working Set panel goes. It never covers part of the work and leaves the rest in view.
//!
//! With room, the panel docks beside the page and the page gets narrower. Without room, it is a
//! view of its own over the whole body, with a way back. It floats only where the person floated
//! it, and that choice is theirs for each width class.
//!
//! This is pure geometry. The page draws what it answers.

use crate::surface::layout::Rect;

/// The narrowest page that the panel docks beside. The request and the title row change to their
/// narrow form below 646 points, so beside the panel they keep their usual one.
pub(crate) const PAGE_MIN: f32 = 680.;
/// Above this width the reader and the changes take their wide form, with the list of files
/// beside the lines. Up to it the list is above them, so the lines have the whole width.
pub(crate) const WIDE: f32 = 800.;
/// The docked panel's width, and the share of the body it takes between them.
const DOCK_MIN: f32 = 340.;
const DOCK_MAX: f32 = 460.;
const DOCK_SHARE: f32 = 0.34;

/// Where the panel is drawn.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Home {
    /// Beside the page, at this width. The page ends where the panel begins.
    Docked(f32),
    /// Over the page, where the person put it.
    Floating(Rect),
    /// Instead of the page body, because both do not fit.
    Whole,
}

impl Home {
    /// The part of the body that other floats may use. A docked panel keeps its own.
    pub(crate) fn floor(self, body: Rect) -> Rect {
        match self {
            Self::Docked(width) => Rect {
                w: (body.w - width).max(0.),
                ..body
            },
            Self::Floating(_) | Self::Whole => body,
        }
    }
}

/// Places the panel in a body by width alone. `placed` is where the person floated it in this
/// width class. The page then also checks that its layout still fits beside a docked panel.
pub(crate) fn home(placed: Option<Rect>, body: Rect) -> Home {
    if let Some(rect) = placed {
        return Home::Floating(rect);
    }
    let width = (body.w * DOCK_SHARE).round().clamp(DOCK_MIN, DOCK_MAX);
    if body.w - width < PAGE_MIN {
        Home::Whole
    } else {
        Home::Docked(width)
    }
}

/// Whether the panel docks only once the sidebar steps aside. `beside` is where it goes with the
/// sidebar shown and `alone` where it goes without it.
pub(crate) fn needs_sidebar_room(beside: Home, alone: Home) -> bool {
    beside == Home::Whole && matches!(alone, Home::Docked(_))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::surface::layout::SIDEBAR;

    fn body(x: f32, w: f32) -> Rect {
        Rect {
            x,
            y: 45.,
            w,
            h: 755.,
        }
    }

    /// Whether the sidebar of a window this wide steps aside for the panel.
    fn steps_aside(placed: Option<Rect>, window: f32) -> bool {
        needs_sidebar_room(
            home(placed, body(SIDEBAR, window - SIDEBAR)),
            home(placed, body(0., window)),
        )
    }

    #[test]
    fn the_panel_docks_only_beside_a_usable_page() {
        for width in [0., 390., 646., 720., 900., 1_000.] {
            assert_eq!(home(None, body(0., width)), Home::Whole, "{width}");
        }
        for width in [1_050., 1_280., 1_920., 3_000.] {
            let Home::Docked(panel) = home(None, body(0., width)) else {
                panic!("{width} has room beside the page");
            };
            assert!((DOCK_MIN..=DOCK_MAX).contains(&panel), "{width}: {panel}");
            assert!(width - panel >= PAGE_MIN, "{width}: {panel}");
            let floor = Home::Docked(panel).floor(body(0., width));
            assert_eq!(floor.right() + panel, width, "floats stop at the panel");
        }
    }

    #[test]
    fn a_float_the_person_placed_stays_a_float_at_every_width() {
        let mine = body(40., 300.);
        for width in [390., 1_050., 1_920.] {
            let home = home(Some(mine), body(0., width));
            assert_eq!(home, Home::Floating(mine));
            assert_eq!(home.floor(body(0., width)), body(0., width));
            assert!(!steps_aside(Some(mine), SIDEBAR + width));
        }
    }

    #[test]
    fn the_sidebar_steps_aside_only_when_that_makes_the_room() {
        assert!(steps_aside(None, 1_050.));
        assert!(!steps_aside(None, 940.), "there is no room even without it");
        assert!(!steps_aside(None, 1_280.), "both fit, so it stays");
    }
}
