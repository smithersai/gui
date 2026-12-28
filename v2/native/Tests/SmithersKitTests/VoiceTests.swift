#if os(macOS)
import Foundation
@testable import SmithersKit
import Testing

/// The Swift half of voice against a real host and a provider that checks every event. `native/test.sh`
/// starts both. Words travel inside of the sound, as in `host/test/fake/realtime.ts`.
@MainActor @Suite(.serialized) struct VoiceTests {
  /// Loudspeaker and microphone. It plays twenty times as fast as a real one and checks each sample.
  final class Ear: SmithersKit.Sound {
    var heard: ((UInt32, UInt32) -> Void)?
    var mic: ((Data) -> Void)?, faults: [String] = [], cuts: [(item: UInt32, samples: UInt32)] = []
    private var queue: [(item: UInt32, at: UInt32, end: UInt32)] = [], last: (item: UInt32, samples: UInt32) = (0, 0), timer: Task<Void, Never>?
    init() { timer = Task { [weak self] in while !Task.isCancelled { try? await Task.sleep(for: .milliseconds(5)); self?.step() } } }
    private func step() {
      var left: UInt32 = 2_400
      while left > 0, let q = queue.first { let n = min(left, q.end - q.at); queue[0].at += n; left -= n; last = (q.item, q.at + n); if q.at + n == q.end { queue.removeFirst() }; heard?(last.item, last.samples) }
    }
    func capture(_ frame: @escaping (Data) -> Void) async throws { mic = frame }
    func stop() { mic = nil }
    func play(item: UInt32, offset: UInt32, _ pcm: Data) {
      let first = pcm.withUnsafeBytes { $0.loadUnaligned(as: Int16.self) }
      if Int(first) != Int(offset) % 30_000 - 15_000 { faults.append("other sound at \(offset)") }
      if let q = queue.last, q.item == item, q.end != offset { faults.append("gap at \(offset)") }
      queue.append((item, offset, offset + UInt32(pcm.count / 2)))
    }
    func hush() -> (item: UInt32, samples: UInt32)? { if queue.isEmpty { return nil }; queue = []; cuts.append(last); return last }
    var playing: Bool { !queue.isEmpty }
    func close() { timer?.cancel() }
    func say(_ words: String) {
      func quiet(_ ms: Int) -> [Int16] { (0 ..< ms * 24).map { $0 % 2 == 0 ? -12 : 12 } }
      var wave = (0 ..< 9_600).map { Int16($0 % 2 == 0 ? -9_000 : 9_000) }; wave[0] = 30_001; for (i, b) in words.utf8.enumerated() { wave[i + 1] = 20_000 + Int16(b) }; wave[wave.count - 1] = 30_002
      for part in [quiet(200), wave, quiet(1_600)] { for at in stride(from: 0, to: part.count, by: 480) { mic?(part[at ..< min(at + 480, part.count)].withUnsafeBufferPointer { Data(buffer: $0) }) } }
    }
  }
  final class Device: SmithersKit.Speech {
    var unavailable: String?, hear: ((Heard) -> Void)?, read: [String] = [], stopped: [String] = [], slow = false
    private var reading: (text: String, task: Task<Void, Never>)?
    func listen(heard: @escaping (Heard) -> Void, level: @escaping (Float) -> Void, ended: @escaping (String?) -> Void) { hear = heard }
    func stop() { hear = nil }
    func speak(_ text: String, done: @escaping () -> Void) { read.append(text); let wait = slow ? 5_000 : 2; reading = (text, Task { [weak self] in try? await Task.sleep(for: .milliseconds(wait)); if !Task.isCancelled { self?.reading = nil; done() } }) }
    func hush() { if let r = reading { r.task.cancel(); stopped.append(r.text); reading = nil } }
  }
  func scene(_ work: (Client, String, Ear, Device) async throws -> Void) async throws {
    let (h, space) = try await ClientTests.open(), ear = Ear(), device = Device()
    h.voice.use(Platform(speech: device, sound: ear, copy: { _ in }, open: { _ in }))
    defer { ear.close(); h.close() }
    try await work(h, space, ear, device); #expect(ear.faults == [])
  }
  func talk(_ h: Client, _ space: String) -> [String] { let t = h.timeline(space); return (0 ..< t.count).compactMap { t[$0].map { t.text($0) } } }

  @Test func aVoiceCutsTheAnswerWhereItWasHeard() async throws {
    try await scene { h, space, ear, _ in
      await h.voice.open(space); try await ClientTests.until("the microphone") { h.voice.state == .listening && ear.mic != nil ? true : nil }
      ear.say("Hello."); try await ClientTests.until("the whole answer") { talk(h, space).contains("Hello to you.") && !ear.playing && h.voice.state == .listening ? true : nil }; #expect(talk(h, space).contains("Hello."))
      ear.say("Tell me a story."); try await ClientTests.until("the story") { ear.playing && talk(h, space).contains { $0.contains("sentence 2.") } ? true : nil }
      ear.say("Stop."); #expect(ear.cuts.count == 1); #expect(!ear.playing)
      try await ClientTests.until("the end") { h.voice.state == .listening ? true : nil }; let heard = try #require(talk(h, space).first { $0.hasPrefix("This is") }); #expect(!heard.contains("sentence 30."))
      await h.voice.stop(); #expect(h.voice.state == .off); #expect(ear.mic == nil)
    }
  }
  @Test func aHeldKeyAndAShortPress() async throws {
    try await scene { h, space, ear, _ in
      await h.voice.down(space); try await ClientTests.until("the microphone") { ear.mic == nil ? nil : true }; ear.say("One."); try await Task.sleep(for: .milliseconds(320)); await h.voice.up()
      try await ClientTests.until("the words") { talk(h, space).contains("One.") ? true : nil }; #expect(ear.mic == nil)
      await h.voice.down(space); await h.voice.up(); try await ClientTests.until("an open microphone") { ear.mic != nil && h.voice.state == .listening ? true : nil }; await h.voice.stop()
    }
  }
  @Test func theDeviceHearsAndReads() async throws {
    try await scene { h, space, _, device in
      try await h.op("voice.start", ["space": .string(space), "way": "words"]); await h.voice.open(space); try await ClientTests.until("the recognizer") { device.hear == nil ? nil : true }
      device.hear?(Heard(text: "Look.\n@say It wor", final: false)); #expect(h.voice.words == "Look.\n@say It wor"); device.hear?(Heard(text: "Look.\n@say It works. All of it.", final: true))
      try await ClientTests.until("both sentences") { device.read == ["It works.", "All of it."] ? true : nil }; try await Task.sleep(for: .milliseconds(50))
      device.slow = true; device.hear?(Heard(text: "Go.\n@say A long one. And more.", final: true)); try await ClientTests.until("the first piece") { device.read.contains("A long one.") ? true : nil }
      device.hear?(Heard(text: "wait", final: false)); #expect(device.stopped == ["A long one."]); try await Task.sleep(for: .milliseconds(100)); #expect(!device.read.contains("And more.")); await h.voice.stop()
    }
  }
}
#endif
