// Deterministic checks for the dictation helper. A manual clock drives the state
// machine and a scripted source stands in for the frameworks. Nothing here requests
// permission, opens a microphone or creates a recognizer.

import AVFoundation
import Darwin
import Foundation

// MARK: - Harness

enum Checks {
    static var count = 0
    static var failed = 0
}

func expect<Value: Equatable>(_ actual: Value, _ wanted: Value, _ what: String, line: Int = #line) {
    Checks.count += 1
    guard actual != wanted else { return }
    Checks.failed += 1
    print("FAIL line \(line) \(what)\n  wanted \(wanted)\n  actual \(actual)")
}

/// Runs jobs in due order, then in the order they were added.
final class ManualLoop: Loop {
    private struct Job {
        let due: Double
        let order: Int
        let body: () -> Void
    }

    private var now = 0.0
    private var added = 0
    private var jobs: [Job] = []

    func run(_ body: @escaping () -> Void) {
        after(0, body)
    }

    func after(_ seconds: Double, _ body: @escaping () -> Void) {
        added += 1
        jobs.append(Job(due: now + seconds, order: added, body: body))
    }

    func advance(_ seconds: Double = 0) {
        let end = now + seconds
        while let index = nextIndex(before: end) {
            let job = jobs.remove(at: index)
            now = max(now, job.due)
            job.body()
        }
        now = end
    }

    private func nextIndex(before end: Double) -> Int? {
        var best: Int?
        for index in jobs.indices where jobs[index].due <= end {
            guard let current = best else {
                best = index
                continue
            }
            if (jobs[index].due, jobs[index].order) < (jobs[current].due, jobs[current].order) {
                best = index
            }
        }
        return best
    }
}

final class ScriptedSpeech: SpeechSource {
    let standing: Standing
    let answersInspection: Bool
    private(set) var calls: [String] = []
    private(set) var inspectionReply: ((Standing) -> Void)?
    private(set) var microphoneReply: ((Bool) -> Void)?
    private(set) var recognitionReply: ((Bool) -> Void)?
    private(set) var report: ((Capture) -> Void)?

    init(_ standing: Standing, answersInspection: Bool) {
        self.standing = standing
        self.answersInspection = answersInspection
    }

    func inspect(_ reply: @escaping (Standing) -> Void) {
        calls.append("inspect")
        inspectionReply = reply
        if answersInspection { reply(standing) }
    }

    func requestMicrophone(_ reply: @escaping (Bool) -> Void) {
        calls.append("microphone")
        microphoneReply = reply
    }

    func requestRecognition(_ reply: @escaping (Bool) -> Void) {
        calls.append("recognition")
        recognitionReply = reply
    }

    func start(_ report: @escaping (Capture) -> Void) {
        calls.append("start")
        self.report = report
    }

    func finish() {
        calls.append("finish")
    }

    func close() {
        calls.append("close")
    }
}

final class EventLog {
    var events: [Event] = []
}

final class Rig {
    let speech: ScriptedSpeech
    let loop: ManualLoop
    let session: Session
    private let log: EventLog

    var events: [Event] { log.events }

    init(_ action: Action, _ standing: Standing = allGranted, answersInspection: Bool = true) {
        let speech = ScriptedSpeech(standing, answersInspection: answersInspection)
        let loop = ManualLoop()
        let log = EventLog()
        self.speech = speech
        self.loop = loop
        self.log = log
        session = Session(action, speech: speech, loop: loop) { log.events.append($0) }
        session.begin()
        loop.advance()
    }

    static func listening() -> Rig {
        let rig = Rig(.listen)
        rig.hear(.started)
        return rig
    }

    func hear(_ capture: Capture) {
        speech.report?(capture)
        loop.advance()
    }

    func send(_ byte: UInt8?) {
        let session = self.session
        loop.run { session.received(byte) }
        loop.advance()
    }
}

let allGranted = Standing(supported: true, microphone: .granted, recognition: .granted)
let nothingDecided = Standing(supported: true, microphone: .undecided, recognition: .undecided)
let release = UInt8(ascii: "s")

func text(_ event: Event) -> String? {
    event.line().map { String(decoding: $0, as: UTF8.self) }
}

// MARK: - Protocol output

