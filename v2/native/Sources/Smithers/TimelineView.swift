// A viewport, not a stack of 50,000 views. Core owns row positions; this view owns only visible drawing and selection.
import SwiftUI
import SmithersKit
import QuartzCore
import CoreText
#if os(macOS)
import AppKit
typealias PlatformView = NSView
#else
import UIKit
typealias PlatformView = UIView
#endif

@MainActor final class TextRowLayer: CALayer {
  var layout: RowLayout?
  var selection: NSRange?
  // Core Animation draws on the main thread, but its type does not say so.
  override func draw(in ctx: CGContext) { nonisolated(unsafe) let row = self, into = ctx; MainActor.assumeIsolated { row.layout?.draw(into, selection: row.selection) } }
}

@MainActor final class TimelineCanvas: PlatformView {
  let timeline: Timeline
  let session: Session
  var dark = false
  var scale: CGFloat = 1
  var layers: [UInt64: TextRowLayer] = [:]
  var layouts: [UInt64: RowLayout] = [:]
  var cards: [UInt64: CardHost] = [:]
  var cardPool: [CardHost] = []
  var viewport = CGRect.zero
  var contentWidth: CGFloat = 0
  var originX: CGFloat { max(16, (bounds.width - min(720, bounds.width - 32)) / 2) }
  var selectionStart: (Int, Int)?
  var selectionEnd: (Int, Int)?
  var lastVersion = -1
  var measuredCount = 0
  var onNewBelow: (Bool) -> Void = { _ in }
  var isAtEnd = true
  var pointerY: CGFloat?
  #if os(macOS)
  override var isFlipped: Bool { true }
  override var acceptsFirstResponder: Bool { true }
  #endif
  init(timeline: Timeline, session: Session) {
    self.timeline = timeline; self.session = session
    super.init(frame: .zero)
    #if os(macOS)
    wantsLayer = true; layerContentsRedrawPolicy = .onSetNeedsDisplay
    setAccessibilityRole(.list)
    #else
    isAccessibilityElement = false
    let pan = UIPanGestureRecognizer(target: self, action: #selector(selectText(_:))); pan.minimumNumberOfTouches = 2; addGestureRecognizer(pan)
    #endif
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }
  func update(viewport proposed: CGRect, dark: Bool, scale: CGFloat = 1) -> CGFloat {
    let width = max(32, min(720, proposed.width - 32))
    let widthChanged = contentWidth != width || self.scale != scale
    let themeChanged = self.dark != dark
    let oldEnd = isAtEnd
    let anchorY = pointerY.flatMap { proposed.minY...proposed.maxY ~= $0 ? $0 : nil } ?? proposed.minY
    let anchorIndex = timeline.count == 0 ? 0 : timeline.row(atY: anchorY)
    let anchor = timeline[anchorIndex]?.key
    let offset = anchorY - timeline.y(anchorIndex)
    let withinViewport = anchorY - proposed.minY
    if widthChanged { contentWidth = width; self.scale = scale; timeline.widthChanged(); layouts.removeAll() }
    if themeChanged { layouts.removeAll() }
    self.dark = dark; viewport = proposed
    let margin = proposed.height
    var start = timeline.row(atY: max(0, proposed.minY - margin))
    start = max(0, min(start, timeline.count))
    var visibleKeys: Set<UInt64> = []
    var visibleAsks: Set<String> = []
    CATransaction.begin(); CATransaction.setDisableActions(true)
    var i = start
    while i < timeline.count, timeline.y(i) < proposed.maxY + margin {
      guard let row = timeline[i] else { i += 1; continue }
      visibleKeys.insert(row.key)
      let y = timeline.y(i)
      if [.run, .ask, .view, .tool].contains(row.kind) {
        let host: CardHost
        if let held = cards[row.key] { host = held }
        else {
          let root = RowCard(session: session, timeline: timeline, key: row.key)
          if let reused = cardPool.popLast() { host = reused; host.set(root) } else { host = CardHost(rootView: root) }
          cards[row.key] = host; addSubview(host.view)
        }
        let height = cardHeight(row, width: width)
        timeline.measured(row.key, height)
        host.view.frame = CGRect(x: originX, y: y, width: width, height: height - 24)
        if row.kind == .ask, host.view.frame.intersects(proposed), let ref = timeline.item(row)?.ref { visibleAsks.insert(ref); session.client.seen(ref) }
      } else {
        let layout: RowLayout
        if let held = layouts[row.key], held.version == row.version { layout = held }
        else { layout = RowLayout(row: row, timeline: timeline, width: width, dark: dark, scale: scale); layouts[row.key] = layout; measuredCount += 1 }
        timeline.measured(row.key, layout.height)
        let rowLayer: TextRowLayer
        if let held = layers[row.key] { rowLayer = held }
        else {
          rowLayer = TextRowLayer(); rowLayer.contentsScale = 2
          #if os(macOS)
          layer?.addSublayer(rowLayer)
          #else
          layer.addSublayer(rowLayer)
          #endif
          layers[row.key] = rowLayer
        }
        let newSelection = selectedRange(i, length: layout.text.length)
        if rowLayer.layout !== layout || rowLayer.selection != newSelection { rowLayer.layout = layout; rowLayer.selection = newSelection; rowLayer.setNeedsDisplay() }
        rowLayer.frame = CGRect(x: originX, y: timeline.y(i), width: width, height: layout.height)
      }
      i += 1
    }
    for key in Array(layers.keys) where !visibleKeys.contains(key) { layers.removeValue(forKey: key)?.removeFromSuperlayer(); layouts[key] = nil }
    for key in Array(cards.keys) where !visibleKeys.contains(key) { if let card = cards.removeValue(forKey: key) { card.view.removeFromSuperview(); if cardPool.count < 32 { cardPool.append(card) } } }
    CATransaction.commit()
    if timeline.scope == session.space, session.visibleAsks != visibleAsks { session.visibleAsks = visibleAsks }
    let nextY: CGFloat
    if oldEnd { nextY = max(0, timeline.height - proposed.height) }
    else if let anchor, let newIndex = timeline.index(anchor) { nextY = max(0, timeline.y(newIndex) + offset - withinViewport) }
    else { nextY = proposed.minY }
    if lastVersion != timeline.rev { onNewBelow(!oldEnd); if timeline.scope == session.space && !oldEnd { session.newBelow = true }; lastVersion = timeline.rev }
    if oldEnd && timeline.scope == session.space { session.newBelow = false }
    updateAccessibility(start..<i)
    return nextY
  }
  func cardHeight(_ row: Row, width: CGFloat) -> CGFloat {
    if row.kind == .tool { return session.expandedTools.contains(row.key) ? CGFloat(min(20, timeline.text(row).components(separatedBy: "\n").count) * 20 + 80) : 56 }
    guard let ref = timeline.item(row)?.ref else { return 60 }
    switch row.kind {
    case .run:
      guard let run = session.client.run(ref) else { return 60 }
      return run.steps.count == 1 ? 136 : CGFloat(104 + min(8, run.steps.count) * 32 + (run.steps.count > 8 ? 24 : 0))
    case .ask:
      guard let ask = session.client.ask(ref), ask.state == .open else { return 48 }
      let attr = NSAttributedString(string: ask.title + "\n" + ask.body, attributes: [.font: TypeScale.font(15 * scale)])
      let height = CTFramesetterSuggestFrameSizeWithConstraints(CTFramesetterCreateWithAttributedString(attr), CFRange(), nil, CGSize(width: width - 32, height: .greatestFiniteMagnitude), nil).height
      return ceil(max(64, height) / 4) * 4 + 96
    case .view: return session.client.surface(ref)?.place == .inline ? min(480, viewport.height * 0.6) + 60 : 60
    default: return 60
    }
  }
  func selectedRange(_ row: Int, length: Int) -> NSRange? {
    guard let a = selectionStart, let b = selectionEnd else { return nil }
    let (first, last) = a.0 < b.0 || (a.0 == b.0 && a.1 <= b.1) ? (a, b) : (b, a)
    guard row >= first.0, row <= last.0 else { return nil }
    let lo = row == first.0 ? min(length, first.1) : 0, hi = row == last.0 ? min(length, last.1) : length
    return NSRange(location: lo, length: max(0, hi - lo))
  }
  func selectedText() -> String {
    guard let a = selectionStart, let b = selectionEnd else { return "" }
    return (min(a.0, b.0)...max(a.0, b.0)).compactMap { i -> String? in
      guard let row = timeline[i] else { return nil }
      let text = layouts[row.key]?.text.string ?? timeline.text(row)
      guard let r = selectedRange(i, length: (text as NSString).length) else { return nil }
      return (text as NSString).substring(with: r)
    }.joined(separator: "\n")
  }
  func hit(_ point: CGPoint) -> (Int, Int) {
    let index = timeline.row(atY: point.y)
    guard let row = timeline[index], let layout = layouts[row.key] else { return (index, 0) }
    return (index, layout.character(at: CGPoint(x: point.x - originX, y: point.y - timeline.y(index))))
  }
  func redrawSelection() { for (key, layer) in layers { if let i = timeline.index(key), let layout = layer.layout { layer.selection = selectedRange(i, length: layout.text.length); layer.setNeedsDisplay() } } }
  #if os(macOS)
  override func mouseDown(with event: NSEvent) { window?.makeFirstResponder(self); selectionStart = hit(convert(event.locationInWindow, from: nil)); selectionEnd = selectionStart; redrawSelection() }
  override func mouseDragged(with event: NSEvent) { selectionEnd = hit(convert(event.locationInWindow, from: nil)); autoscroll(with: event); redrawSelection() }
  override func mouseUp(with event: NSEvent) {
    guard let start = selectionStart, let end = selectionEnd, start == end, let row = timeline[start.0], let layout = layouts[row.key], start.1 < layout.text.length else { return }
    if let link = layout.text.attribute(.link, at: start.1, effectiveRange: nil) as? String, let url = URL(string: link), ["https", "http"].contains(url.scheme?.lowercased() ?? "") { session.platform.open(url) }
  }
  @objc func copy(_ sender: Any?) { session.platform.copy(selectedText()) }
  override func keyDown(with event: NSEvent) {
    if event.keyCode == 53 { if selectionStart != nil { selectionStart = nil; selectionEnd = nil; redrawSelection() }; session.escape() }
    else if let chars = event.characters, !event.modifierFlags.contains(.command) { session.draft += chars; session.focusRequest += 1 }
    else { super.keyDown(with: event) }
  }
  override func menu(for event: NSEvent) -> NSMenu? {
    let menu = NSMenu(); menu.addItem(withTitle: "Copy", action: #selector(copy(_:)), keyEquivalent: "c").target = self
    menu.addItem(withTitle: "Look up", action: #selector(lookup(_:)), keyEquivalent: "").target = self
    return menu
  }
  @objc func lookup(_ sender: Any?) { let text = selectedText(); if !text.isEmpty { showDefinition(for: NSAttributedString(string: text), at: convert(viewport.origin, from: self)) } }
  func updateAccessibility(_ range: Range<Int>) {
    let elements = range.compactMap { i -> NSAccessibilityElement? in
      guard let row = timeline[i], let layout = layouts[row.key] else { return nil }
      let e = NSAccessibilityElement(); e.setAccessibilityRole(.staticText); e.setAccessibilityLabel(layout.text.string)
      e.setAccessibilityParent(self); e.setAccessibilityFrameInParentSpace(CGRect(x: originX, y: timeline.y(i), width: contentWidth, height: layout.height)); return e
    }
    setAccessibilityChildren(elements + cards.values.map(\.view))
  }
  #else
  @objc func selectText(_ gesture: UIPanGestureRecognizer) { let point = hit(gesture.location(in: self)); if gesture.state == .began { selectionStart = point }; selectionEnd = point; redrawSelection() }
  func updateAccessibility(_ range: Range<Int>) {
    accessibilityElements = range.compactMap { i -> UIAccessibilityElement? in
      guard let row = timeline[i], let layout = layouts[row.key] else { return nil }
      let e = UIAccessibilityElement(accessibilityContainer: self); e.accessibilityLabel = layout.text.string; e.accessibilityTraits = .staticText
      e.accessibilityFrameInContainerSpace = CGRect(x: originX, y: timeline.y(i), width: contentWidth, height: layout.height); return e
    } + cards.values.map(\.view)
  }
  #endif
}

#if os(macOS)
@MainActor final class CardHost {
  let view: NSHostingView<RowCard>
  init(rootView: RowCard) { view = NSHostingView(rootView: rootView); view.sizingOptions = [] }
  func set(_ root: RowCard) { view.rootView = root }
}
struct NativeTimeline: NSViewRepresentable {
  let session: Session
  let timeline: Timeline
  @Environment(\.colorScheme) private var scheme
  @ScaledMetric private var textScale: CGFloat = 1
  func makeNSView(context: Context) -> TimelineScroll { TimelineScroll(session: session, timeline: timeline) }
  func updateNSView(_ view: TimelineScroll, context: Context) { _ = timeline.rev; session.readAnswer(timeline); view.dark = scheme == .dark; view.fontScale = min(2, textScale); view.refresh(); if view.scrollCommand != session.scrollRequest { view.scrollCommand = session.scrollRequest; view.jump(session.scrollRequest > 0) } }
}
@MainActor final class TimelineScroll: NSScrollView {
  let canvas: TimelineCanvas
  var dark = false
  var fontScale: CGFloat = 1
  var refreshing = false
  var scrollCommand = 0
  init(session: Session, timeline: Timeline) {
    canvas = TimelineCanvas(timeline: timeline, session: session)
    super.init(frame: .zero); drawsBackground = false; hasVerticalScroller = true; autohidesScrollers = true; documentView = canvas
    contentView.postsBoundsChangedNotifications = true
    NotificationCenter.default.addObserver(self, selector: #selector(scrolled), name: NSView.boundsDidChangeNotification, object: contentView)
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }
  override func layout() { super.layout(); refresh() }
  @objc func scrolled() {
    guard !refreshing else { return }
    canvas.isAtEnd = contentView.bounds.maxY >= canvas.timeline.height - 4
    if contentView.bounds.minY < 200 { canvas.session.client.more(canvas.timeline.scope) }
    refresh()
  }
  func refresh() {
    guard !refreshing, contentSize.width > 0, contentSize.height > 0 else { return }
    refreshing = true; defer { refreshing = false }
    canvas.setFrameSize(CGSize(width: contentSize.width, height: max(contentSize.height, canvas.timeline.height)))
    if let window, window.isKeyWindow { canvas.pointerY = canvas.convert(window.mouseLocationOutsideOfEventStream, from: nil).y }
    let y = canvas.update(viewport: contentView.bounds, dark: dark, scale: fontScale)
    canvas.setFrameSize(CGSize(width: contentSize.width, height: max(contentSize.height, canvas.timeline.height)))
    if abs(y - contentView.bounds.minY) > 0.01 { contentView.scroll(to: CGPoint(x: 0, y: y)); reflectScrolledClipView(contentView) }
  }
  func jump(_ end: Bool) { canvas.isAtEnd = end; contentView.scroll(to: CGPoint(x: 0, y: end ? max(0, canvas.timeline.height - contentSize.height) : 0)); refresh() }
}
#else
@MainActor final class CardHost {
  let controller: UIHostingController<RowCard>
  var view: UIView { controller.view }
  init(rootView: RowCard) { controller = UIHostingController(rootView: rootView); controller.view.backgroundColor = .clear }
  func set(_ root: RowCard) { controller.rootView = root }
}
struct NativeTimeline: UIViewRepresentable {
  let session: Session
  let timeline: Timeline
  @Environment(\.colorScheme) private var scheme
  @ScaledMetric private var textScale: CGFloat = 1
  func makeUIView(context: Context) -> TimelineScroll { TimelineScroll(session: session, timeline: timeline) }
  func updateUIView(_ view: TimelineScroll, context: Context) { _ = timeline.rev; session.readAnswer(timeline); view.dark = scheme == .dark; view.fontScale = min(2, textScale); view.refresh() }
}
@MainActor final class TimelineScroll: UIScrollView, UIScrollViewDelegate {
  let canvas: TimelineCanvas
  var dark = false, refreshing = false
  var fontScale: CGFloat = 1
  init(session: Session, timeline: Timeline) { canvas = TimelineCanvas(timeline: timeline, session: session); super.init(frame: .zero); delegate = self; addSubview(canvas); keyboardDismissMode = .interactive }
  required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }
  override func layoutSubviews() { super.layoutSubviews(); refresh() }
  func scrollViewDidScroll(_ scrollView: UIScrollView) { if !refreshing { canvas.isAtEnd = contentOffset.y + bounds.height >= canvas.timeline.height - 4; if contentOffset.y < 200 { canvas.session.client.more(canvas.timeline.scope) }; refresh() } }
  func refresh() { guard !refreshing, bounds.width > 0, bounds.height > 0 else { return }; refreshing = true; defer { refreshing = false }
    canvas.frame = CGRect(x: 0, y: 0, width: bounds.width, height: max(bounds.height, canvas.timeline.height))
    canvas.pointerY = isDragging ? panGestureRecognizer.location(in: canvas).y : nil
    let y = canvas.update(viewport: CGRect(origin: contentOffset, size: bounds.size), dark: dark, scale: fontScale)
    contentSize = CGSize(width: bounds.width, height: max(bounds.height, canvas.timeline.height)); canvas.frame.size = contentSize
    if abs(contentOffset.y - y) > 0.01 { contentOffset.y = y }
  }
}
#endif
