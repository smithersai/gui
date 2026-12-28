#if os(macOS)
import Testing
import Foundation
import SmithersKit
@testable import Smithers

@MainActor struct LayoutTests {
  @Test func measuredHeightAndCrossRowSelectionUseCorePositions() throws {
    let (client, timeline) = try Verification.fixture(200)
    defer { client.close() }
    #expect(timeline.count == 200)
    for i in 0..<20 {
      let row = try #require(timeline[i])
      let layout = RowLayout(row: row, timeline: timeline, width: 320, dark: false)
      timeline.measured(row.key, layout.height)
      #expect(timeline.row(atY: timeline.y(i) + 1) == i)
      #expect(layout.height.truncatingRemainder(dividingBy: 4) == 0)
      #expect(layout.box.maxX <= 320)
    }
  }
  @Test func resizingAndBidirectionalTextUseSystemShaping() throws {
    let (client, timeline) = try Verification.fixture(1)
    defer { client.close() }
    let row = try #require(timeline[0])
    let wide = RowLayout(row: row, timeline: timeline, width: 720, dark: false)
    let narrow = RowLayout(row: row, timeline: timeline, width: 280, dark: true)
    #expect(narrow.height >= wide.height)
    #expect(wide.character(at: wide.textOrigin) >= 0)
    #expect(narrow.text.string == wide.text.string)
  }
  @Test func textContrast() {
    func luminance(_ hex: UInt32) -> Double {
      let bytes: [UInt32] = [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255]
      let channels: [Double] = bytes.map { byte in
        let c = Double(byte) / 255
        return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
      }
      return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
    }
    for dark in [false, true] {
      for foreground in [Tone.ink, .muted, .brand, .success, .danger] {
        for background in [Tone.paper, .surface, .wash] {
          let a = luminance(foreground.rgb(dark)), b = luminance(background.rgb(dark))
          #expect((max(a, b) + 0.05) / (min(a, b) + 0.05) >= 4.5)
        }
      }
    }
  }
}

#endif
