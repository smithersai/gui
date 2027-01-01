//! Reads one CSS colour per line; writes its computed sRGB channels (0 to 1)
//! and alpha as Stylo resolves them, or `invalid`.
use std::borrow::Cow;
use std::io::{self, BufRead, BufWriter, Write};

use cssparser::Parser;
use style::color::ColorSpace;
use style::context::QuirksMode;
use style::parser::ParserContext;
use style::stylesheets::{CssRuleType, Origin, UrlExtraData};
use style::values::specified::Color;
use style_traits::ParsingMode;

fn main() -> io::Result<()> {
    let base = UrlExtraData::from(url::Url::parse("about:blank").unwrap());
    let mut out = BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let line = line?;
        let context = ParserContext::new(
            Origin::Author,
            &base,
            Some(CssRuleType::Style),
            ParsingMode::DEFAULT,
            QuirksMode::NoQuirks,
            Cow::Owned(Default::default()),
            None,
            None,
            Default::default(),
        );
        let computed = Color::parse_and_compute(&context, &mut Parser::new(&line), None);
        match computed.ok().and_then(|c| c.as_absolute().copied()) {
            Some(colour) => {
                let [r, g, b, a] = *colour.to_color_space(ColorSpace::Srgb).raw_components();
                writeln!(out, "{r} {g} {b} {a}")?;
            }
            None => writeln!(out, "invalid")?,
        }
    }
    out.flush()
}
