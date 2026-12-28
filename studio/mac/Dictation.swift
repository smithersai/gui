// Local dictation helper. One process serves one action and then exits.
// README.md in this directory defines the protocol.
//
// Ownership is explicit. Session runs on one serial queue and decides everything.
// LocalSpeech runs framework calls on its own serial queue, so a stalled framework
// cannot delay a deadline or a cancellation. No type here is actor isolated.

import AVFoundation
import Darwin
import Foundation
import Speech
import os

enum Limit {
    static let checking = 5.0
    static let granting = 120.0
    static let starting = 5.0
    static let listening = 50.0
    static let ending = 5.0
    static let closing = 0.25
    static let writing = 1.0
    static let readerCheck = 0.25
    static let textBytes = 8192
    static let lineBytes = 65536
}

// MARK: - Protocol

enum Action: String {
    case probe, allow, listen
}

enum Reason: String {
    case unsupported, microphone, recognition, device, cancelled, timeout, silence, oversized, failed
}

enum Event: Equatable {
    case available
    case ready
    case listening
    case partial(String)
    case ending
    case final(String)
    case unavailable(Reason)

    var isTerminal: Bool {
        switch self {
        case .listening, .partial, .ending: return false
        case .available, .ready, .final, .unavailable: return true
        }
    }

    /// One JSON object and a line feed, or nil when the event would break the protocol.
    func line() -> Data? {
        var wire = Wire(type: name)
        switch self {
        case .partial(let text), .final(let text):
            guard textProblem(text) == nil else { return nil }
            wire.text = text
        case .unavailable(let reason):
            wire.reason = reason.rawValue
        case .available, .ready, .listening, .ending:
            break
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        guard var data = try? encoder.encode(wire) else { return nil }
        data.append(0x0A)
        return data.count <= Limit.lineBytes ? data : nil
    }

    private var name: String {
        switch self {
        case .available: return "available"
        case .ready: return "ready"
        case .listening: return "listening"
        case .partial: return "partial"
        case .ending: return "ending"
        case .final: return "final"
        case .unavailable: return "unavailable"
        }
    }

    private struct Wire: Encodable {
        let type: String
        var text: String?
        var reason: String?
    }
}

/// Explains why a transcript cannot be sent. Blank text counts as silence.
func textProblem(_ text: String) -> Reason? {
    if text.utf8.count > Limit.textBytes { return .oversized }
    if text.allSatisfy(\.isWhitespace) { return .silence }
    return nil
}

// MARK: - Injected capabilities

enum Access {
    case granted, undecided, refused
}

struct Standing {
    var supported: Bool
    var microphone: Access
    var recognition: Access
}

enum Capture {
    case started
    case partial(String)
    case stopped
    case final(String)
    case failed(Reason)
}

/// Replies may arrive on any thread, late or never.
protocol SpeechSource: AnyObject {
    /// Reads support and permission. Never prompts and never touches the microphone.
    func inspect(_ reply: @escaping (Standing) -> Void)
    func requestMicrophone(_ reply: @escaping (Bool) -> Void)
    func requestRecognition(_ reply: @escaping (Bool) -> Void)
    func start(_ report: @escaping (Capture) -> Void)
    /// Stops capture, reports `stopped`, then lets recognition produce its final text.
    func finish()
    /// Drops everything. Returns within `Limit.closing` even if a framework is stuck.
    func close()
}

/// A serial executor with a clock.
protocol Loop {
    func run(_ body: @escaping () -> Void)
    func after(_ seconds: Double, _ body: @escaping () -> Void)
}

struct QueueLoop: Loop {
    let queue: DispatchQueue

    func run(_ body: @escaping () -> Void) {
        queue.async { body() }
    }

    // asyncAfter permits a delay of ten percent, which is five seconds on the
    // listening limit. A strict timer keeps the limit hard.
    func after(_ seconds: Double, _ body: @escaping () -> Void) {
        let timer = DispatchSource.makeTimerSource(flags: .strict, queue: queue)
        timer.schedule(deadline: .now() + seconds, leeway: .milliseconds(20))
        // The handler keeps the timer alive until it fires. Cancelling releases both.
        timer.setEventHandler {
            timer.cancel()
            body()
        }
        timer.resume()
    }
}

// MARK: - State machine

/// Every method runs on the loop. Phases only move forward, so a late timer or
/// callback is recognized by comparing phases and is then ignored.
final class Session: @unchecked Sendable {
    private enum Phase {
        case idle, checking, granting, starting, listening, ending, done
    }

    private let action: Action
    private let speech: any SpeechSource
    private let loop: any Loop
    private let emit: (Event) -> Void
    private var phase = Phase.idle
    private var announcedEnding = false

