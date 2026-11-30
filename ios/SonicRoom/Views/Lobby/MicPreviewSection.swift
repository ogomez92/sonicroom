import SwiftUI

/// Lobby section to test your mic before joining: a live level meter plus the send-side gain
/// slider (handy for a quiet mic). The gain persists in `AppSettings`, so it carries into the
/// call. Mirrors the web client's `MicPreview`, minus device pickers (iOS routes inputs itself).
struct MicPreviewSection: View {
    @Environment(AppSettings.self) private var settings
    let monitor: MicLevelMonitor

    var body: some View {
        @Bindable var settings = settings
        Section {
            HStack {
                Button {
                    Task { await toggle() }
                } label: {
                    Label(
                        monitor.isRunning ? "Stop" : "Test microphone",
                        systemImage: monitor.isRunning ? "stop.fill" : "mic.fill")
                }
                .buttonStyle(.bordered)

                ProgressView(value: monitor.level)
                    .tint(monitor.level > 0.9 ? .red : .accentColor)
                    .accessibilityLabel("Microphone level")
                    .accessibilityValue("\(Int(monitor.level * 100)) percent")
            }

            HStack {
                Image(systemName: "mic").foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                Slider(value: $settings.micGain, in: 0...AppSettings.maxMicGain)
                    .onChange(of: settings.micGain) { _, gain in monitor.gain = gain }
                    .accessibilityLabel("Microphone level boost")
                    .accessibilityValue("\(Int(settings.micGain * 100)) percent")
                Image(systemName: "mic.fill").font(.title3).foregroundStyle(.secondary)
                    .accessibilityHidden(true)
            }
        } header: {
            Text("Microphone")
        } footer: {
            if monitor.permissionDenied {
                Text("Microphone access is off. Enable it in Settings to test your mic.")
                    .foregroundStyle(.orange)
            } else if monitor.isRunning {
                Text("Speak normally — aim for the middle of the bar. Boost the level if it stays low.")
            } else {
                Text("Check your mic and set its level before joining.")
            }
        }
        .onAppear { monitor.gain = settings.micGain }
        .onDisappear { monitor.stop() }
    }

    private func toggle() async {
        if monitor.isRunning {
            monitor.stop()
        } else {
            monitor.gain = settings.micGain
            await monitor.start()
        }
    }
}
