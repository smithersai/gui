// One scene. Startup is separate so verification can run without creating a window or taking focus.
import SwiftUI
import SmithersKit

@main enum EntryPoint {
  @MainActor static func main() async {
    TypeScale.register()
    #if os(macOS)
    if CommandLine.arguments.contains("--smoke") { await Smoke.run(); return }
    if CommandLine.arguments.contains("--verify") { await Verification.run(); return }
    if let at = CommandLine.arguments.firstIndex(of: "--picture") { await Picture.run(Array(CommandLine.arguments[(at + 1)...])); return }
    #endif
    SmithersApp.main()
  }
}
struct SmithersApp: App {
  var body: some Scene {
    #if os(macOS)
    Window("Smithers", id: "smithers") { Startup() }.defaultSize(width: 1040, height: 760)
      .windowStyle(.hiddenTitleBar)
    #else
    WindowGroup { Startup() }
    #endif
  }
}
struct Startup: View {
  @State private var session: Session?
  @State private var failure: String?
  @State private var address = ""
  @State private var token = ""
  var body: some View {
    Group {
      if let session { Screen(session: session) }
      else {
        VStack(alignment: .leading, spacing: 16) {
          #if os(iOS)
          Text("Connect to your host").font(TypeScale.ui(bold: true))
          TextField("Host address", text: $address).textInputAutocapitalization(.never).keyboardType(.URL)
          SecureField("Token", text: $token)
          Button("Connect") { connect() }.buttonStyle(QuietButton(main: true))
          #endif
          if let failure { Text(failure).font(TypeScale.ui(13)).textSelection(.enabled) }
        }.padding(24).frame(maxWidth: 480, maxHeight: .infinity)
      }
    }.task {
      #if os(iOS)
      if let saved = UserDefaults.standard.string(forKey: "remoteAddress") { address = saved; if let host = URL(string: saved)?.host { token = RemoteToken.load(host: host) ?? "" } }
      #endif
      #if os(macOS)
      do {
        let command: [String]
        if let host = Bundle.main.url(forResource: "smithers-host", withExtension: nil, subdirectory: "host") { command = [host.path] }
        else if let dev = ProcessInfo.processInfo.environment["SMITHERS_HOST"], !dev.isEmpty { command = ["/bin/sh", "-c", "exec " + dev + " \"$@\"", "smithers-host"] }
        else if let running = await LocalHost.running() { session = Session(client: Client(url: running.url, token: running.token), platform: SystemPlatform.make()); return }
        else { failure = "The host is missing. Set SMITHERS_HOST to its command and open Smithers again."; return }
        let host = try await LocalHost.open(command: command)
        session = Session(client: Client(url: host.url, token: host.token), platform: SystemPlatform.make())
      } catch { failure = error.localizedDescription }
      #endif
    }
  }
  private func connect() {
    guard var parts = URLComponents(string: address), ["https", "http", "wss", "ws"].contains(parts.scheme ?? ""), parts.host != nil else { failure = "Enter the host's address."; return }
    parts.scheme = ["https", "wss"].contains(parts.scheme!) ? "wss" : "ws"; parts.path = "/ws"; parts.fragment = nil
    guard let url = parts.url else { return }
    do { try RemoteToken.save(token, host: url.host ?? address) }
    catch { failure = error.localizedDescription; return }
    UserDefaults.standard.set(address, forKey: "remoteAddress")
    session = Session(client: Client(url: url, token: token), platform: SystemPlatform.make())
  }
}

#if os(macOS)
enum Smoke {
  @MainActor static func run() async {
    let timeout = Task { try? await Task.sleep(for: .seconds(20)); if !Task.isCancelled { print("SMOKE FAIL: timed out"); exit(1) } }
    defer { timeout.cancel() }
    do {
      guard var address = URLComponents(string: ProcessInfo.processInfo.environment["STAGE"] ?? ""), let token = address.fragment else { print("SMOKE FAIL: STAGE has to be the page's address with its token"); exit(1) }
      address.fragment = nil; address.scheme = "ws"; address.path = "/ws"
      let client = Client(url: address.url!, token: token); defer { client.close() }
      let folder = NSTemporaryDirectory() + "smithers-smoke"
      try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
      let reply = try await client.op("space.open", ["folder": .string(folder)])
      guard let space = reply["space"]?.string else { print("SMOKE FAIL: no space"); exit(1) }
      let timeline = client.timeline(space)
      _ = try await client.say("@say The native client is connected.", in: space)
      for _ in 0..<1000 {
        if timeline.rows(0..<timeline.count).contains(where: { $0.kind == .text && timeline.text($0) == "The native client is connected." }) { print("SMOKE PASS: space.open → say → streamed answer, \(timeline.count) rows"); return }
        try await Task.sleep(for: .milliseconds(10))
      }
      print("SMOKE FAIL: answer timed out"); exit(1)
    } catch { print("SMOKE FAIL: \(error.localizedDescription)"); exit(1) }
  }
}
#endif
