import AVFAudio
import OSLog

/// Diagnostic observer for the main app's audio session. Filter Console.app on subsystem
/// `com.oriolgomez.sonicroom` / category `audio-session` to see what happens to the mic when a
/// ReplayKit system-audio broadcast starts — the suspected cause of the mic dropping out while
/// only the share stays live. Logs interruptions, route changes and media-services resets.
final class AudioSessionLogger {

    private let log = Logger(subsystem: "com.oriolgomez.sonicroom", category: "audio-session")

    init() {
        let center = NotificationCenter.default
        center.addObserver(
            self, selector: #selector(interruption(_:)),
            name: AVAudioSession.interruptionNotification, object: nil)
        center.addObserver(
            self, selector: #selector(routeChange(_:)),
            name: AVAudioSession.routeChangeNotification, object: nil)
        center.addObserver(
            self, selector: #selector(mediaReset(_:)),
            name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
        log.log("observing audio-session events")
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    @objc private func interruption(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
            let type = AVAudioSession.InterruptionType(rawValue: raw)
        else { return }
        let session = AVAudioSession.sharedInstance()
        let inputs = session.currentRoute.inputs.map(\.portType.rawValue).joined(separator: ",")
        switch type {
        case .began:
            log.error("interruption BEGAN — mic input likely lost (inputs now: \(inputs, privacy: .public))")
        case .ended:
            let options: AVAudioSession.InterruptionOptions
            if let optRaw = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt {
                options = AVAudioSession.InterruptionOptions(rawValue: optRaw)
            } else {
                options = []
            }
            let shouldResume = options.contains(.shouldResume)
            log.log("interruption ENDED — shouldResume=\(shouldResume) (inputs: \(inputs, privacy: .public))")
        @unknown default:
            break
        }
    }

    @objc private func routeChange(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
            let reason = AVAudioSession.RouteChangeReason(rawValue: raw)
        else { return }
        let session = AVAudioSession.sharedInstance()
        let inputs = session.currentRoute.inputs.map(\.portType.rawValue).joined(separator: ",")
        let outputs = session.currentRoute.outputs.map(\.portType.rawValue).joined(separator: ",")
        let io = "in=[\(inputs)] out=[\(outputs)] cat=\(session.category.rawValue)"
        log.log("route change: reason=\(raw) \(io, privacy: .public)")
        _ = reason
    }

    @objc private func mediaReset(_ note: Notification) {
        log.error("media services were RESET — the whole audio stack must be rebuilt")
    }
}
