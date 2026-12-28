import Foundation
import Observation

public enum VoiceState: String, Codable, Sendable { case off, listening, hearing, thinking, speaking, muted, failed }

/// The client's half of voice: it carries sound, stops it at once and says how much was heard.
///
/// The host decides when to answer and what to say. This never waits for the host to be quiet, because a
/// person who speaks has to win in the same moment. `docs/VOICE.md` has the rules by number, and
/// `ui/src/voice.ts` is the same for the browser.
@MainActor @Observable
public final class Voice {
  public private(set) var state = VoiceState.off
  /// What the person says now.
  public private(set) var words = ""
  /// One sentence for the person.
  public private(set) var text: String?
  /// How loud the microphone is, from 0 to 1.
  public private(set) var level: Float = 0
  /// True while this app has the microphone or speaks.
  public var on: Bool { space != nil }

  private enum Part { case sound(item: UInt32, at: UInt32, pcm: Data), words(item: UInt32, String); var item: UInt32 { switch self { case .sound(let i, _, _), .words(let i, _): i } } }
  /// A press that is shorter leaves the microphone open.
  private static let tap = Duration.milliseconds(300)
  /// Reports of what was heard: 200 ms of sound.
  private static let report: UInt32 = 4_800
  /// 60 ms of loud sound is a voice. Less is a key or a cup.
  private static let loud: Float = 0.045, enough = 1_440

  @ObservationIgnored private unowned let client: Client
  @ObservationIgnored private var platform: Platform?
  @ObservationIgnored private var space: String?
  @ObservationIgnored private var way = "words"
  @ObservationIgnored private var hold = false
  @ObservationIgnored private var pressed: ContinuousClock.Instant?
  @ObservationIgnored private var muted = false
  @ObservationIgnored private var turn = 0
  @ObservationIgnored private var listening = 0
  @ObservationIgnored private var open = false
  @ObservationIgnored private var queue: [Part] = []
  @ObservationIgnored private var playing: UInt32 = 0
  @ObservationIgnored private var reading = false
  @ObservationIgnored private var came: [UInt32: UInt32] = [:]
  @ObservationIgnored private var told: UInt32 = 0
  @ObservationIgnored private var quiet: UInt32 = 0
  @ObservationIgnored private var noisy = 0
  init(client: Client) { self.client = client }

  /// Says what this computer can do. Call it once, before the first word.
  public func use(_ p: Platform) { platform = p; p.sound?.heard = { [weak self] in self?.heard($0, $1) } }

  // MARK: What a person does

  /// The key or the microphone went down.
  public func down(_ space: String) async {
    guard pressed == nil else { return }
    pressed = .now; cut(); hold = true
    if await start(space, hold: true), pressed != nil { _ = await tell("voice.talk", ["down": true]) }
  }
  /// It went up. A short press leaves the microphone open.
  public func up() async {
    guard let since = pressed else { return }
    pressed = nil
    guard let space else { return }
    if ContinuousClock.now - since < Self.tap { return await open(space) }
    if way == "words" { finish() }
    _ = await tell("voice.talk", ["down": false])
    if hold, pressed == nil, way == "sound" { deaf() }
  }
  /// Listens until `stop`.
  public func open(_ space: String) async { hold = false; _ = await start(space, hold: false) }
  public func stop() async { guard on else { return }; off(); _ = await tell("voice.stop") }
  public func mute(_ on: Bool) async { muted = on; _ = await tell("voice.mute", ["on": .bool(on)]) }
  /// Ends what is said now. Work goes on.
  public func hush() async { cut(); _ = await tell("voice.hush") }

  private func tell(_ op: String, _ args: Json = [:]) async -> Bool {
    do { try await client.op(op, args); return true } catch {
      if op == "voice.start" { off(); state = .failed; text = error.localizedDescription }
      return false
    }
  }
  private func start(_ s: String, hold: Bool) async -> Bool {
    if space != s { deaf() }
    space = s; turn += 1; let mine = turn
    guard await tell("voice.start", ["space": .string(s), "hold": .bool(hold), "words": .bool(platform?.speech.unavailable == nil && platform != nil)]), mine == turn else { return false }
    listen(); return true
  }
  private func off() { turn += 1; space = nil; pressed = nil; muted = false; deaf(); cut(); queue = []; state = .off; words = ""; text = nil }

  // MARK: Ears

