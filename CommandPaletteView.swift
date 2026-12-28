import SwiftUI

struct CommandPaletteResults: Equatable {
    private(set) var query: String?
    private(set) var items: [CommandPaletteItem] = []
    private(set) var selectedIndex = 0

    var selectedItem: CommandPaletteItem? {
        items.indices.contains(selectedIndex) ? items[selectedIndex] : nil
    }

    mutating func refresh(for input: String, using provider: (String) -> [CommandPaletteItem]) {
        let previous = query == input ? selectedItem : nil
        items = provider(input)
        query = input
        if let previous {
            selectedIndex = items.firstIndex { $0.id == previous.id } ?? max(0, min(selectedIndex, items.count - 1))
        } else {
            selectedIndex = ContentViewCommandPaletteModel.preferredSelectionIndex(for: input)
        }
    }

    mutating func selection(for input: String, using provider: (String) -> [CommandPaletteItem]) -> CommandPaletteItem? {
        if query != input { refresh(for: input, using: provider) }
        return selectedItem
    }

    mutating func move(by offset: Int, for input: String, using provider: (String) -> [CommandPaletteItem]) -> Bool {
        if query != input { refresh(for: input, using: provider) }
        guard !items.isEmpty else { return false }
        selectedIndex = max(0, min(selectedIndex + offset, items.count - 1))
        return true
    }

    mutating func completion(for input: String, using provider: (String) -> [CommandPaletteItem]) -> String? {
        guard let item = selection(for: input, using: provider) else { return nil }

        switch item.action {
        case .askAI:
            return "?"
        case .slashCommand(let name):
            return "/\(name) "
        case .runWorkflow:
            return "\(item.title) "
        case .openFile(let path):
            return "@\(path)"
        default:
            if CommandPaletteQueryParser.parse(input).mode == .openAnything {
                return ">\(item.title.lowercased())"
            } else {
                return item.title
            }
        }
    }

    mutating func select(_ item: CommandPaletteItem, at index: Int, for input: String) -> Bool {
        guard query == input, items.indices.contains(index), items[index] == item else { return false }
        selectedIndex = index
        return true
    }
}

struct CommandPaletteView: View {
    let initialQuery: String
    let itemsRevision: Int
    let isInline: Bool
    let itemsProvider: (String) -> [CommandPaletteItem]
    let onExecute: (CommandPaletteItem, String) -> Void
    let onDismiss: () -> Void

    @State private var query: String
    @State private var results = CommandPaletteResults()
    @State private var debounceTask: Task<Void, Never>? = nil
    @FocusState private var isInputFocused: Bool

    private static let debounceNanoseconds: UInt64 = 80_000_000

    init(
        initialQuery: String,
        itemsRevision: Int = 0,
        isInline: Bool = false,
        itemsProvider: @escaping (String) -> [CommandPaletteItem],
        onExecute: @escaping (CommandPaletteItem, String) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.initialQuery = initialQuery
        self.itemsRevision = itemsRevision
        self.isInline = isInline
        self.itemsProvider = itemsProvider
        self.onExecute = onExecute
        self.onDismiss = onDismiss
        _query = State(initialValue: initialQuery)
    }

    private var parsedQuery: ParsedCommandPaletteQuery {
        CommandPaletteQueryParser.parse(query)
    }

