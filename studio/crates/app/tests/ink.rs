//! Looks at pixels. The accessibility tree says what a page contains and never whether a person can see it.
//!
//! The real text system of macOS works only on the main thread, so this test has no harness.

#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
fn main() {
    let mut page = ink::Page::new();
    ink::a_person_can_read_what_they_type(&mut page);
    println!("a person can read what they type ... ok");
    ink::code_keeps_two_dashes_apart(&mut page);
    println!("code keeps two dashes apart ... ok");
}

#[cfg(target_os = "macos")]
mod ink {
    use std::sync::Arc;

    use gpui::{
        AnyWindowHandle, AppContext, Div, HeadlessAppContext, ParentElement, Render, Styled, px,
        size,
    };

    struct Line(fn() -> Div, &'static str);

    impl Render for Line {
        fn render(
            &mut self,
            _: &mut gpui::Window,
            _: &mut gpui::Context<Self>,
        ) -> impl gpui::IntoElement {
            (self.0)()
                .size_full()
                .bg(gpui::white())
                .text_color(gpui::black())
                .text_size(px(40.))
                .line_height(px(60.))
                .child(self.1)
        }
    }

    pub struct Page(HeadlessAppContext);

    impl Page {
        pub fn new() -> Self {
            // The same platform and features as the app.
            let text = gpui_platform::current_platform(true).text_system();
            let mut cx = HeadlessAppContext::with_platform(
                text,
                Arc::new(studio_ui::window::Assets),
                gpui_platform::current_headless_renderer,
            );
            cx.update(|cx| studio_ui::window::install_fonts(cx).unwrap());
            Self(cx)
        }

        /// The dark pixels of each column.
        fn columns(&mut self, look: fn() -> Div, words: &'static str) -> Vec<usize> {
            let cx = &mut self.0;
            let window = cx
                .open_window(size(px(400.), px(100.)), |_, cx| {
                    cx.new(|_| Line(look, words))
                })
                .unwrap();
            cx.run_until_parked();
            let window: AnyWindowHandle = window.into();
            cx.update_window(window, |_, window, _| window.refresh())
                .unwrap();
            cx.run_until_parked();
            let image = cx.capture_screenshot(window).unwrap();
            let mut columns = vec![0; image.width() as usize];
            for (x, _, pixel) in image.enumerate_pixels() {
                columns[x as usize] += usize::from(pixel.0[0] < 128);
            }
            columns
        }
    }

    fn prose() -> Div {
        gpui::div().font_family("Geist")
    }

    pub fn a_person_can_read_what_they_type(page: &mut Page) {
        let empty: usize = page.columns(prose, "").iter().sum();
        let words: usize = page.columns(prose, "Smithers").iter().sum();
        assert_eq!(empty, 0, "an empty page has no ink");
        assert!(
            words > 500,
            "only {words} dark pixels, so nobody can read the page"
        );
    }

    pub fn code_keeps_two_dashes_apart(page: &mut Page) {
        // Where each piece of ink starts, from left to right.
        let starts = |columns: Vec<usize>| -> Vec<usize> {
            let first = |x: &usize| columns[*x] > 0 && (*x == 0 || columns[x - 1] == 0);
            (0..columns.len()).filter(first).collect()
        };
        let one = starts(page.columns(studio_ui::code, "-"));
        let two = starts(page.columns(studio_ui::code, "--"));
        assert_eq!((one.len(), two.len()), (1, 2), "{one:?} {two:?}");
        assert_eq!(one[0], two[0], "the first dash moved");
    }
}
