//! Leaving while a layout holds something that is not saved: what is kept without a question, what
//! the question names, and what each answer does. The close button of the window is the way out
//! here. `crates/app/src/app/quit_tests.rs` takes the menu's ways with the real port and disk.

use super::*;
use gpui::div;

const INSTANCE: &str = "notes@global";
/// Sends what is typed after 100 ms and keeps at most 12 characters.
const NOTE: &str = "/root/children/0";
/// Waits for Return.
const TITLE: &str = "/root/children/1";
/// Starts a flow with what is typed, after 100 ms.
const QUERY: &str = "/root/children/2";
const FORM: &str = "/root/children/3";

const FLOW: &str = r#"{
  "flow": 1, "id": "find", "title": "Find", "input": { "type": "object" },
  "steps": [{ "id": "run", "run": "terminal.run", "title": "Find it", "command": ["true"] }],
  "success": [], "failure": []
}"#;

/// A layout with one of each way in which words reach its state. The state takes only short names
/// from the form, although the form itself allows longer ones.
fn desk() -> surface::Bundle {
    let mut m = manifest("notes", json!({ "kind": "view", "view": "main" }));
    m["title"] = json!("Notes");
    m["instance"] = json!("global");
    m["grants"] = json!(["terminal.run"]);
    m["state"] = json!({
        "schemaVersion": 1,
        "schema": {
            "type": "object",
            "additionalProperties": false,
            "required": ["note", "title", "query", "sent"],
            "properties": {
                "note": { "type": "string", "maxLength": 12 },
                "title": { "type": "string", "maxLength": 80 },
                "query": { "type": "string", "maxLength": 80 },
                "report": {
                    "type": "object",
                    "required": ["name"],
                    "properties": {
                        "name": { "type": "string", "title": "Name", "minLength": 1, "maxLength": 80 },
                        "hours": { "type": "integer", "title": "Hours", "minimum": 0, "maximum": 9, "default": 1 }
                    }
                },
                "sent": {
                    "type": "array",
                    "maxItems": 5,
                    "items": {
                        "type": "object",
                        "properties": { "name": { "type": "string", "maxLength": 10 } }
                    }
                }
            }
        },
        "initial": { "note": "", "title": "", "query": "", "sent": [] }
    });
    let view = json!({
        "view": 1, "id": "main", "title": "Main",
        "root": {
            "type": "stack",
            "children": [
                { "type": "input", "bind": "/note", "label": "Note", "debounce": 100 },
                { "type": "input", "bind": "/title", "label": "Title" },
                {
                    "type": "input", "bind": "/query", "label": "Query", "debounce": 100,
                    "on": [
                        { "do": "local.set", "path": "/query", "value": { "$event": "/value" } },
                        { "do": "flow.find", "input": { "q": { "$event": "/value" } } }
                    ]
                },
                {
                    "type": "form", "label": "Report", "schema": "/properties/report",
                    "fields": ["name", "hours"], "submit": "Send", "reset": true,
                    "on": [{ "do": "local.push", "path": "/sent", "value": { "$event": "/value" }, "limit": 5 }]
                }
            ]
        }
    });
    let files: surface::Files = [
        ("surface.json", m.to_string()),
        ("views/main.json", view.to_string()),
        ("flows/find.json", FLOW.to_owned()),
    ]
    .into_iter()
    .map(|(name, text)| (name.to_owned(), text.into_bytes()))
    .collect();
    surface::ir::parse(&files, &surface::canonical_hash(&files)).unwrap_or_else(|p| panic!("{p:?}"))
}

type Page = Entity<WorkingPage<Surfaced>>;

fn input(at: &str) -> String {
    surface::page::input_key("main", at, None)
}

fn name_field() -> String {
    surface::page::input_key("main", FORM, Some("name"))
}

fn type_into(page: &Page, cx: &mut VisualTestContext, key: &str, text: &str) {
    tree(cx);
    page.update_in(cx, |p, w, cx| {
        let field = p.surfaces.field(key).expect("the field is drawn");
        w.focus(&field.focus_handle(cx), cx);
    });
    tree(cx);
    cx.simulate_input(text);
    cx.run_until_parked();
}

