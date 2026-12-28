import Foundation
import SmithersCore

/// The Zig client core. It holds every table and every row of text in flat memory, and Swift reads that
/// memory in place. `core/include/smithers_core.h` describes each function.
///
/// A pointer from the core is good until the next call that changes it. Nothing here lets one escape:
/// text leaves as a `String`, and rows leave as values.
@MainActor
public final class Core {
  public enum Table: UInt32, CaseIterable, Sendable { case space = 0, run, view, ask, agent, route, plugin }
  public enum Connection: UInt32, Sendable { case closed = 0, opening, live }
  public struct Fault: Error, Sendable { public let code: Int32 }

  private let core: OpaquePointer
  private var tables: [Table: (rev: UInt64, rows: Any)] = [:]
  private let decoder = JSONDecoder()

  public init() {
    precondition(sm_abi() == SM_ABI, "the app and its core are from different builds")
    var client = UUID().uuid
    core = withUnsafeBytes(of: &client) { sm_new($0.bindMemory(to: UInt8.self).baseAddress!)! }
  }
  isolated deinit { sm_free(core) }

  // MARK: Connection

  public func opened(token: String) { _ = give(token) { sm_opened(core, $0, $1) } }
  public func closed(now: UInt64) { sm_closed(core, now, .random(in: 0 ... .max)) }
  public func ingest(_ frame: String) throws(Fault) {
    let code = give(frame) { sm_ingest(core, $0, $1) }
    if code < 0 { throw Fault(code: code) }
  }
  /// The next frame to send. Call it until it gives nothing.
  public func next() -> String? {
    var frame: UnsafePointer<UInt8>?
    let n = sm_next_out(core, &frame)
    return n == 0 ? nil : String(decoding: UnsafeBufferPointer(start: frame, count: n), as: UTF8.self)
  }
  public var retryAt: UInt64 { sm_retry_at(core) }
  public var connection: Connection { Connection(rawValue: sm_link(core)) ?? .closed }

  // MARK: Intent

  public func op(_ name: String, _ args: Json) -> UInt32 { give(name) { n, nn in give(args.text) { a, an in sm_op(core, n, nn, a, an) } } }
  public func say(_ timeline: UInt32, _ words: String, via: String) -> UInt32 { give(words) { w, n in give(via) { v, vn in sm_say(core, timeline, w, n, v, vn) } } }
  /// The `done` frame of an operation, once it is there.
  public func result(_ op: UInt32) -> Json? {
    var reply = sm_str()
    guard sm_op_result(core, op, &reply) == 1 else { return nil }
    return try? decoder.decode(Json.self, from: data(reply))
  }
  public func forget(_ op: UInt32) { sm_op_forget(core, op) }

  // MARK: Tables

  public var rev: UInt64 { sm_rev(core) }
  public var welcome: Welcome? { try? decoder.decode(Welcome.self, from: data(sm_welcome(core))) }
  /// All rows of a table, newest first. A row that did not change is not decoded again.
  func rows<Row: Decodable & Sendable>(_ table: Table, as: Row.Type) -> [Entry<Row>] {
    let rev = sm_table_rev(core, table.rawValue), held = tables[table]
    if let held, held.rev == rev { return held.rows as! [Entry<Row>] }
    let before = Dictionary(uniqueKeysWithValues: (held?.rows as? [Entry<Row>] ?? []).map { ($0.id, $0) })
    let rows = (0 ..< sm_count(core, table.rawValue)).compactMap { i -> Entry<Row>? in
      var id = sm_str(), json = sm_str(), at: UInt64 = 0
      guard sm_row_at(core, table.rawValue, i, &id, &json, &at) >= 0 else { return nil }
      let name = string(id)
      if let old = before[name], old.rev == at { return old }
      do { return Entry(id: name, rev: at, row: try decoder.decode(Row.self, from: data(json))) } catch { assertionFailure("\(table) \(name): \(error)"); return nil }
    }
    tables[table] = (rev, rows)
    return rows
  }

  // MARK: Timelines