  private func deaf() { listening += 1; if open { open = false; way == "words" ? platform?.speech.stop() : platform?.sound?.stop() }; level = 0 }
  /// Opens the microphone for the way that the host chose.
  private func listen() {
    guard !open, on, let platform else { return }
    listening += 1; open = true; let mine = listening
    let ended: (String?) -> Void = { [weak self] why in
      guard let self, mine == listening else { return }
      open = false; listening += 1; level = 0
      if let why { Task { await self.stop(); self.state = .failed; self.text = why } } else if way == "words", on, !hold { finish(); listen() }
    }
    if way == "words" {
      platform.speech.listen(heard: { [weak self] h in
        guard let self, mine == listening, !muted else { return }
        let said = !h.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if said { cut() }
        words = h.text
        if h.final, !hold, said { deaf(); finish(); listen() }
      }, level: { [weak self] in guard let self, mine == listening else { return }; level = $0 }, ended: ended)
      return
    }
    guard let sound = platform.sound else { return ended("There is no microphone here.") }
    Task {
      do {
        try await sound.capture { [weak self] pcm in
          guard let self, mine == listening, !muted else { return }
          let n = pcm.count / 2, rms = n == 0 ? 0 : pcm.withUnsafeBytes { b in (b.bindMemory(to: Int16.self).reduce(Float(0)) { $0 + (Float($1) / 32768) * (Float($1) / 32768) } / Float(n)).squareRoot() }
          level = min(1, rms * 5); let before = noisy; noisy = rms > Self.loud ? noisy + n : 0
          if before < Self.enough, noisy >= Self.enough { cut() }
          // A frame of the host holds at most one second. A tap gives far less.
          client.sound(Data([3]) + pcm)
        }
        if mine != listening { sound.stop() }
      } catch { ended(error.localizedDescription) }
    }
  }
  /// The words of the device are final.
  private func finish() {
    let said = words.trimmingCharacters(in: .whitespacesAndNewlines); if hold { deaf() }; words = ""
    if !said.isEmpty, let space { Task { try? await client.say(said, in: space, spoken: true) } }
  }

  // MARK: Mouth

  /// Silence at once, and the host learns where it stopped. Rule 1.
  private func cut(upTo: UInt32 = .max) {
    queue.removeAll { $0.item <= upTo }
    guard playing != 0, playing <= upTo else { return }
    let item = playing; playing = 0; told = 0
    if reading { reading = false; platform?.speech.hush(); played(item, 0, cut: true) } else { let h = platform?.sound?.hush(); played(item, h?.item == item ? h!.samples : 0, cut: true) }
    next()
  }
  private func played(_ item: UInt32, _ at: UInt32, cut: Bool) { client.played(item, at, cut: cut) }
  /// Gives the device one item at a time, so a later one survives when this one is cut.
  private func next() {
    guard !reading, let first = queue.first, playing == 0 || playing == first.item else { return }
    playing = first.item
    if case .words(let item, let s) = first {
      // A piece is read when the person is silent.
      guard words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { playing = 0; return }
      queue.removeFirst(); reading = true
      platform?.speech.speak(s) { [weak self] in guard let self, playing == item, reading else { return }; reading = false; playing = 0; played(item, 0, cut: false); next() }
      return
    }
    while case .sound(let item, let at, let pcm)? = queue.first, item == playing { queue.removeFirst(); platform?.sound?.play(item: item, offset: at, pcm) }
  }
  /// The device played this much of an item.
  private func heard(_ item: UInt32, _ samples: UInt32) {
    guard item == playing, !reading else { return }
    let all = samples >= came[item] ?? .max
    guard all || samples >= told &+ Self.report else { return }
    told = all ? 0 : samples; played(item, samples, cut: false)
    if all { playing = 0; next() }
  }

  // MARK: From the host

  func frame(_ f: Json) {
    guard f["space"]?.string == space, on else { return }
    if f["t"]?.string == "speak" { if let n = f["n"]?.int, let s = f["s"]?.string, n > Int(quiet) { queue.append(.words(item: UInt32(n), s)) }; return next() }
    let new = f["way"]?.string ?? way, changed = new != way, was = open
    if changed, was { deaf() }
    way = new; state = f["state"]?.string.flatMap(VoiceState.init) ?? state; text = f["text"]?.string
    // In `words` this device hears first, so its own words stay.
    if way == "sound" { words = f["words"]?.string ?? "" }
    if let q = f["quiet"]?.int, q > Int(quiet) { quiet = UInt32(q); cut(upTo: quiet) }
    if state == .off { off() } else if changed, was { listen() }
  }
  func sound(_ d: Data) {
    guard d.first == 4, d.count > 9, d.count % 2 == 1, on else { return }
    func word(_ off: Int) -> UInt32 { (0 ..< 4).reduce(0) { $0 | UInt32(d[d.startIndex + off + $1]) << UInt32(8 * $1) } }
    let item = word(1), at = word(5), pcm = Data(d.dropFirst(9))
    guard item > quiet else { return }
    if came.count > 64 { came = [:] }
    came[item] = at + UInt32(pcm.count / 2); queue.append(.sound(item: item, at: at, pcm: pcm)); next()
  }
  /// The socket is new, so the host forgot this voice. Its numbers start again.
  func again() { guard let space else { return }; cut(); queue = []; quiet = 0; came = [:]; Task { _ = await start(space, hold: hold) } }
}
