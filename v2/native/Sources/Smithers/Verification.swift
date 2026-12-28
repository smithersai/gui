// Headless checks exercise the same CoreText layout as the viewport. They never claim GPU or input latency from CPU timing.
#if os(macOS)
import Foundation
import SmithersKit
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

@MainActor enum Verification {
  static func fixture(_ count: Int) throws -> (Client, SmithersKit.Timeline) {
    let client = Client(url: URL(string: "ws://127.0.0.1:1/ws")!, token: "fixture")
    client.close()
    client.core.opened(token: "fixture")
    try client.core.ingest(#"{"t":"welcome","v":1,"epoch":"fixture","cursor":0,"host":{"name":"Fixture","version":"1","cloud":false},"ops":[]}"#)
    let timeline = client.timeline("fixture")
    for start in stride(from: max(0, count - 200), through: 0, by: -200) {
      let rows: [Json] = (start..<min(count, start + 200)).map { i in
        let text = i % 7 == 0 ? "The parser keeps every token in order. A second pass checks the result." : "A small change, checked in its project."
        return .array([.string("i_\(i)"), 1, ["scope": "fixture", "n": .number(Double(i + 1)), "kind": .string(i % 5 == 0 ? "you" : "say"), "len": .number(Double(text.utf8.count)), "at": 1, "live": false], .string(text)])
      }
      try client.core.ingest(Json.object(["t": "page", "scope": "fixture", "items": .array(rows), "more": false]).text)
    }
    return (client, timeline)
  }
  static func run() async {
    do {
      let (client, timeline) = try fixture(50_000); defer { client.close() }
      print("Rows held: \(timeline.count)")
      var cache: [UInt64: RowLayout] = [:]
      var times: [Double] = [], frames = 0
      let clock = ContinuousClock(), start = clock.now
      while start.duration(to: clock.now) < .seconds(10) {
        let begin = clock.now
        let y = Double(frames % 4000) / 4000 * max(0, timeline.height - 700)
        let first = timeline.row(atY: y)
        var keep: Set<UInt64> = []
        var i = first
        while i < timeline.count && timeline.y(i) < y + 1400 {
          guard let row = timeline[i] else { break }; keep.insert(row.key)
          let layout = cache[row.key] ?? RowLayout(row: row, timeline: timeline, width: 720, dark: false)
          cache[row.key] = layout; timeline.measured(row.key, layout.height); i += 1
        }
        cache = cache.filter { keep.contains($0.key) }
        times.append(milliseconds(begin.duration(to: clock.now))); frames += 1
      }
      times.sort()
      print(String(format: "50,000-row CPU layout, 10 s: median %.3f ms; p99 %.3f ms; max %.3f ms; limit 8.3 ms", times[times.count / 2], times[min(times.count - 1, Int(Double(times.count) * 0.99))], times.last!))
      print("GPU presentation, key-to-photon, usable-window startup: UNMEASURED (requires a window server)")
      let (opening, small) = try fixture(10_000); defer { opening.close() }
      let begin = clock.now
      for i in 0..<min(30, small.count) { if let row = small[i] { let layout = RowLayout(row: row, timeline: small, width: 720, dark: false); small.measured(row.key, layout.height) } }
      print(String(format: "10,000-item first-screen CoreText layout: %.3f ms; limit 100 ms (excludes transport and presentation)", milliseconds(begin.duration(to: clock.now))))
      print("App resident memory: UNMEASURED; limit 90 MB")
      try picture(small)
    } catch { print("VERIFY FAIL: \(error)") }
  }
  static func milliseconds(_ duration: Duration) -> Double { let p = duration.components; return Double(p.seconds) * 1000 + Double(p.attoseconds) / 1e15 }
  static func picture(_ timeline: SmithersKit.Timeline) throws {
    for dark in [false, true] {
      let width = 900, height = 680
      guard let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { throw DeviceFailure("Could not create a bitmap.") }
      ctx.translateBy(x: 0, y: CGFloat(height)); ctx.scaleBy(x: 1, y: -1)
      ctx.setFillColor(Tone.paper.cg(dark)); ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
      RowLayout.drawLine("native  ⌄", ctx, at: CGPoint(x: 24, y: 12), dark: dark, tone: .ink)
      var y: CGFloat = 76
      for i in 0..<min(8, timeline.count) {
        guard let row = timeline[i] else { continue }
        let layout = RowLayout(row: row, timeline: timeline, width: 720, dark: dark)
        ctx.saveGState(); ctx.translateBy(x: 90, y: y); layout.draw(ctx); ctx.restoreGState(); y += layout.height
      }
      ctx.setFillColor(Tone.wash.cg(dark)); ctx.addPath(CGPath(roundedRect: CGRect(x: 90, y: 612, width: 720, height: 44), cornerWidth: 14, cornerHeight: 14, transform: nil)); ctx.fillPath()
      RowLayout.drawLine("Say something, or type", ctx, at: CGPoint(x: 138, y: 624), dark: dark)
      let url = URL(filePath: NSTemporaryDirectory()).appending(path: "smithers-text-\(dark ? "dark" : "light").png")
      guard let image = ctx.makeImage(), let destination = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else { throw DeviceFailure("Could not save a picture.") }
      CGImageDestinationAddImage(destination, image, nil); guard CGImageDestinationFinalize(destination) else { throw DeviceFailure("Could not finish a picture.") }
    }
    print("Pictures of the text alone: \(NSTemporaryDirectory())smithers-text-light.png and -dark.png. `--picture` draws the whole screen.")
  }
}
#endif
