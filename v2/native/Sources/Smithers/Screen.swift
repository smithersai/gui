// The one screen: a quiet top line, a conversation, an optional view, and the always available composer.
import SwiftUI
import SmithersKit

struct Screen: View {
  @Bindable var session: Session
  @Environment(\.colorScheme) private var scheme
  @State private var spacesOpen = false
  @State private var statusOpen = false
  @State private var fraction: CGFloat = 0.45
  private var topInset: CGFloat {
    #if os(macOS)
    80
    #else
    16
    #endif
  }
  var body: some View {
    GeometryReader { geometry in
      VStack(spacing: 0) {
        HStack {
          Button { spacesOpen.toggle() } label: { HStack(spacing: 8) { Text(session.name).lineLimit(1); Image(systemName: "chevron.down").font(TypeScale.ui(13)) } }.buttonStyle(.plain)
            .popover(isPresented: $spacesOpen) { SpaceList(session: session).frame(width: 320) }
          Spacer()
          if !session.waiting.isEmpty || !session.active.isEmpty {
            Button(session.waiting.isEmpty ? "◐ \(session.active.count)" : "● \(session.waiting.count)") { statusOpen.toggle() }
              .buttonStyle(.plain).foregroundStyle(session.waiting.isEmpty ? Tone.run.color(scheme == .dark) : Tone.ink.color(scheme == .dark))
              .padding(.horizontal, 8).frame(minHeight: targetHeight).background(session.waiting.isEmpty ? Color.clear : Tone.signal.color(false), in: RoundedRectangle(cornerRadius: 6))
              .popover(isPresented: $statusOpen) { VStack(alignment: .leading, spacing: 12) { ForEach(session.waiting) { ask in Text(ask.row.title) }; ForEach(session.active) { run in Text(run.row.title) } }.padding(16).frame(width: 280) }
          }
        }.font(TypeScale.ui()).padding(.trailing, 16).padding(.leading, topInset).frame(height: 44)
        if session.space.isEmpty { FirstRun(session: session) }
        else {
          HStack(spacing: 0) {
            if session.shown?.row.place != .full && (geometry.size.width >= 960 || (session.shown == nil && session.stepScope == nil)) {
              VStack(spacing: 0) {
                AgentReadiness(session: session)
                NativeTimeline(session: session, timeline: session.client.timeline(session.space)).id(session.space)
                  .overlay(alignment: .bottom) { if session.newBelow { Button("New below") { session.scrollRequest = abs(session.scrollRequest) + 1; session.newBelow = false }.buttonStyle(QuietButton()).padding(12) } }
                Composer(session: session, maxHeight: geometry.size.height * 0.4)
              }.frame(maxWidth: .infinity)
            }
            if session.shown != nil || session.stepScope != nil {
              if geometry.size.width >= 960 && session.shown?.row.place != .full {
                Rectangle().fill(Tone.line.color(scheme == .dark)).frame(width: 1).padding(.horizontal, 3)
                  .contentShape(Rectangle()).gesture(DragGesture().onChanged { value in fraction = min(0.7, max(0.3, 1 - value.location.x / geometry.size.width)); session.platform.keep.set(Double(fraction), forKey: "sideFraction") })
              }
              VStack { HStack { Text(session.shown?.row.title ?? "Step log").lineLimit(1); Spacer(); if let shown = session.shown { Button { session.client.place(shown.id, shown.row.place == .full ? .side : .full) } label: { Image(systemName: shown.row.place == .full ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right") }.accessibilityLabel(shown.row.place == .full ? "Show beside conversation" : "Fill window") }; Button("Close") { session.escape() } }.font(TypeScale.ui(13)).padding(12)
                if let scope = session.stepScope { NativeTimeline(session: session, timeline: session.client.timeline(scope)).id(scope) }
                else if let shown = session.shown {
                  if shown.row.kind == .web, let address = shown.row.data["url"]?.string, let url = URL(string: address) { HStack { Text(address).lineLimit(1); Spacer(); Button("Open in the browser") { session.platform.open(url) } }.font(TypeScale.ui(13)).padding(.horizontal, 12) }
                  NativeSurface(session: session, id: shown.id)
                }
              }.frame(width: geometry.size.width >= 960 && session.shown?.row.place != .full ? geometry.size.width * fraction : nil).frame(maxWidth: .infinity)
            }
          }
        }
      }.background(Tone.paper.color(scheme == .dark)).foregroundStyle(Tone.ink.color(scheme == .dark))
    }.background(FocusRelay(session: session)).sheet(isPresented: $session.palette) { Palette(session: session) }
      .onAppear { fraction = CGFloat(session.platform.keep.double(forKey: "sideFraction")); if fraction == 0 { fraction = 0.45 } }
      .onChange(of: session.waiting.map(\.id)) { _, _ in session.notifyQuestions() }
      .onChange(of: session.client.connection) { _, next in if next == .live, !session.space.isEmpty, !session.client.spaces.contains(where: { $0.id == session.space }) { session.select("") } }
      .background {
        Group {
          Button("") { session.palette.toggle() }.keyboardShortcut("k")
          Button("") { if let run = session.active.first { session.perform("stop", ["run": .string(run.id)]) } }.keyboardShortcut(".")
          Button("") { session.toggle(.term) }.keyboardShortcut("j")
          Button("") { session.toggle(.diff) }.keyboardShortcut("d")
          Button("") { session.escape() }.keyboardShortcut(.escape, modifiers: [])
          Button("") { session.scrollRequest = -(abs(session.scrollRequest) + 1) }.keyboardShortcut(.upArrow)
          Button("") { session.scrollRequest = abs(session.scrollRequest) + 1 }.keyboardShortcut(.downArrow)
        }.hidden()
      }
  }
}
struct SpaceList: View {
  let session: Session
  @State private var search = ""
  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      TextField("Find a space", text: $search)
      ForEach(session.client.spaces.filter { search.isEmpty || $0.row.name.localizedCaseInsensitiveContains(search) }) { space in Button(space.row.name) { session.select(space.id) }.buttonStyle(.plain).frame(minHeight: targetHeight) }
      Button("Open a folder") { session.select("") }.buttonStyle(QuietButton())
    }.font(TypeScale.ui()).padding(16)
  }
}
struct FirstRun: View {
  let session: Session
  @State private var folders: Json = .null
  @State private var path = ""
  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      Text("Which project?").font(TypeScale.ui(bold: true))
      ForEach(Array((folders["folders"]?.array ?? folders.array ?? []).enumerated()), id: \.offset) { _, folder in
        if let name = folder["name"]?.string, let path = folder["path"]?.string { Button(name) { Task { await session.openFolder(path) } }.buttonStyle(.plain).frame(minHeight: targetHeight) }
      }
      Button("Choose a folder") { Task { if let pick = session.platform.pickFolder { if let url = await pick() { await session.openFolder(url.path) } } else { path = folders["in"]?.string ?? "/" } } }.buttonStyle(QuietButton())
      if !path.isEmpty { TextField("Folder", text: $path); HStack { Button("Browse") { load(path) }; Button("Open") { Task { await session.openFolder(path) } } } }
    }.padding(24).frame(maxWidth: 480, maxHeight: .infinity, alignment: .leading).task { load(nil) }
  }
  private func load(_ path: String?) { Task { do { folders = try await session.client.op("folders", path.map { ["in": .string($0)] } ?? [:]) } catch { session.error = error.localizedDescription } } }
}
struct Palette: View {
  @Bindable var session: Session
  @State private var query = ""
  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      TextField("Go to", text: $query).font(TypeScale.ui())
      ScrollView { VStack(alignment: .leading, spacing: 0) {
        ForEach(session.client.spaces.filter { match($0.row.name) }) { entry in Button(entry.row.name) { session.select(entry.id); session.palette = false }.frame(minHeight: targetHeight) }
        ForEach(session.client.surfaces.filter { match($0.row.title) && $0.row.space == session.space }) { entry in Button(entry.row.title) { session.client.place(entry.id, .side); session.palette = false }.frame(minHeight: targetHeight) }
        ForEach(session.client.runs.filter { match($0.row.title) && $0.row.space == session.space }) { entry in Button(entry.row.title) { if let step = entry.row.steps.first { session.stepScope = "\(entry.id)/\(step.id)" }; session.palette = false }.frame(minHeight: targetHeight) }
        ForEach((session.client.welcome?.ops ?? []).filter { match($0.title) }) { op in Button(op.title) { session.draft = "/\(op.name) "; session.palette = false }.frame(minHeight: targetHeight) }
      }.buttonStyle(.plain).font(TypeScale.ui(13)).frame(maxWidth: .infinity, alignment: .leading) }
    }.padding(20).frame(minWidth: 320, idealWidth: 480, minHeight: 360)
  }
  private func match(_ text: String) -> Bool { query.isEmpty || text.localizedCaseInsensitiveContains(query) }
}

