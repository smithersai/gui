#if os(macOS)
import Foundation

/// Finds the host that runs on this Mac, or starts one. The host outlives the app on purpose: work goes on
/// when the window closes.
public enum LocalHost {
  public struct Address: Sendable, Equatable { public let url: URL, token: String }
  public struct Failure: LocalizedError, Sendable { public let errorDescription: String? }
  public static let folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appending(path: "Smithers/host")

  /// `command` starts the host: the program inside the app, or Bun and `main.ts` while we develop.
  public static func open(command: [String], data: URL = folder) async throws -> Address {
    if let running = await running(data) { return running }
    let p = Process(), out = Pipe()
    p.executableURL = URL(filePath: command[0]); p.arguments = Array(command.dropFirst()) + ["--data", data.path(percentEncoded: false)]
    p.standardOutput = out; p.standardInput = FileHandle.nullDevice
    try FileManager.default.createDirectory(at: data, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let log = data.appending(path: "host.log")
    FileManager.default.createFile(atPath: log.path(percentEncoded: false), contents: nil, attributes: [.posixPermissions: 0o600])
    p.standardError = try FileHandle(forWritingTo: log)
    try p.run()
    // The first line says where the host listens.
    for try await _ in out.fileHandleForReading.bytes.lines { if let a = await running(data) { return a }; break }
    throw Failure(errorDescription: "The host did not start. Its log is \(log.path(percentEncoded: false)).")
  }
  /// The host that answers now. A file of a host that is gone does not count.
  public static func running(_ data: URL = folder) async -> Address? {
    struct Info: Decodable { let url: String }
    guard let info = try? JSONDecoder().decode(Info.self, from: Data(contentsOf: data.appending(path: "host.json"))), let base = URL(string: info.url),
          let token = try? String(contentsOf: data.appending(path: "token"), encoding: .utf8) else { return nil }
    var ask = URLRequest(url: base.appending(path: "health")); ask.timeoutInterval = 1
    guard let (_, r) = try? await URLSession.shared.data(for: ask), (r as? HTTPURLResponse)?.statusCode == 200,
          var c = URLComponents(url: base.appending(path: "ws"), resolvingAgainstBaseURL: false) else { return nil }
    c.scheme = base.scheme == "https" ? "wss" : "ws"
    return Address(url: c.url!, token: token.trimmingCharacters(in: .whitespacesAndNewlines))
  }
}
#endif
