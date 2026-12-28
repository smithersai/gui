import Foundation
import Observation

/// The host said no. `text` is a sentence for the person, `code` is for the program.
public struct Refused: LocalizedError, Sendable { public let code: String, text: String; public var errorDescription: String? { text } }

/// Draws the bytes of one shell. `reset` means: clear the screen first.
@MainActor public protocol TerminalSink: AnyObject { func write(_ bytes: Data); func reset() }

/// What a surface reads and what it can do. This is the whole contract between the pixels and the rest.
///
/// Everything here is the host's truth as the core holds it. SwiftUI redraws what reads a table when
/// that table changes. A `Timeline` is for a view that draws rows itself: it compares `rev`.
@MainActor @Observable
public final class Client {
  public private(set) var connection = Core.Connection.closed
  public private(set) var welcome: Welcome?
  public private(set) var spaces: [Entry<Space>] = []
  public private(set) var runs: [Entry<Run>] = []
  public private(set) var surfaces: [Entry<Surface>] = []
  public private(set) var asks: [Entry<Ask>] = []
  public private(set) var agents: [Entry<Agent>] = []
  public private(set) var routes: [Entry<Route>] = []
  public private(set) var plugins: [Entry<Plugin>] = []
  /// Why the host does not want this app.
  public private(set) var refused: String?

  @ObservationIgnored public let core = Core()
  @ObservationIgnored private let link: Link
  @ObservationIgnored private var waiting: [UInt32: CheckedContinuation<Json, any Error>] = [:]
  @ObservationIgnored private var timelines: [String: Timeline] = [:]
  @ObservationIgnored private var attached: [String: Attachment] = [:]
  @ObservationIgnored private var shells: [UInt32: Attachment] = [:]
  @ObservationIgnored private var lastRev: UInt64 = .max
  /// The microphone and the spoken answer.
  @ObservationIgnored public private(set) lazy var voice = Voice(client: self)
  /// Operations whose words are on the screen. A failed one keeps its row until `dismiss`.
  @ObservationIgnored private var said: Set<UInt32> = []

  final class Attachment {
    weak var sink: (any TerminalSink)?
    let view: String
    var cols: Int, rows: Int, terminal: UInt32?, at: UInt64 = 0
    init(_ view: String, _ sink: any TerminalSink, _ cols: Int, _ rows: Int) { self.view = view; self.sink = sink; self.cols = cols; self.rows = rows }
  }

  @ObservationIgnored private let url: URL
  @ObservationIgnored private let token: String
  public init(url: URL, token: String) {
    self.url = url; self.token = token
    link = Link(url: url, token: token, core: core)
    link.changed = { [weak self] in self?.changed() }
    link.bytes = { [weak self] in self?.bytes($0, $1, $2) }
    link.voice = { [weak self] in self?.voice.frame($0) }
    link.sound = { [weak self] in self?.voice.sound($0) }
    link.refused = { [weak self] why in self?.refused = why == .token ? "The host does not know this app." : "The host and this app are from different versions." }
    link.open()
  }
  public func close() { link.close(); for w in waiting.values { w.resume(throwing: Refused(code: "closed", text: "The app closed the connection.")) }; waiting = [:] }
  /// The app came to the front.
  public func wake() { link.now() }

  private func changed() {
    for (op, w) in waiting {
      guard let r = core.result(op) else { continue }
      waiting[op] = nil; let ok = r["ok"]?.bool == true
      if said.remove(op) == nil || ok { core.forget(op) }
      if ok { w.resume(returning: r["value"] ?? .null) } else { w.resume(throwing: Refused(code: r["code"]?.string ?? "", text: r["text"]?.string ?? "The host refused.")) }
    }
    let live = core.connection
    if live != connection { connection = live; if live == .live { welcome = core.welcome; for a in attached.values { attach(a) }; voice.again() } }
    guard core.rev != lastRev else { return }
    lastRev = core.rev
    // Each table is its own property, so a change of one redraws only what reads that one.
    func set<R: Decodable & Sendable>(_ path: ReferenceWritableKeyPath<Client, [Entry<R>]>, _ t: Core.Table) { let new = core.rows(t, as: R.self); if new != self[keyPath: path] { self[keyPath: path] = new } }
    set(\.spaces, .space); set(\.runs, .run); set(\.surfaces, .view); set(\.asks, .ask); set(\.agents, .agent); set(\.routes, .route); set(\.plugins, .plugin)
    for t in timelines.values { t.touch() }
  }

