import Foundation

/// The rows of the host's tables, as `docs/PROTOCOL.md` describes them.

public enum Json: Codable, Sendable, Equatable {
  case null, bool(Bool), number(Double), string(String), array([Json]), object([String: Json])
  public init(from decoder: any Decoder) throws {
    let c = try decoder.singleValueContainer()
    if c.decodeNil() { self = .null } else if let b = try? c.decode(Bool.self) { self = .bool(b) } else if let n = try? c.decode(Double.self) { self = .number(n) } else if let s = try? c.decode(String.self) { self = .string(s) } else if let a = try? c.decode([Json].self) { self = .array(a) } else { self = .object(try c.decode([String: Json].self)) }
  }
  public func encode(to encoder: any Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .null: try c.encodeNil()
    case .bool(let b): try c.encode(b)
    case .number(let n): if let i = Int64(exactly: n) { try c.encode(i) } else { try c.encode(n) }
    case .string(let s): try c.encode(s)
    case .array(let a): try c.encode(a)
    case .object(let o): try c.encode(o)
    }
  }
  public subscript(_ key: String) -> Json? { if case .object(let o) = self { o[key] } else { nil } }
  public var string: String? { if case .string(let s) = self { s } else { nil } }
  public var number: Double? { if case .number(let n) = self { n } else { nil } }
  public var int: Int? { number.flatMap { Int(exactly: $0) } }
  public var bool: Bool? { if case .bool(let b) = self { b } else { nil } }
  public var array: [Json]? { if case .array(let a) = self { a } else { nil } }
  public var text: String { (try? String(decoding: JSONEncoder().encode(self), as: UTF8.self)) ?? "null" }
  /// Reads the value as another type.
  public func decode<T: Decodable>(_: T.Type) throws -> T { try JSONDecoder().decode(T.self, from: JSONEncoder().encode(self)) }
}
extension Json: ExpressibleByStringLiteral, ExpressibleByIntegerLiteral, ExpressibleByFloatLiteral, ExpressibleByBooleanLiteral, ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral, ExpressibleByNilLiteral {
  public init(stringLiteral s: String) { self = .string(s) }
  public init(integerLiteral n: Int) { self = .number(Double(n)) }
  public init(floatLiteral n: Double) { self = .number(n) }
  public init(booleanLiteral b: Bool) { self = .bool(b) }
  public init(arrayLiteral a: Json...) { self = .array(a) }
  public init(dictionaryLiteral o: (String, Json)...) { self = .object(Dictionary(o) { $1 }) }
  public init(nilLiteral: ()) { self = .null }
}

/// A word from the host. A word that this build does not know is kept, so an older app still works.
public protocol Word: RawRepresentable, Codable, Sendable, Equatable where RawValue == String { static var other: Self { get } }
extension Word { public init(from decoder: any Decoder) throws { self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .other } }

public enum WorkState: String, Word {
  case queued, working, waiting, done, failed, stopped, unknown
  public static let other = Self.unknown
  public var isOver: Bool { switch self { case .queued, .working, .waiting: false; case .done, .failed, .stopped, .unknown: true } }
}
public enum Place: String, Word { case hidden, inline, side, full; public static let other = Self.hidden }
public enum ViewKind: String, Word { case diff, file, term, app, web, watch, unknown; public static let other = Self.unknown }
public enum StepKind: String, Word { case agent, command, op, ask, unknown; public static let other = Self.unknown }
public enum AskState: String, Word { case open, answered, stale; public static let other = Self.stale }
public enum ChoiceStyle: String, Word { case main, plain, danger; public static let other = Self.plain }
public enum AgentState: String, Word { case ready, cooling, signedout, missing, checking; public static let other = Self.checking }
public enum PluginState: String, Word { case on, off, failed, starting; public static let other = Self.off }
public enum ItemKind: String, Word { case you, say, run, view, ask, note, tool; public static let other = Self.note }

/// Milliseconds since 1970, as the host counts them.
public typealias Stamp = Double
extension Stamp { public var date: Date { Date(timeIntervalSince1970: self / 1000) } }

public struct Space: Codable, Sendable, Equatable { public let name: String, folder: String, branch: String, at: Stamp }
public struct Step: Codable, Sendable, Equatable, Identifiable {
  public let id: String, title: String, kind: StepKind, state: WorkState, needs: [String]
  public let role: String?, agent: String?, model: String?, effort: String?, note: String?, add: Int?, del: Int?, at: Stamp?, end: Stamp?
}
public struct Run: Codable, Sendable, Equatable { public let space: String, item: String, title: String, state: WorkState, at: Stamp, end: Stamp?, steps: [Step], note: String?, /** Its changes to the folder can be taken back. */ undo: Bool? }
public struct Surface: Codable, Sendable, Equatable { public let space: String, kind: ViewKind, title: String, key: String, place: Place, rev: Int, at: Stamp, data: [String: Json] }
public struct Choice: Codable, Sendable, Equatable, Identifiable { public let id: String, label: String, style: ChoiceStyle? }
public struct Ask: Codable, Sendable, Equatable { public let space: String, run: String?, step: String?, title: String, body: String, choices: [Choice], subject: String, state: AskState, answer: String?, note: String?, seen: Stamp?, done: Stamp?, at: Stamp }
public struct Model: Codable, Sendable, Equatable, Identifiable { public let id: String, name: String, efforts: [String] }
public struct Agent: Codable, Sendable, Equatable { public let name: String, at: Stamp, state: AgentState, used: Double?, until: Stamp?, models: [Model], why: String?, version: String? }
public struct Use: Codable, Sendable, Equatable { public let agent: String, model: String, effort: String? }
public struct Route: Codable, Sendable, Equatable { public let title: String, at: Stamp, use: [Use], pinned: Bool }
public struct Plugin: Codable, Sendable, Equatable {
  public struct Operation: Codable, Sendable, Equatable { public let name: String, title: String }
  public let name: String, at: Stamp, version: String, state: PluginState, about: String, ops: [Operation], why: String?
}
public struct Item: Codable, Sendable, Equatable { public let scope: String, kind: ItemKind, n: Int?, len: Int?, live: Bool?, at: Stamp?, ref: String?, via: String?, cid: String?, meta: [String: Json]?, /** Only on words that wait or were refused. See `Client.failure`. */ op: UInt32? }
public struct Welcome: Codable, Sendable {
  public struct Host: Codable, Sendable, Equatable { public let name: String, version: String, cloud: Bool }
  public struct Operation: Codable, Sendable, Identifiable { public let name: String, title: String, about: String, args: Json, reads: Bool?; public var id: String { name } }
  public let host: Host, ops: [Operation]
}
