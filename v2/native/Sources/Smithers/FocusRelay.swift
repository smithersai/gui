// Keys are redirected only inside this app's key window. Other windows and native text editors keep their events.
import SwiftUI
#if os(macOS)
import AppKit
struct FocusRelay: NSViewRepresentable {
  let session: Session
  func makeNSView(context: Context) -> RelayView { RelayView(session: session) }
  func updateNSView(_ view: RelayView, context: Context) {}
  static func dismantleNSView(_ view: RelayView, coordinator: ()) { view.removeMonitor() }
}
@MainActor final class RelayView: NSView {
  let session: Session
  private var monitor: Any?
  init(session: Session) { self.session = session; super.init(frame: .zero) }
  required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }
  override func viewDidMoveToWindow() {
    removeMonitor(); guard window != nil else { return }
    monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
      // AppKit calls this on the main thread, but its type does not say so.
      nonisolated(unsafe) let key = event
      return MainActor.assumeIsolated { self?.takes(key) ?? false } ? nil : event
    }
  }
  /// True when the key belongs to the composer.
  private func takes(_ event: NSEvent) -> Bool {
    guard let window, window.isKeyWindow, event.window === window, !session.palette, !(window.firstResponder is NSTextView) else { return false }
    guard event.modifierFlags.intersection([.command, .control, .option]).isEmpty, let text = event.characters, text.unicodeScalars.contains(where: { CharacterSet.letters.contains($0) }) else { return false }
    session.draft += text; session.focusRequest += 1; return true
  }
  func removeMonitor() { if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil } }
}
#else
struct FocusRelay: View { let session: Session; var body: some View { Color.clear } }
#endif
