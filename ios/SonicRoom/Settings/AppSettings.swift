import Foundation
import Observation

/// App-wide, persisted user preferences. Unlike the web client (which is hard-wired to
/// the origin that served it), the native app must let the user point at any SonicRoom
/// instance — so the server URL lives here alongside audio preferences.
@Observable
@MainActor
final class AppSettings {
    /// Base URL of the SonicRoom instance, e.g. `https://sonic.example.com`.
    /// Socket.IO connects to this origin and all `/api` calls are resolved against it.
    var instanceURLString: String {
        didSet { defaults.set(instanceURLString, forKey: Keys.instanceURL) }
    }

    /// Remembered display name, carried into the lobby.
    var displayName: String {
        didSet { defaults.set(displayName, forKey: Keys.displayName) }
    }

    /// Last room the user joined, pre-filled in the lobby so they can quickly rejoin.
    var lastRoomName: String {
        didSet { defaults.set(lastRoomName, forKey: Keys.lastRoomName) }
    }

    /// Hi-fi voice: capture the mic in **stereo** and send a richer ~128 kbps stereo Opus stream
    /// (via a custom `StereoAudioDevice` ADM + `opusStereo`), instead of the mono default. Read at
    /// call start. Implies voice processing off (echo cancellation / NS / AGC are mono-only), so
    /// it's best with headphones. Device-only — the simulator has no real stereo input.
    var hifiVoice: Bool {
        didSet { defaults.set(hifiVoice, forKey: Keys.hifiVoice) }
    }

    /// Apple voice-processing (echo cancellation / noise suppression / AGC). Default on.
    var voiceProcessing: Bool {
        didSet { defaults.set(voiceProcessing, forKey: Keys.voiceProcessing) }
    }

    /// Preferred audio output route.
    var preferredOutput: OutputRoute {
        didSet { defaults.set(preferredOutput.rawValue, forKey: Keys.preferredOutput) }
    }

    /// Persisted outgoing mic gain, 0...maxMicGain, 1 = unity.
    var micGain: Double {
        didSet { defaults.set(micGain, forKey: Keys.micGain) }
    }

    /// Play short notification sounds for room events (join/leave/mute/chat/knock). Default on.
    var soundCues: Bool {
        didSet { defaults.set(soundCues, forKey: Keys.soundCues) }
    }

    /// How chat and room events are announced (off / VoiceOver / spoken aloud). Default VoiceOver.
    var chatAnnounce: ChatAnnounceMode {
        didSet { defaults.set(chatAnnounce.rawValue, forKey: Keys.chatAnnounce) }
    }

    /// UI language; `system` follows the device. Drives `environment(\.locale)` app-wide.
    var appLanguage: AppLanguage {
        didSet { defaults.set(appLanguage.rawValue, forKey: Keys.appLanguage) }
    }

    /// The locale for the chosen language — applied to the view tree and to localized strings
    /// resolved outside SwiftUI (announcements, failure messages).
    var locale: Locale {
        guard let identifier = appLanguage.localeIdentifier else { return .autoupdatingCurrent }
        return Locale(identifier: identifier)
    }

    static let maxMicGain: Double = 4

    private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        instanceURLString = defaults.string(forKey: Keys.instanceURL) ?? ""
        displayName = defaults.string(forKey: Keys.displayName) ?? ""
        lastRoomName = defaults.string(forKey: Keys.lastRoomName) ?? ""
        hifiVoice = defaults.bool(forKey: Keys.hifiVoice) // default false
        voiceProcessing = defaults.object(forKey: Keys.voiceProcessing) as? Bool ?? true // default on
        preferredOutput = (defaults.string(forKey: Keys.preferredOutput))
            .flatMap(OutputRoute.init(rawValue:)) ?? .auto
        micGain = defaults.object(forKey: Keys.micGain) as? Double ?? 1
        soundCues = defaults.object(forKey: Keys.soundCues) as? Bool ?? true // default on
        chatAnnounce = (defaults.string(forKey: Keys.chatAnnounce))
            .flatMap(ChatAnnounceMode.init(rawValue:)) ?? .voiceOver
        appLanguage = (defaults.string(forKey: Keys.appLanguage))
            .flatMap(AppLanguage.init(rawValue:)) ?? .system
    }

    /// The validated instance base URL, or nil if not yet configured / malformed.
    var instanceURL: URL? {
        let trimmed = instanceURLString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let withScheme = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
        guard let url = URL(string: withScheme), url.host != nil else { return nil }
        return url
    }

    var isInstanceConfigured: Bool { instanceURL != nil }

    private enum Keys {
        static let instanceURL = "sonicroom.instanceURL"
        static let displayName = "sonicroom.displayName"
        static let lastRoomName = "sonicroom.lastRoomName"
        static let hifiVoice = "sonicroom.hifiVoice"
        static let voiceProcessing = "sonicroom.voiceProcessing"
        static let preferredOutput = "sonicroom.preferredOutput"
        static let micGain = "sonicroom.micGain"
        static let soundCues = "sonicroom.soundCues"
        static let chatAnnounce = "sonicroom.chatAnnounce"
        static let appLanguage = "sonicroom.appLanguage"
    }
}
