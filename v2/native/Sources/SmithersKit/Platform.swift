import Foundation

/// What a surface needs from the computer. It gets these from outside, so the same surface runs in the
/// app, in a preview and in a test.

public struct Heard: Sendable { public let text: String, final: Bool; public init(text: String, final: Bool) { self.text = text; self.final = final } }

@MainActor public protocol Speech: AnyObject {
  /// Why speech cannot be recognized here, or nil when it can.
  var unavailable: String? { get }
  /// Listens until `stop`. `ended` says why it ended by itself.
  func listen(heard: @escaping (Heard) -> Void, level: @escaping (Float) -> Void, ended: @escaping (String?) -> Void)
  func stop()
  func speak(_ text: String, done: @escaping () -> Void)
  func hush()
}
@MainActor public protocol Sound: AnyObject {
  /// The microphone as PCM16 mono, 24,000 samples a second.
  func capture(_ frame: @escaping (Data) -> Void) async throws
  func stop()
  func play(item: UInt32, offset: UInt32, _ pcm: Data)
  /// Set by `Voice`. Call it often while an item plays, and at the end of what came: how many of its samples were heard.
  var heard: ((_ item: UInt32, _ samples: UInt32) -> Void)? { get set }
  /// Silence at once. Returns the item and how many of its samples were really heard.
  func hush() -> (item: UInt32, samples: UInt32)?
}
@MainActor public struct Platform {
  public var speech: any Speech
  public var sound: (any Sound)?
  public var copy: (String) -> Void
  public var open: (URL) -> Void
  public var notify: (_ title: String, _ body: String, _ pressed: @escaping () -> Void) -> Void
  /// Lets a person pick a folder. Nil where the host's folders are not on this computer.
  public var pickFolder: (() async -> URL?)?
  /// Small things that must survive a restart: drafts, the edge of the side view.
  public var keep: UserDefaults
  public init(speech: any Speech, sound: (any Sound)? = nil, copy: @escaping (String) -> Void, open: @escaping (URL) -> Void, notify: @escaping (String, String, @escaping () -> Void) -> Void = { _, _, _ in }, pickFolder: (() async -> URL?)? = nil, keep: UserDefaults = .standard) {
    self.speech = speech; self.sound = sound; self.copy = copy; self.open = open; self.notify = notify; self.pickFolder = pickFolder; self.keep = keep
  }
}
/// For previews and tests.
@MainActor public final class Mute: Speech {
  public init() {}
  public var unavailable: String? { "There is no microphone here." }
  public func listen(heard: @escaping (Heard) -> Void, level: @escaping (Float) -> Void, ended: @escaping (String?) -> Void) { ended(unavailable) }
  public func stop() {}
  public func speak(_ text: String, done: @escaping () -> Void) { done() }
  public func hush() {}
}
