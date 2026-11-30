import SwiftUI

/// Scrollable grid of participant tiles (self first, then peers).
struct ParticipantGrid: View {
    @Bindable var session: RoomSession

    private let columns = [GridItem(.adaptive(minimum: 150), spacing: 12)]

    var body: some View {
        ScrollView {
            LazyVGrid(columns: columns, spacing: 12) {
                SelfTile(session: session)
                ForEach(session.peers) { peer in
                    ParticipantCard(peer: peer, session: session)
                }
            }
            .padding()
        }
    }
}

/// The local user's tile.
private struct SelfTile: View {
    let session: RoomSession
    @Environment(\.locale) private var locale

    var body: some View {
        TileChrome(
            name: String(localized: "\(session.displayName) (you)", locale: locale),
            systemImage: session.hasMic ? (session.isMuted ? "mic.slash.fill" : "mic.fill") : "ear.fill",
            tint: session.isMuted ? .secondary : .green,
            subtitle: session.isDeafened ? "Deafened" : nil,
            statusLabel: session.hasMic
                ? (session.isMuted ? "Microphone muted" : "Microphone on")
                : "Listening only")
    }
}

/// A remote participant with per-listener volume, local mute, and vote-to-kick.
struct ParticipantCard: View {
    let peer: Peer
    @Bindable var session: RoomSession

    var body: some View {
        VStack(spacing: 8) {
            TileChrome(
                name: peer.displayName,
                systemImage: icon,
                tint: peer.isMusic ? .purple : (peer.isMuted ? .secondary : .green),
                subtitle: peer.isMicStream ? "Mic" : (peer.isMusic ? "Music" : nil),
                statusLabel: peerStatusLabel)

            HStack(spacing: 6) {
                Button {
                    session.toggleLocalMute(peerId: peer.peerId)
                } label: {
                    Image(systemName: peer.localMuted ? "speaker.slash.fill" : "speaker.wave.1.fill")
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(peer.localMuted
                    ? "Unmute \(peer.displayName) for you"
                    : "Mute \(peer.displayName) for you")
                Slider(
                    value: Binding(
                        get: { peer.volume },
                        set: { session.setPeerVolume($0, peerId: peer.peerId) }),
                    in: 0...Peer.maxPeerVolume)
                    .disabled(peer.localMuted)
                    .accessibilityLabel("\(peer.displayName) volume")
                    .accessibilityValue("\(Int(peer.volume * 100)) percent")
            }

            if session.canVoteToKick, peer.isVotable {
                Button {
                    session.voteKick(peerId: peer.peerId)
                } label: {
                    Label(
                        peer.kickVotes > 0 ? "Kick (\(peer.kickVotes))" : "Kick",
                        systemImage: "hand.thumbsdown")
                        .font(.caption)
                }
                .buttonStyle(.bordered)
                .tint(peer.iVotedKick ? .red : .secondary)
                .accessibilityValue(peer.iVotedKick ? "Voted" : "Not voted")
            }
        }
        .padding(10)
        .background(.fill.tertiary, in: .rect(cornerRadius: 16))
    }

    private var icon: String {
        if peer.isMusic { return "music.note" }
        if peer.isMicStream { return "mic.badge.plus" }
        return peer.isMuted ? "mic.slash.fill" : "waveform"
    }

    private var peerStatusLabel: LocalizedStringKey {
        if peer.isMusic { return "Playing music" }
        if peer.isMicStream { return "Extra microphone" }
        return peer.isMuted ? "Muted" : "Speaking"
    }
}

/// Shared tile header (avatar circle + name). `name` is shown verbatim (it's a display name);
/// `subtitle` is a localizable key ("Music" / "Mic" / "Deafened").
struct TileChrome: View {
    let name: String
    let systemImage: String
    var tint: Color = .green
    var subtitle: LocalizedStringKey?
    /// Spoken description of the avatar icon's state (e.g. "Muted"). The icon is decorative
    /// without one, so it's hidden from VoiceOver; with one it's read as part of the tile.
    var statusLabel: LocalizedStringKey?

    var body: some View {
        VStack(spacing: 6) {
            Image(systemName: systemImage)
                .font(.title2)
                .foregroundStyle(.white)
                .frame(width: 56, height: 56)
                .background(tint.gradient, in: .circle)
                .accessibilityLabel(statusLabel ?? "")
                .accessibilityHidden(statusLabel == nil)
            Text(verbatim: name)
                .font(.subheadline.bold())
                .lineLimit(1)
            if let subtitle {
                Text(subtitle).font(.caption2).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
    }
}
