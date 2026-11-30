import AVFAudio
import WebRTC

/// Configures the WebRTC-owned audio session for a VoIP call and applies output routing.
/// All routing goes through `RTCAudioSession` (which wraps `AVAudioSession`) so WebRTC
/// doesn't fight us on the next route-change notification.
enum AudioSessionController {

    /// Installs the desired category/mode/options as the configuration WebRTC applies when
    /// it activates the session. Call before the mediasoup `Device` starts audio.
    static func configure(voiceProcessing: Bool) {
        let config = RTCAudioSessionConfiguration.webRTC()
        config.category = AVAudioSession.Category.playAndRecord.rawValue
        // .voiceChat engages Apple's hardware echo canceller / NS / AGC.
        config.mode = (voiceProcessing ? AVAudioSession.Mode.voiceChat : AVAudioSession.Mode.default).rawValue
        config.categoryOptions = [.allowBluetooth, .allowBluetoothA2DP, .allowAirPlay]
        RTCAudioSessionConfiguration.setWebRTC(config)
    }

    /// Speaker / earpiece / automatic routing. Connected headphones or Bluetooth always win;
    /// the override only chooses between the built-in receiver and loudspeaker.
    static func applyOutputRoute(_ route: OutputRoute) {
        let session = RTCAudioSession.sharedInstance()
        session.lockForConfiguration()
        defer { session.unlockForConfiguration() }
        let override: AVAudioSession.PortOverride
        switch route {
        case .speaker: override = .speaker
        case .earpiece, .auto: override = .none
        }
        try? session.overrideOutputAudioPort(override)
    }

    /// Requests microphone permission. Returns whether it was granted.
    static func requestMicrophonePermission() async -> Bool {
        await AVAudioApplication.requestRecordPermission()
    }
}