func checkEncoding() {
    expect(text(.available), "{\"type\":\"available\"}\n", "available line")
    expect(text(.ready), "{\"type\":\"ready\"}\n", "ready line")
    expect(text(.listening), "{\"type\":\"listening\"}\n", "listening line")
    expect(text(.ending), "{\"type\":\"ending\"}\n", "ending line")
    expect(text(.partial("open a/b")), "{\"text\":\"open a/b\",\"type\":\"partial\"}\n", "partial line")
    expect(text(.final("say \"hi\"\nthen")), "{\"text\":\"say \\\"hi\\\"\\nthen\",\"type\":\"final\"}\n", "escaped final")
    expect(text(.unavailable(.device)), "{\"reason\":\"device\",\"type\":\"unavailable\"}\n", "reason line")

    let limit = Limit.textBytes
    expect(Event.final(String(repeating: "a", count: limit)).line() != nil, true, "text at the limit")
    expect(Event.final(String(repeating: "a", count: limit + 1)).line() == nil, true, "text over the limit")
    expect(Event.final(String(repeating: "é", count: limit / 2)).line() != nil, true, "bytes at the limit")
    expect(Event.final(String(repeating: "é", count: limit / 2 + 1)).line() == nil, true, "bytes over the limit")
    expect(Event.partial("").line() == nil, true, "empty partial")
    expect(Event.final(" \n\t").line() == nil, true, "blank final")

    // Control characters expand six times, the worst case for JSON.
    let worst = Event.final(String(repeating: "\u{1}", count: limit)).line()
    expect((worst?.count ?? Int.max) <= Limit.lineBytes, true, "worst case line size")
    expect(worst?.filter { $0 == 0x0A }.count, 1, "one line feed")
}

// MARK: - Probe

func checkProbe() {
    let choices: [Access] = [.granted, .undecided, .refused]
    for microphone in choices {
        for recognition in choices {
            let rig = Rig(.probe, Standing(supported: true, microphone: microphone, recognition: recognition))
            let wanted: Event
            if microphone == .refused {
                wanted = .unavailable(.microphone)
            } else if recognition == .refused {
                wanted = .unavailable(.recognition)
            } else if microphone == .granted && recognition == .granted {
                wanted = .ready
            } else {
                wanted = .available
            }
            expect(rig.events, [wanted], "probe \(microphone) \(recognition)")
            expect(rig.speech.calls, ["inspect", "close"], "probe never prompts or records")
        }
    }

    let unsupported = Rig(.probe, Standing(supported: false, microphone: .granted, recognition: .granted))
    expect(unsupported.events, [.unavailable(.unsupported)], "probe without local speech")

    let stuck = Rig(.probe, answersInspection: false)
    stuck.send(nil)
    expect(stuck.events, [], "probe ignores input")
    stuck.loop.advance(Limit.checking - 0.1)
    expect(stuck.events, [], "probe waits for its limit")
    stuck.loop.advance(0.2)
    expect(stuck.events, [.unavailable(.timeout)], "stuck probe times out")
    stuck.speech.inspectionReply?(allGranted)
    stuck.loop.advance()
    expect(stuck.events, [.unavailable(.timeout)], "late probe answer is ignored")
}

// MARK: - Allow