  // MARK: What is

  public func run(_ id: String) -> Run? { runs.first { $0.id == id }?.row }
  public func ask(_ id: String) -> Ask? { asks.first { $0.id == id }?.row }
  public func surface(_ id: String) -> Surface? { surfaces.first { $0.id == id }?.row }
  /// The rows of a conversation or of `RUN/STEP`. It stays open until `leave`.
  public func timeline(_ scope: String) -> Timeline {
    if let t = timelines[scope] { return t }
    let t = Timeline(core: core, handle: core.timeline(scope), scope: scope)
    timelines[scope] = t; link.flush(); return t
  }
  /// Asks for older rows. True when more were asked for.
  @discardableResult public func more(_ scope: String) -> Bool { guard let t = timelines[scope] else { return false }; defer { link.flush() }; return core.more(t.handle) }
  /// Gives the host a file that a person dropped or pasted. The path belongs in the words that follow.
  /// A host on this Mac can read the file itself, so its own path is enough there.
  public func give(_ name: String, _ bytes: Data) async throws -> String {
    var c = URLComponents(url: url, resolvingAgainstBaseURL: false)!; c.scheme = url.scheme == "wss" ? "https" : "http"; c.path = "/file"; c.queryItems = [URLQueryItem(name: "name", value: name)]
    var r = URLRequest(url: c.url!); r.httpMethod = "POST"; r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    let (body, answer) = try await URLSession.shared.upload(for: r, from: bytes)
    guard (answer as? HTTPURLResponse)?.statusCode == 200, let path = try JSONDecoder().decode(Json.self, from: body)["path"]?.string else { throw Refused(code: "file", text: "The host did not take the file.") }
    return path
  }
  public func leave(_ scope: String) { if let t = timelines.removeValue(forKey: scope) { core.closeTimeline(t.handle); link.flush() } }

  // MARK: What a person can do

  @discardableResult
  public func op(_ name: String, _ args: Json = [:]) async throws -> Json {
    let op = core.op(name, args); link.flush()
    guard op != 0 else { throw Refused(code: "full", text: "Too many requests are waiting. Try again when the host is back.") }
    return try await withCheckedThrowingContinuation { waiting[op] = $0 }
  }
  /// Shows the words at once and sends them. They wait in the core when the host is away.
  @discardableResult
  public func say(_ words: String, in scope: String, spoken: Bool = false) async throws -> Json {
    let op = core.say(timeline(scope).handle, words, via: spoken ? "voice" : "text"); link.flush(); changed()
    guard op != 0 else { throw Refused(code: "full", text: "Too many messages are waiting.") }
    said.insert(op)
    return try await withCheckedThrowingContinuation { waiting[op] = $0 }
  }
  /// Why a message was not taken. Its row stays, and `item.op` is the number to give here.
  public func failure(_ op: UInt32) -> String? { guard let r = core.result(op), r["ok"]?.bool == false else { return nil }; return r["text"]?.string }
  /// Removes the row of a message that was not taken. To try again, `say` its words after this.
  public func dismiss(_ op: UInt32) { core.forget(op); changed() }
  public func answer(_ id: String, _ choice: String) async throws { guard let a = ask(id) else { return }; try await op("answer", ["ask": .string(id), "choice": .string(choice), "subject": .string(a.subject)]) }
  /// Call it when a question is on screen for the first time.
  public func seen(_ id: String) { guard let a = ask(id), a.state == .open, a.seen == nil else { return }; Task { try? await op("seen", ["ask": .string(id), "subject": .string(a.subject)]) } }
  public func place(_ id: String, _ place: Place) { Task { try? await op("place", ["view": .string(id), "place": .string(place.rawValue)]) } }

  // MARK: Terminals

