// SpeechAnalyzer consumes converted microphone buffers on supported systems. Older systems use the device-only recognizer.
import Foundation
@preconcurrency import AVFoundation
import Speech
import SmithersKit

@MainActor final class SpeechCallbacks {
  let heard: (Heard) -> Void, level: (Float) -> Void, ended: (String?) -> Void
  init(_ heard: @escaping (Heard) -> Void, _ level: @escaping (Float) -> Void, _ ended: @escaping (String?) -> Void) { self.heard = heard; self.level = level; self.ended = ended }
}
@MainActor final class SoundDelivery {
  let frame: (Data) -> Void
  init(_ frame: @escaping (Data) -> Void) { self.frame = frame }
}

@available(macOS 26.0, iOS 26.0, *)
@MainActor final class AnalyzerSpeech: SmithersKit.Speech {
  private let fallback = DeviceSpeech()
  private let engine = AVAudioEngine()
  private var analyzer: SpeechAnalyzer?
  private var input: AsyncStream<AnalyzerInput>.Continuation?
  private var task: Task<Void, Never>?, results: Task<Void, Never>?
  private var tapped = false
  var unavailable: String? { SpeechTranscriber.isAvailable ? nil : fallback.unavailable }
  func listen(heard: @escaping (Heard) -> Void, level: @escaping (Float) -> Void, ended: @escaping (String?) -> Void) {
    stop()
    let callbacks = SpeechCallbacks(heard, level, ended)
    task = Task {
      guard SpeechTranscriber.isAvailable, let locale = await SpeechTranscriber.supportedLocale(equivalentTo: .current) else { fallback.listen(heard: heard, level: level, ended: ended); return }
      guard await AVCaptureDevice.requestAccess(for: .audio), !Task.isCancelled else { callbacks.ended("Allow microphone access to speak."); return }
      do {
        let transcriber = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
        if let assets = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) { try await assets.downloadAndInstall() }
        guard !Task.isCancelled else { return }
        #if os(iOS)
        try AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothHFP]); try AVAudioSession.sharedInstance().setActive(true)
        #endif
        let node = engine.inputNode; try node.setVoiceProcessingEnabled(true)
        let source = node.outputFormat(forBus: 0)
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber], considering: source), let converter = AVAudioConverter(from: source, to: format) else { throw DeviceFailure("The microphone format is not supported.") }
        let analyzer = SpeechAnalyzer(modules: [transcriber]); self.analyzer = analyzer
        let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream(bufferingPolicy: .bufferingNewest(24)); input = continuation
        results = Task {
          var finalWords = ""
          do { for try await result in transcriber.results {
            let words = String(result.text.characters)
            callbacks.heard(Heard(text: finalWords + words, final: result.isFinal))
            if result.isFinal { finalWords += words }
          } } catch { if !Task.isCancelled { callbacks.ended(error.localizedDescription) } }
        }
        node.installTap(onBus: 0, bufferSize: 1024, format: source) { @Sendable buffer, _ in
          let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * format.sampleRate / source.sampleRate) + 8)
          guard let converted = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return }
          nonisolated(unsafe) var supplied = false, given = buffer
          converter.convert(to: converted, error: nil) { _, status in if supplied { status.pointee = .noDataNow; return nil }; supplied = true; status.pointee = .haveData; return given }
          continuation.yield(AnalyzerInput(buffer: converted))
          let count = Int(buffer.frameLength), samples = buffer.floatChannelData?[0]
          let rms: Float = count == 0 || samples == nil ? 0 : sqrt((0..<count).reduce(Float(0)) { $0 + samples![$1] * samples![$1] } / Float(count))
          Task { @MainActor in callbacks.level(min(1, rms * 8)) }
        }
        tapped = true; engine.prepare(); try engine.start(); try await analyzer.start(inputSequence: stream)
      } catch { stop(); callbacks.ended(error.localizedDescription) }
    }
  }
  func stop() {
    task?.cancel(); task = nil; fallback.stop()
    if tapped { engine.stop(); engine.inputNode.removeTap(onBus: 0); tapped = false }
    input?.finish(); input = nil
    if let analyzer { Task { try? await analyzer.finalizeAndFinishThroughEndOfInput() } }; analyzer = nil
  }
  func speak(_ text: String, done: @escaping () -> Void) { fallback.speak(text, done: done) }
  func hush() { fallback.hush() }
}