  func timeline(_ scope: String) -> UInt32 { give(scope) { sm_timeline(core, $0, $1) } }
  func closeTimeline(_ t: UInt32) { sm_timeline_close(core, t) }
  func more(_ t: UInt32) -> Bool { sm_timeline_more(core, t) == 1 }
  /// Reads rows in place. The buffer must not leave the closure.
  func withRows<R>(_ t: UInt32, _ body: (UnsafeBufferPointer<sm_row>) -> R) -> R { var n: UInt32 = 0; let p = sm_rows(core, t, &n); return body(UnsafeBufferPointer(start: p, count: Int(n))) }
  func measured(_ t: UInt32, _ key: UInt64, _ height: Float) { sm_measured(core, t, key, height) }
  func widthChanged(_ t: UInt32) { sm_width_changed(core, t) }
  func height(_ t: UInt32) -> Double { sm_height(core, t) }
  func y(_ t: UInt32, _ row: Int) -> Double { sm_row_y(core, t, UInt32(row)) }
  func row(_ t: UInt32, atY y: Double) -> Int { Int(sm_row_at_y(core, t, y)) }
  func index(_ t: UInt32, _ key: UInt64) -> Int? { let i = sm_row_index(core, t, key); return i < 0 ? nil : Int(i) }

  func text(_ item: UInt32, _ off: UInt32, _ len: UInt32) -> String {
    let s = sm_item_text(core, item)
    guard let p = s.ptr, Int(off) < s.len else { return "" }
    return String(decoding: UnsafeBufferPointer(start: p + Int(off), count: min(Int(len), s.len - Int(off))), as: UTF8.self)
  }
  func item(_ item: UInt32) -> Item? { let s = sm_item_json(core, item); return s.len == 0 ? nil : try? decoder.decode(Item.self, from: data(s)) }
  func spans(_ row: Row) -> [Span] {
    // Few rows have more than 512 styles. One that has gets more room.
    func read(_ room: Int) -> [Span]? { withUnsafeTemporaryAllocation(of: sm_span.self, capacity: room) { out in
      let n = Int(sm_spans(core, row.item, row.off, row.len, out.baseAddress!, UInt32(room)))
      guard n < room else { return nil }
      return (0 ..< n).map { i in let s = out[i]; return Span(text: text(row.item, s.off, s.len), style: SpanStyle(rawValue: s.style), url: s.url_len > 0 ? text(row.item, s.url_off, s.url_len) : nil) }
    } }
    var room = 512
    while true { if let spans = read(room) { return spans }; room *= 4 }
  }

  // MARK: Bytes

  private func give<R>(_ s: String, _ use: (UnsafePointer<UInt8>?, Int) -> R) -> R { var s = s; return s.withUTF8 { use($0.baseAddress, $0.count) } }
  private func string(_ s: sm_str) -> String { String(decoding: UnsafeBufferPointer(start: s.ptr, count: s.len), as: UTF8.self) }
  private func data(_ s: sm_str) -> Data { s.ptr == nil ? Data() : Data(bytes: s.ptr, count: s.len) }
}

/// A row of a table with its id.
public struct Entry<Row: Sendable>: Identifiable, Sendable, Equatable {
  public let id: String
  public let rev: UInt64
  public let row: Row
  public static func == (a: Self, b: Self) -> Bool { a.id == b.id && a.rev == b.rev }
}

public enum RowKind: UInt16, Sendable { case you = 1, text = 10, heading, bullet, number, code, quote, rule, table, run = 30, view, ask, note, tool }
public struct RowFlags: OptionSet, Sendable {
  public let rawValue: UInt16
  public init(rawValue: UInt16) { self.rawValue = rawValue }
  public static let live = Self(rawValue: 1), pending = Self(rawValue: 2), failed = Self(rawValue: 4), first = Self(rawValue: 8), last = Self(rawValue: 16), open = Self(rawValue: 32), measured = Self(rawValue: 64)
}
/// One Markdown block or one whole item. `key` stays for the life of the row. `version` grows when it changes.
public struct Row: Identifiable, Sendable, Equatable {
  public let key: UInt64, item: UInt32, version: UInt32, kind: RowKind, flags: RowFlags, level: Int, ordinal: Int, height: Float
  let off: UInt32, len: UInt32, auxOff: UInt32, auxLen: UInt32
  public var id: UInt64 { key }
  init?(_ r: sm_row) {
    guard let kind = RowKind(rawValue: r.kind) else { return nil }
    key = r.key; item = r.item; version = r.version; self.kind = kind; flags = RowFlags(rawValue: r.flags); level = Int(r.level); ordinal = Int(r.ordinal); height = r.height
    off = r.off; len = r.len; auxOff = r.aux_off; auxLen = UInt32(r.aux_len)
  }
}
public struct SpanStyle: OptionSet, Sendable {
  public let rawValue: UInt32
  public init(rawValue: UInt32) { self.rawValue = rawValue }
  public static let bold = Self(rawValue: 1), italic = Self(rawValue: 2), code = Self(rawValue: 4), link = Self(rawValue: 8), strike = Self(rawValue: 16)
}
public struct Span: Sendable, Equatable { public let text: String, style: SpanStyle, url: String? }
