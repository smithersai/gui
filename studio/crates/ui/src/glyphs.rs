//! Studio's 24-unit outline icons. Use static art so GPUI can reuse rasterized
//! glyphs across rows, windows and frames. Controls own the accessible names.
use gpui::{Styled, Svg, px, rgb, svg};

use super::INK;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Glyph {
    Search,
    New,
    Sidebar,
    #[cfg(unix)]
    Terminal,
    Inbox,
    ChevronLeft,
    ChevronRight,
    ChevronDown,
    Mic,
    MicOff,
    Speaker,
    Stop,
    Branch,
    File,
    Folder,
    Layers,
    /// Panels of a window. The layout switcher uses it, so it never looks like Models.
    Layout,
    /// More items than the row has room for.
    More,
    Device,
    ArrowUp,
    Check,
    Alert,
    Clock,
    Review,
}

pub(crate) fn icon(glyph: Glyph) -> Svg {
    macro_rules! outline {
        ($art:literal) => {
            concat!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">"#,
                $art, "</svg>"
            )
            .as_bytes()
        };
    }
    let bytes = match glyph {
        Glyph::Search => outline!(r#"<circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/>"#),
        Glyph::New => outline!(
            r#"<path d="M11 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6M9 15l1-4 9-9 3 3-9 9-4 1Zm8-11 3 3"/>"#
        ),
        #[cfg(unix)]
        Glyph::Terminal => outline!(
            r#"<rect x="2.5" y="4" width="19" height="16" rx="2.5"/><path d="m6.5 9 3 3-3 3M13 15h4"/>"#
        ),
        Glyph::Sidebar => {
            outline!(r#"<rect x="2.5" y="4" width="19" height="16" rx="2.5"/><path d="M9 4v16"/>"#)
        }
        Glyph::Inbox => outline!(
            r#"<path d="M2.5 14 6 5h12l3.5 9v4.5a1 1 0 0 1-1 1h-17a1 1 0 0 1-1-1ZM3 14h5l1.5 2h5l1.5-2h5"/>"#
        ),
        Glyph::ChevronLeft => outline!(r#"<path d="m15 5-7 7 7 7"/>"#),
        Glyph::ChevronRight => outline!(r#"<path d="m9 5 7 7-7 7"/>"#),
        Glyph::ChevronDown => outline!(r#"<path d="m5 9 7 7 7-7"/>"#),
        Glyph::Mic => outline!(
            r#"<rect x="8.5" y="2" width="7" height="12" rx="3.5"/><path d="M5 10v1a7 7 0 0 0 14 0v-1M12 18v4M9 22h6"/>"#
        ),
        Glyph::MicOff => outline!(
            r#"<path d="m3 3 18 18M5 10v1a7 7 0 0 0 12 5M19 12v-2M12 18v4M9 22h6M8.5 8.5v2a3.5 3.5 0 0 0 5.5 3M15.5 10V5.5a3.5 3.5 0 0 0-7-1"/>"#
        ),
        Glyph::Speaker => outline!(
            r#"<path d="M3 9h4l5-4v14l-5-4H3ZM15.5 8.5a5 5 0 0 1 0 7M18 5.5a9 9 0 0 1 0 13"/>"#
        ),
        Glyph::Stop => {
            outline!(r#"<rect x="5" y="5" width="14" height="14" rx="2" fill="black"/>"#)
        }
        Glyph::Branch => outline!(
            r#"<circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="5" r="2.5"/><path d="M6 8v8m12-8q0 5-6 5t-6 4"/>"#
        ),
        Glyph::File => outline!(r#"<path d="M6 2h8l5 5v14H5V2h1Zm8 0v6h5M9 12h6m-6 4h4"/>"#),
        Glyph::Folder => outline!(
            r#"<path d="M2.5 6a2 2 0 0 1 2-2H10l2 3h7.5a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2Z"/>"#
        ),
        Glyph::Layers => {
            outline!(r#"<path d="M2 7 12 2l10 5-10 5ZM3 12l9 4.5 9-4.5M3 17l9 4.5 9-4.5"/>"#)
        }
        Glyph::Layout => outline!(
            r#"<rect x="3" y="3.5" width="7.5" height="17" rx="1.5"/><rect x="13.5" y="3.5" width="7.5" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7.5" height="7" rx="1.5"/>"#
        ),
        Glyph::More => outline!(
            r#"<circle cx="5.5" cy="12" r="1.3" fill="black"/><circle cx="12" cy="12" r="1.3" fill="black"/><circle cx="18.5" cy="12" r="1.3" fill="black"/>"#
        ),
        Glyph::Device => {
            outline!(r#"<path d="M4 17V6a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v11M2 18h20l-1 1H3Z"/>"#)
        }
        Glyph::ArrowUp => outline!(r#"<path d="M12 20V4M5 11l7-7 7 7"/>"#),
        Glyph::Check => outline!(r#"<path d="m4 12 5 5L20 6"/>"#),
        Glyph::Alert => outline!(r#"<circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 3v.25"/>"#),
        Glyph::Clock => outline!(r#"<circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/>"#),
        Glyph::Review => outline!(r#"<path d="M5 3h14v18H5zM9 9h6m-3-3v6m-3 4h6"/>"#),
    };
    svg()
        .flex_none()
        .size(px(16.))
        .text_color(rgb(INK))
        .data(bytes)
}
