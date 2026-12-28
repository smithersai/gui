import Foundation
import Network

/// The socket and the clock around the core. It connects, feeds frames in, sends frames out and tries again.
@MainActor
final class Link {
  enum Refusal: Sendable { case token, version }
  private let url: URL, token: String, core: Core
  var changed: () -> Void = {}
  var bytes: (_ terminal: UInt32, _ offset: UInt64, _ data: Data) -> Void = { _, _, _ in }
  /// A frame of voice, or its sound. They belong to this moment and this socket, so the core never sees them.
  var voice: (Json) -> Void = { _ in }, sound: (Data) -> Void = { _ in }
  var refused: (Refusal) -> Void = { _ in }

  private var task: URLSessionWebSocketTask?
  private var reading: Task<Void, Never>?, retry: Task<Void, Never>?, beat: Task<Void, Never>?
  private var heard = ContinuousClock.now, pings = 0, over = false
  private let session = URLSession(configuration: .ephemeral)
  private let path = NWPathMonitor()
  /// A host that says nothing for this long is gone, even when the socket looks open.
  private static let silent = Duration.seconds(45), ping = Duration.seconds(15)

  init(url: URL, token: String, core: Core) {
    self.url = url; self.token = token; self.core = core
    // The network came back. Do not wait for the timer.
    path.pathUpdateHandler = { [weak self] p in guard p.status == .satisfied else { return }; Task { @MainActor in self?.now() } }
    path.start(queue: .main)
  }

  func open() {
    retry?.cancel()
    guard !over, task == nil else { return }
    let task = session.webSocketTask(with: url)
    task.maximumMessageSize = 8 << 20
    self.task = task; heard = .now
    task.resume()
    core.opened(token: token); flush()
    reading = Task { [weak self] in
      while !Task.isCancelled {
        do { let m = try await task.receive(); guard let self, self.task === task else { return }; self.hear(m, task) } catch { self?.lost(task); return }
      }
    }
    beat = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: Link.ping)
        guard let self, self.task === task, !Task.isCancelled else { return }
        if ContinuousClock.now - heard > Link.silent { task.cancel(with: .goingAway, reason: nil); lost(task); return }
        pings += 1; send(#"{"t":"ping","n":\#(pings)}"#)
      }
    }
  }
  private func hear(_ m: URLSessionWebSocketTask.Message, _ task: URLSessionWebSocketTask) {
    heard = .now
    switch m {
    case .string(let s):
      if s.hasPrefix(#"{"t":"voice""#) || s.hasPrefix(#"{"t":"speak""#) { if let f = try? JSONDecoder().decode(Json.self, from: Data(s.utf8)) { voice(f) }; return }
      do { try core.ingest(s) } catch { task.cancel(with: .protocolError, reason: nil); lost(task); return }
      flush(); changed()
    case .data(let d):
      guard d.first == 2, d.count >= 13 else { return sound(d) }
      let at = d.startIndex
      func word<T: FixedWidthInteger>(_ off: Int, _: T.Type) -> T { d[(at + off) ..< (at + off + MemoryLayout<T>.size)].enumerated().reduce(0) { $0 | T($1.element) << T(8 * $1.offset) } }
      bytes(word(1, UInt32.self), word(5, UInt64.self), d[(at + 13)...])
    @unknown default: break
    }
  }
  private func lost(_ task: URLSessionWebSocketTask) {
    guard self.task === task else { return }
    self.task = nil; beat?.cancel()
    let now = UInt64(Date().timeIntervalSince1970 * 1000)
    core.closed(now: now); changed()
    if task.closeCode.rawValue == 4401 || task.closeCode.rawValue == 4426 { over = true; return refused(task.closeCode.rawValue == 4401 ? .token : .version) }
    let wait = core.retryAt > now ? core.retryAt - now : 0
    retry = Task { [weak self] in try? await Task.sleep(for: .milliseconds(wait)); if !Task.isCancelled { self?.open() } }
  }
  /// Sends everything that the core has ready.
  func flush() { while let f = core.next() { send(f) } }
  func send(_ s: String) { task?.send(.string(s)) { _ in } }
  func send(_ d: Data) { task?.send(.data(d)) { _ in } }
  func now() { if task == nil { open() } else if ContinuousClock.now - heard > Link.ping * 2 { task?.cancel(with: .goingAway, reason: nil); lost(task!) } }
  func close() { over = true; retry?.cancel(); beat?.cancel(); reading?.cancel(); path.cancel(); task?.cancel(with: .goingAway, reason: nil); task = nil }
}
