// Cards read their records by identity, so a live note never reconstructs the surrounding timeline.
import SwiftUI
import SmithersKit

struct RowCard: View {
  let session: Session
  let timeline: Timeline
  let key: UInt64
  @Environment(\.colorScheme) private var scheme
  var body: some View {
    if let i = timeline.index(key), let row = timeline[i] {
      let ref = timeline.item(row)?.ref ?? ""
      switch row.kind {
      case .run: RunCard(session: session, id: ref)
      case .ask: AskCard(session: session, id: ref)
      case .tool: ToolCard(session: session, timeline: timeline, key: key).id(key)
      case .view:
        if let view = session.client.surface(ref) {
          Button { session.client.place(ref, .side) } label: {
            HStack(spacing: 12) { Image(systemName: symbol(view.kind)); Text(view.title).lineLimit(1); Spacer(); Image(systemName: "chevron.right") }
              .font(TypeScale.ui()).foregroundStyle(Tone.ink.color(scheme == .dark)).padding(.vertical, 8)
          }.buttonStyle(.plain)
          if view.place == .inline { NativeSurface(session: session, id: ref).frame(maxHeight: .infinity) }
        }
      default: EmptyView()
      }
    }
  }
}
func symbol(_ kind: ViewKind) -> String {
  switch kind { case .diff: "plus.forwardslash.minus"; case .file: "doc.text"; case .term: "terminal"; case .web: "globe"; case .app: "rectangle"; default: "text.alignleft" }
}
func mark(_ state: WorkState) -> String {
  switch state { case .done: "✓"; case .failed: "×"; case .working: "◐"; case .waiting: "·"; case .stopped: "□"; default: "○" }
}
func stateTone(_ state: WorkState) -> Tone {
  switch state { case .done: .success; case .failed: .danger; case .working: .run; default: .muted }
}
struct RunCard: View {
  let session: Session
  let id: String
  @Environment(\.colorScheme) private var scheme
  var body: some View {
    if let run = session.client.run(id) {
      let dark = scheme == .dark
      VStack(alignment: .leading, spacing: 0) {
        HStack(spacing: 12) {
          if run.steps.count == 1 { Text(mark(run.state)).foregroundStyle(stateTone(run.state).color(dark)) }
          Text(run.title).font(TypeScale.ui(bold: true)).lineLimit(1).help(run.title)
          Spacer(minLength: 8)
          if run.steps.count == 1 { Text(run.state.rawValue.capitalized).font(TypeScale.ui(13)).foregroundStyle(stateTone(run.state).color(dark)) }
          SwiftUI.TimelineView(.periodic(from: .now, by: 1)) { context in
            let seconds = Int(max(0, (run.end?.date ?? context.date).timeIntervalSince(run.at.date)))
            Text(seconds >= 60 ? "\(seconds / 60) m \(seconds % 60) s" : "\(seconds) s").font(TypeScale.ui(13, mono: true)).foregroundStyle(Tone.muted.color(dark)).monospacedDigit()
          }.fixedSize()
        }.frame(height: 28)
        if run.steps.count == 1, let step = run.steps.first { stepLine(step, compact: true) }
        else {
          let steps = shownSteps(run)
          ForEach(steps) { step in stepLine(step) }
          if run.steps.count > 8 {
            Spacer(minLength: 0)
            Text("and \(run.steps.count - steps.count) more").font(TypeScale.ui(13)).foregroundStyle(Tone.muted.color(dark)).frame(height: 24)
          }
        }
        HStack {
          if run.state == .failed { Text(run.note ?? "Failed").foregroundStyle(Tone.danger.color(dark)).lineLimit(1).help(run.note ?? "Failed") }
          else if run.state.isOver { Text(run.state.rawValue.capitalized).foregroundStyle(Tone.muted.color(dark)) }
          Spacer()
          if let diff = session.client.surfaces.first(where: { $0.row.key == "diff:\(id)" }) {
            Button("+\(diff.row.data["add"]?.int ?? 0) −\(diff.row.data["del"]?.int ?? 0)") { session.client.place(diff.id, .side) }.foregroundStyle(Tone.brand.color(dark))
          }
          if !run.state.isOver { Button("Stop") { session.perform("stop", ["run": .string(id)]) } }
        }.font(TypeScale.ui(13)).buttonStyle(.plain).frame(height: 28)
      }.padding(12).foregroundStyle(Tone.ink.color(dark)).background(Tone.surface.color(dark), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Tone.line.color(dark), lineWidth: 1))
        .accessibilityElement(children: .contain).accessibilityLabel("\(run.title), \(run.state.rawValue)")
    }
  }
  private func shownSteps(_ run: Run) -> [Step] {
    if run.steps.count <= 8 { return run.steps }
    let important = run.steps.filter { $0.state == .working || $0.state == .failed }
    return Array((important + run.steps.filter { $0.state != .working && $0.state != .failed }).prefix(8))
  }
  private func stepLine(_ step: Step, compact: Bool = false) -> some View {
    Button { session.stepScope = "\(id)/\(step.id)" } label: {
      HStack(spacing: 8) {
        Text(mark(step.state)).foregroundStyle(stateTone(step.state).color(scheme == .dark)).frame(width: 16)
        Text(compact ? (step.note ?? step.model ?? step.agent ?? "") : step.title).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
        Text(step.model ?? step.agent ?? "").foregroundStyle(Tone.muted.color(scheme == .dark)).lineLimit(1).frame(maxWidth: 96, alignment: .leading)
        if let note = step.note, !compact { Text(note).foregroundStyle(Tone.muted.color(scheme == .dark)).lineLimit(1).truncationMode(.tail).frame(maxWidth: .infinity, alignment: .leading) }
      }.font(TypeScale.ui(13)).frame(height: 32)
    }.buttonStyle(.plain).accessibilityLabel("\(step.title), \(step.state.rawValue), \(step.model ?? "")")
  }
}
struct AskCard: View {
  let session: Session
  let id: String
  @Environment(\.colorScheme) private var scheme
  @State private var awake = false
  @State private var pending = false
  var body: some View {
    if let ask = session.client.ask(id) {
      if ask.state != .open {
        Text(answerSentence(ask)).font(TypeScale.ui(13)).foregroundStyle(Tone.muted.color(scheme == .dark)).frame(maxWidth: .infinity, alignment: .leading)
      } else {
        VStack(alignment: .leading, spacing: 12) {
          Text(ask.title).font(TypeScale.ui(bold: true)).fixedSize(horizontal: false, vertical: true)
          if !ask.body.isEmpty { Text(ask.body).font(TypeScale.ui(13, mono: true)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true) }
          ViewThatFits(in: .horizontal) { choices(ask, vertical: false); choices(ask, vertical: true) }
        }.padding(16).frame(maxWidth: .infinity, alignment: .leading)
          .foregroundStyle(Tone.ink.color(scheme == .dark))
          .background(Tone.surface.color(scheme == .dark), in: RoundedRectangle(cornerRadius: 10))
          .overlay(RoundedRectangle(cornerRadius: 10).stroke(Tone.signal.color(false), lineWidth: 2))
          .task(id: id + ask.subject) {
            awake = false
            while !session.visibleAsks.contains(id) { if Task.isCancelled { return }; try? await Task.sleep(for: .milliseconds(50)) }
            session.client.seen(id)
            // The server's seen timestamp is authoritative. Local visibility alone cannot arm an answer.
            while session.client.ask(id)?.seen == nil { if Task.isCancelled { return }; try? await Task.sleep(for: .milliseconds(50)) }
            try? await Task.sleep(for: .milliseconds(400)); if !Task.isCancelled { awake = true }
          }
      }
    }
  }
  private func answerSentence(_ ask: Ask) -> String {
    guard let choice = ask.choices.first(where: { $0.id == ask.answer }) else { return ask.note ?? "Answered" }
    return choice.style == .main ? "You allowed it" : "You chose \(choice.label.lowercased())"
  }
  @ViewBuilder private func choices(_ ask: Ask, vertical: Bool) -> some View {
    let layout = vertical ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
    layout { ForEach(ask.choices) { choice in
      Button(choice.label) {
        guard awake, session.visibleAsks.contains(id), !pending else { return }; pending = true
        let subject = ask.subject
        Task { defer { pending = false }; do { _ = try await session.client.op("answer", ["ask": .string(id), "subject": .string(subject), "choice": .string(choice.id)]) } catch { session.error = error.localizedDescription } }
      }.buttonStyle(QuietButton(main: choice.style == .main))
        .foregroundStyle(choice.style == .danger ? Tone.danger.color(scheme == .dark) : Tone.ink.color(scheme == .dark))
        .disabled(!awake || pending).keyboardShortcut(choice.style == .main && awake && session.visibleAsks.contains(id) ? .return : KeyEquivalent("\0"), modifiers: .command)
    } }
  }
}
struct ToolCard: View {
  let session: Session, timeline: SmithersKit.Timeline, key: UInt64
  @Environment(\.colorScheme) private var scheme
  @State private var all = false
  var body: some View {
    if let i = timeline.index(key), let row = timeline[i] {
      let item = timeline.item(row), open = session.expandedTools.contains(key)
      VStack(alignment: .leading, spacing: 8) {
        Button {
          if open { session.expandedTools.remove(key) } else { session.expandedTools.insert(key) }
        } label: {
          HStack(spacing: 8) { Text(item?.live == true ? "◐" : item?.meta?["ok"]?.bool == false ? "×" : "✓"); Text(item?.meta?["title"]?.string ?? item?.meta?["name"]?.string ?? "Tool").lineLimit(1); Spacer(); Text(item?.live == true ? "Running" : item?.meta?["ok"]?.bool == false ? "Failed" : "Done") }
        }.buttonStyle(.plain).font(TypeScale.ui(13)).frame(minHeight: targetHeight)
        if open {
          let lines = timeline.text(row).components(separatedBy: "\n")
          ScrollView { Text((all ? lines : Array(lines.prefix(20))).joined(separator: "\n")).font(TypeScale.ui(13, mono: true)).frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled) }
          if lines.count > 20 && !all { Button("Show all") { all = true }.buttonStyle(.plain).font(TypeScale.ui(13)) }
        }
      }.foregroundStyle(Tone.muted.color(scheme == .dark))
    }
  }
}