fn text_of(page: &Page, cx: &mut VisualTestContext, key: &str) -> String {
    page.update(cx, |p, cx| {
        let field = p.surfaces.field(key).expect("the field is drawn");
        field.read(cx).text().to_owned()
    })
}

fn focused(page: &Page, cx: &mut VisualTestContext, key: &str) -> bool {
    page.update_in(cx, |p, w, cx| {
        let field = p.surfaces.field(key).expect("the field is drawn");
        field.focus_handle(cx).is_focused(w)
    })
}

/// The answer that the close button of the window gets. Nothing closes here, so a test goes on.
fn may_close(cx: &mut VisualTestContext) -> bool {
    let answer = cx.simulate_close();
    cx.run_until_parked();
    answer
}

fn asked(page: &Page, cx: &mut VisualTestContext) -> bool {
    page.update(cx, |p, _| matches!(p.sheet, Some(crate::Sheet::Leave(_))))
}

/// Every line of the question, without the places.
fn lost(page: &Page, cx: &mut VisualTestContext) -> Vec<String> {
    page.update(cx, |p, cx| {
        let unsaved = p.surface_unsaved(cx);
        unsaved.into_iter().flat_map(|u| u.what).collect()
    })
}

fn back(cx: &mut VisualTestContext) {
    tree(cx);
    press(cx, "escape");
    tree(cx);
}

fn saves(port: &Rc<RefCell<Surfaced>>) -> Vec<surface::Stored> {
    port.borrow()
        .requests
        .iter()
        .filter_map(|r| match r {
            Request::Save { stored, .. } => Some(stored.clone()),
            _ => None,
        })
        .collect()
}

fn tell(page: &Page, cx: &mut VisualTestContext, reply: Reply) {
    page.update_in(cx, |p, w, cx| p.observe(Event::Surface(reply), w, cx));
    tree(cx);
}

/// The flow of the query, started by typing into it.
fn find(
    page: &Page,
    port: &Rc<RefCell<Surfaced>>,
    cx: &mut VisualTestContext,
) -> surface::runtime::Call {
    type_into(page, cx, &input(QUERY), "eggs");
    wait(cx, 150);
    calls(port).pop().expect("the flow started")
}

/// Words that only wait for their delay are saved at once, with the one save that the delay would
/// have made, and nobody is asked.
#[gpui::test]
fn words_behind_a_delay_are_saved_without_a_question(cx: &mut TestAppContext) {
    let (page, port, cx) = chosen(cx, desk());
    type_into(&page, cx, &input(NOTE), "milk");
    assert!(saves(&port).is_empty(), "the delay has not ended");
    assert!(may_close(cx));
    assert!(!asked(&page, cx));
    wait(cx, 500);
    let saved = saves(&port);
    assert_eq!(saved.len(), 1, "the delay does not send them again");
    assert_eq!(saved[0].value["note"], "milk");
}

/// Words behind a running flow are named and never shown. Asking again is no answer, going back
/// loses nothing, and the question ends by itself once the flow has.
#[gpui::test]
fn words_behind_a_flow_hold_the_window_open(cx: &mut TestAppContext) {
    let (page, port, cx) = chosen(cx, desk());
    let call = find(&page, &port, cx);
    type_into(&page, cx, &input(NOTE), "cucumber");
    wait(cx, 150);
    assert!(!may_close(cx));
    assert!(asked(&page, cx));
    assert_eq!(
        lost(&page, cx),
        [
            "“Note” has words that wait for “Find” to finish.",
            "“Find” is still running. Quitting ends it, and its result is lost.",
        ]
    );
    let question = tree(cx);
    assert!(question.contains("Quit Smithers?"), "{question}");
    assert!(question.contains("Keep working"), "{question}");
    assert!(
        !question.contains("cucumber"),
        "the question never repeats what was typed {question}"
    );
    assert!(!may_close(cx), "asking again is no answer");
    assert!(asked(&page, cx));

    back(cx);
    assert!(!asked(&page, cx));
    assert_eq!(text_of(&page, cx, &input(NOTE)), "cucumber");
    assert!(
        focused(&page, cx, &input(NOTE)),
        "the keyboard returns to the field"
    );

    assert!(!may_close(cx));
    settle(&page, cx, &call);
    assert_eq!(state_of(&page, cx, INSTANCE)["note"], "cucumber");
    assert!(lost(&page, cx).is_empty());
    assert!(asked(&page, cx), "only the person leaves");
    let question = tree(cx);
    assert!(question.contains("You can quit."), "{question}");
    assert!(may_close(cx));
    assert_eq!(calls(&port).len(), 1);
}

