import ReplayKit
import SwiftUI
import UIKit

/// In-call control that opens the system broadcast picker for SonicRoom's broadcast upload
/// extension. Starting a broadcast captures **all system audio** and the extension produces
/// it as a stereo `share` track. Styled to sit alongside the other `AudioControlsBar`
/// buttons (icon + caption).
struct BroadcastShareButton: View {
    var body: some View {
        VStack(spacing: 4) {
            BroadcastPickerRepresentable()
                .frame(width: 28, height: 28)
            Text("Share audio").font(.caption2)
        }
        .foregroundStyle(.primary)
        .frame(minWidth: 44)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Share system audio")
        .accessibilityHint("Broadcasts your device audio into the call")
    }
}

/// Wraps `RPSystemBroadcastPickerView`, pinned to our extension so the picker shows only
/// SonicRoom and a single tap starts/stops the broadcast.
private struct BroadcastPickerRepresentable: UIViewRepresentable {
    func makeUIView(context: Context) -> RPSystemBroadcastPickerView {
        let picker = RPSystemBroadcastPickerView(
            frame: CGRect(x: 0, y: 0, width: 28, height: 28))
        picker.preferredExtension = "com.oriolgomez.sonicroom.broadcast"
        picker.showsMicrophoneButton = false
        // Match the bar's monochrome glyph tint.
        for case let button as UIButton in picker.subviews {
            button.imageView?.tintColor = UIColor.label
        }
        return picker
    }

    func updateUIView(_ uiView: RPSystemBroadcastPickerView, context: Context) {}
}
