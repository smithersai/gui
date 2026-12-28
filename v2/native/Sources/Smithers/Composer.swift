// TextKit is the input seam: IME, selection and undo remain native, with no render loop between a key and its glyph.
import SwiftUI
import SmithersKit
#if os(macOS)
import AppKit
struct ComposerInput: NSViewRepresentable {
  @Bindable var session: Session
  @Environment(\.colorScheme) private var scheme
  func makeNSView(context: Context) -> NSScrollView {
    let scroll = NSScrollView(); scroll.drawsBackground = false; scroll.hasVerticalScroller = true; scroll.autohidesScrollers = true
    let text = ComposerText(); text.session = session; text.delegate = context.coordinator; text.isRichText = false; text.isAutomaticQuoteSubstitutionEnabled = false
    text.drawsBackground = false; text.textContainerInset = NSSize(width: 0, height: 8); text.isVerticallyResizable = true; text.autoresizingMask = [.width]
    text.textContainer?.widthTracksTextView = true; text.font = NSFont(name: "Geist-Regular", size: 15); scroll.documentView = text
    text.setAccessibilityLabel("Message"); return scroll
  }
  func updateNSView(_ scroll: NSScrollView, context: Context) {
    guard let text = scroll.documentView as? ComposerText else { return }
    if text.string != session.draft, !text.hasMarkedText() { text.string = session.draft }
    text.textColor = Tone.ink.native(scheme == .dark); text.insertionPointColor = Tone.focus.native(scheme == .dark)
    if text.focusRequest != session.focusRequest { text.focusRequest = session.focusRequest; if text.window?.isKeyWindow == true { text.window?.makeFirstResponder(text) } }
  }
  func makeCoordinator() -> Coordinator { Coordinator(session) }
  @MainActor final class Coordinator: NSObject, NSTextViewDelegate {
    let session: Session
    init(_ session: Session) { self.session = session }
    func textDidChange(_ notification: Notification) { if let text = notification.object as? NSTextView { session.draft = text.string } }
  }
}
@MainActor final class ComposerText: NSTextView {
  weak var session: Session?
  var focusRequest = -1
  var spaceDown: Date?
  override func keyDown(with event: NSEvent) {
    guard let session else { return }
    if hasMarkedText() { super.keyDown(with: event); return }
    switch event.keyCode {
    case 36 where !event.modifierFlags.contains(.shift): session.send()
    case 126 where string.isEmpty: session.draft = session.lastWords
    case 53: session.escape()
    case 49 where string.isEmpty && !event.modifierFlags.contains(.command):
      if !event.isARepeat { spaceDown = Date(); session.listen() }
    default: super.keyDown(with: event)
    }
  }
  override func keyUp(with event: NSEvent) { if event.keyCode == 49, let start = spaceDown { if Date().timeIntervalSince(start) >= 0.3 { session?.openMicrophone = false; session?.finishVoice() } else { session?.openMicrophone = true }; spaceDown = nil } else { super.keyUp(with: event) } }
  override func paste(_ sender: Any?) {
    if let urls = NSPasteboard.general.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty { urls.forEach { session?.give($0) } }
    else { super.paste(sender) }
  }
  override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
    guard let urls = sender.draggingPasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty else { return super.performDragOperation(sender) }
    urls.forEach { session?.give($0) }; return true
  }
}
#else
import UIKit
struct ComposerInput: UIViewRepresentable {
  @Bindable var session: Session
  @Environment(\.colorScheme) private var scheme
  func makeUIView(context: Context) -> UITextView { let view = UITextView(); view.delegate = context.coordinator; view.backgroundColor = .clear; view.font = UIFont(name: "Geist-Regular", size: 15); view.accessibilityLabel = "Message"; return view }
  func updateUIView(_ view: UITextView, context: Context) { if view.markedTextRange == nil && view.text != session.draft { view.text = session.draft }; view.textColor = Tone.ink.native(scheme == .dark) }
  func makeCoordinator() -> Coordinator { Coordinator(session) }
  @MainActor final class Coordinator: NSObject, UITextViewDelegate {
    let session: Session
    init(_ session: Session) { self.session = session }
    func textViewDidChange(_ textView: UITextView) { session.draft = textView.text }
    func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool { if text == "\n", textView.markedTextRange == nil { session.send(); return false }; return true }
  }
}
#endif
struct Composer: View {
  @Bindable var session: Session
  let maxHeight: CGFloat
  @Environment(\.colorScheme) private var scheme
  @State private var down: Date?
  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if session.client.connection != .live { Text("Not connected. What you write is sent when it is back.").font(TypeScale.ui(13)).foregroundStyle(Tone.muted.color(scheme == .dark)) }
      if let ask = session.waiting.first(where: { !session.visibleAsks.contains($0.id) }) { Button(ask.row.title) { session.scrollRequest = abs(session.scrollRequest) + 1 }.font(TypeScale.ui(13)).lineLimit(1).padding(8).background(Tone.signal.color(false)).foregroundStyle(Color(red: 0.14, green: 0.125, blue: 0.196)) }
      if let error = session.error { HStack { Text(error).font(TypeScale.ui(13)).foregroundStyle(Tone.danger.color(scheme == .dark)); Spacer(); Button("Dismiss") { session.error = nil }.buttonStyle(.plain) } }
      if session.draft.hasPrefix("/") { SlashList(session: session) }
      if !session.attachmentNames.isEmpty { Text(session.attachmentNames.joined(separator: " · ")).font(TypeScale.ui(13)).lineLimit(1) }
      HStack(alignment: .bottom, spacing: 8) {
        VoiceMark(listening: session.listening || session.speaking, level: session.level)
          .foregroundStyle(Tone.muted.color(scheme == .dark)).frame(width: targetHeight, height: 40)
          .contentShape(Rectangle()).accessibilityLabel(session.listening ? "Stop listening" : "Speak")
          .accessibilityAddTraits(.isButton).accessibilityAction { session.listen() }
          .gesture(DragGesture(minimumDistance: 0).onChanged { _ in if down == nil { down = .now; session.listen() } }.onEnded { _ in if let down { if Date().timeIntervalSince(down) >= 0.3 { session.openMicrophone = false; session.finishVoice() } else { session.openMicrophone = true } }; down = nil })
        ZStack(alignment: .topLeading) {
          if session.draft.isEmpty { Text("Say something, or type").font(TypeScale.ui()).foregroundStyle(Tone.muted.color(scheme == .dark)).padding(.top, 10).padding(.leading, 5).allowsHitTesting(false) }
          ComposerInput(session: session).opacity(session.partial ? 0.6 : 1)
        }.frame(height: min(maxHeight, max(40, CGFloat(session.draft.components(separatedBy: "\n").count) * 23 + 16)))
        if !session.draft.isEmpty { Button { session.send() } label: { Image(systemName: "arrow.up").frame(width: targetHeight, height: 40) }.buttonStyle(.plain).foregroundStyle(Tone.brand.color(scheme == .dark)).accessibilityLabel("Send") }
      }.padding(.horizontal, 8).background(Tone.wash.color(scheme == .dark), in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(Tone.line.color(scheme == .dark), lineWidth: 1))
    }.padding(.horizontal, 16).padding(.bottom, 16).frame(maxWidth: 752)
  }
}
struct SlashList: View {
  @Bindable var session: Session
  var body: some View {
    let query = String(session.draft.dropFirst()).lowercased()
    VStack(alignment: .leading, spacing: 0) {
      ForEach(Array((session.client.welcome?.ops ?? []).filter { query.isEmpty || $0.name.contains(query) || $0.title.lowercased().contains(query) }.prefix(6))) { op in
        Button { session.draft = "/\(op.name) "; session.palette = true } label: { HStack { Text(op.title); Spacer(); Text("/\(op.name)").foregroundStyle(.secondary) }.font(TypeScale.ui(13)).frame(minHeight: targetHeight) }.buttonStyle(.plain)
      }
    }.padding(12)
  }
}
struct VoiceMark: View {
  let listening: Bool, level: Float
  var body: some View {
    if listening {
      HStack(alignment: .center, spacing: 2) {
        ForEach(0..<5) { i in Capsule().frame(width: 2, height: CGFloat(4 + min(16, max(0, level * 16))) * (i == 2 ? 1 : 0.7)) }
      }.frame(width: 24, height: 24).accessibilityLabel("Listening")
    } else { Image(systemName: "mic") }
  }
}
