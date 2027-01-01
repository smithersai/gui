use alacritty_terminal::{
    term::color::Colors,
    vte::ansi::{Color, Rgb},
};

pub const BACKGROUND: u32 = 0x20211e;
const ANSI: [u32; 16] = [
    0x141512, 0xf98075, 0x94d89c, 0xf3ca65, 0x85b9fa, 0xdba0ee, 0x83d9d3, 0xdadbd3, 0x86897e,
    0xffaaa3, 0xb1e6af, 0xffda45, 0xadcfff, 0xf0bfff, 0xa8eee7, 0xfffefa,
];

pub fn palette(index: usize) -> Rgb {
    let value = match index {
        0..16 => ANSI[index],
        16..232 => {
            let component = |v: usize| [0, 95, 135, 175, 215, 255][v % 6];
            let n = index - 16;
            (component(n / 36) << 16) | (component(n / 6) << 8) | component(n)
        }
        232..256 => (8 + 10 * (index as u32 - 232)) * 0x010101,
        256 => 0xfaf9f6,
        257 => BACKGROUND,
        258 => 0xffda45,
        259..267 => ANSI[index - 259],
        _ => 0xfaf9f6,
    };
    Rgb {
        r: (value >> 16) as u8,
        g: (value >> 8) as u8,
        b: value as u8,
    }
}

pub fn resolve(color: Color, colors: &Colors) -> u32 {
    let indexed = |index: usize| colors[index].unwrap_or_else(|| palette(index));
    let rgb = match color {
        Color::Spec(rgb) => rgb,
        Color::Indexed(n) => indexed(n.into()),
        Color::Named(n) => indexed(n as usize),
    };
    u32::from_be_bytes([0, rgb.r, rgb.g, rgb.b])
}
