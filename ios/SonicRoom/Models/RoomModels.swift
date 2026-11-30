import Foundation

/// Transport mode a room is currently using. The iOS client pins itself to `.sfu`
/// (it always joins with `disableP2p: true`), but the server still reports the mode
/// and can switch us, so we model both.
enum RoomMode: String, Codable, Sendable {
    case p2p
    case sfu
}

/// The `source` carried by every mediasoup producer. Drives tile type, ducking,
/// mute eligibility and vote-to-kick eligibility — mirrors the web client exactly.
enum MediaSource: String, Codable, Sendable {
    case voice
    case music
    case share
    case file
    case mic

    /// Music-like producers (caster / shared system audio / file streams) are ducked
    /// when a voice is active. Extra mics and voice are never ducked.
    var isDuckable: Bool {
        switch self {
        case .music, .share, .file: return true
        case .voice, .mic: return false
        }
    }
}

/// A media producer belonging to a peer, as announced in the join snapshot or `new-producer`.
struct ProducerInfo: Identifiable, Hashable, Sendable {
    let producerId: String
    var source: MediaSource
    var title: String?

    var id: String { producerId }
}

/// One participant as the UI sees them. Mirrors the web zustand `PeerState`.
struct Peer: Identifiable, Hashable, Sendable {
    let peerId: String
    var displayName: String
    var isSpeaking: Bool = false
    /// Whether this peer has muted their own voice (server-broadcast).
    var isMuted: Bool = false
    /// Listener-side per-peer volume, 0...maxPeerVolume, 1 = unity.
    var volume: Double = 1
    /// A caster / shared-audio / file tile — ducked, non-votable.
    var isMusic: Bool = false
    /// An extra-mic tile — voice-like, NOT ducked, non-votable.
    var isMicStream: Bool = false
    /// Running vote-to-kick tally against this peer.
    var kickVotes: Int = 0
    /// Whether *we* have voted to kick this peer.
    var iVotedKick: Bool = false
    /// Listener-only mute of this specific peer (client-only, never signaled).
    var localMuted: Bool = false

    var id: String { peerId }

    /// A peer counts toward the vote-to-kick quorum only if they're a human voice peer.
    var isVotable: Bool { !isMusic && !isMicStream }

    static let maxPeerVolume: Double = 4
}

/// A pending knock-to-join request shown to participants of a public room.
struct JoinRequest: Identifiable, Hashable, Sendable {
    let id: String
    let displayName: String
}

/// A chat entry. `kind` distinguishes wire messages from locally-synthesised
/// system / join / leave timeline entries (which never go over the socket).
struct ChatMessage: Identifiable, Hashable, Sendable {
    enum Kind: String, Sendable {
        case message
        case system
        case join
        case leave
    }

    let id: String
    var sender: String
    var text: String
    var timestamp: Date
    var kind: Kind = .message
}

/// Output route the user has chosen. `.auto` lets connected accessories (headphones,
/// Bluetooth) win and otherwise routes to the default for the audio session mode.
enum OutputRoute: String, Codable, CaseIterable, Sendable {
    case auto
    case speaker
    case earpiece

    var label: String {
        switch self {
        case .auto: return "Automatic"
        case .speaker: return "Speaker"
        case .earpiece: return "Earpiece"
        }
    }

    var systemImage: String {
        switch self {
        case .auto: return "wave.3.right"
        case .speaker: return "speaker.wave.2.fill"
        case .earpiece: return "ear.fill"
        }
    }
}

/// The UI language. `system` follows the device; the others force a language in-app (no
/// restart), mirroring the web client's language picker. The native name is shown in the picker.
enum AppLanguage: String, CaseIterable, Sendable {
    case system
    case english
    case spanish
    case french

    /// BCP-47 identifier to drive `environment(\.locale)`, or nil to follow the device.
    var localeIdentifier: String? {
        switch self {
        case .system: return nil
        case .english: return "en"
        case .spanish: return "es"
        case .french: return "fr"
        }
    }

    /// Picker label. "System" is localized via the catalog; the language names stay native.
    var label: String {
        switch self {
        case .system: return "System"
        case .english: return "English"
        case .spanish: return "Español"
        case .french: return "Français"
        }
    }
}

/// How incoming room activity (chat messages and join/leave/system events) is announced.
/// Mirrors the web client's chat-announcement modes. `voiceOver` posts a VoiceOver announcement
/// (audible only with the screen reader on, as before); `spoken` reads it aloud via speech
/// synthesis for everyone; `off` stays silent.
enum ChatAnnounceMode: String, Codable, CaseIterable, Sendable {
    case off
    case voiceOver
    case spoken

    var label: String {
        switch self {
        case .off: return "Off"
        case .voiceOver: return "VoiceOver"
        case .spoken: return "Speak aloud"
        }
    }
}