    init(_ action: Action, speech: any SpeechSource, loop: any Loop, emit: @escaping (Event) -> Void) {
        self.action = action
        self.speech = speech
        self.loop = loop
        self.emit = emit
    }

    func begin() {
        guard phase == .idle else { return }
        enter(.checking, limit: Limit.checking)
        speech.inspect(hop { $0.checked($1) })
    }

    /// Takes the first input byte, or nil at end of input.
    func received(_ byte: UInt8?) {
        guard action != .probe, phase != .ending, phase != .done else { return }
        guard action == .listen, byte == UInt8(ascii: "s") else { return fail(.cancelled) }
        // A release before capture means nothing was heard, so the microphone stays closed.
        guard phase == .listening else { return fail(.silence) }
        enter(.ending, limit: Limit.ending)
        speech.finish()
    }

    private func checked(_ standing: Standing) {
        guard phase == .checking else { return }
        guard standing.supported else { return fail(.unsupported) }
        if standing.microphone == .refused { return fail(.microphone) }
        if standing.recognition == .refused { return fail(.recognition) }
        switch action {
        case .probe:
            let granted = standing.microphone == .granted && standing.recognition == .granted
            finish(granted ? .ready : .available)
        case .allow:
            enter(.granting, limit: Limit.granting)
            grant(standing)
        case .listen:
            guard standing.microphone == .granted else { return fail(.microphone) }
            guard standing.recognition == .granted else { return fail(.recognition) }
            enter(.starting, limit: Limit.starting)
            speech.start(hop { $0.heard($1) })
        }
    }

    /// Asks for one missing permission at a time and stops at the first refusal.
    private func grant(_ standing: Standing) {
        guard phase == .granting else { return }
        if standing.microphone == .refused { return fail(.microphone) }
        if standing.recognition == .refused { return fail(.recognition) }
        if standing.microphone == .undecided {
            speech.requestMicrophone(hop { (session: Session, allowed: Bool) in
                var next = standing
                next.microphone = allowed ? .granted : .refused
                session.grant(next)
            })
        } else if standing.recognition == .undecided {
            speech.requestRecognition(hop { (session: Session, allowed: Bool) in
                var next = standing
                next.recognition = allowed ? .granted : .refused
                session.grant(next)
            })
        } else {
            finish(.ready)
        }
    }

    private func heard(_ capture: Capture) {
        switch (capture, phase) {
        case (.started, .starting):
            enter(.listening, limit: Limit.listening)
            emit(.listening)
        case (.partial(let text), .listening):
            if let problem = textProblem(text) {
                if problem == .oversized { fail(.oversized) }
            } else {
                emit(.partial(text))
            }
        case (.stopped, .ending):
            guard !announcedEnding else { return }
            announcedEnding = true
            emit(.ending)
        case (.final(let text), .listening), (.final(let text), .ending):
            if let problem = textProblem(text) {
                fail(problem)
            } else {
                finish(.final(text))
            }
        case (.failed(let reason), _):
            fail(reason)
        default:
            break
        }
    }

    private func enter(_ next: Phase, limit: Double) {
        phase = next
        loop.after(limit) { [self] in
            if phase == next { fail(.timeout) }
        }
    }

    private func fail(_ reason: Reason) {
        finish(.unavailable(reason))
    }

    private func finish(_ event: Event) {
        guard phase != .done else { return }
        phase = .done
        speech.close()
        emit(event)
    }

    /// Moves a reply from any thread onto the loop.
    private func hop<Value>(_ body: @escaping (Session, Value) -> Void) -> (Value) -> Void {
        return { [self] value in
            loop.run { body(self, value) }
        }
    }
}

// MARK: - Usage descriptions

/// macOS can kill a process that asks for access without these strings.
func describesUse(_ info: [String: Any]?) -> Bool {
    let keys = ["NSMicrophoneUsageDescription", "NSSpeechRecognitionUsageDescription"]
    return keys.allSatisfy { key in
        guard let text = info?[key] as? String else { return false }
        return !text.allSatisfy(\.isWhitespace)
    }
}

/// Finds Name.app for an executable at Name.app/Contents/Helpers.
func enclosingApp(of executable: URL) -> URL? {
    let helpers = executable.resolvingSymlinksInPath().deletingLastPathComponent()
    let contents = helpers.deletingLastPathComponent()
    let app = contents.deletingLastPathComponent()
    guard helpers.lastPathComponent == "Helpers",
          contents.lastPathComponent == "Contents",
          app.pathExtension == "app" else { return nil }
    return app
}

func usageIsDescribed() -> Bool {
    if describesUse(Bundle.main.infoDictionary) { return true }
    guard let executable = Bundle.main.executableURL,
          let app = enclosingApp(of: executable) else { return false }
    return describesUse(Bundle(url: app)?.infoDictionary)
}

// MARK: - Speech and microphone

/// Passes buffers from the audio thread until it is finished or discarded.
/// The tap block is built here, outside any actor, so it inherits no isolation.
final class AudioGate: @unchecked Sendable {
    private let lock = NSLock()
    private var append: ((AVAudioPCMBuffer) -> Void)?
    private var end: (() -> Void)?

