import SwiftUI

/// The live room. Switches on the session phase and hosts the participant grid, audio
/// controls, chat, and the knock-to-join modal.
struct RoomView: View {
    @Bindable var session: RoomSession
    var onLeave: () -> Void

    @State private var showChat = false
    @State private var started = false

    var body: some View {
        NavigationStack {
            content
                .navigationTitle(session.roomName)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { toolbarContent }
                .sheet(isPresented: $showChat) {
                    ChatView(session: session)
                        .presentationDetents([.medium, .large])
                }
                .overlay(alignment: .top) {
                    if let request = session.joinRequests.first {
                        JoinRequestBanner(request: request, session: session)
                    }
                }
        }
        .task {
            guard !started else { return }
            started = true
            session.start()
        }
    }

    @ViewBuilder private var content: some View {
        switch session.phase {
        case .connecting:
            statusView("Connecting…", systemImage: "antenna.radiowaves.left.and.right",
                       showSpinner: true)
        case .awaitingApproval:
            statusView("Waiting for someone to let you in…", systemImage: "hand.raised.fill",
                       showSpinner: true)
        case .failed(let message):
            statusView(message, systemImage: "exclamationmark.triangle.fill", isError: true)
        case .kicked:
            statusView("You were removed from this room.", systemImage: "person.fill.xmark",
                       isError: true)
        case .joined:
            joinedView
        }
    }

    private var joinedView: some View {
        VStack(spacing: 0) {
            if session.isRecording || session.isStreaming || !session.hasMic {
                StatusBadgesRow(session: session)
            }
            ParticipantGrid(session: session)
            AudioControlsBar(session: session, showChat: $showChat, onLeave: leave)
        }
    }

    private func statusView(
        _ text: String, systemImage: String, showSpinner: Bool = false, isError: Bool = false
    ) -> some View {
        VStack(spacing: 20) {
            Image(systemName: systemImage)
                .font(.system(size: 52))
                .foregroundStyle(isError ? AnyShapeStyle(.red) : AnyShapeStyle(.tint))
                .accessibilityHidden(true)
            // Wrap so the static phase strings localize; a server-supplied message falls back verbatim.
            Text(LocalizedStringKey(text))
                .font(.headline)
                .multilineTextAlignment(.center)
                .accessibilityAddTraits(.isStaticText)
            if showSpinner { ProgressView() }
            if isError || session.phase == .awaitingApproval {
                Button("Leave", action: leave).buttonStyle(.bordered)
            }
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    @ToolbarContentBuilder private var toolbarContent: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            Button("Leave", systemImage: "xmark", action: leave)
                .keyboardShortcut(.cancelAction)
        }
        ToolbarItem(placement: .topBarTrailing) {
            Label("\(session.mode == .sfu ? "SFU" : "P2P") · \(session.peers.count + 1)",
                  systemImage: "person.2.fill")
                .labelStyle(.titleAndIcon)
                .font(.caption)
                .foregroundStyle(.secondary)
                .accessibilityLabel("\(session.peers.count + 1) in room")
        }
    }

    private func leave() {
        session.leave()
        onLeave()
    }
}

/// REC / LIVE / listen-only badges.
private struct StatusBadgesRow: View {
    let session: RoomSession

    var body: some View {
        HStack(spacing: 8) {
            if session.isRecording {
                badge("REC", color: .red, systemImage: "record.circle", label: "Recording in progress")
            }
            if session.isStreaming {
                badge("LIVE", color: .purple, systemImage: "dot.radiowaves.left.and.right",
                      label: "Live streaming")
            }
            if !session.hasMic {
                badge("Listening", color: .gray, systemImage: "ear", label: "Listening only, no microphone")
            }
            Spacer()
        }
        .padding(.horizontal)
        .padding(.top, 8)
    }

    private func badge(
        _ text: String, color: Color, systemImage: String, label: LocalizedStringKey
    ) -> some View {
        Label(LocalizedStringKey(text), systemImage: systemImage)
            .font(.caption.bold())
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(color.opacity(0.15), in: .capsule)
            .foregroundStyle(color)
            .accessibilityLabel(label)
    }
}
