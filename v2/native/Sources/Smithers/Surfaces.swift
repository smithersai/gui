// Native surfaces are retained by identity. Moving a surface reparents its view instead of restarting its content.
import SwiftUI
import SmithersKit
import WebKit
@preconcurrency import SwiftTerm

@MainActor final class SurfaceDepot {
  private var held: [String: PlatformView] = [:]
  private var terminals: [String: TerminalAdapter] = [:]
  private var pages: [String: PageAdapter] = [:]
  func view(_ id: String, session: Session) -> PlatformView {
    if let view = held[id] { return view }
    guard let surface = session.client.surface(id) else { return PlatformView() }
    let result: PlatformView
    switch surface.kind {
    case .term:
      let adapter = TerminalAdapter(session: session, id: id); terminals[id] = adapter; result = adapter.terminal
    case .web, .app:
      let adapter = PageAdapter(session: session, id: id, plugin: surface.kind == .app); pages[id] = adapter; result = adapter.web
    default:
      #if os(macOS)
      result = NSHostingView(rootView: DocumentSurface(session: session, id: id))
      #else
      let controller = UIHostingController(rootView: DocumentSurface(session: session, id: id)); result = controller.view
      #endif
    }
    held[id] = result; return result
  }
  func refresh(_ id: String) { pages[id]?.refresh() }
  func close() { for adapter in terminals.values { adapter.session.client.detach(adapter.id) }; pages.values.forEach { $0.web.stopLoading() }; held.removeAll(); terminals.removeAll(); pages.removeAll() }
}
#if os(macOS)
struct NativeSurface: NSViewRepresentable {
  let session: Session, id: String
  func makeNSView(context: Context) -> SurfaceMount { SurfaceMount() }
  func updateNSView(_ mount: SurfaceMount, context: Context) { mount.mount(session.depot.view(id, session: session)); session.depot.refresh(id) }
}
@MainActor final class SurfaceMount: NSView {
  func mount(_ view: NSView) { guard view.superview !== self else { return }; subviews.forEach { $0.removeFromSuperview() }; view.removeFromSuperview(); addSubview(view); view.frame = bounds; view.autoresizingMask = [.width, .height] }
}
#else
struct NativeSurface: UIViewRepresentable {
  let session: Session, id: String
  func makeUIView(context: Context) -> SurfaceMount { SurfaceMount() }
  func updateUIView(_ mount: SurfaceMount, context: Context) { mount.mount(session.depot.view(id, session: session)); session.depot.refresh(id) }
}
@MainActor final class SurfaceMount: UIView {
  func mount(_ view: UIView) { guard view.superview !== self else { return }; subviews.forEach { $0.removeFromSuperview() }; view.removeFromSuperview(); addSubview(view); view.frame = bounds; view.autoresizingMask = [.flexibleWidth, .flexibleHeight] }
}
#endif

@MainActor final class TerminalAdapter: NSObject, TerminalSink, @preconcurrency TerminalViewDelegate {
  let session: Session, id: String
  let terminal = SwiftTerm.TerminalView(frame: .zero)
  init(session: Session, id: String) {
    self.session = session; self.id = id; super.init(); terminal.terminalDelegate = self
    terminal.font = NativeFont(name: "GeistMono-Regular", size: 13)!
    session.client.attach(id, self, cols: 80, rows: 24)
  }
  func write(_ bytes: Data) { terminal.feed(byteArray: Array(bytes)[...]) }
  func reset() { terminal.getTerminal().resetToInitialState() }
  func send(source: SwiftTerm.TerminalView, data: ArraySlice<UInt8>) { session.client.type(id, data) }
  func sizeChanged(source: SwiftTerm.TerminalView, newCols: Int, newRows: Int) { session.client.resize(id, cols: newCols, rows: newRows) }
  func setTerminalTitle(source: SwiftTerm.TerminalView, title: String) {}
  func hostCurrentDirectoryUpdate(source: SwiftTerm.TerminalView, directory: String?) {}
  func scrolled(source: SwiftTerm.TerminalView, position: Double) {}
  func requestOpenLink(source: SwiftTerm.TerminalView, link: String, params: [String: String]) { if let url = URL(string: link), ["https", "http"].contains(url.scheme?.lowercased() ?? "") { session.platform.open(url) } }
  func bell(source: SwiftTerm.TerminalView) {}
  func clipboardCopy(source: SwiftTerm.TerminalView, content: Data) {}
  func clipboardRead(source: SwiftTerm.TerminalView) -> Data? { nil }
  func iTermContent(source: SwiftTerm.TerminalView, content: ArraySlice<UInt8>) {}
  func rangeChanged(source: SwiftTerm.TerminalView, startY: Int, endY: Int) {}
}

