// CoreText owns shaping, bidirectional layout, line breaking, and hit testing. Only visible rows get a layout.
import CoreText
import Foundation
import SmithersKit
#if os(macOS)
import AppKit
#else
import UIKit
#endif

@MainActor final class RowLayout {
  let key: UInt64, version: UInt32
  let kind: RowKind
  let text: NSAttributedString
  let frame: CTFrame
  let height: CGFloat
  let box: CGRect
  let dark: Bool
  let opacity: CGFloat
  let provider: String?
  let flags: RowFlags
  let textHeight: CGFloat
  let width: CGFloat

  init(row: Row, timeline: Timeline, width: CGFloat, dark: Bool, scale: CGFloat = 1) {
    key = row.key; version = row.version; kind = row.kind; self.dark = dark; self.width = width; flags = row.flags
    opacity = row.flags.contains(.pending) ? 0.6 : 1
    let item = timeline.item(row)
    provider = row.flags.contains(.first) && item?.meta?["from"] != nil ? item?.meta?["by"]?.string : nil
    let mono = row.kind == .code || row.kind == .table || row.kind == .tool
    let small = row.kind == .note || row.kind == .tool
    let size: CGFloat = (mono || small ? 13 : 15) * scale
    var spacing = (mono ? 20.0 : small ? 18.0 : 23.0) * scale
    let paragraph = NSMutableParagraphStyle()
    paragraph.minimumLineHeight = spacing; paragraph.maximumLineHeight = spacing
    paragraph.baseWritingDirection = .natural
    let attrs: [NSAttributedString.Key: Any] = [
      .font: TypeScale.font(size, mono: mono, bold: row.kind == .heading),
      .foregroundColor: (small ? Tone.muted : Tone.ink).cg(dark), .paragraphStyle: paragraph
    ]
    let result = NSMutableAttributedString(string: "", attributes: attrs)
    let spans = timeline.spans(row)
    let prefix = row.kind == .bullet ? "•  " : row.kind == .number ? "\(row.ordinal).  " : ""
    result.append(NSAttributedString(string: prefix, attributes: attrs))
    if row.kind == .code || row.kind == .you || row.kind == .note || row.kind == .tool || spans.isEmpty {
      var words = timeline.text(row)
      if item?.meta?["why"]?.string == "moved", let from = item?.meta?["from"]?.string, let to = item?.meta?["to"]?.string { words = "\(from) → \(to)  " + words }
      if row.kind == .you && item?.via == "voice" { words = "≋  " + words }
      result.append(NSAttributedString(string: words, attributes: attrs))
    } else {
      for span in spans {
        var a = attrs
        var font = TypeScale.font(span.style.contains(.code) ? 13 * scale : size, mono: span.style.contains(.code) || mono, bold: span.style.contains(.bold) || row.kind == .heading)
        if span.style.contains(.italic), let italic = CTFontCreateCopyWithSymbolicTraits(font, 0, nil, .italicTrait, .italicTrait) { font = italic }
        a[.font] = font
        if span.style.contains(.link) { a[.foregroundColor] = Tone.brand.cg(dark); if let url = span.url { a[.link] = url } }
        if span.style.contains(.strike) { a[.strikethroughStyle] = 1 }
        result.append(NSAttributedString(string: span.text, attributes: a))
      }
    }
    if row.flags.contains(.failed) { result.append(NSAttributedString(string: "\nMessage not sent", attributes: [.font: TypeScale.font(13 * scale), .foregroundColor: Tone.danger.cg(dark)])) }
    text = result
    let padded = row.kind == .you || row.kind == .code || row.kind == .table
    let padding: CGFloat = padded ? 12 : 0
    let indent: CGFloat = row.kind == .quote ? 16 : CGFloat(row.level) * (row.kind == .bullet || row.kind == .number ? 16 : 0)
    let maxWidth = max(32, (row.kind == .you ? width * 0.8 : width) - 2 * padding - indent)
    let setter = CTFramesetterCreateWithAttributedString(result)
    var fit = CFRange()
    let sizeFit = CTFramesetterSuggestFrameSizeWithConstraints(setter, CFRange(location: 0, length: 0), nil, CGSize(width: maxWidth, height: .greatestFiniteMagnitude), &fit)
    spacing = max(spacing, ceil(sizeFit.height))
    textHeight = spacing
    let w = row.kind == .you ? min(maxWidth, ceil(sizeFit.width) + 1) : maxWidth
    let top: CGFloat = provider == nil ? 0 : 24 * scale
    let bottom: CGFloat = row.flags.contains(.last) ? 24 : 8
    height = row.kind == .rule ? 24 : ceil((spacing + padding * 2 + top + bottom) / 4) * 4
    let bw = w + padding * 2
    box = CGRect(x: row.kind == .you ? width - bw : indent, y: top, width: bw, height: spacing + padding * 2)
    let path = CGPath(rect: CGRect(x: 0, y: 0, width: w, height: spacing + 2), transform: nil)
    frame = CTFramesetterCreateFrame(setter, CFRange(location: 0, length: 0), path, nil)
  }
  var textOrigin: CGPoint { CGPoint(x: box.minX + (isPadded ? 12 : 0), y: box.minY + (isPadded ? 12 : 0)) }
  private var isPadded: Bool { kind == .you || kind == .code || kind == .table }
  func draw(_ context: CGContext, selection: NSRange? = nil) {
    context.saveGState(); defer { context.restoreGState() }
    context.setAlpha(opacity)
    if kind == .rule { context.setFillColor(Tone.line.cg(dark)); context.fill(CGRect(x: 0, y: 8, width: width, height: 1)); return }
    if isPadded {
      context.setFillColor(Tone.wash.cg(dark)); context.addPath(CGPath(roundedRect: box, cornerWidth: kind == .you ? 14 : 6, cornerHeight: kind == .you ? 14 : 6, transform: nil)); context.fillPath()
    }
    if kind == .quote { context.setFillColor(Tone.line.cg(dark)); context.fill(CGRect(x: 0, y: 0, width: 2, height: box.height)) }
    if let provider { Self.drawLine(provider, context, at: .zero, dark: dark, small: true) }
    context.translateBy(x: textOrigin.x, y: textOrigin.y + textHeight + 2)
    context.scaleBy(x: 1, y: -1); context.textMatrix = .identity
    if let selection, selection.length > 0 {
      let lines = CTFrameGetLines(frame) as! [CTLine]
      var origins = [CGPoint](repeating: .zero, count: lines.count); CTFrameGetLineOrigins(frame, CFRange(), &origins)
      context.setFillColor(Tone.focus.cg(dark).copy(alpha: 0.2)!)
      for (i, line) in lines.enumerated() {
        let r = CTLineGetStringRange(line), cut = NSIntersectionRange(NSRange(location: r.location, length: r.length), selection)
        guard cut.length > 0 else { continue }
        let x1 = CTLineGetOffsetForStringIndex(line, cut.location, nil), x2 = CTLineGetOffsetForStringIndex(line, NSMaxRange(cut), nil)
        var a: CGFloat = 0, d: CGFloat = 0; _ = CTLineGetTypographicBounds(line, &a, &d, nil)
        context.fill(CGRect(x: origins[i].x + min(x1, x2), y: origins[i].y - d, width: max(2, abs(x2 - x1)), height: a + d + 3))
      }
    }
    CTFrameDraw(frame, context)
  }
  func character(at point: CGPoint) -> Int {
    let p = CGPoint(x: point.x - textOrigin.x, y: textHeight + 2 - (point.y - textOrigin.y))
    let lines = CTFrameGetLines(frame) as! [CTLine]
    guard !lines.isEmpty else { return 0 }
    var origins = [CGPoint](repeating: .zero, count: lines.count); CTFrameGetLineOrigins(frame, CFRange(), &origins)
    let i = origins.indices.min { abs(origins[$0].y - p.y) < abs(origins[$1].y - p.y) }!
    return min(text.length, max(0, CTLineGetStringIndexForPosition(lines[i], CGPoint(x: p.x - origins[i].x, y: 0))))
  }
  static func drawLine(_ words: String, _ c: CGContext, at p: CGPoint, dark: Bool, small: Bool = false, tone: Tone = .muted) {
    c.saveGState(); c.translateBy(x: p.x, y: p.y + (small ? 14 : 17)); c.scaleBy(x: 1, y: -1); c.textMatrix = .identity
    let line = CTLineCreateWithAttributedString(NSAttributedString(string: words, attributes: [.font: TypeScale.font(small ? 13 : 15), .foregroundColor: tone.cg(dark)]))
    CTLineDraw(line, c); c.restoreGState()
  }
}