func checkAllow() {
    let ready = Rig(.allow)
    expect(ready.events, [.ready], "allow with access in place")
    expect(ready.speech.calls, ["inspect", "close"], "no needless prompt")

    let both = Rig(.allow, nothingDecided)
    expect(both.speech.calls, ["inspect", "microphone"], "one prompt at a time")
    both.speech.microphoneReply?(true)
    both.loop.advance()
    expect(both.speech.calls, ["inspect", "microphone", "recognition"], "second prompt follows")
    expect(both.events, [], "nothing reported before both answers")
    both.speech.recognitionReply?(true)
    both.loop.advance()
    expect(both.events, [.ready], "both granted")
    expect(both.speech.calls.contains("start"), false, "a grant never records")

    let one = Rig(.allow, Standing(supported: true, microphone: .granted, recognition: .undecided))
    expect(one.speech.calls, ["inspect", "recognition"], "only the missing prompt")
    one.speech.recognitionReply?(false)
    one.loop.advance()
    expect(one.events, [.unavailable(.recognition)], "recognition denied")

    let denied = Rig(.allow, nothingDecided)
    denied.speech.microphoneReply?(false)
    denied.loop.advance()
    expect(denied.events, [.unavailable(.microphone)], "microphone denied")
    expect(denied.speech.calls, ["inspect", "microphone", "close"], "no prompt after a denial")

    let refused = Rig(.allow, Standing(supported: true, microphone: .undecided, recognition: .refused))
    expect(refused.events, [.unavailable(.recognition)], "an earlier refusal is reported")
    expect(refused.speech.calls, ["inspect", "close"], "no prompt when one cannot succeed")

    let unsupported = Rig(.allow, Standing(supported: false, microphone: .undecided, recognition: .undecided))
    expect(unsupported.events, [.unavailable(.unsupported)], "allow without local speech")
    expect(unsupported.speech.calls, ["inspect", "close"], "no prompt without local speech")

    let closed = Rig(.allow, nothingDecided)
    closed.send(nil)
    closed.speech.microphoneReply?(true)
    closed.loop.advance()
    expect(closed.events, [.unavailable(.cancelled)], "closed input cancels a grant")
    expect(closed.speech.calls, ["inspect", "microphone", "close"], "a late grant opens no second prompt")

    let byte = Rig(.allow, nothingDecided)
    byte.send(release)
    expect(byte.events, [.unavailable(.cancelled)], "unexpected input cancels a grant")

    let slow = Rig(.allow, nothingDecided)
    slow.loop.advance(Limit.granting - 1)
    expect(slow.events, [], "a person has time to answer")
    slow.loop.advance(2)
    expect(slow.events, [.unavailable(.timeout)], "an unanswered prompt times out")
}

// MARK: - Listen

func checkListenResults() {
    let normal = Rig.listening()
    normal.hear(.partial("open"))
    normal.hear(.partial("  "))
    normal.hear(.partial("open the file"))
    normal.send(release)
    expect(normal.speech.calls, ["inspect", "start", "finish"], "release ends the audio")
    normal.hear(.partial("late guess"))
    normal.hear(.stopped)
    normal.hear(.stopped)
    normal.hear(.partial("later guess"))
    normal.hear(.final("Open the file."))
    normal.hear(.final("Another."))
    normal.hear(.failed(.recognition))
    expect(
        normal.events,
        [.listening, .partial("open"), .partial("open the file"), .ending, .final("Open the file.")],
        "normal dictation"
    )
    expect(normal.speech.calls, ["inspect", "start", "finish", "close"], "closed once")

    let early = Rig.listening()
    early.hear(.final("Done."))
    early.send(release)
    early.loop.advance(100)
    expect(early.events, [.listening, .final("Done.")], "an early final needs no release")
    expect(early.speech.calls, ["inspect", "start", "close"], "release after a final does nothing")

    let quick = Rig.listening()
    quick.send(release)
    quick.hear(.final("Quick."))
    quick.hear(.stopped)
    expect(quick.events, [.listening, .final("Quick.")], "no ending after a final")

    let closedAfterRelease = Rig.listening()
    closedAfterRelease.send(release)
    closedAfterRelease.send(nil)
    closedAfterRelease.hear(.stopped)
    closedAfterRelease.hear(.final("Kept."))
    expect(closedAfterRelease.events, [.listening, .ending, .final("Kept.")], "closing after release keeps the result")
}

func checkListenRefusals() {
    let cases: [(Standing, Reason)] = [
        (Standing(supported: false, microphone: .granted, recognition: .granted), .unsupported),
        (Standing(supported: true, microphone: .undecided, recognition: .granted), .microphone),
        (Standing(supported: true, microphone: .refused, recognition: .granted), .microphone),
        (Standing(supported: true, microphone: .granted, recognition: .undecided), .recognition),
        (Standing(supported: true, microphone: .granted, recognition: .refused), .recognition),
    ]
    for (standing, reason) in cases {
        let rig = Rig(.listen, standing)
        expect(rig.events, [.unavailable(reason)], "listen refused \(reason)")
        expect(rig.speech.calls, ["inspect", "close"], "listen never prompts")
    }

    for reason in [Reason.unsupported, .device, .recognition, .silence, .failed] {
        let before = Rig(.listen)
        before.hear(.failed(reason))
        expect(before.events, [.unavailable(reason)], "failure while starting \(reason)")

        let during = Rig.listening()
        during.hear(.partial("half a"))
        during.hear(.failed(reason))
        expect(during.events, [.listening, .partial("half a"), .unavailable(reason)], "a partial is never final")
    }

    let blank = Rig.listening()
    blank.send(release)
    blank.hear(.stopped)
    blank.hear(.final(" "))
    expect(blank.events, [.listening, .ending, .unavailable(.silence)], "blank final is silence")

    let long = String(repeating: "a", count: Limit.textBytes + 1)
    let longPartial = Rig.listening()
    longPartial.hear(.partial(long))
    expect(longPartial.events, [.listening, .unavailable(.oversized)], "oversized partial")
    let longFinal = Rig.listening()
    longFinal.hear(.final(long))
    expect(longFinal.events, [.listening, .unavailable(.oversized)], "oversized final")
}

