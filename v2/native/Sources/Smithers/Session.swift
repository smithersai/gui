// Presentation state is limited to navigation, drafts, and transient interactions. Client owns the records.
import SwiftUI
import SmithersKit

@MainActor @Observable final class Session {
  let client: Client
  let platform: Platform
  let depot = SurfaceDepot()
  var space: String { didSet { platform.keep.set(space, forKey: "space") } }
  var draft = "" { didSet { platform.keep.set(draft, forKey: "draft.\(space)") } }
  var error: String?
  var palette = false
  var stepScope: String?
  var listening = false
  var speaking = false
  var partial = false
  var level: Float = 0
  var focusRequest = 0
  var scrollRequest = 0
  var newBelow = false
  var visibleAsks: Set<String> = []
  var expandedTools: Set<UInt64> = []
  var operation: String?
  var operationArguments = "{}"
  var openMicrophone = false
  var notifiedAsks: Set<String> = []
  var spokenKey: UInt64?
  var spokenCharacters = 0
  var undoRun: String?
  var lastWords = ""
  var attachmentNames: [String] = []
  init(client: Client, platform: Platform) {
    self.client = client; self.platform = platform
    space = platform.keep.string(forKey: "space") ?? ""
    draft = platform.keep.string(forKey: "draft.\(space)") ?? ""
  }
  var name: String { client.spaces.first { $0.id == space }?.row.name ?? "Smithers" }
  var active: [Entry<Run>] { client.runs.filter { $0.row.space == space && !$0.row.state.isOver } }
  var waiting: [Entry<Ask>] { client.asks.filter { $0.row.space == space && $0.row.state == .open } }
  var shown: Entry<Surface>? { client.surfaces.first { $0.row.space == space && $0.row.place == .full } ?? client.surfaces.first { $0.row.space == space && $0.row.place == .side } }
  func select(_ id: String) { space = id; draft = platform.keep.string(forKey: "draft.\(id)") ?? ""; stepScope = nil; focusRequest += 1 }
  func perform(_ name: String, _ args: Json = [:]) {
    Task { do { _ = try await client.op(name, args) } catch { self.error = error.localizedDescription } }
  }
  func send(spoken: Bool = false) {
    let words = draft
    guard !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !space.isEmpty else { return }
    lastWords = words; let scope = space
    Task {
      do {
        if words.hasPrefix("/"), let end = words.firstIndex(where: { $0 == " " || $0 == "\n" }) {
          let name = String(words[words.index(after: words.startIndex)..<end])
          let argumentText = String(words[end...]).trimmingCharacters(in: .whitespacesAndNewlines)
          let args = argumentText.isEmpty ? Json.object([:]) : try JSONDecoder().decode(Json.self, from: Data(argumentText.utf8))
          _ = try await client.op(name, args)
        } else { _ = try await client.say(words, in: scope, spoken: spoken) }
        if space == scope && draft == words { draft = ""; attachmentNames = [] }
      } catch { self.error = error.localizedDescription }
    }
  }
  func openFolder(_ path: String) async {
    do { if let id = try await client.op("space.open", ["folder": .string(path)])["space"]?.string { select(id) } }
    catch { self.error = error.localizedDescription }
  }
  func escape() {
    if listening || speaking { platform.speech.stop(); platform.speech.hush(); listening = false; speaking = false }
    else if palette { palette = false }
    else if stepScope != nil { stepScope = nil }
    else if let shown { client.place(shown.id, shown.row.place == .full ? .side : .hidden) }
  }
  func listen() {
    guard !listening else { finishVoice(); return }
    platform.speech.hush(); speaking = false; listening = true
    platform.speech.listen(heard: { [weak self] words in
      guard let self else { return }; platform.speech.hush(); speaking = false
      draft = words.text; partial = !words.final
    }, level: { [weak self] in self?.level = $0 }, ended: { [weak self] why in self?.listening = false; self?.partial = false; self?.error = why })
  }
  func finishVoice() { platform.speech.stop(); listening = false; partial = false; send(spoken: true) }
  func readAnswer(_ timeline: Timeline) {
    guard openMicrophone, !speaking, timeline.count > 0, let row = timeline[timeline.count - 1], row.kind == .text else { return }
    if spokenKey != row.key { spokenKey = row.key; spokenCharacters = 0 }
    let text = timeline.text(row)
    guard text.count > spokenCharacters else { return }
    let rest = String(text.dropFirst(spokenCharacters))
    let sentence: String
    if let stop = rest.firstIndex(where: { ".?!\n".contains($0) }) { sentence = String(rest[...stop]) }
    else if !row.flags.contains(.live) { sentence = rest }
    else { return }
    spokenCharacters += sentence.count; speaking = true
    platform.speech.speak(sentence) { [weak self, weak timeline] in guard let self, let timeline else { return }; speaking = false; readAnswer(timeline) }
  }
  func notifyQuestions() {
    for ask in waiting where !notifiedAsks.contains(ask.id) {
      notifiedAsks.insert(ask.id)
      let scope = ask.row.space
      platform.notify(ask.row.title, ask.row.body) { [weak self] in self?.select(scope); self?.scrollRequest = abs(self?.scrollRequest ?? 0) + 1 }
    }
  }
  func give(_ url: URL) {
    Task {
      do { let bytes = try Data(contentsOf: url); let path = try await client.give(url.lastPathComponent, bytes); draft += (draft.isEmpty ? "" : "\n") + path; attachmentNames.append(url.lastPathComponent) }
      catch { self.error = error.localizedDescription }
    }
  }
  func toggle(_ kind: ViewKind) {
    if let shown, shown.row.kind == kind { client.place(shown.id, .hidden); return }
    var args: [String: Json] = ["space": .string(space), "kind": .string(kind.rawValue)]
    if kind == .diff { guard let run = client.runs.first(where: { $0.row.space == space && $0.row.state.isOver }) else { return }; args["run"] = .string(run.id) }
    perform("open", .object(args))
  }
}
