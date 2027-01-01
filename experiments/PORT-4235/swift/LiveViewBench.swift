// Device benchmark. NOT compiled or run in the environment that produced this
// experiment (no Swift toolchain, no Apple hardware). It fills the gap the Linux
// numbers leave: what one 500-row JSONDecoder reload and one lv_frame call cost
// on a real Mac or iPhone. See README.md for the build command.
import Foundation
import LiveViewC

// Same fields and date strategy as WorkflowRunRow / StoreDecoder.
struct RunRow: Codable {
    let run_id: String
    let engine_id, workspace_id, workflow_slug: String?
    let status: String
    let created_at, updated_at, started_at, finished_at: Date?
    let summary: String?
}

let decoder: JSONDecoder = {
    let d = JSONDecoder()
    d.dateDecodingStrategy = .custom { dec in
        Date(timeIntervalSince1970: Double(try dec.singleValueContainer().decode(Int64.self)) / 1000)
    }
    return d
}()

func rowJSON(_ n: Int) -> String {
    let t = 1_776_000_000_000 + n * 1000
    return "{\"run_id\":\"run-\(n)\",\"engine_id\":\"eng_7f3a\",\"workspace_id\":\"ws_19c2\","
        + "\"workflow_slug\":\"implement-and-review\",\"status\":\"running\",\"created_at\":\(t),"
        + "\"updated_at\":\(t),\"started_at\":\(t),\"finished_at\":null,\"summary\":\"Task \(n)\"}"
}

func measure(_ label: String, _ reps: Int, _ body: () -> Void) {
    var ms: [Double] = []
    for _ in 0..<reps {
        let start = DispatchTime.now().uptimeNanoseconds
        body()
        ms.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6)
    }
    ms.sort()
    print(label, "p50", ms[reps / 2], "ms  p99", ms[reps * 99 / 100], "ms")
}

func apply(_ core: OpaquePointer, _ n: Int) {
    let pk = Array("run-\(n)".utf8CString), json = Array(rowJSON(n).utf8CString)
    pk.withUnsafeBufferPointer { p in
        json.withUnsafeBufferPointer { j in
            var d = lv_delta_t(pk: p.baseAddress, pk_len: pk.count - 1,
                               json: j.baseAddress, json_len: json.count - 1)
            precondition(lv_apply(core, &d, 1) == 0)
        }
    }
}

let window = 40
let array = Data(("[" + (0..<500).map(rowJSON).joined(separator: ",") + "]").utf8)
measure("today: decode and sort 500 rows, paid per event", 200) {
    let rows = try! decoder.decode([RunRow].self, from: array)
        .sorted { ($0.updated_at ?? .distantPast) > ($1.updated_at ?? .distantPast) }
    precondition(rows[0].run_id == "run-499")
}

let core = lv_open({ _ in }, nil)!
for n in 0..<100_000 { apply(core, n) }
var rows = [lv_row_t](repeating: lv_row_t(), count: window)
var text = [CChar](repeating: 0, count: window * 512)
var query = lv_query_t(status: Int32(LV_ALL), first: 0, count: UInt32(window), reserved: 0, since_revision: 0)
var frame = lv_frame_t()
measure("liveview: 40 visible of 100000, as Swift Strings, paid per frame", 200) {
    precondition(lv_frame(core, &query, &frame, &rows, rows.count, &text, text.count) == LV_OK)
    let titles = text.withUnsafeBytes { raw in
        rows.map { r in
            String(decoding: raw[Int(r.title_off)..<Int(r.title_off + r.title_len)], as: UTF8.self)
        }
    }
    precondition(titles[0] == "Task 99999" && frame.total == 100_000)
}
lv_close(core)
