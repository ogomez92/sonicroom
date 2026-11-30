import AVFAudio
import Observation
import os

/// Drives the lobby's "Test microphone" meter: taps the input node, computes the RMS level of
/// each buffer, and publishes a smoothed 0...1 value (already scaled by the send-side gain) for a
/// `ProgressView`. The native analogue of the web client's `MicPreview` analyser loop. It runs
/// only in the lobby, before a call — it activates its own `AVAudioSession` and deactivates it on
/// `stop()` so the room's WebRTC-owned session starts clean.
@MainActor
@Observable
final class MicLevelMonitor {
    private(set) var isRunning = false
    private(set) var permissionDenied = false
    /// Smoothed meter level, 0...1, scaled by `gain` — mirrors the web meter (~rms 0.25 fills it).
    private(set) var level: Double = 0
    /// Send-side gain to preview; set from the gain slider so the meter reflects what peers hear.
    var gain: Double = 1

    private let engine = AVAudioEngine()
    /// Latest raw RMS, written on the audio thread and read on the main display loop.
    private let rawLevel = OSAllocatedUnfairLock<Double>(initialState: 0)
    private var displayTask: Task<Void, Never>?

    /// Start metering. Requests mic permission on first use; a denial sets `permissionDenied`.
    func start() async {
        guard !isRunning else { return }
        guard await AVAudioApplication.requestRecordPermission() else {
            permissionDenied = true
            return
        }
        permissionDenied = false
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord, options: [.allowBluetooth, .defaultToSpeaker])
            try session.setActive(true)

            let input = engine.inputNode
            let lock = rawLevel
            input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0)) { @Sendable buffer, _ in
                guard let channel = buffer.floatChannelData?[0] else { return }
                let count = Int(buffer.frameLength)
                guard count > 0 else { return }
                var sum: Float = 0
                for frame in 0..<count {
                    let sample = channel[frame]
                    sum += sample * sample
                }
                let value = Double((sum / Float(count)).squareRoot())
                lock.withLock { $0 = value }
            }
            engine.prepare()
            try engine.start()
            isRunning = true
            startDisplayLoop()
        } catch {
            stop()
        }
    }

    func stop() {
        displayTask?.cancel()
        displayTask = nil
        if isRunning {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
        isRunning = false
        level = 0
    }

    /// Poll the raw RMS off the audio thread ~20×/s and ease the published level toward it.
    private func startDisplayLoop() {
        displayTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                let scaled = min(1, self.rawLevel.withLock { $0 } * 4 * self.gain)
                self.level = self.level * 0.6 + scaled * 0.4
                try? await Task.sleep(for: .milliseconds(50))
            }
        }
    }
}
