// The contract's palette and type scale, shared by SwiftUI and the native drawing surfaces.
import SwiftUI
import CoreText
#if os(macOS)
import AppKit
typealias NativeColor = NSColor
typealias NativeFont = NSFont
#else
import UIKit
typealias NativeColor = UIColor
typealias NativeFont = UIFont
#endif

enum Tone: CaseIterable {
  case paper, surface, wash, ink, muted, line, brand, focus, run, success, danger, signal
  func rgb(_ dark: Bool) -> UInt32 {
    switch self {
    case .paper: dark ? 0x141521 : 0xffffff
    case .surface: dark ? 0x1b1c2b : 0xffffff
    case .wash: dark ? 0x191a2b : 0xf8f9fc
    case .ink: dark ? 0xf5f4ff : 0x181929
    case .muted: dark ? 0xb4b6cb : 0x595f72
    case .line: dark ? 0x3c3e55 : 0xdcdfe8
    case .brand: dark ? 0xbdb3ff : 0x4438bc
    case .focus: dark ? 0xb1bcff : 0x5243d8
    case .run: dark ? 0xc3aeff : 0x6146ca
    case .success: dark ? 0x68deb0 : 0x067551
    case .danger: dark ? 0xff90a0 : 0xb12842
    case .signal: 0xffdc3d
    }
  }
  func cg(_ dark: Bool) -> CGColor { let n = rgb(dark); return CGColor(red: CGFloat((n >> 16) & 255) / 255, green: CGFloat((n >> 8) & 255) / 255, blue: CGFloat(n & 255) / 255, alpha: 1) }
  func color(_ dark: Bool) -> Color { Color(cgColor: cg(dark)) }
  func native(_ dark: Bool) -> NativeColor {
    #if os(macOS)
    NativeColor(cgColor: cg(dark))!
    #else
    NativeColor(cgColor: cg(dark))
    #endif
  }
}

enum TypeScale {
  static let text: CGFloat = 15, small: CGFloat = 13, line: CGFloat = 23
  static func font(_ size: CGFloat = 15, mono: Bool = false, bold: Bool = false) -> CTFont {
    CTFontCreateWithName((mono ? "GeistMono-Regular" : bold ? "Geist-SemiBold" : "Geist-Regular") as CFString, size, nil)
  }
  static func ui(_ size: CGFloat = 15, mono: Bool = false, bold: Bool = false) -> Font {
    .custom(mono ? "GeistMono-Regular" : bold ? "Geist-SemiBold" : "Geist-Regular", size: size)
  }
  static func register() {
    for name in ["Geist-Regular", "Geist-Medium", "Geist-SemiBold", "GeistMono-Regular"] {
      if let url = Bundle.main.url(forResource: name, withExtension: "ttf") ?? Bundle.module.url(forResource: name, withExtension: "ttf", subdirectory: "Resources") { CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil) }
    }
  }
}

struct QuietButton: ButtonStyle {
  var main = false
  @Environment(\.colorScheme) private var scheme
  func makeBody(configuration: Configuration) -> some View {
    let dark = scheme == .dark
    configuration.label.font(TypeScale.ui(13)).padding(.horizontal, 12)
      .frame(minHeight: targetHeight)
      .foregroundStyle(main ? Color.white : Tone.ink.color(dark))
      .background(main ? Tone.brand.color(false) : Tone.surface.color(dark), in: RoundedRectangle(cornerRadius: 6))
      .overlay(RoundedRectangle(cornerRadius: 6).stroke(Tone.line.color(dark), lineWidth: main ? 0 : 1))
      .opacity(configuration.isPressed ? 0.65 : 1)
  }
}
var targetHeight: CGFloat {
  #if os(macOS)
  28
  #else
  44
  #endif
}
