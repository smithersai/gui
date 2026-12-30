//! The working page generates a short status or recap only on an explicit
//! request. Never use the browser's default voice or retry with another service.

#[cfg(target_family = "wasm")]
pub(crate) use browser::Speech;

fn english(lang: &str) -> bool {
    let mut parts = lang.split('-');
    parts.next().is_some_and(|s| s.eq_ignore_ascii_case("en"))
        && parts.all(|part| {
            (1..=8).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_alphanumeric())
        })
}

fn brief(text: &str) -> bool {
    !text.trim().is_empty()
        && text.len() <= 1000
        && !text.contains(['<', '>', '[', ']'])
        && !text.chars().any(char::is_control)
}

#[cfg(target_family = "wasm")]
mod browser {
    use std::cell::{Cell, RefCell};
    use std::rc::Rc;

    use async_channel::Sender;
    use js_sys::{Array, Function, Reflect};
    use studio_link::Ticket;
    use studio_ui::Event;
    use wasm_bindgen::{JsCast, JsValue, closure::Closure};
    use web_sys::{SpeechSynthesis, SpeechSynthesisUtterance, window};

    use super::{brief, english};

    const FAILED: &str = "Could not read status aloud. Try again.";
    const LIMIT_MS: i32 = 30_000;

    pub(crate) struct Speech(Option<Reader>);

    struct Reader {
        state: Rc<State>,
        voices: Closure<dyn Fn()>,
        visibility: Closure<dyn Fn()>,
    }

    struct State {
        engine: SpeechSynthesis,
        tx: Sender<Event<Ticket>>,
        available: Cell<bool>,
        active: RefCell<Option<Reading>>,
    }

    struct Reading {
        id: u64,
        voice: JsValue,
        utterance: SpeechSynthesisUtterance,
        timer: i32,
    }

    #[derive(Clone, Copy)]
    enum Finish {
        End,
        Error,
        Stop,
        Abort,
    }

    // These Web Speech calls can throw. A missing interface or an exception
    // must leave the editor usable without speech.
    fn property(object: &JsValue, name: &str) -> Option<JsValue> {
        Reflect::get(object, &name.into()).ok()
    }

    fn method(object: &JsValue, name: &str) -> Option<Function> {
        property(object, name)?.dyn_into().ok()
    }

    // Check an actual boolean, never a truthy value.
    fn local_language(voice: &JsValue) -> Option<String> {
        if property(voice, "localService")?.as_bool() != Some(true) {
            return None;
        }
        property(voice, "lang")?.as_string().filter(|s| english(s))
    }

    impl Speech {
        pub(crate) fn new(tx: Sender<Event<Ticket>>) -> Self {
            Self(Reader::open(tx))
        }

        pub(crate) fn can_speak(&self) -> bool {
            self.0.as_ref().is_some_and(|r| r.state.available.get())
        }

        pub(crate) fn speak(&mut self, id: u64, text: &str) -> Result<(), String> {
            self.0
                .as_ref()
                .ok_or(FAILED)?
                .state
                .start(id, text)
                .ok_or_else(|| FAILED.into())
        }

        pub(crate) fn silence(&mut self) {
            if let Some(reader) = &self.0 {
                reader.state.stop();
            }
        }
    }

    impl Reader {
        fn open(tx: Sender<Event<Ticket>>) -> Option<Self> {
            let window = window()?;
            let doc = window.document()?;
            method(&window, "SpeechSynthesisUtterance")?;
            let engine = window.speech_synthesis().ok()?;
            for name in [
                "speak",
                "cancel",
                "getVoices",
                "addEventListener",
                "removeEventListener",
            ] {
                method(&engine, name)?;
            }
            let state = Rc::new(State {
                engine,
                tx,
                available: Cell::default(),
                active: RefCell::default(),
            });
            let refresh = state.clone();
            let voices = Closure::<dyn Fn()>::new(move || {
                let _ = refresh.refresh();
            });
            let on_hide = state.clone();
            let visibility = Closure::<dyn Fn()>::new(move || {
                if doc.hidden() {
                    on_hide.stop();
                }
            });
            let reader = Self {
                state,
                voices,
                visibility,
            };
            reader
                .state
                .engine
                .add_event_listener_with_callback(
                    "voiceschanged",
                    reader.voices.as_ref().unchecked_ref(),
                )
                .ok()?;
            window
                .document()?
                .add_event_listener_with_callback(
                    "visibilitychange",
                    reader.visibility.as_ref().unchecked_ref(),
                )
                .ok()?;
            let _ = reader.state.refresh();
            Some(reader)
        }
    }

