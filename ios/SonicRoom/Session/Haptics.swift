import UIKit

/// Thin wrapper over haptic feedback for room events. A new chat message gives a light tap so it's
/// noticeable without looking at the screen — paired with the VoiceOver announcement and chime in
/// `RoomSession`. A wrapper so call sites stay readable and the generator is reused.
@MainActor
enum Haptics {
    private static let impact = UIImpactFeedbackGenerator(style: .medium)

    /// A single tap for an incoming chat message.
    static func messageReceived() {
        impact.impactOccurred()
    }
}