struct DocumentSurface: View {
  let session: Session, id: String
  @State private var result: Json = .null
  @State private var patches: [String: String] = [:]
  @State private var failure: String?
  @Environment(\.colorScheme) private var scheme
  var body: some View {
    ScrollViewReader { reader in
      ScrollView([.vertical, .horizontal]) {
        VStack(alignment: .leading, spacing: 0) {
          if let failure { Text(failure).font(TypeScale.ui(13)) }
          if session.client.surface(id)?.kind == .diff {
            ForEach(Array((result["files"]?.array ?? []).enumerated()), id: \.offset) { _, file in
              let path = file["path"]?.string ?? ""
              HStack { Text(path); Spacer(); Text("+\(file["add"]?.int ?? 0) −\(file["del"]?.int ?? 0)").monospacedDigit() }.font(TypeScale.ui(13, bold: true)).padding(.vertical, 12).id(path)
              if file["binary"]?.bool == true { Text("Binary file").font(TypeScale.ui(13)) }
              else { PatchView(text: patches[path] ?? "", dark: scheme == .dark) }
            }
          } else if result["binary"]?.bool == true { Text("This is a binary file.").font(TypeScale.ui()) }
          else {
            let lines = (result["text"]?.string ?? "").components(separatedBy: "\n"), from = result["from"]?.int ?? 1
            ForEach(lines.indices, id: \.self) { i in
              HStack(alignment: .top, spacing: 16) { Text("\(from + i)").foregroundStyle(Tone.muted.color(scheme == .dark)).frame(width: 44, alignment: .trailing); Text(lines[i]).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading) }.font(TypeScale.ui(13, mono: true)).frame(minHeight: 20).id(from + i)
            }
            if let total = result["total"]?.int, total > from + lines.count - 1 { Button("Read next lines") { load(from: from + lines.count) }.buttonStyle(QuietButton()).padding(.vertical, 12) }
          }
        }.padding(16).frame(maxWidth: .infinity, alignment: .leading)
      }.task(id: id) { await fetch(); if let line = session.client.surface(id)?.data["line"]?.int { reader.scrollTo(line, anchor: .top) } }
    }
  }
  private func load(from: Int) { Task { await fetch(from: from) } }
  private func fetch(from: Int? = nil) async {
    guard let surface = session.client.surface(id) else { return }
    do {
      if surface.kind == .diff, let run = surface.data["run"] {
        result = try await session.client.op("diff", ["run": run])
        for file in result["files"]?.array ?? [] { if let path = file["path"]?.string { patches[path] = try await session.client.op("diff", ["run": run, "path": .string(path)])["patch"]?.string ?? "" } }
      } else if let path = surface.data["path"] {
        result = try await session.client.op("read", ["space": .string(surface.space), "path": path, "from": .number(Double(from ?? max(1, (surface.data["line"]?.int ?? 1) - 20))), "lines": 2000])
      }
    } catch { failure = error.localizedDescription }
  }
}
struct PatchView: View {
  let text: String, dark: Bool
  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      ForEach(Array(text.components(separatedBy: "\n").enumerated()), id: \.offset) { _, line in
        Text(line.isEmpty ? " " : line).font(TypeScale.ui(13, mono: true)).foregroundStyle((line.hasPrefix("+") ? Tone.success : line.hasPrefix("-") ? Tone.danger : Tone.ink).color(dark))
          .frame(maxWidth: .infinity, minHeight: 20, alignment: .leading).textSelection(.enabled)
      }
    }
  }
}