    var body: some View {
        Group {
            if isInline {
                VStack(spacing: 0) {
                    header
                    Divider().background(Theme.border)
                    resultList
                }
                .frame(minWidth: 560, maxWidth: 760)
            } else {
                ZStack {
                    Color.black.opacity(0.35)
                        .ignoresSafeArea()
                        .onTapGesture(perform: onDismiss)

                    VStack(spacing: 0) {
                        header
                        Divider().background(Theme.border)
                        resultList
                    }
                    .frame(minWidth: 560, maxWidth: 760)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                    .padding(.top, 88)
                    .padding(.horizontal, 24)
                    .background(Color.clear)
                }
            }
        }
        .onAppear {
            results.refresh(for: query, using: itemsProvider)
            DispatchQueue.main.async {
                isInputFocused = true
            }
        }
        .onDisappear {
            debounceTask?.cancel()
            debounceTask = nil
        }
        .onChange(of: query) { _, newQuery in
            scheduleItemsRefresh(for: newQuery)
        }
        .onChange(of: initialQuery) { _, newQuery in
            query = newQuery
            results.refresh(for: newQuery, using: itemsProvider)
        }
        .onChange(of: itemsRevision) { _, _ in
            results.refresh(for: query, using: itemsProvider)
        }
        .onKeyPress(.escape) {
            onDismiss()
            return .handled
        }
        .onKeyPress(.downArrow) {
            results.move(by: 1, for: query, using: itemsProvider) ? .handled : .ignored
        }
        .onKeyPress(.upArrow) {
            results.move(by: -1, for: query, using: itemsProvider) ? .handled : .ignored
        }
        .onKeyPress(.return) {
            executeSelectedItem()
            return .handled
        }
        .onKeyPress(.tab) {
            if let completion = results.completion(for: query, using: itemsProvider) { query = completion }
            return .handled
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("commandPalette.root")
    }

    private var header: some View {
        VStack(spacing: 6) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundColor(Theme.textTertiary)

                TextField("Type a command or search…", text: $query)
                    .textFieldStyle(.plain)
                    .font(.system(size: 14, weight: .medium))
                    .foregroundColor(Theme.textPrimary)
                    .focused($isInputFocused)
                    .accessibilityIdentifier("commandPalette.input")

                if let prefix = parsedQuery.prefix {
                    Text(String(prefix))
                        .font(.system(size: 11, weight: .bold, design: .monospaced))
                        .foregroundColor(Theme.accent)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(Theme.accent.opacity(0.14))
                        .cornerRadius(5)
                }
            }
            .padding(.horizontal, 14)
            .frame(height: 44)

            HStack {
                Text(parsedQuery.mode.title)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundColor(Theme.textSecondary)
                    .accessibilityIdentifier("commandPalette.mode")
                Spacer()
                Text("Esc to close")
                    .font(.system(size: 10))
                    .foregroundColor(Theme.textTertiary)
            }
            .padding(.horizontal, 14)
            .padding(.bottom, 8)
        }
        .background(Theme.surface2)
    }

    @ViewBuilder
    private var resultList: some View {
        let items = results.items
        if items.isEmpty {
            VStack(spacing: 10) {
                Image(systemName: "sparkles")
                    .font(.system(size: 20))
                    .foregroundColor(Theme.textTertiary)
                Text("No matching results")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundColor(Theme.textSecondary)
                if !parsedQuery.searchText.isEmpty {
                    Button("Ask AI: \(parsedQuery.searchText)") {
                        guard results.query == query, results.items.isEmpty else { return }
                        onExecute(
                            CommandPaletteItem(
                                id: "commandPalette.empty.ask",
                                title: "Ask AI",
                                subtitle: parsedQuery.searchText,
                                icon: "sparkles",
                                section: "AI",
                                keywords: [parsedQuery.searchText],
                                shortcut: "Cmd+K",
                                action: .askAI(parsedQuery.searchText),
                                isEnabled: true
                            ),
                            query
                        )
                    }
                    .disabled(results.query != query)
                    .buttonStyle(.plain)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundColor(Theme.accent)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 220)
            .background(Theme.surface1)
            .accessibilityIdentifier("commandPalette.empty")
        } else {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                            if shouldShowSectionHeader(at: index, items: items) {
                                Text(item.section.uppercased())
                                    .font(.system(size: 10, weight: .bold))
                                    .foregroundColor(Theme.textTertiary)
                                    .padding(.horizontal, 14)
                                    .padding(.top, index == 0 ? 8 : 12)
                                    .padding(.bottom, 4)
                            }
                            row(item: item, index: index)
                                .id(item.id)
                        }
                    }
                    .padding(.top, 8)
                    .padding(.bottom, 16)
                }
                .onChange(of: results, initial: true) { _, updated in
                    if let id = updated.selectedItem?.id { proxy.scrollTo(id) }
                }
            }
            .frame(minHeight: 220, maxHeight: isInline ? .infinity : 460)
            .background(Theme.surface1)
        }
    }

    private func row(item: CommandPaletteItem, index: Int) -> some View {
        let selected = results.query == query && index == results.selectedIndex
        return Button {
            guard results.select(item, at: index, for: query) else { return }
            execute(item)
        } label: {
            HStack(spacing: 10) {
                Image(systemName: item.icon)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundColor(item.isEnabled ? Theme.textSecondary : Theme.textTertiary.opacity(0.7))
                    .frame(width: 16)

                VStack(alignment: .leading, spacing: 2) {
                    Text(item.title)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundColor(item.isEnabled ? Theme.textPrimary : Theme.textTertiary)
                        .lineLimit(1)
                    Text(item.subtitle)
                        .font(.system(size: 10))
                        .foregroundColor(Theme.textTertiary)
                        .lineLimit(2)
                }

                Spacer(minLength: 8)

                if let shortcut = item.shortcut {
                    Text(shortcut)
                        .font(.system(size: 10, weight: .medium, design: .monospaced))
                        .foregroundColor(Theme.textTertiary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Theme.inputBg)
                        .cornerRadius(4)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8)
                    .fill(selected ? Theme.accent.opacity(0.22) : Color.clear)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8)
                    .stroke(selected ? Theme.accent.opacity(0.35) : Color.clear, lineWidth: 1)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!item.isEnabled || results.query != query)
        .padding(.horizontal, 8)
        .accessibilityIdentifier("commandPalette.item.\(safeID(item.id))")
    }

    private func shouldShowSectionHeader(at index: Int, items: [CommandPaletteItem]) -> Bool {
        guard items.indices.contains(index) else { return false }
        if index == 0 { return true }
        return items[index].section != items[index - 1].section
    }

    private func scheduleItemsRefresh(for newQuery: String) {
        debounceTask?.cancel()
        guard results.query != newQuery else { return }
        debounceTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: Self.debounceNanoseconds)
            guard !Task.isCancelled, newQuery == query, results.query != newQuery else { return }
            results.refresh(for: newQuery, using: itemsProvider)
        }
    }

    private func executeSelectedItem() {
        guard let item = results.selection(for: query, using: itemsProvider) else { return }
        execute(item)
    }

    private func execute(_ item: CommandPaletteItem) {
        guard item.isEnabled else { return }
        onExecute(item, query)
    }

    private func safeID(_ value: String) -> String {
        value
            .replacingOccurrences(of: " ", with: "-")
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: ":", with: "-")
    }
}