func checkListenCancellation() {
    for byte in [nil, UInt8(ascii: "x"), UInt8(0), UInt8(ascii: "\n")] as [UInt8?] {
        let checking = Rig(.listen, answersInspection: false)
        checking.send(byte)
        checking.speech.inspectionReply?(allGranted)
        checking.loop.advance()
        expect(checking.events, [.unavailable(.cancelled)], "cancel while checking")
        expect(checking.speech.calls, ["inspect", "close"], "a late check starts nothing")

        let starting = Rig(.listen)
        starting.send(byte)
        starting.hear(.started)
        starting.hear(.partial("stray"))
        starting.hear(.final("stray"))
        expect(starting.events, [.unavailable(.cancelled)], "cancel while starting")
        expect(starting.speech.calls, ["inspect", "start", "close"], "capture is closed after a cancel")

        let during = Rig.listening()
        during.hear(.partial("draft"))
        during.send(byte)
        during.hear(.final("draft"))
        expect(during.events, [.listening, .partial("draft"), .unavailable(.cancelled)], "cancel discards speech")
    }

    let tapped = Rig(.listen, answersInspection: false)
    tapped.send(release)
    tapped.speech.inspectionReply?(allGranted)
    tapped.loop.advance()
    expect(tapped.events, [.unavailable(.silence)], "release before the check")
    expect(tapped.speech.calls, ["inspect", "close"], "a quick tap never opens the microphone")

    let tappedLater = Rig(.listen)
    tappedLater.send(release)
    tappedLater.hear(.started)
    expect(tappedLater.events, [.unavailable(.silence)], "release while starting")
}

func checkListenLimits() {
    let starting = Rig(.listen)
    starting.loop.advance(Limit.starting - 0.1)
    expect(starting.events, [], "starting waits for its limit")
    starting.loop.advance(0.2)
    expect(starting.events, [.unavailable(.timeout)], "stuck start times out")

    let listening = Rig.listening()
    listening.loop.advance(Limit.listening - 0.1)
    expect(listening.events, [.listening], "listening lasts to the limit")
    listening.loop.advance(0.2)
    listening.send(release)
    expect(listening.events, [.listening, .unavailable(.timeout)], "listening is hard limited")

    let ending = Rig.listening()
    ending.send(release)
    ending.hear(.stopped)
    ending.loop.advance(Limit.ending - 0.1)
    expect(ending.events, [.listening, .ending], "ending waits for its limit")
    ending.loop.advance(0.2)
    ending.hear(.final("Too late."))
    expect(ending.events, [.listening, .ending, .unavailable(.timeout)], "a late final is refused")

    let unstopped = Rig.listening()
    unstopped.send(release)
    unstopped.loop.advance(Limit.ending + 0.1)
    expect(unstopped.events, [.listening, .unavailable(.timeout)], "a stuck stop times out")

    let handover = Rig.listening()
    handover.loop.advance(Limit.listening - 1)
    handover.send(release)
    handover.hear(.stopped)
    handover.loop.advance(Limit.ending - 1)
    handover.hear(.final("In time."))
    expect(handover.events, [.listening, .ending, .final("In time.")], "the old limit does not fire while ending")
}

// MARK: - Random sequences

struct Dice {
    var state: UInt64

    mutating func roll(_ sides: Int) -> Int {
        state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
        return Int((state >> 33) % UInt64(sides))
    }
}

func isWellFormed(_ events: [Event], _ action: Action) -> Bool {
    guard let last = events.last, last.isTerminal else { return false }
    var stage = 0
    for event in events.dropLast() {
        switch (event, stage) {
        case (.listening, 0): stage = 1
        case (.partial, 1): break
        case (.ending, 1): stage = 2
        default: return false
        }
    }
    if stage > 0 && action != .listen { return false }
    switch last {
    case .final: return stage > 0
    case .available: return action == .probe
    case .ready: return action != .listen
    default: return true
    }
}