/// Words that would start a flow are never sent because someone quits, and no delay sends them
/// while the question is open. Staying sends them as usual.
#[gpui::test]
fn no_flow_starts_because_someone_quits(cx: &mut TestAppContext) {
    let (page, port, cx) = chosen(cx, desk());
    type_into(&page, cx, &input(QUERY), "eggs");
    assert!(!may_close(cx));
    assert_eq!(
        lost(&page, cx),
        ["“Query” has words that are not sent yet. Sending them can start “Find”."]
    );
    wait(cx, 500);
    assert!(
        calls(&port).is_empty(),
        "nothing starts behind the question"
    );
    TestAppContext::update(cx, crate::window::keep_words::<Surfaced>);
    assert!(calls(&port).is_empty(), "nor at the last step of a quit");
    back(cx);
    assert_eq!(calls(&port).len(), 1, "staying sends them as usual");
}

/// Only its own button leaves with something unsaved. What could be saved was saved before.
#[cfg(debug_assertions)]
#[gpui::test]
fn quitting_anyway_closes_the_window_and_sends_nothing(cx: &mut TestAppContext) {
    let (page, port, cx) = chosen(cx, desk());
    type_into(&page, cx, &input(QUERY), "eggs");
    type_into(&page, cx, &input(NOTE), "milk");
    assert!(!may_close(cx));
    tap(cx, "leave-stay");
    assert!(!asked(&page, cx));
    // The person stayed, so the query goes out after its delay and its flow runs.
    wait(cx, 150);
    assert_eq!(calls(&port).len(), 1);
    assert!(!may_close(cx));
    let before = port.borrow().requests.len();
    tap(cx, "leave-lose");
    assert!(cx.windows().is_empty());
    assert_eq!(port.borrow().requests.len(), before, "leaving asks nothing");
    assert_eq!(saves(&port).last().unwrap().value["note"], "milk");
    assert!(answers(&port).is_empty());
}

/// A form is not written to disk on its own. It holds the window until it is sent, and a sent form
/// is empty everywhere, also in the field that still has the keyboard.
#[gpui::test]
fn a_half_filled_form_asks_until_it_is_sent(cx: &mut TestAppContext) {
    let (page, port, cx) = chosen(cx, desk());
    type_into(&page, cx, &name_field(), "Crash");
    assert!(!may_close(cx));
    assert_eq!(
        lost(&page, cx),
        ["The form “Report” is filled in and not sent."]
    );
    assert!(saves(&port).is_empty(), "nobody handed the form over");
    back(cx);
    assert_eq!(text_of(&page, cx, &name_field()), "Crash");
    press(cx, "enter");
    tree(cx);
    assert_eq!(
        state_of(&page, cx, INSTANCE)["sent"],
        json!([{ "name": "Crash", "hours": 1 }])
    );
    assert_eq!(text_of(&page, cx, &name_field()), "");
    assert!(may_close(cx));
}

/// The layout's state refuses this name. The form keeps it, and quitting asks about it.
#[gpui::test]
fn a_refused_form_keeps_what_was_filled_in(cx: &mut TestAppContext) {
    let (page, _, cx) = chosen(cx, desk());
    type_into(&page, cx, &name_field(), "Crash on every save");
    press(cx, "enter");
    tree(cx);
    assert_eq!(state_of(&page, cx, INSTANCE)["sent"], json!([]));
    assert_eq!(text_of(&page, cx, &name_field()), "Crash on every save");
    assert!(!may_close(cx));
    assert_eq!(
        lost(&page, cx),
        ["The form “Report” is filled in and not sent."]
    );
}

#[gpui::test]
fn words_that_wait_for_return_ask_until_they_are_sent(cx: &mut TestAppContext) {
    let (page, port, cx) = chosen(cx, desk());
    type_into(&page, cx, &input(TITLE), "Plan");
    assert!(!may_close(cx));
    assert_eq!(
        lost(&page, cx),
        ["“Title” has a change that you did not send."]
    );
    assert!(saves(&port).is_empty());
    back(cx);
    press(cx, "enter");
    tree(cx);
    assert_eq!(state_of(&page, cx, INSTANCE)["title"], "Plan");
    assert!(may_close(cx));
}

