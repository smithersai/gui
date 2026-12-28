import XCTest
@testable import SmithersGUI

@MainActor
final class CommandPaletteWorkflowTests: XCTestCase {
    func testWorkflowQuerySurfacesRunnableWorkflowItem() throws {
        let workflow = makeWorkflow()

        let items = CommandPaletteBuilder.items(
            for: "implement",
            context: makeContext(workflows: [workflow]),
            limit: 20,
            primaryItems: []
        )

        let item = try XCTUnwrap(items.first { $0.title == "Implement" })
        XCTAssertEqual(item.section, "Workflows")
        XCTAssertEqual(item.icon, "arrow.triangle.branch")

        guard case .runWorkflow(let selectedWorkflow) = item.action else {
            return XCTFail("Expected workflow palette item to run a workflow")
        }

        XCTAssertEqual(selectedWorkflow, workflow)
    }

    func testWorkflowQueryWithTrailingPromptResolvesQuickLaunchRequest() throws {
        let workflow = makeWorkflow()
        let rawQuery = "implement add health endpoint"

        let items = CommandPaletteBuilder.items(
            for: rawQuery,
            context: makeContext(workflows: [workflow]),
            limit: 20,
            primaryItems: []
        )

        let item = try XCTUnwrap(items.first { $0.title == "Implement" })
        let request = try XCTUnwrap(
            CommandPaletteQuickLaunchResolver.request(
                for: item.action,
                rawQuery: rawQuery,
                slashCommands: []
            )
        )

        XCTAssertEqual(request.workflow, workflow)
        XCTAssertEqual(request.prompt, "add health endpoint")
    }

    func testWorkflowResultsDeduplicateAgainstLibPaletteMatches() throws {
        let workflow = makeWorkflow()
        let libPaletteWorkflow = CommandPaletteItem(
            id: "workflow:implement",
            title: "Implement",
            subtitle: workflow.filePath ?? "Run workflow.",
            icon: "arrow.triangle.branch",
            section: "Workflows",
            keywords: ["Implement", workflow.filePath ?? ""],
            shortcut: nil,
            action: .unsupported("workflow:implement"),
            isEnabled: true
        )

        let items = CommandPaletteBuilder.items(
            for: "implement",
            context: makeContext(workflows: [workflow]),
            limit: 20,
            primaryItems: [libPaletteWorkflow]
        )

        let matches = items.filter { $0.title == "Implement" }
        XCTAssertEqual(matches.count, 1)

        let item = try XCTUnwrap(matches.first)
        guard case .runWorkflow(let selectedWorkflow) = item.action else {
            return XCTFail("Expected deduplicated workflow palette item to run a workflow")
        }

        XCTAssertEqual(selectedWorkflow, workflow)
    }

    private func file(_ path: String) -> CommandPaletteItem {
        CommandPaletteItem(
            id: path, title: path, subtitle: "", icon: "doc", section: "Files",
            keywords: [], shortcut: nil, action: .openFile(path), isEnabled: true
        )
    }

    func testImmediateSelectionAndTabUseCurrentQueryAndRejectStaleClicks() {
        var results = CommandPaletteResults()
        results.refresh(for: "old") { [file($0)] }
        XCTAssertFalse(results.select(file("old"), at: 0, for: "new"))
        XCTAssertEqual(results.selection(for: "new") { [file($0)] }?.action, .openFile("new"))
        XCTAssertFalse(results.select(file("old"), at: 0, for: "new"))
        XCTAssertEqual(results.completion(for: "newer") { [file($0)] }, "@newer")
        XCTAssertNil(results.selection(for: "no matches") { _ in [] })
    }

    func testArrowsAndRefreshTrackTheSameScrollTargetAndAction() {
        var results = CommandPaletteResults()
        let items = (0..<50).map { file("file-\($0)") }
        for _ in 0..<35 { XCTAssertTrue(results.move(by: 1, for: "@") { _ in items }) }
        XCTAssertEqual(results.selectedItem?.id, "file-35")
        for _ in 0..<15 { XCTAssertTrue(results.move(by: -1, for: "@") { _ in items }) }
        results.refresh(for: "@") { _ in [file("first")] + items }
        XCTAssertEqual(results.selectedItem?.id, "file-20")
        XCTAssertEqual(results.selection(for: "@") { _ in items }?.action, .openFile("file-20"))
        XCTAssertEqual(results.selection(for: "@other") { _ in [file("other")] }?.id, "other")
    }

    func testDismissedOrReplacedParserCannotPresentSuccessOrError() {
        typealias State = ContentView.QuickLaunchState
        let old = State(workflow: makeWorkflow(id: "a"), prompt: "one", phase: .parsing)
        var current: State?
        let phases: [State.Phase] = [.confirming(fields: [], inputs: [:], notes: "old"), .error("old")]
        for phase in phases {
            State.finish(&current, id: old.id, phase: phase)
            XCTAssertNil(current)
        }
        let newer = State(workflow: makeWorkflow(id: "b"), prompt: "two", phase: .parsing)
        current = newer
        State.finish(&current, id: newer.id, phase: .confirming(fields: [], inputs: [:], notes: "new"))
        for phase in phases {
            State.finish(&current, id: old.id, phase: phase)
            XCTAssertEqual(current?.id, newer.id)
            guard case .confirming(_, _, "new") = current?.phase else { return XCTFail("Replaced the active confirmation") }
        }
    }

    private func makeWorkflow(
        id: String = "workflow:implement",
        name: String = "Implement",
        relativePath: String = ".smithers/workflows/implement.tsx"
    ) -> Workflow {
        Workflow(
            id: id,
            workspaceId: "workspace-1",
            name: name,
            relativePath: relativePath,
            status: .active,
            updatedAt: "2026-04-10T12:00:00Z"
        )
    }

    private func makeContext(workflows: [Workflow]) -> CommandPaletteContext {
        CommandPaletteContext(
            destination: .dashboard,
            sidebarTabs: [],
            runTabs: [],
            workflows: workflows,
            prompts: [],
            issues: [],
            tickets: [],
            landings: [],
            slashCommands: [],
            files: [],
            developerToolsEnabled: false
        )
    }
}