func checkRandomSequences() {
    let access: [Access] = [.granted, .granted, .granted, .undecided, .refused]
    for seed in 0..<3000 {
        var dice = Dice(state: UInt64(seed) &* 7919 &+ 17)
        let action = [Action.probe, .allow, .listen, .listen][dice.roll(4)]
        let standing = Standing(
            supported: dice.roll(10) > 0,
            microphone: access[dice.roll(access.count)],
            recognition: access[dice.roll(access.count)]
        )
        let rig = Rig(action, standing, answersInspection: dice.roll(10) > 0)
        let session = rig.session
        for _ in 0..<16 {
            switch dice.roll(13) {
            case 0, 1: rig.speech.report?(.started)
            case 2: rig.speech.report?(.partial("words"))
            case 3: rig.speech.report?(.partial(""))
            case 4: rig.speech.report?(.final("words"))
            case 5: rig.speech.report?(.final(" "))
            case 6: rig.speech.report?(.stopped)
            case 7: rig.speech.report?(.failed(.device))
            case 8: rig.loop.run { session.received(release) }
            case 9: rig.loop.run { session.received(nil) }
            case 10:
                let allowed = dice.roll(3) > 0
                rig.speech.microphoneReply?(allowed)
            case 11:
                let allowed = dice.roll(3) > 0
                rig.speech.recognitionReply?(allowed)
            default: rig.loop.advance(Double(dice.roll(20)))
            }
            // Leaving work queued lets several events race on the same turn.
            if dice.roll(2) == 0 { rig.loop.advance() }
        }
        rig.loop.advance(300)

        let calls = rig.speech.calls
        expect(isWellFormed(rig.events, action), true, "seed \(seed) \(action) \(rig.events)")
        expect(calls.filter { $0 == "close" }.count, 1, "seed \(seed) closes once")
        if action != .allow {
            expect(calls.contains("microphone") || calls.contains("recognition"), false, "seed \(seed) no prompt")
        }
        if action != .listen || standing.microphone != .granted || standing.recognition != .granted {
            expect(calls.contains("start"), false, "seed \(seed) no capture")
        }
    }
}

// MARK: - Platform edges without hardware

func checkUsageDescriptions() {
    let microphone = "NSMicrophoneUsageDescription"
    let recognition = "NSSpeechRecognitionUsageDescription"
    expect(describesUse([microphone: "Dictate a task", recognition: "Turn speech into text"]), true, "both strings")
    expect(describesUse([microphone: "Dictate a task"]), false, "missing recognition string")
    expect(describesUse([recognition: "Turn speech into text"]), false, "missing microphone string")
    expect(describesUse([microphone: " ", recognition: "Turn speech into text"]), false, "blank string")
    expect(describesUse(nil), false, "no dictionary")

    let bundled = URL(fileURLWithPath: "/Nowhere/Studio.app/Contents/Helpers/StudioDictation")
    expect(enclosingApp(of: bundled)?.lastPathComponent, "Studio.app", "bundled helper finds its app")
    let loose = URL(fileURLWithPath: "/Nowhere/bin/StudioDictation")
    expect(enclosingApp(of: loose) == nil, true, "loose helper has no app")
}

func checkRecognitionErrors() {
    expect(recognitionReason(NSError(domain: "kAFAssistantErrorDomain", code: 1110)), .silence, "no speech")
    expect(recognitionReason(NSError(domain: "kAFAssistantErrorDomain", code: 1101)), .recognition, "other code")
    expect(recognitionReason(NSError(domain: "elsewhere", code: 1110)), .recognition, "other domain")
}

func onAnotherThread(_ body: @escaping () -> Void) {
    let done = DispatchSemaphore(value: 0)
    DispatchQueue.global().async {
        body()
        done.signal()
    }
    done.wait()
}