/// Words that the state refuses stay in their field, and quitting asks. The field loses the keyboard
/// before the delay ends, so the refusal comes when nobody types there any more.
#[gpui::test]
fn refused_words_stay_and_ask(cx: &mut TestAppContext) {
    let (page, _, cx) = chosen(cx, desk());
    type_into(&page, cx, &input(NOTE), "far too long to fit");
    page.update_in(cx, |p, w, cx| {
        let root = p.root.clone();
        w.focus(&root, cx);
    });
    tree(cx);
    // Quitting ends the delay itself, and the refusal must not pass as a save.
    assert!(!may_close(cx));
    back(cx);
    wait(cx, 150);
    tree(cx);
    assert_eq!(state_of(&page, cx, INSTANCE)["note"], "");
    assert_eq!(text_of(&page, cx, &input(NOTE)), "far too long to fit");
    assert!(!may_close(cx));
    assert_eq!(
        lost(&page, cx),
        ["“Note” has a change that you did not send."]
    );
}

/// A preview says above its views that it saves nothing.
#[gpui::test]
fn a_preview_never_asks(cx: &mut TestAppContext) {
    let bundle = Rc::new(desk());
    let (page, port, cx) = mount(cx, Catalog::default());
    page.update(cx, |p, cx| {
        p.surfaces.preview = Some(Listing {
            bundle,
            origin: Origin::Preview,
        });
        cx.notify();
    });
    type_into(&page, cx, &input(NOTE), "milk");
    type_into(&page, cx, &name_field(), "Crash");
    assert!(lost(&page, cx).is_empty());
    assert!(may_close(cx));
    assert!(saves(&port).is_empty());
}

/// A save that failed asks until the newest one is on disk. News of an older save changes nothing.
#[gpui::test]
fn a_failed_save_asks_until_the_newest_one_is_on_disk(cx: &mut TestAppContext) {
    let (page, port, cx) = chosen(cx, desk());
    type_into(&page, cx, &input(NOTE), "milk");
    wait(cx, 150);
    let rev = saves(&port).last().unwrap().rev;
    let told = |rev, result| Reply::Saved {
        instance: INSTANCE.into(),
        rev,
        result,
    };
    tell(&page, cx, told(rev, Err("The disk is full.".into())));
    assert!(!may_close(cx));
    assert_eq!(
        lost(&page, cx),
        ["Its last change could not be saved to this Mac."]
    );
    tell(&page, cx, told(rev - 1, Ok(())));
    assert_eq!(lost(&page, cx).len(), 1);
    tell(&page, cx, told(rev, Ok(())));
    assert!(lost(&page, cx).is_empty());
    assert!(may_close(cx));
}

/// A form that waits in another task is named with that task.
#[gpui::test]
fn a_form_in_another_task_asks_too(cx: &mut TestAppContext) {
    let mut bundle = desk();
    bundle.manifest.instance = surface::ir::Instance::Task;
    let (page, _, cx) = in_task_a(cx, bundle);
    type_into(&page, cx, &name_field(), "Crash");
    visit(&page, cx, "b");
    assert_eq!(text_of(&page, cx, &name_field()), "");
    assert!(!may_close(cx));
    let unsaved = page.update(cx, |p, cx| p.surface_unsaved(cx));
    assert_eq!(unsaved.len(), 1, "{unsaved:?}");
    assert!(unsaved[0].place.starts_with("Notes · "), "{unsaved:?}");
    assert_eq!(
        unsaved[0].what,
        ["The form “Report” is filled in and not sent."]
    );
    back(cx);
    visit(&page, cx, "a");
    assert_eq!(text_of(&page, cx, &name_field()), "Crash");
}

