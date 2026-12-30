use super::*;
use studio_wire::{Capability, CapabilityState, Json};

fn checking(rev: u64, queue: CapabilityState, held: Option<bool>) -> Model {
    let mut row = task("a", "checking");
    row.rev = rev;
    row.row.insert("rev".into(), rev.into());
    row.row.insert("decision".into(), Json::Null);
    row.row.get_mut("proofs").unwrap()[0]["verdict"] = Json::Null;
    let mut run = Json::Null;
    run["id"] = "check".into();
    run["flow"] = "check".into();
    run["ref"] = "unit".into();
    run["revision"] = 1.into();
    run["candidate"] = row.row["candidate"]["digest"].clone();
    run["status"] = "requested".into();
    run["withdrawn"] = false.into();
    run["at"] = 1.into();
    row.row.insert("runs".into(), Json::Array(vec![run]));
    if let Some(held) = held {
        let mut queued = Json::Null;
        queued["id"] = "q1".into();
        queued["text"] = "Private next step".into();
        queued["held"] = held.into();
        row.row.insert("queued".into(), queued);
    }
    let mut hello = welcome();
    if let HostFrame::Welcome { capabilities, .. } = &mut hello {
        capabilities.push(Capability {
            id: studio_model::FOLLOW_UP_CAPABILITY.into(),
            state: CapabilityState::Proven,
        });
        capabilities.push(Capability {
            id: studio_model::QUEUE_CAPABILITY.into(),
            state: queue,
        });
    }
    projection(hello, vec![row])
}

#[gpui::test]
fn checking_offers_only_proven_actions_and_never_speaks_the_message(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, checking(5, CapabilityState::Configured, None));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    assert!(!accessible(cx).contains("After this"));
    f.port.borrow_mut().model = checking(6, CapabilityState::Proven, None);
    f.event(cx, Event::Updated);
    for width in [1280., 390.] {
        cx.simulate_resize(gpui::size(px(width), px(544.)));
        let tree = accessible(cx);
        for label in ["Send now", "After this", "Stop work"] {
            assert!(tree.contains(label), "missing {label}");
        }
        #[cfg(debug_assertions)]
        {
            let bounds = cx.debug_bounds("after-this").unwrap();
            assert!(bounds.left() >= px(0.) && bounds.right() <= px(width));
            assert!(bounds.bottom() <= px(544.));
        }
    }
    for (held, state) in [(false, "is queued"), (true, "is on hold")] {
        let model = checking(7 + u64::from(held), CapabilityState::Proven, Some(held));
        let spoken = Summary::read(&model, Some("a")).words();
        assert!(spoken.contains(state) && !spoken.contains("Private") && !spoken.contains("q1"));
        f.port.borrow_mut().model = model;
        f.event(cx, Event::Updated);
        let tree = accessible(cx);
        assert!(tree.contains("Private next step") && tree.contains("Remove queued follow-up"));
        assert!(tree.contains("Stop work") && !tree.contains("After this"));
        #[cfg(debug_assertions)]
        {
            let remove = cx.debug_bounds("remove-queued").unwrap();
            assert!(remove.left() >= px(0.) && remove.right() <= px(390.));
            assert!(remove.bottom() <= px(544.));
        }
    }
}

#[gpui::test]
fn queue_receipts_do_not_clear_new_edits_or_treat_progress_as_a_ticket(cx: &mut TestAppContext) {
    let (f, cx) = Fixture::mount(cx, checking(5, CapabilityState::Proven, None));
    f.page
        .update_in(cx, |p, w, cx| p.go(Some("a".into()), w, cx));
    cx.run_until_parked();
    cx.simulate_input("Private next step");
    cx.run_until_parked();
    // The fake port never sends anything. Install an already sent request to
    // deliver receipt, progress, further typing and projection independently.
    f.page.update(cx, |p, _| {
        assert!(p.here.draft.follow_up);
        p.requests.push(Pending {
            ticket: 42,
            key: p.key.clone(),
            intent: Intent::Queue(Box::new(p.here.draft.clone())),
            rev: Some(5),
            accepted: None,
        });
    });
    f.port.borrow_mut().model = checking(6, CapabilityState::Proven, None);
    f.event(cx, Event::Updated);
    f.event(
        cx,
        Event::Accepted {
            ticket: 42,
            task: "a".into(),
        },
    );
    assert!(f.page.update(cx, |p, _| p.busy()));
    cx.simulate_input(" and more");
    cx.run_until_parked();
    f.port.borrow_mut().model = checking(7, CapabilityState::Proven, Some(false));
    f.event(cx, Event::Updated);
    f.page.update(cx, |p, _| {
        assert!(!p.busy());
        assert_eq!(p.here.draft.text, "Private next step and more");
    });
    assert!(accessible(cx).contains("Your edits are still here."));
}