struct AgentReadiness: View {
  let session: Session
  @Environment(\.colorScheme) private var scheme
  var body: some View {
    let agents = session.client.agents
    if !agents.isEmpty && !agents.contains(where: { $0.row.state == .ready }) {
      VStack(alignment: .leading, spacing: 12) {
        ForEach(agents) { entry in
          VStack(alignment: .leading, spacing: 8) {
            Text(entry.row.why ?? "\(entry.row.name) is checking.").font(TypeScale.ui(13))
            if let why = entry.row.why, let command = why.split(separator: "`", omittingEmptySubsequences: false).dropFirst().first, why.contains("`") {
              HStack { Text(String(command)).font(TypeScale.ui(13, mono: true)).textSelection(.enabled); Spacer(); Button("Copy") { session.platform.copy(String(command)) }.buttonStyle(QuietButton()) }
            }
          }
        }
      }.padding(16).frame(maxWidth: 720, alignment: .leading)
    } else if session.client.timeline(session.space).count == 0 && !agents.isEmpty {
      Text(agents.map { "\($0.row.name) is \($0.row.state == .ready ? "ready" : $0.row.state == .signedout ? "signed out" : $0.row.state.rawValue)." }.joined(separator: " "))
        .font(TypeScale.ui(13)).foregroundStyle(Tone.muted.color(scheme == .dark)).padding(16).frame(maxWidth: 720, alignment: .leading)
    }
  }
}
