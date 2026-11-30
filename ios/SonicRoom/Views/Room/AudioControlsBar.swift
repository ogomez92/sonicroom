import SwiftUI

/// Bottom control bar: mute, deafen, output route, ducking, chat, leave.
struct AudioControlsBar: View {
    @Bindable var session: RoomSession
    @Binding var showChat: Bool
    var onLeave: () -> Void

    @Environment(AppSettings.self) private var settings

    var body: some View {
        VStack(spacing: 12) {
            Divider()
            HStack(spacing: 20) {
                if session.hasMic {
                    controlButton(
                        session.isMuted ? "Unmute" : "Mute",
                        systemImage: session.isMuted ? "mic.slash.fill" : "mic.fill",
                        tint: session.isMuted ? .red : .primary,
                        action: session.toggleMute)
                }

                controlButton(
                    session.isDeafened ? "Undeafen" : "Deafen",
                    systemImage: session.isDeafened ? "speaker.slash.fill" : "headphones",
                    tint: session.isDeafened ? .red : .primary,
                    action: session.toggleDeafen)

                outputRouteMenu

                controlButton(
                    "Ducking",
                    systemImage: session.duckingEnabled ? "music.note" : "music.note.list",
                    tint: session.duckingEnabled ? .accentColor : .secondary,
                    action: session.toggleDucking)

                controlButton("Chat", systemImage: "bubble.left.and.bubble.right.fill") {
                    showChat = true
                }

                BroadcastShareButton()

                controlButton("Leave", systemImage: "phone.down.fill", tint: .red, action: onLeave)
            }
            .padding(.bottom, 8)
        }
    }

    private var outputRouteMenu: some View {
        Menu {
            Picker("Output", selection: Binding(
                get: { settings.preferredOutput },
                set: { session.setOutputRoute($0) })
            ) {
                ForEach(OutputRoute.allCases, id: \.self) { route in
                    Label(LocalizedStringKey(route.label), systemImage: route.systemImage).tag(route)
                }
            }
        } label: {
            controlLabel("Output", systemImage: settings.preferredOutput.systemImage, tint: .primary)
        }
    }

    private func controlButton(
        _ title: String, systemImage: String, tint: Color = .primary, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) { controlLabel(title, systemImage: systemImage, tint: tint) }
    }

    private func controlLabel(_ title: String, systemImage: String, tint: Color) -> some View {
        let key = LocalizedStringKey(title)
        return VStack(spacing: 4) {
            Image(systemName: systemImage).font(.title3)
            Text(key).font(.caption2)
        }
        .foregroundStyle(tint)
        .frame(minWidth: 44)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(key)
    }
}