    init(append: @escaping (AVAudioPCMBuffer) -> Void, end: @escaping () -> Void) {
        self.append = append
        self.end = end
    }

    func tap() -> AVAudioNodeTapBlock {
        return { [self] buffer, _ in
            lock.lock()
            defer { lock.unlock() }
            append?(buffer)
        }
    }

    func finish() {
        lock.lock()
        defer { lock.unlock() }
        append = nil
        end?()
        end = nil
    }

    func discard() {
        lock.lock()
        defer { lock.unlock() }
        append = nil
        end = nil
    }
}

/// The domain and code are observed values for "no speech detected". Apple does not
/// document them. An unknown error is still a failure, only with a broader reason.
func recognitionReason(_ error: any Error) -> Reason {
    let error = error as NSError
    let heardNothing = error.domain == "kAFAssistantErrorDomain" && error.code == 1110
    return heardNothing ? .silence : .recognition
}

/// Mutable state belongs to the `work` queue. Only `closed` crosses queues.
final class LocalSpeech: SpeechSource, @unchecked Sendable {
    private let work = DispatchQueue(label: "studio.dictation.speech", qos: .userInitiated)
    private let closed = OSAllocatedUnfairLock(initialState: false)
    private var recognizer: SFSpeechRecognizer?
    private var task: SFSpeechRecognitionTask?
    private var engine: AVAudioEngine?
    private var gate: AudioGate?
    private var observer: (any NSObjectProtocol)?
    private var report: ((Capture) -> Void)?

    func inspect(_ reply: @escaping (Standing) -> Void) {
        work.async {
            let supported = usageIsDescribed()
                && (SFSpeechRecognizer()?.supportsOnDeviceRecognition ?? false)
            reply(Standing(
                supported: supported,
                microphone: Self.microphoneAccess(),
                recognition: Self.recognitionAccess()
            ))
        }
    }

    func requestMicrophone(_ reply: @escaping (Bool) -> Void) {
        AVCaptureDevice.requestAccess(for: .audio) { allowed in
            reply(allowed)
        }
    }

    func requestRecognition(_ reply: @escaping (Bool) -> Void) {
        SFSpeechRecognizer.requestAuthorization { status in
            reply(status == .authorized)
        }
    }

    func start(_ report: @escaping (Capture) -> Void) {
        work.async { [self] in
            self.report = report

            // The framework honors requiresOnDeviceRecognition only while
            // supportsOnDeviceRecognition is true. Without this guard the request
            // could reach Apple's servers.
            guard let recognizer = SFSpeechRecognizer(), recognizer.supportsOnDeviceRecognition else {
                return report(.failed(.unsupported))
            }
            guard recognizer.isAvailable else { return report(.failed(.recognition)) }

            let callbacks = OperationQueue()
            callbacks.maxConcurrentOperationCount = 1
            callbacks.underlyingQueue = work
            recognizer.queue = callbacks
            self.recognizer = recognizer

            let request = SFSpeechAudioBufferRecognitionRequest()
            request.requiresOnDeviceRecognition = true
            request.shouldReportPartialResults = true
            request.taskHint = .dictation
            request.addsPunctuation = true
            task = recognizer.recognitionTask(with: request) { result, error in
                if let result {
                    let text = result.bestTranscription.formattedString
                    report(result.isFinal ? .final(text) : .partial(text))
                }
                if let error {
                    report(.failed(recognitionReason(error)))
                }
            }

            guard AVCaptureDevice.default(for: .audio) != nil else {
                return report(.failed(.device))
            }
            let engine = AVAudioEngine()
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            // Installing a tap on an empty format raises an Objective-C exception.
            guard format.sampleRate > 0, format.channelCount > 0 else {
                return report(.failed(.device))
            }

            let gate = AudioGate(append: { request.append($0) }, end: { request.endAudio() })
            input.installTap(onBus: 0, bufferSize: 1024, format: nil, block: gate.tap())
            self.gate = gate
            self.engine = engine
            // The engine stops itself when the input device or its format changes.
            observer = NotificationCenter.default.addObserver(
                forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
            ) { _ in
                report(.failed(.device))
            }

            engine.prepare()
            guard !closed.withLock({ $0 }) else { return }
            do {
                try engine.start()
            } catch {
                return report(.failed(.device))
            }
            report(.started)
        }
    }

