//! Looks at pixels. The accessibility tree says what a page contains and never whether a person can see it.
//!
//! The real text system of macOS works only on the main thread, so this test has no harness.

#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
fn main() {
    ink::a_person_can_read_what_they_type();
    println!("a person can read what they type ... ok");
}

#[cfg(target_os = "macos")]
mod ink {
    use std::sync::Arc;

    use gpui::{AnyWindowHandle, AppContext, HeadlessAppContext, Render, px, size};

    struct Line(&'static str);

    impl Render for Line {
        fn render(
            &mut self,
            _: &mut gpui::Window,
            _: &mut gpui::Context<Self>,
        ) -> impl gpui::IntoElement {
            use gpui::{ParentElement, Styled};
            gpui::div()
                .size_full()
                .bg(gpui::white())
                .text_color(gpui::black())
                .text_size(px(40.))
                .font_family("Geist")
                .child(self.0)
        }
    }

    pub fn a_person_can_read_what_they_type() {
        // The same platform and features as the app.
        let text = gpui_platform::current_platform(true).text_system();
        let mut cx = HeadlessAppContext::with_platform(
            text,
            Arc::new(studio_ui::window::Assets),
            gpui_platform::current_headless_renderer,
        );
        cx.update(|cx| studio_ui::window::install_fonts(cx).unwrap());
        let dark = |cx: &mut HeadlessAppContext, words| {
            let window = cx
                .open_window(size(px(400.), px(100.)), |_, cx| cx.new(|_| Line(words)))
                .unwrap();
            cx.run_until_parked();
            let window: AnyWindowHandle = window.into();
            cx.update_window(window, |_, window, _| window.refresh())
                .unwrap();
            cx.run_until_parked();
            let image = cx.capture_screenshot(window).unwrap();
            image.pixels().filter(|pixel| pixel.0[0] < 128).count()
        };
        let empty = dark(&mut cx, "");
        let words = dark(&mut cx, "Smithers");
        assert_eq!(empty, 0, "an empty page has no ink");
        assert!(
            words > 500,
            "only {words} dark pixels, so nobody can read the page"
        );
    }
}
