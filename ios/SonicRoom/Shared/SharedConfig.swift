import Foundation

/// The room context the broadcast extension needs to join and produce a `share` track.
/// The main app writes it (via the App Group) whenever it is in a room; the extension
/// reads the latest snapshot when a system-audio broadcast starts. Plain `Codable` over a
/// single `UserDefaults` key keeps the two processes in sync without a live channel.
struct SharedRoomConfig: Codable, Sendable {
    var instanceURL: String
    var roomName: String
    var displayName: String
    /// Persisted per-room admission token, so the extension's separate peer reuses the
    /// main app's admission and skips knock-to-join in public rooms.
    var joinToken: String?
    var isPublic: Bool
    /// Bumped each time the main app joins, so the extension can tell a stale config from a
    /// live one (and the main app can clear it on leave by writing `active: false`).
    var active: Bool
}

enum SharedConfig {
    static let appGroup = "group.com.oriolgomez.sonicroom"
    private static let key = "sonicroom.shared.roomConfig"

    private static var defaults: UserDefaults? { UserDefaults(suiteName: appGroup) }

    static func write(_ config: SharedRoomConfig) {
        guard let data = try? JSONEncoder().encode(config) else { return }
        defaults?.set(data, forKey: key)
    }

    static func read() -> SharedRoomConfig? {
        guard let data = defaults?.data(forKey: key),
            let config = try? JSONDecoder().decode(SharedRoomConfig.self, from: data)
        else { return nil }
        return config
    }

    /// Marks the room as no longer active without dropping the rest (so a broadcast that
    /// outlives the call ends cleanly).
    static func markInactive() {
        guard var config = read() else { return }
        config.active = false
        write(config)
    }
}
