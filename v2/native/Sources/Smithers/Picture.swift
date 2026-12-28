// `Smithers --picture OUT WIDTH HEIGHT light|dark [words]` draws the real screen of a real host into a PNG.
// The window stays off every display and never takes the focus. STAGE is the page's address with its token.
#if os(macOS)
import AppKit
import SwiftUI
import SmithersKit

@MainActor enum Picture {
  static func run(_ a: [String]) async {
    guard a.count >= 4, let width = Double(a[1]), let height = Double(a[2]), let stage = ProcessInfo.processInfo.environment["STAGE"], var address = URLComponents(string: stage), let token = address.fragment else { print("STAGE=ADDRESS Smithers --picture OUT WIDTH HEIGHT light|dark [words]"); exit(2) }
    address.fragment = nil; address.scheme = "ws"; address.path = "/ws"
    let app = NSApplication.shared; app.setActivationPolicy(.prohibited)
    let client = Client(url: address.url!, token: token), keep = UserDefaults(suiteName: "smithers.picture.\(getpid())")!
    var platform = SystemPlatform.make(); platform.keep = keep
    defer { client.close(); keep.removePersistentDomain(forName: "smithers.picture.\(getpid())") }
    for _ in 0..<500 where client.spaces.isEmpty { try? await Task.sleep(for: .milliseconds(10)) }
    let session = Session(client: client, platform: platform)
    if let newest = client.spaces.max(by: { $0.row.at < $1.row.at }) { session.select(newest.id) }
    let window = NSWindow(contentRect: NSRect(x: -20_000, y: -20_000, width: width, height: height), styleMask: [.borderless], backing: .buffered, defer: false)
    window.appearance = NSAppearance(named: a[3] == "dark" ? .darkAqua : .aqua)
    let view = NSHostingView(rootView: Screen(session: session)); view.frame = NSRect(x: 0, y: 0, width: width, height: height)
    window.contentView = view; window.orderBack(nil)
    try? await Task.sleep(for: .milliseconds(1200))
    if a.count > 4 { _ = try? await client.say(a[4], in: session.space); try? await Task.sleep(for: .milliseconds(1500)) }
    let scale = 2.0
    guard let layer = view.layer, let ctx = CGContext(data: nil, width: Int(width * scale), height: Int(height * scale), bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { print("no layer"); exit(1) }
    ctx.scaleBy(x: scale, y: scale)
    if view.isFlipped { ctx.translateBy(x: 0, y: height); ctx.scaleBy(x: 1, y: -1) }
    view.layoutSubtreeIfNeeded(); window.displayIfNeeded(); CATransaction.flush(); layer.render(in: ctx)
    guard let image = ctx.makeImage(), let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { print("no picture"); exit(1) }
    try? png.write(to: URL(filePath: a[0])); print("\(a[0]): \(Int(width))x\(Int(height)), \(client.timeline(session.space).count) rows")
  }
}
#endif
