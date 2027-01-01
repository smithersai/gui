//! Encode special keys independently of the platform's text layout.
pub struct Key<'a> {
    pub key: &'a str,
    pub text: Option<&'a str>,
    pub control: bool,
    pub shift: bool,
    pub alt: bool,
}

impl Key<'_> {
    pub(crate) fn encode(self, app: bool) -> Vec<u8> {
        let modifier = 1 + self.shift as u8 + 2 * self.alt as u8 + 4 * self.control as u8;
        let suffix = match self.key {
            "up" => "A",
            "down" => "B",
            "right" => "C",
            "left" => "D",
            "home" => "H",
            "end" => "F",
            "f1" => "P",
            "f2" => "Q",
            "f3" => "R",
            "f4" => "S",
            "insert" => "2~",
            "delete" => "3~",
            "pageup" => "5~",
            "pagedown" => "6~",
            "f5" => "15~",
            "f6" => "17~",
            "f7" => "18~",
            "f8" => "19~",
            "f9" => "20~",
            "f10" => "21~",
            "f11" => "23~",
            "f12" => "24~",
            _ => "",
        };
        if !suffix.is_empty() {
            return if modifier == 1 {
                if suffix.len() == 1 && (app || self.key.starts_with('f')) {
                    format!("\x1bO{suffix}")
                } else {
                    format!("\x1b[{suffix}")
                }
            } else if let Some(number) = suffix.strip_suffix('~') {
                format!("\x1b[{number};{modifier}~")
            } else {
                format!("\x1b[1;{modifier}{suffix}")
            }
            .into_bytes();
        }

        let s = match self.key {
            "tab" if self.shift => "\x1b[Z",
            "tab" => "\t",
            "escape" => "\x1b",
            "enter" => "\r",
            "backspace" => "\x7f",
            "space" if self.control => "\0",
            "space" => " ",
            key if self.control && key.len() == 1 => {
                let byte = key.as_bytes()[0].to_ascii_uppercase();
                return match byte {
                    b'@'..=b'_' => vec![byte & 31],
                    b'?' => vec![127],
                    _ => vec![],
                };
            }
            _ if self.control => return vec![],
            key => self
                .text
                .or_else(|| (key.chars().count() == 1).then_some(key))
                .unwrap_or(""),
        };
        if self.alt && self.text.is_none() && !s.is_empty() {
            format!("\x1b{s}").into_bytes()
        } else {
            s.as_bytes().to_vec()
        }
    }
}

pub(crate) fn paste(text: &str, bracketed: bool) -> Vec<u8> {
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let clean: String = text
        .chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect();
    if bracketed {
        format!("\x1b[200~{clean}\x1b[201~").into_bytes()
    } else {
        clean.replace('\n', "\r").into_bytes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn special_keys_and_layout_text() {
        let key = |key, control| Key {
            key,
            text: None,
            control,
            shift: false,
            alt: false,
        };
        assert_eq!(key("c", true).encode(false), [3]);
        assert_eq!(key("left", false).encode(true), b"\x1bOD");
        assert_eq!(key("left", true).encode(false), b"\x1b[1;5D");
        let typed = Key {
            text: Some("ß"),
            alt: true,
            ..key("s", false)
        };
        assert_eq!(typed.encode(false), "ß".as_bytes());
    }

    #[test]
    fn pasted_text_cannot_end_a_bracketed_paste_early() {
        assert_eq!(
            paste("x\r\ny\x1b[201~\0", true),
            b"\x1b[200~x\ny[201~\x1b[201~"
        );
        assert_eq!(paste("a\r\nb", false), b"a\rb");
    }
}