    impl Drop for Reader {
        fn drop(&mut self) {
            let _ = self.state.engine.remove_event_listener_with_callback(
                "voiceschanged",
                self.voices.as_ref().unchecked_ref(),
            );
            if let Some(doc) = window().and_then(|w| w.document()) {
                let _ = doc.remove_event_listener_with_callback(
                    "visibilitychange",
                    self.visibility.as_ref().unchecked_ref(),
                );
            }
            self.state.stop();
        }
    }

    impl State {
        fn refresh(&self) -> Option<JsValue> {
            let voices = method(&self.engine, "getVoices")
                .and_then(|get| get.call0(&self.engine).ok())
                .and_then(|list| list.dyn_into::<Array>().ok())
                .unwrap_or_default();
            let mut eligible = voices.iter().filter(|v| local_language(v).is_some());
            let first = eligible.next();
            let available = first.is_some();
            let changed = self.available.replace(available) != available;
            let active = self.active.borrow().as_ref().map(|r| r.voice.clone());
            if let Some(voice) = active
                && first.as_ref() != Some(&voice)
                && !eligible.any(|other| other == voice)
            {
                self.stop();
            }
            if changed {
                let _ = self.tx.try_send(Event::Updated);
            }
            first
        }

        fn start(self: &Rc<Self>, id: u64, text: &str) -> Option<()> {
            let window = window()?;
            if self.active.borrow().is_some() || window.document()?.hidden() || !brief(text) {
                return None;
            }
            let voice = self.refresh()?;
            for flag in ["paused", "pending", "speaking"] {
                if property(&self.engine, flag)?.is_truthy() {
                    return None;
                }
            }
            let speak = method(&self.engine, "speak")?;
            let utterance = SpeechSynthesisUtterance::new_with_text(text).ok()?;
            let lang = local_language(&voice)?;
            if !Reflect::set(&utterance, &"lang".into(), &JsValue::from_str(&lang)).ok()?
                || !Reflect::set(&utterance, &"voice".into(), &voice).ok()?
                || property(&utterance, "voice")? != voice
                || local_language(&voice).as_ref() != Some(&lang)
            {
                self.available.set(false);
                let _ = self.tx.try_send(Event::Updated);
                return None;
            }
            // A browser may retain a callback past cancellation. Give it a
            // weak reference and the original id so it can safely arrive late.
            let callback = |why| {
                let state = Rc::downgrade(self);
                Closure::<dyn Fn()>::new(move || {
                    if let Some(state) = state.upgrade() {
                        state.finish(id, why);
                    }
                })
                .into_js_value()
            };
            let timer = window
                .set_timeout_with_callback_and_timeout_and_arguments_0(
                    callback(Finish::Abort).unchecked_ref(),
                    LIMIT_MS,
                )
                .ok()?;
            utterance.set_onend(Some(callback(Finish::End).unchecked_ref()));
            utterance.set_onerror(Some(callback(Finish::Error).unchecked_ref()));
            self.active.replace(Some(Reading {
                id,
                voice,
                utterance: utterance.clone(),
                timer,
            }));
            if speak.call1(&self.engine, &utterance).is_err() {
                self.finish(id, Finish::Abort);
            }
            Some(())
        }

        fn stop(&self) {
            let id = self.active.borrow().as_ref().map(|r| r.id);
            if let Some(id) = id {
                self.finish(id, Finish::Stop);
            }
        }

        fn finish(&self, id: u64, why: Finish) {
            // Retire first. A synchronous cancel callback cannot report twice.
            let Some(reading) = self.active.borrow_mut().take_if(|r| r.id == id) else {
                return;
            };
            if let Some(window) = window() {
                window.clear_timeout_with_handle(reading.timer);
            }
            reading.utterance.set_onend(None);
            reading.utterance.set_onerror(None);
            let failed_to_stop = matches!(why, Finish::Stop | Finish::Abort)
                && method(&self.engine, "cancel")
                    .and_then(|f| f.call0(&self.engine).ok())
                    .is_none();
            let result = if failed_to_stop || matches!(why, Finish::Error | Finish::Abort) {
                Err(FAILED.into())
            } else {
                Ok(())
            };
            let _ = self.tx.try_send(Event::Spoken { id, result });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_english_language_tags_are_eligible() {
        for lang in ["en", "EN-us", "en-GB", "en-001", "en-Latn-CA"] {
            assert!(english(lang));
        }
        for lang in [
            "",
            "es",
            "en-",
            "english",
            "en-US-",
            "en_US",
            "en-abcdefghi",
        ] {
            assert!(!english(lang));
        }
    }

    #[test]
    fn reject_markup_commands_and_oversized_summaries() {
        assert!(brief("A follow-up is on hold. It won’t run automatically."));
        for text in [" ", "[[rate 500]]", "<speak>hello</speak>", "stop\nnow"] {
            assert!(!brief(text));
        }
        assert!(!brief(&"a".repeat(1001)));
    }
}