// Only the outer document has a native message handler. The plugin lives in an opaque, sandboxed srcdoc frame.
// Protocol: https://modelcontextprotocol.io/extensions/apps/overview
@MainActor final class PageAdapter: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
  let session: Session, id: String, plugin: Bool
  let web: WKWebView
  private var initialized = false, ready = false, loading = false
  private var revision = -1
  private var page: Json = .null
  init(session: Session, id: String, plugin: Bool) {
    self.session = session; self.id = id; self.plugin = plugin
    let configuration = WKWebViewConfiguration(); configuration.websiteDataStore = .nonPersistent()
    configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
    web = WKWebView(frame: .zero, configuration: configuration)
    super.init(); web.navigationDelegate = self; web.uiDelegate = self
    if plugin { configuration.userContentController.add(self, name: "mcp"); refresh() }
    else if let text = session.client.surface(id)?.data["url"]?.string, let url = URL(string: text), Self.safe(url) { web.load(URLRequest(url: url)) }
  }
  static func safe(_ url: URL) -> Bool { ["https", "http"].contains(url.scheme?.lowercased() ?? "") }
  func refresh() {
    guard plugin, !loading, let surface = session.client.surface(id), surface.rev != revision else { return }
    loading = true; revision = surface.rev
    Task {
      defer { loading = false }
      do {
        page = try await session.client.op("app.read", ["view": .string(id)])
        if initialized { if ready { await event("ui/notifications/tool-result", page["result"] ?? .null) }; return }
        initialized = true
        // The parent applies a second restrictive policy. Host policy in the child remains authoritative for resources.
        let html = (page["html"]?.string ?? "").replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "\"", with: "&quot;").replacingOccurrences(of: "<", with: "&lt;")
        web.loadHTMLString("""
        <!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src about:; connect-src 'none'; base-uri 'none'; form-action 'none'"><style>html,body,iframe{margin:0;width:100%;height:100%;border:0;overflow:hidden}</style><iframe id="app" sandbox="allow-scripts allow-forms" srcdoc="\(html)"></iframe><script>
        const frame=document.getElementById('app');
        window.addEventListener('message',e=>{if(e.source!==frame.contentWindow||e.origin!=='null')return;const m=e.data;if(!m||m.jsonrpc!=='2.0'||typeof m.method!=='string')return;window.webkit.messageHandlers.mcp.postMessage(JSON.stringify(m));});
        </script>
        """, baseURL: nil)
      } catch { session.error = error.localizedDescription }
    }
  }
  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.frameInfo.isMainFrame, message.name == "mcp", let text = message.body as? String, text.utf8.count <= 65_536,
          let data = text.data(using: .utf8), let rpc = try? JSONDecoder().decode(Json.self, from: data), rpc["jsonrpc"]?.string == "2.0", let method = rpc["method"]?.string else { return }
    Task {
      let request = rpc["id"], params = rpc["params"] ?? [:]
      do {
        let result: Json
        switch method {
        case "ui/initialize":
          result = ["protocolVersion": "2026-01-26", "hostInfo": ["name": "Smithers", "version": "1"], "hostCapabilities": ["serverTools": [:], "message": [:], "viewState": ["maxBytes": 65536]], "hostContext": ["viewState": page["state"] ?? .null, "displayMode": "inline"]]
        case "ui/notifications/initialized":
          ready = true; await event("ui/notifications/tool-input", ["arguments": page["input"] ?? [:]]); await event("ui/notifications/tool-result", page["result"] ?? .null); return
        case "tools/call":
          guard ready, let name = params["name"]?.string else { throw DeviceFailure("The page is not ready.") }
          result = try await session.client.op("app.call", ["view": .string(id), "tool": .string(name), "args": params["arguments"] ?? [:]])
        case "ui/set-view-state":
          guard ready else { throw DeviceFailure("The page is not ready.") }
          result = try await session.client.op("app.keep", ["view": .string(id), "state": params["state"] ?? [:]])
        case "ui/message":
          guard ready else { throw DeviceFailure("The page is not ready.") }
          let words = (params["content"]?.array ?? []).filter { $0["type"]?.string == "text" }.compactMap { $0["text"]?.string }.joined(separator: "\n")
          result = try await session.client.op("app.say", ["view": .string(id), "text": .string(words)])
        default:
          if let request { await deliver(["jsonrpc": "2.0", "id": request, "error": ["code": -32601, "message": "This message is not supported."]]) }; return
        }
        if let request { await deliver(["jsonrpc": "2.0", "id": request, "result": result]) }
      } catch { if let request { await deliver(["jsonrpc": "2.0", "id": request, "error": ["code": -32000, "message": .string(error.localizedDescription)]]) } }
    }
  }
  private func event(_ name: String, _ params: Json) async { await deliver(["jsonrpc": "2.0", "method": .string(name), "params": params]) }
  private func deliver(_ message: Json) async {
    // Argument passing avoids turning untrusted result strings into executable JavaScript.
    _ = try? await web.callAsyncJavaScript("document.getElementById('app').contentWindow.postMessage(JSON.parse(message), '*')", arguments: ["message": message.text], in: nil, contentWorld: .page)
  }
  func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
    guard let url = navigationAction.request.url else { decisionHandler(.cancel); return }
    if plugin { decisionHandler(url.scheme == "about" ? .allow : .cancel) }
    else { decisionHandler(Self.safe(url) ? .allow : .cancel) }
  }
  func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void) { decisionHandler(.deny) }
  @available(iOS 18.4, *)
  func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void) { completionHandler(nil) }
}