func checkAudioGate() {
    guard let format = AVAudioFormat(standardFormatWithSampleRate: 16000, channels: 1),
          let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 16) else {
        return expect(false, true, "an in-memory buffer")
    }
    let time = AVAudioTime(hostTime: 0)

    var appended = 0
    var ended = 0
    let gate = AudioGate(append: { _ in appended += 1 }, end: { ended += 1 })
    let tap = gate.tap()
    onAnotherThread { tap(buffer, time) }
    onAnotherThread { tap(buffer, time) }
    expect(appended, 2, "buffers pass from another thread")
    gate.finish()
    gate.finish()
    onAnotherThread { tap(buffer, time) }
    expect(appended, 2, "no audio after the end")
    expect(ended, 1, "audio ends once")

    var kept = 0
    var closed = 0
    let dropped = AudioGate(append: { _ in kept += 1 }, end: { closed += 1 })
    let droppedTap = dropped.tap()
    dropped.discard()
    dropped.finish()
    onAnotherThread { droppedTap(buffer, time) }
    expect(kept, 0, "a discarded gate passes nothing")
    expect(closed, 0, "a discarded gate requests no result")
}

func checkQueueLoop() {
    let loop = QueueLoop(queue: DispatchQueue(label: "studio.dictation.tests"))
    let done = DispatchSemaphore(value: 0)
    var order: [Int] = []
    loop.after(0.05) {
        order.append(3)
        done.signal()
    }
    loop.run { order.append(1) }
    loop.run { order.append(2) }
    expect(done.wait(timeout: .now() + 5) == .success, true, "the timer fires")
    expect(order, [1, 2, 3], "work stays in order")
}

// MARK: - Pipes

func makePipe() -> (reader: Int32, writer: Int32) {
    var ends: [Int32] = [-1, -1]
    let made = pipe(&ends)
    precondition(made == 0, "pipe failed")
    return (ends[0], ends[1])
}

func readAll(_ fd: Int32) -> String {
    var data = Data()
    var chunk = [UInt8](repeating: 0, count: 4096)
    while true {
        let count = read(fd, &chunk, 4096)
        guard count > 0 else { break }
        data.append(contentsOf: chunk[0..<count])
    }
    return String(decoding: data, as: UTF8.self)
}

func checkOutput() {
    let lines = makePipe()
    let output = Output(lines.writer)
    let speech = ScriptedSpeech(allGranted, answersInspection: true)
    let loop = ManualLoop()
    let session = Session(.listen, speech: speech, loop: loop) { event in
        guard let line = event.line() else { return expect(false, true, "every event encodes") }
        expect(output.write(line), true, "the pipe accepts a line")
    }
    session.begin()
    loop.advance()
    for capture in [Capture.started, .partial("run"), .final("Run it.")] {
        speech.report?(capture)
        loop.advance()
    }
    expect(output.hasReader, true, "reader is present")
    close(lines.writer)
    expect(
        readAll(lines.reader),
        "{\"type\":\"listening\"}\n{\"text\":\"run\",\"type\":\"partial\"}\n{\"text\":\"Run it.\",\"type\":\"final\"}\n",
        "exact bytes on the pipe"
    )
    close(lines.reader)

    let gone = makePipe()
    let orphan = Output(gone.writer)
    close(gone.reader)
    expect(orphan.hasReader, false, "a closed reader is noticed without writing")
    expect(orphan.write(Data("x\n".utf8)), false, "a write to a closed reader fails")
    close(gone.writer)

    let stalled = makePipe()
    let patient = Output(stalled.writer, patience: 0.1)
    let block = Data(repeating: 0x61, count: 8192)
    var written = 0
    while written < 1000 && patient.write(block) { written += 1 }
    expect(written < 1000, true, "a stalled reader cannot block forever")
    expect(patient.hasReader, true, "a stalled reader is still a reader")
    close(stalled.reader)
    close(stalled.writer)
}

func checkInput() {
    let typed = makePipe()
    _ = write(typed.writer, "sx", 2)
    expect(firstInput(typed.reader), release, "the first byte is read")
    close(typed.writer)
    close(typed.reader)

    let closed = makePipe()
    close(closed.writer)
    expect(firstInput(closed.reader), nil, "closed input is reported")
    close(closed.reader)
}

@main
enum DictationTests {
    static func main() {
        signal(SIGPIPE, SIG_IGN)
        checkEncoding()
        checkProbe()
        checkAllow()
        checkListenResults()
        checkListenRefusals()
        checkListenCancellation()
        checkListenLimits()
        checkRandomSequences()
        checkUsageDescriptions()
        checkRecognitionErrors()
        checkAudioGate()
        checkQueueLoop()
        checkOutput()
        checkInput()
        print("\(Checks.count) checks, \(Checks.failed) failed")
        exit(Checks.failed == 0 ? 0 : 1)
    }
}
