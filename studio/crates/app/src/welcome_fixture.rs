//! Headless first-run window. No host, microphone, account, or native picker.
use studio_model::{Command, Model};
use studio_ui::{Draft, Microphone, Port};

pub(super) struct Preview {
    model: Model,
    pub microphone: Microphone,
    pub capture: Option<u64>,
    pub stopped: Option<u64>,
}

impl Preview {
    pub fn new() -> Self {
        Self {
            model: Model::default(),
            microphone: Microphone::NeedsPermission,
            capture: None,
            stopped: None,
        }
    }
}

impl Port for Preview {
    type Ticket = u64;

    fn model(&self) -> &Model {
        &self.model
    }

    fn send(&mut self, _: Command<'_>) -> Result<u64, String> {
        panic!("a local draft cannot submit work")
    }

    fn read_text(&mut self, _: &str) -> Result<u64, String> {
        panic!("a local draft cannot read source")
    }

    fn reconnect(&mut self) -> Result<(), String> {
        panic!("a local draft cannot connect before setup")
    }

    fn restore(&self, _: Option<&str>) -> Option<Draft> {
        None
    }

    fn save(&mut self, _: Option<&str>, _: &Draft, _: u64) -> Result<(), String> {
        Ok(())
    }

    fn microphone(&self) -> Microphone {
        self.microphone.clone()
    }

    fn request_permission(&mut self) -> Result<(), String> {
        panic!("opening the permission review cannot grant access")
    }

    fn start_listening(&mut self, id: u64) -> Result<(), String> {
        assert!(self.microphone == Microphone::Ready);
        self.capture = Some(id);
        Ok(())
    }

    fn stop_listening(&mut self, id: u64) {
        assert_eq!(self.capture, Some(id));
        self.stopped = Some(id);
    }
}
