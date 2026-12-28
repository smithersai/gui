// Device services are injected through Platform. None of these run during bitmap verification.
import Foundation
import SmithersKit
@preconcurrency import AVFoundation
@preconcurrency import Speech
import UserNotifications
import Security
#if os(macOS)
import AppKit
#else
import UIKit
#endif

@MainActor enum SystemPlatform {
  static func speech() -> any SmithersKit.Speech {
    if #available(macOS 26.0, iOS 26.0, *) { return AnalyzerSpeech() }
    return DeviceSpeech()
  }
  static func make() -> Platform {
    let notifications = Notifications()
    #if os(macOS)
    return Platform(speech: speech(), sound: DeviceSound(), copy: { NSPasteboard.general.clearContents(); NSPasteboard.general.setString($0, forType: .string) }, open: { NSWorkspace.shared.open($0) }, notify: { notifications.show($0, $1, $2) }, pickFolder: {
      let panel = NSOpenPanel(); panel.canChooseFiles = false; panel.canChooseDirectories = true; panel.allowsMultipleSelection = false
      return await panel.begin() == .OK ? panel.url : nil
    })
    #else
    return Platform(speech: speech(), sound: DeviceSound(), copy: { UIPasteboard.general.string = $0 }, open: { UIApplication.shared.open($0) }, notify: { notifications.show($0, $1, $2) })
    #endif
  }
}

@MainActor final class DeviceSpeech: NSObject, SmithersKit.Speech, AVSpeechSynthesizerDelegate {
  private let engine = AVAudioEngine()
  private let synthesizer = AVSpeechSynthesizer()
  private var recognition: SFSpeechRecognitionTask?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var completion: (() -> Void)?
  private var setup: Task<Void, Never>?
  var unavailable: String? { SFSpeechRecognizer(locale: .current) == nil ? "Speech is not available for this language." : nil }
  override init() { super.init(); synthesizer.delegate = self }
  func listen(heard: @escaping (Heard) -> Void, level: @escaping (Float) -> Void, ended: @escaping (String?) -> Void) {
    stop()
    let callbacks = SpeechCallbacks(heard, level, ended)
    setup = Task {
      let allowed = await withCheckedContinuation { continuation in SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0 == .authorized) } }
      guard allowed, await AVCaptureDevice.requestAccess(for: .audio) else { ended("Allow microphone and speech access to speak."); return }
      guard !Task.isCancelled, let recognizer = SFSpeechRecognizer(locale: .current), recognizer.isAvailable, recognizer.supportsOnDeviceRecognition else { ended("On-device speech is not available for this language."); return }
      do {
        #if os(iOS)
        try AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothHFP]); try AVAudioSession.sharedInstance().setActive(true)
        #endif
        let request = SFSpeechAudioBufferRecognitionRequest(); request.requiresOnDeviceRecognition = true; request.shouldReportPartialResults = true; self.request = request
        let input = engine.inputNode
        try input.setVoiceProcessingEnabled(true)
        input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0)) { @Sendable buffer, _ in
          request.append(buffer)
          let samples = buffer.floatChannelData?[0], count = Int(buffer.frameLength)
          let rms: Float = samples == nil || count == 0 ? 0 : sqrt((0..<count).reduce(Float(0)) { $0 + samples![$1] * samples![$1] } / Float(count))
          Task { @MainActor in callbacks.level(min(1, rms * 8)) }
        }
        recognition = recognizer.recognitionTask(with: request) { result, error in
          let words = result.map { Heard(text: $0.bestTranscription.formattedString, final: $0.isFinal) }, message = error?.localizedDescription
          Task { @MainActor in if let words { callbacks.heard(words) }; if let message { callbacks.ended(message) } }
        }
        engine.prepare(); try engine.start()
      } catch { stop(); ended(error.localizedDescription) }
    }
  }
  func stop() { setup?.cancel(); setup = nil; if engine.isRunning { engine.stop(); engine.inputNode.removeTap(onBus: 0) }; request?.endAudio(); request = nil; recognition?.finish(); recognition = nil }
  func speak(_ text: String, done: @escaping () -> Void) { hush(); completion = done; synthesizer.speak(AVSpeechUtterance(string: text)) }
  func hush() { synthesizer.stopSpeaking(at: .immediate); completion = nil }
  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) { Task { @MainActor in self.completion?(); self.completion = nil } }
}

