#if os(macOS)
import Foundation
@testable import SmithersKit
import Testing

/// The Swift client against a real host with fake agents. `HOST_COMMAND` starts it and `HOST_FOLDER` is
/// its project. `native/test.sh` sets both.
@MainActor struct ClientTests {
  final class Screen: TerminalSink { var text = "", resets = 0; func write(_ b: Data) { text += String(decoding: b, as: UTF8.self) }; func reset() { resets += 1; text = "" } }
  @discardableResult static func until<T>(_ what: String, _ f: () -> T?) async throws -> T {
    for _ in 0 ..< 1500 { if let x = f() { return x }; try await Task.sleep(for: .milliseconds(6)) }
    throw Refused(code: "late", text: "waited for \(what)")
  }
  static func open() async throws -> (Client, String) {
    let env = ProcessInfo.processInfo.environment
    let a = try await LocalHost.open(command: env["HOST_COMMAND"]!.split(separator: " ").map(String.init), data: URL(filePath: env["HOST_DATA"]!))
    let h = Client(url: a.url, token: a.token)
    let space = try await h.op("space.open", ["folder": .string(env["HOST_FOLDER"]!)])["space"]!.string!
    _ = try await until("agents") { h.agents.filter { $0.row.state == .ready }.count == 5 ? true : nil }
    return (h, space)
  }
  func words(_ t: Timeline) -> [String] { (0 ..< t.count).compactMap { t[$0].map { t.text($0) } } }

  @Test func aSentenceBecomesWorkAndAReport() async throws {
    let (h, space) = try await Self.open(), t = h.timeline(space)
    async let sent = h.say("@op delegate {\"title\":\"Add c\",\"task\":\"@write c.txt hello\\n@say **Added** `c.txt`.\"}\n@say I started it.", in: space)
    _ = try await sent
    let row = try await Self.until("the report") { (0 ..< t.count).compactMap { t[$0] }.first { t.text($0).hasPrefix("**Added") } }
    #expect(t.spans(row) == [Span(text: "Added", style: .bold, url: nil), Span(text: " ", style: [], url: nil), Span(text: "c.txt", style: .code, url: nil), Span(text: ".", style: [], url: nil)])
    #expect(t.item(row)?.meta?["by"]?.string == "claude")
    let run = try #require(h.runs.first { $0.row.title == "Add c" }); #expect(run.row.state == .done); #expect(run.row.steps.first?.add == 1)
    #expect(try await h.op("diff", ["run": .string(run.id)])["files"]?.array?.first?["path"]?.string == "c.txt")
    let i = try #require(t.index(row.key)); #expect(t.row(atY: t.y(i) + 1) == i); t.measured(row.key, 400); #expect(t[i]?.height == 400)
    h.close()
  }
  @Test func aRefusalIsASentence() async throws {
    let (h, _) = try await Self.open()
    await #expect(throws: Refused.self) { try await h.op("open", ["kind": "file", "path": "../../etc/passwd"]) }
    h.close()
  }
  @Test func aTerminalEchoes() async throws {
    let (h, _) = try await Self.open(), screen = Screen(), view = try await h.op("open", ["kind": "term", "fresh": true])["view"]!.string!
    h.attach(view, screen, cols: 80, rows: 24)
    _ = try await Self.until("the shell") { h.surface(view)?.data["terminal"] }; try await Task.sleep(for: .milliseconds(200))
    h.type(view, Array("echo one-$((1+1))\r".utf8)); _ = try await Self.until("the echo") { screen.text.contains("one-2") ? true : nil }
    try await h.op("term.close", ["view": .string(view)]); h.close()
  }
}
#endif