/// A flow's own question waits behind this one. Going back neither answers nor drops it.
#[cfg(unix)]
#[gpui::test]
fn a_covered_request_to_run_a_command_comes_back(cx: &mut TestAppContext) {
    let (page, port, cx) = in_task_a(cx, sample());
    command(&page, cx, "launch");
    let call = calls(&port).pop().expect("the flow started");
    tell(&page, cx, ask_for(&call));
    assert!(shown_ask(&page, cx).is_some());
    assert!(!may_close(cx));
    assert!(asked(&page, cx));
    back(cx);
    assert!(shown_ask(&page, cx).is_some());
    assert!(answers(&port).is_empty());
}

/// The helpers for the menu give the same answers as the close button, and the last step of a quit
/// keeps what it can without a question.
#[gpui::test]
fn the_menu_and_the_last_step_follow_the_same_rules(cx: &mut TestAppContext) {
    let (page, port, cx) = chosen(cx, desk());
    type_into(&page, cx, &input(NOTE), "milk");
    type_into(&page, cx, &name_field(), "Crash");
    // Outside of any window update, as the app calls them.
    let may_quit = |cx: &mut VisualTestContext| {
        TestAppContext::update(cx, crate::window::may_quit::<Surfaced>)
    };
    TestAppContext::update(cx, crate::window::keep_words::<Surfaced>);
    assert!(!asked(&page, cx));
    assert_eq!(saves(&port).len(), 1);
    assert_eq!(saves(&port)[0].value["note"], "milk");

    assert!(!may_quit(cx));
    assert!(asked(&page, cx));
    back(cx);
    let window = cx.windows()[0];
    TestAppContext::update(cx, |cx| crate::window::close::<Surfaced>(window, cx));
    assert!(asked(&page, cx));
    assert_eq!(cx.windows().len(), 1);
    back(cx);
    press(cx, "enter");
    tree(cx);
    assert!(may_quit(cx));
    TestAppContext::update(cx, |cx| crate::window::close::<Surfaced>(window, cx));
    assert!(cx.windows().is_empty());
}

/// An input method still composes in the request. The question waits for it, in words, and the
/// phrase stays.
#[gpui::test]
fn a_phrase_in_progress_is_never_covered(cx: &mut TestAppContext) {
    use gpui::EntityInputHandler;

    let (page, _, cx) = chosen(cx, desk());
    type_into(&page, cx, &name_field(), "Crash");
    let editor = page.update(cx, |p, _| p.editor.element());
    editor.update_in(cx, |input, w, cx| {
        input.replace_and_mark_text_in_range(None, "仮", None, w, cx);
    });
    assert!(!may_close(cx));
    assert!(!asked(&page, cx));
    let notice = page.update(cx, |p, _| p.notice.clone());
    assert!(notice.unwrap().starts_with("Finish the phrase"));
    editor.update_in(cx, |input, w, cx| input.unmark_text(w, cx));
    assert!(!may_close(cx));
    assert!(asked(&page, cx));
}

/// The request in Studio's own editor has its own saves, so it never asks.
#[gpui::test]
fn a_request_in_the_editor_never_asks(cx: &mut TestAppContext) {
    let (page, _, cx) = mount(cx, Catalog::default());
    cx.simulate_input("a long request");
    assert!(may_close(cx));
    assert!(!asked(&page, cx));
    let text = page.update(cx, |p, cx| p.editor.text(cx).to_owned());
    assert_eq!(text, "a long request");
}

struct Setup;

impl Render for Setup {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
    }
}

/// In a first-run window the setup can cover the page. The question is shown over it, and the setup
/// is there again after it.
#[gpui::test]
fn the_question_shows_over_the_first_setup(cx: &mut TestAppContext) {
    let (page, _, cx) = chosen(cx, desk());
    type_into(&page, cx, &name_field(), "Crash");
    page.update_in(cx, |p, w, cx| {
        p.local_draft = Some(crate::LocalDraft {
            open: Box::new(|_: &mut Window, cx: &mut Context<WorkingPage<Surfaced>>| {
                cx.new(|_| Setup).into()
            }),
            setup: None,
        });
        p.open_setup(w, cx);
    });
    assert!(!tree(cx).contains("Quit Smithers?"));
    assert!(!may_close(cx));
    assert!(tree(cx).contains("Quit Smithers?"));
    back(cx);
    assert!(!tree(cx).contains("Quit Smithers?"));
    assert!(page.update(cx, |p, _| p.setup_view().is_some() && p.sheet.is_none()));
}
