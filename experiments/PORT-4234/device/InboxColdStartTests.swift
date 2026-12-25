// On-device benchmark for PORT-4234. NOT YET RUN: no iPhone or Xcode was
// available. See README.md for wiring and commands.
//
// Run testSeed, then testFirstPage in a separate xcodebuild invocation so the
// measured process never held the data. Reboot between the two for the
// evicted-cache case (iOS offers no supported way to drop the page cache).

import XCTest

final class InboxColdStartTests: XCTestCase {
    private let sizes: [UInt32] = [1_000, 10_000, 100_000]
    private let engines: [(Int32, String)] = [(0, "sqlite"), (1, "glance")]

    private func directory(_ engine: String, _ rows: UInt32) throws -> String {
        let root = try FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask,
            appropriateFor: nil, create: true)
        let dir = root.appendingPathComponent("port4234/\(engine)-\(rows)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.path
    }

    func testSeed() throws {
        for rows in sizes {
            for (id, name) in engines {
                XCTAssertEqual(port4234_seed(id, try directory(name, rows), rows), 0, "\(name) \(rows)")
            }
        }
    }

    func testFirstPage() throws {
        for rows in sizes {
            for (id, name) in engines {
                let dir = try directory(name, rows)
                let first = port4234_first_page_ns(id, dir, rows)
                XCTAssertGreaterThan(first, 0, "\(name) \(rows): \(first)")
                let warm = (0..<50).map { _ in port4234_first_page_ns(id, dir, rows) }.sorted()
                XCTAssertGreaterThan(warm[0], 0)
                print("PORT4234 engine=\(name) rows=\(rows) first_ms=\(Double(first) / 1e6)"
                    + " warm_p50_ms=\(Double(warm[25]) / 1e6) warm_p95_ms=\(Double(warm[47]) / 1e6)")
            }
        }
    }
}