    func finish() {
        work.async { [self] in
            stopCapture()
            report?(.stopped)
            gate?.finish()
        }
    }

    func close() {
        closed.withLock { $0 = true }
        let done = DispatchSemaphore(value: 0)
        work.async { [self] in
            stopCapture()
            gate?.discard()
            gate = nil
            task?.cancel()
            task = nil
            done.signal()
        }
        // The process exits next, which releases anything a stuck framework still holds.
        _ = done.wait(timeout: .now() + Limit.closing)
    }

    private func stopCapture() {
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        engine?.inputNode.removeTap(onBus: 0)
        engine?.stop()
        engine = nil
    }

    private static func microphoneAccess() -> Access {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return .granted
        case .notDetermined: return .undecided
        case .denied, .restricted: return .refused
        @unknown default: return .refused
        }
    }

    private static func recognitionAccess() -> Access {
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized: return .granted
        case .notDetermined: return .undecided
        case .denied, .restricted: return .refused
        @unknown default: return .refused
        }
    }
}

// MARK: - Process boundary

/// Writes whole lines with a bounded wait, so a stalled parent cannot hold the process.
final class Output: @unchecked Sendable {
    private let fd: Int32
    private let isPipe: Bool
    private let patience: Double

    init(_ fd: Int32, patience: Double = Limit.writing) {
        var info = stat()
        let kind = fstat(fd, &info) == 0 ? info.st_mode & S_IFMT : 0
        self.fd = fd
        self.patience = patience
        isPipe = kind == S_IFIFO || kind == S_IFSOCK
        // A terminal shares its flags with the shell, so only pipes become nonblocking.
        if isPipe { _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK) }
    }

    /// False once the parent has closed its end.
    var hasReader: Bool {
        guard isPipe else { return true }
        var slot = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
        guard poll(&slot, 1, 0) >= 0 else { return true }
        return slot.revents & Int16(POLLHUP | POLLERR | POLLNVAL) == 0
    }

    func write(_ data: Data) -> Bool {
        let deadline = DispatchTime.now() + patience
        return data.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) -> Bool in
            guard let base = bytes.baseAddress else { return true }
            var sent = 0
            while sent < bytes.count {
                let count = Darwin.write(fd, base + sent, bytes.count - sent)
                if count > 0 {
                    sent += count
                    continue
                }
                let code = errno
                if count < 0 && code == EINTR { continue }
                guard count < 0, code == EAGAIN, DispatchTime.now() < deadline else { return false }
                var slot = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
                _ = poll(&slot, 1, 20)
            }
            return true
        }
    }
}

/// Blocks until the first byte or the end of input. Nothing after that changes the outcome.
func firstInput(_ fd: Int32) -> UInt8? {
    var byte: UInt8 = 0
    while true {
        var slot = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        _ = poll(&slot, 1, -1)
        let count = read(fd, &byte, 1)
        if count == 1 { return byte }
        if count < 0 && (errno == EINTR || errno == EAGAIN) { continue }
        return nil
    }
}

#if !STUDIO_TESTS
@main
enum StudioDictation {
    static func main() {
        signal(SIGPIPE, SIG_IGN)
        let arguments = CommandLine.arguments.dropFirst()
        guard arguments.count == 1,
              let argument = arguments.first,
              let action = Action(rawValue: argument) else { _exit(EX_USAGE) }

        let output = Output(STDOUT_FILENO)
        let loop = QueueLoop(queue: DispatchQueue(label: "studio.dictation.session", qos: .userInitiated))
        let session = Session(action, speech: LocalSpeech(), loop: loop) { event in
            guard let line = event.line(), output.write(line) else { _exit(EX_IOERR) }
            // _exit skips exit handlers, which could wait on a stuck framework.
            if event.isTerminal { _exit(EX_OK) }
        }

        // A parent that stops reading must not leave a live microphone behind.
        func watchReader() {
            guard output.hasReader else { _exit(EX_IOERR) }
            loop.after(Limit.readerCheck, watchReader)
        }

        loop.run {
            watchReader()
            session.begin()
        }
        DispatchQueue(label: "studio.dictation.input", qos: .userInitiated).async {
            let byte = firstInput(STDIN_FILENO)
            loop.run { session.received(byte) }
        }

        // Core Audio can deliver device notices through the main run loop.
        RunLoop.main.run()
        dispatchMain()
    }
}
#endif
