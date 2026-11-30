import AVFAudio
import UIKit

/// Announces room activity, mirroring the web client's chat-announcement modes. `voiceOver` posts
/// a VoiceOver announcement (audible only with the screen reader running, the original behaviour);
/// `spoken` reads it aloud via speech synthesis for everyone, mixing into the call's output;
/// `off` stays silent. A thin wrapper so call sites stay readable.
@MainActor
enum Announcer {
    /// Retained so an utterance isn't cut off if the call site returns before it finishes.
    private static let synthesizer = AVSpeechSynthesizer()

    static func announce(_ message: String, mode: ChatAnnounceMode = .voiceOver) {
        guard !message.isEmpty else { return }
        switch mode {
        case .off:
            break
        case .voiceOver:
            UIAccessibility.post(notification: .announcement, argument: message)
        case .spoken:
            synthesizer.speak(AVSpeechUtterance(string: message))
        }
    }
}