@MainActor final class DeviceSound: SmithersKit.Sound {
  private let engine = AVAudioEngine(), player = AVAudioPlayerNode()
  var heard: ((_ item: UInt32, _ samples: UInt32) -> Void)?
  /// What was scheduled since the player started. The player's own clock says how much of it was heard.
  private var scheduled: [(item: UInt32, at: UInt32, from: Int64, count: Int64)] = [], end: Int64 = 0, timer: Task<Void, Never>?
  private let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false)!
  private var capturing = false
  init() { engine.attach(player); engine.connect(player, to: engine.mainMixerNode, format: format) }
  func capture(_ frame: @escaping (Data) -> Void) async throws {
    guard await AVCaptureDevice.requestAccess(for: .audio) else { throw DeviceFailure("Allow microphone access to speak.") }
    let input = engine.inputNode; try input.setVoiceProcessingEnabled(true)
    let source = input.outputFormat(forBus: 0)
    guard let converter = AVAudioConverter(from: source, to: format) else { throw DeviceFailure("The microphone format is not supported.") }
    let outputFormat = format
    let delivery = SoundDelivery(frame)
    input.installTap(onBus: 0, bufferSize: 1024, format: source) { @Sendable buffer, _ in
      let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * 24_000 / source.sampleRate) + 8)
      guard let converted = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: capacity) else { return }
      nonisolated(unsafe) var supplied = false, given = buffer
      converter.convert(to: converted, error: nil) { _, status in if supplied { status.pointee = .noDataNow; return nil }; supplied = true; status.pointee = .haveData; return given }
      guard let samples = converted.floatChannelData?[0] else { return }
      var bytes = Data(capacity: Int(converted.frameLength) * 2)
      for i in 0..<Int(converted.frameLength) { var n = Int16(max(-32768, min(32767, Int(samples[i] * 32767)))).littleEndian; withUnsafeBytes(of: &n) { bytes.append(contentsOf: $0) } }
      let data = bytes; Task { @MainActor in delivery.frame(data) }
    }
    capturing = true; try engine.start()
  }
  func stop() { if capturing { engine.inputNode.removeTap(onBus: 0); capturing = false }; if !player.isPlaying { engine.stop() } }
  func play(item: UInt32, offset: UInt32, _ pcm: Data) {
    guard pcm.count % 2 == 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(pcm.count / 2)), let samples = buffer.floatChannelData?[0] else { return }
    buffer.frameLength = buffer.frameCapacity
    for i in 0..<Int(buffer.frameLength) { samples[i] = Float(Int16(bitPattern: UInt16(pcm[i * 2]) | UInt16(pcm[i * 2 + 1]) << 8)) / 32768 }
    if !engine.isRunning { do { try engine.start() } catch { return } }
    // After a silence the clock is past the last buffer, and this one starts now.
    end = max(end, clock); scheduled.append((item, offset, end, Int64(buffer.frameLength))); end += Int64(buffer.frameLength)
    player.scheduleBuffer(buffer); if !player.isPlaying { player.play() }
    timer = timer ?? Task { [weak self] in while !Task.isCancelled { try? await Task.sleep(for: .milliseconds(40)); guard let self else { return }; report() } }
  }
  private var clock: Int64 { player.isPlaying ? player.lastRenderTime.flatMap { player.playerTime(forNodeTime: $0) }?.sampleTime ?? 0 : 0 }
  /// The place that is heard now.
  private var place: (item: UInt32, samples: UInt32)? {
    let now = clock
    guard let p = scheduled.first(where: { now < $0.from + $0.count }) ?? scheduled.last else { return nil }
    return (p.item, p.at + UInt32(min(max(now - p.from, 0), p.count)))
  }
  private func report() {
    let now = clock
    guard let p = place else { return }
    // An item that ended between two looks still gets its last report.
    for old in scheduled where old.item != p.item { if let last = scheduled.last(where: { $0.item == old.item }), now >= last.from + last.count { heard?(old.item, last.at + UInt32(last.count)) } }
    scheduled.removeAll { now >= $0.from + $0.count }
    if now >= end { silence() }
    heard?(p.item, p.samples)
  }
  private func silence() { player.stop(); scheduled = []; end = 0; timer?.cancel(); timer = nil }
  func hush() -> (item: UInt32, samples: UInt32)? { guard player.isPlaying else { return nil }; defer { silence() }; return place }
}
struct DeviceFailure: LocalizedError { let message: String; init(_ message: String) { self.message = message }; var errorDescription: String? { message } }

@MainActor final class Notifications: NSObject, UNUserNotificationCenterDelegate {
  private var actions: [String: () -> Void] = [:]
  func show(_ title: String, _ body: String, _ pressed: @escaping () -> Void) {
    #if os(macOS)
    guard NSApplication.shared.isActive == false else { return }
    #else
    guard UIApplication.shared.applicationState != .active else { return }
    #endif
    // Outside of an app bundle the system throws here, for example in a test.
    guard Bundle.main.bundleIdentifier != nil else { return }
    let center = UNUserNotificationCenter.current(); center.delegate = self
    center.setNotificationCategories([UNNotificationCategory(identifier: "question", actions: [UNNotificationAction(identifier: "show", title: "Show question", options: .foreground)], intentIdentifiers: [])])
    let id = UUID().uuidString; actions[id] = pressed
    Task { guard (try? await center.requestAuthorization(options: [.alert, .sound])) == true else { return }; let content = UNMutableNotificationContent(); content.title = title; content.body = body; content.categoryIdentifier = "question"; try? await center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil)) }
  }
  nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async { let id = response.notification.request.identifier; await MainActor.run { self.actions.removeValue(forKey: id)?() } }
}

// Only this app's remote-host token is addressed. Verification never calls this store.
enum RemoteToken {
  static func save(_ token: String, host: String) throws {
    let query: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: "com.smithers.remote", kSecAttrAccount: host]
    let value: [CFString: Any] = [kSecValueData: Data(token.utf8), kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
    var status = SecItemUpdate(query as CFDictionary, value as CFDictionary)
    if status == errSecItemNotFound { status = SecItemAdd(query.merging(value) { _, new in new } as CFDictionary, nil) }
    guard status == errSecSuccess else { throw DeviceFailure("The host token could not be saved.") }
  }
  static func load(host: String) -> String? {
    var result: CFTypeRef?
    let query: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: "com.smithers.remote", kSecAttrAccount: host, kSecReturnData: true, kSecMatchLimit: kSecMatchLimitOne]
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess, let data = result as? Data else { return nil }
    return String(data: data, encoding: .utf8)
  }
}