  /// Connects a drawn terminal to its shell and keeps it connected until `detach`.
  public func attach(_ view: String, _ sink: any TerminalSink, cols: Int, rows: Int) { let a = Attachment(view, sink, cols, rows); attached[view] = a; if connection == .live { attach(a) } }
  public func detach(_ view: String) { guard let a = attached.removeValue(forKey: view) else { return }; if let t = a.terminal { shells[t] = nil }; Task { try? await op("term.detach", ["view": .string(view)]) } }
  private func attach(_ a: Attachment) {
    Task {
      var args: [String: Json] = ["view": .string(a.view), "cols": .number(Double(a.cols)), "rows": .number(Double(a.rows))]
      if let t = a.terminal { args["terminal"] = .number(Double(t)); args["from"] = .number(Double(a.at)) }
      guard let r = try? await op("term.attach", .object(args)), attached[a.view] === a, let id = r["terminal"]?.int, let from = r["from"]?.int else { return }
      if a.terminal != UInt32(id) || a.at != UInt64(from) { a.sink?.reset() }
      a.terminal = UInt32(id); a.at = UInt64(from); shells[UInt32(id)] = a
    }
  }
  private func bytes(_ terminal: UInt32, _ offset: UInt64, _ data: Data) {
    guard let a = shells[terminal] else { return }
    if offset > a.at { a.sink?.reset() }
    let skip = a.at > offset ? Int(min(a.at - offset, UInt64(data.count))) : 0
    if skip < data.count { a.sink?.write(data.dropFirst(skip)) }
    a.at = max(a.at, offset + UInt64(data.count))
  }
  public func type(_ view: String, _ bytes: some Sequence<UInt8>) { guard let t = attached[view]?.terminal else { return }; var f = Data([1]); withUnsafeBytes(of: t.littleEndian) { f.append(contentsOf: $0) }; f.append(contentsOf: bytes); link.send(f) }
  public func resize(_ view: String, cols: Int, rows: Int) { guard let a = attached[view], a.cols != cols || a.rows != rows else { return }; a.cols = cols; a.rows = rows; Task { try? await op("term.resize", ["view": .string(view), "cols": .number(Double(cols)), "rows": .number(Double(rows))]) } }
  func sound(_ frame: Data) { link.send(frame) }
  func played(_ item: UInt32, _ at: UInt32, cut: Bool) { link.send(#"{"t":"played","item":\#(item),"at":\#(at),"cut":\#(cut)}"#) }
}

/// One scope: a conversation or the log of a step. The core knows where each row is, also when it was never drawn.
@MainActor @Observable
public final class Timeline {
  public let scope: String
  /// Grows when anything in the core changed. Compare a row's `version` to see whether it did.
  public private(set) var rev = 0
  @ObservationIgnored let core: Core
  @ObservationIgnored let handle: UInt32
  @ObservationIgnored private var items: [UInt32: (rev: UInt64, item: Item)] = [:]
  init(core: Core, handle: UInt32, scope: String) { self.core = core; self.handle = handle; self.scope = scope }
  func touch() { rev += 1 }

  public var count: Int { core.withRows(handle) { $0.count } }
  public subscript(_ i: Int) -> Row? { core.withRows(handle) { $0.indices.contains(i) ? Row($0[i]) : nil } }
  /// The rows of a range, for drawing one screen.
  public func rows(_ range: Range<Int>) -> [Row] { core.withRows(handle) { all in range.clamped(to: 0 ..< all.count).compactMap { Row(all[$0]) } } }
  public var height: Double { core.height(handle) }
  public func y(_ row: Int) -> Double { core.y(handle, row) }
  public func row(atY y: Double) -> Int { core.row(handle, atY: y) }
  public func index(_ key: UInt64) -> Int? { core.index(handle, key) }
  public func measured(_ key: UInt64, _ height: Double) { core.measured(handle, key, Float(height)) }
  public func widthChanged() { core.widthChanged(handle) }
  /// The words of a row without the Markdown mark.
  public func text(_ r: Row) -> String { core.text(r.item, r.off, r.len) }
  /// The language of a code block.
  public func language(_ r: Row) -> String { core.text(r.item, r.auxOff, r.auxLen) }
  public func spans(_ r: Row) -> [Span] { core.spans(r) }
  public func item(_ r: Row) -> Item? {
    if let held = items[r.item], held.rev == core.rev { return held.item }
    guard let item = core.item(r.item) else { return nil }
    if items.count > 2000 { items = [:] }
    items[r.item] = (core.rev, item); return item
  }
}
