import Foundation
import Observation

enum RoomPhase: Equatable {
    case connecting
    case awaitingApproval
    case joined
    case failed(String)
    case kicked
}

/// Drives one room: owns the signaling client and media engine, mirrors server state into
/// observable properties the SwiftUI room binds to, and translates UI intents into protocol
/// calls. The native analogue of the web client's zustand store + `useMediasoup` hook.
@Observable
@MainActor
final class RoomSession {
    // Identity / lifecycle
    private(set) var phase: RoomPhase = .connecting
    let roomName: String
    let displayName: String
    private(set) var mode: RoomMode = .sfu
    private(set) var isPublic: Bool
    private(set) var hasMic = false

    // Participants & chat
    private(set) var peers: [Peer] = []
    private(set) var messages: [ChatMessage] = []
    private(set) var joinRequests: [JoinRequest] = []

    // Local controls
    private(set) var isMuted = false
    private(set) var isDeafened = false
    private(set) var duckingEnabled = true
    private(set) var voiceActive = false

    // Room-wide status (display only in v1)
    private(set) var isRecording = false
    private(set) var isStreaming = false

    /// Whether vote-to-kick is available (public room with 3+ votable humans, counting self).
    var votableCount: Int { peers.filter(\.isVotable).count + 1 }
    var canVoteToKick: Bool { isPublic && votableCount >= 3 }

    private let settings: AppSettings
    private let wantsMic: Bool
    private let soundCues = SoundCues()
    /// DIAGNOSTIC: logs audio-session interruptions/route changes to pin down why the mic drops
    /// when a system-audio broadcast starts. See `AudioSessionLogger`.
    private let audioSessionLogger = AudioSessionLogger()
    private var signaling: SignalingClient?
    private var adapter: SignalingMediaAdapter?
    private var mediaEngine: MediaEngine?
    private var joinParams: JoinParams?
    /// producerId -> (owning peer, media source); used for consume cleanup.
    private var producerOwners: [String: (peerId: String, source: MediaSource)] = [:]
    private var hasJoinedOnce = false

    /// This device's own system-audio broadcast joins as a *separate* peer (see the broadcast
    /// extension). We must NOT consume it back, or our speaker plays the share, ReplayKit
    /// re-captures it, and it feeds back into a loop. The share peer's display name is
    /// deterministic, so we recognise our own and skip it.
    private var ownSharePeerId: String?
    private var ownShareDisplayName: String { "\(displayName) (audio share)" }
    private func isOwnSharePeer(_ peerId: String) -> Bool {
        peerId == ownSharePeerId || peer(peerId)?.displayName == ownShareDisplayName
    }

    init(roomName: String, isPublic: Bool, wantsMic: Bool = true, settings: AppSettings) {
        self.roomName = roomName
        self.isPublic = isPublic
        self.wantsMic = wantsMic
        self.settings = settings
        self.displayName = settings.displayName.isEmpty ? "Guest" : settings.displayName
    }

    // MARK: - Lifecycle

    func start() {
        guard let url = settings.instanceURL else {
            phase = .failed(loc("No SonicRoom instance is configured. Add one in Settings."))
            return
        }
        let client = SignalingClient(instanceURL: url)
        client.delegate = self
        let adapter = SignalingMediaAdapter(client)
        self.signaling = client
        self.adapter = adapter
        self.joinParams = JoinParams(
            roomName: roomName,
            displayName: displayName,
            isPublic: isPublic,
            joinToken: Self.joinToken(forRoom: roomName))
        client.connect()
    }

    func leave() {
        soundCues.stop()
        mediaEngine?.stop()
        mediaEngine = nil
        signaling?.disconnect()
        signaling = nil
        SharedConfig.markInactive()
    }

    /// Mirrors the room context into the App Group so the broadcast extension can join and
    /// produce the system-audio `share` track. Refreshed on (re)join; cleared on leave.
    private func publishSharedConfig() {
        guard let instance = settings.instanceURL?.absoluteString else { return }
        SharedConfig.write(
            SharedRoomConfig(
                instanceURL: instance,
                roomName: roomName,
                displayName: displayName,
                joinToken: Self.joinToken(forRoom: roomName),
                isPublic: isPublic,
                active: true))
    }

    // MARK: - UI intents

    func sendChat(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let signaling else { return }
        Task { _ = try? await signaling.sendChat(text: trimmed) }
    }

    func toggleMute() {
        guard hasMic else { return }
        isMuted.toggle()
        mediaEngine?.setVoiceProducerPaused(isMuted)
        cue(isMuted ? .mute : .unmute)
        let muted = isMuted
        Task { try? await (muted ? signaling?.pauseVoiceProducer() : signaling?.resumeVoiceProducer()) }
    }

    func toggleDeafen() {
        isDeafened.toggle()
        mediaEngine?.setDeafened(isDeafened)
    }

    func toggleDucking() {
        let next = !duckingEnabled
        Task { try? await signaling?.setDucking(enabled: next) }
    }

    func setPeerVolume(_ volume: Double, peerId: String) {
        updatePeer(peerId) { $0.volume = volume }
        applyListenerVolume(forPeer: peerId)
    }

    func toggleLocalMute(peerId: String) {
        updatePeer(peerId) { $0.localMuted.toggle() }
        applyListenerVolume(forPeer: peerId)
    }

    func voteKick(peerId: String) {
        guard let peer = peer(peerId) else { return }
        let next = !peer.iVotedKick
        updatePeer(peerId) { $0.iVotedKick = next }
        Task { try? await signaling?.voteKick(targetId: peerId, vote: next) }
    }

    func decideJoinRequest(_ requestId: String, allow: Bool) {
        Task { try? await signaling?.decideJoin(requestId: requestId, allow: allow) }
    }

    func setMicGain(_ gain: Double) {
        settings.micGain = gain
        mediaEngine?.setMicGain(gain)
    }

    func setOutputRoute(_ route: OutputRoute) {
        settings.preferredOutput = route
        AudioSessionController.applyOutputRoute(route)
    }

    // MARK: - Join + media setup

    private func performJoin() {
        guard let signaling, let joinParams else { return }
        phase = .connecting
        Task {
            do {
                let result = try await signaling.join(joinParams)
                switch result {
                case .pending:
                    phase = .awaitingApproval
                case .rejected(let code):
                    phase = .failed(message(forRejection: code))
                case .joined(let snapshot):
                    await applySnapshotAndStartMedia(snapshot)
                }
            } catch {
                phase = .failed(error.localizedDescription)
            }
        }
    }

    private func applySnapshotAndStartMedia(_ snapshot: JoinSnapshot) async {
        mode = snapshot.mode
        isPublic = snapshot.isPublic
        duckingEnabled = snapshot.duckingEnabled
        voiceActive = snapshot.voiceActive
        isRecording = snapshot.recording != nil
        isStreaming = snapshot.streaming
        messages = snapshot.messages.map(\.asChatMessage)
        joinRequests = []

        // Build participant tiles and remember producer ownership.
        producerOwners.removeAll()
        var built: [Peer] = []
        for snap in snapshot.peers {
            var peer = Peer(peerId: snap.peerId, displayName: snap.displayName, isMuted: snap.muted)
            let sources = Set(snap.producers.map(\.source))
            peer.isMusic = sources.contains(.music) && !sources.contains(.voice)
            for prod in snap.producers {
                producerOwners[prod.producerId] = (snap.peerId, prod.source)
            }
            built.append(peer)
        }
        for tally in snapshot.kickVotes {
            if let i = built.firstIndex(where: { $0.peerId == tally.targetId }) {
                built[i].kickVotes = tally.votes
            }
        }
        peers = built

        // Media: configure session, get mic, build engine, produce + consume.
        // Hi-fi voice = genuine stereo: a custom `StereoAudioDevice` ADM captures 2 channels and
        // the producer sets `opusStereo`, so stock WebRTC encodes real stereo Opus (it keeps the
        // channel count the ADM reports). Stereo requires voice processing off — Apple's processed
        // input and WebRTC's APM are mono-only — so hi-fi implies raw capture. Default (hi-fi off)
        // stays on WebRTC's builtin mono ADM with optional voice processing.
        let stereoVoice = settings.hifiVoice
        AudioSessionController.configure(voiceProcessing: settings.voiceProcessing && !stereoVoice)
        let micGranted = wantsMic ? await AudioSessionController.requestMicrophonePermission() : false
        hasMic = micGranted

        guard let adapter else { return }
        let engine = MediaEngine(
            signaling: adapter, voiceProcessing: settings.voiceProcessing,
            stereoCapture: stereoVoice)
        engine.delegate = self
        mediaEngine = engine

        do {
            try await engine.start(
                routerRtpCapabilities: snapshot.rtpCapabilities,
                hifiVoice: settings.hifiVoice,
                micGain: settings.micGain,
                produceVoice: micGranted)
            engine.setDuckingEnabled(duckingEnabled)
            AudioSessionController.applyOutputRoute(settings.preferredOutput)
            for (producerId, owner) in producerOwners {
                await consume(producerId: producerId, owner: owner)
            }
            if settings.soundCues { soundCues.prepare() }
            phase = .joined
            hasJoinedOnce = true
            publishSharedConfig()
        } catch {
            phase = .failed(loc("Couldn't start audio: \(error.localizedDescription)"))
        }
    }

    private func consume(producerId: String, owner: (peerId: String, source: MediaSource)) async {
        // Never play our own system-audio share back — it would feed straight into a loop.
        if isOwnSharePeer(owner.peerId) {
            ownSharePeerId = owner.peerId
            return
        }
        let base = peer(owner.peerId)?.volume ?? 1
        try? await mediaEngine?.consume(
            producerId: producerId, peerId: owner.peerId, source: owner.source, baseVolume: base)
    }

    private func applyListenerVolume(forPeer peerId: String) {
        guard let peer = peer(peerId) else { return }
        let base = peer.localMuted ? 0 : peer.volume
        for (producerId, owner) in producerOwners where owner.peerId == peerId {
            mediaEngine?.setBaseVolume(base, forProducer: producerId)
        }
    }

    // MARK: - Peer helpers

    private func peer(_ id: String) -> Peer? { peers.first { $0.peerId == id } }

    private func updatePeer(_ id: String, _ mutate: (inout Peer) -> Void) {
        guard let i = peers.firstIndex(where: { $0.peerId == id }) else { return }
        mutate(&peers[i])
    }

    private func systemMessage(_ value: String.LocalizationValue) {
        let text = loc(value)
        messages.append(
            ChatMessage(id: UUID().uuidString, sender: "", text: text, timestamp: .now, kind: .system))
        Announcer.announce(text, mode: settings.chatAnnounce)
    }

    /// Resolve a localized string in the user's chosen UI language, then announce it per the mode.
    private func loc(_ value: String.LocalizationValue) -> String {
        String(localized: value, locale: settings.locale)
    }
    private func announce(_ value: String.LocalizationValue) {
        Announcer.announce(loc(value), mode: settings.chatAnnounce)
    }

    /// Play a notification cue, honoring the user's preference.
    private func cue(_ cue: SoundCues.Cue) {
        if settings.soundCues { soundCues.play(cue) }
    }

    // MARK: - Persistence

    private static func joinToken(forRoom room: String) -> String {
        let key = "sonicroom.joinToken.\(room)"
        if let existing = UserDefaults.standard.string(forKey: key) { return existing }
        let token = UUID().uuidString
        UserDefaults.standard.set(token, forKey: key)
        return token
    }

    private func message(forRejection code: String) -> String {
        switch code {
        case "banned": return loc("You've been removed from this room and can't rejoin.")
        default: return loc("Couldn't join the room (\(code)).")
        }
    }
}

// MARK: - SignalingClientDelegate

extension RoomSession: SignalingClientDelegate {
    func signalingDidConnect() {
        // Fires on first connect and every reconnect — (re)join from scratch.
        performJoin()
    }

    func signalingDidDisconnect(reason: String) {
        // Transports are dead; drop the engine so a reconnect rebuilds cleanly.
        mediaEngine?.stop()
        mediaEngine = nil
        if hasJoinedOnce, phase == .joined { phase = .connecting }
    }

    func signalingPeerJoined(_ event: PeerJoinedEvent) {
        guard peer(event.peerId) == nil else { return }
        peers.append(Peer(peerId: event.peerId, displayName: event.displayName))
        // Our own audio-share peer: remember it (so we never consume it) and stay quiet — no
        // "joined" cue/announcement for what is really just this device starting to share.
        if event.displayName == ownShareDisplayName {
            ownSharePeerId = event.peerId
            return
        }
        announce("\(event.displayName) joined")
        cue(.join)
    }

    func signalingPeerLeft(_ event: PeerLeftEvent) {
        let name = peer(event.peerId)?.displayName
        peers.removeAll { $0.peerId == event.peerId }
        producerOwners = producerOwners.filter { $0.value.peerId != event.peerId }
        mediaEngine?.removeConsumers(forPeer: event.peerId)
        // Our own share stopping isn't a peer event worth a cue/announcement.
        if event.peerId == ownSharePeerId {
            ownSharePeerId = nil
            return
        }
        if let name { announce("\(name) left") }
        cue(.leave)
    }

    func signalingNewProducer(_ event: NewProducerEvent) {
        producerOwners[event.producerId] = (event.peerId, event.source)
        if event.source == .music {
            updatePeer(event.peerId) { if $0.isMicStream == false { $0.isMusic = true } }
        }
        Task { await consume(producerId: event.producerId, owner: (event.peerId, event.source)) }
    }

    func signalingChatMessage(_ message: ChatMessageDTO) {
        messages.append(message.asChatMessage)
        // Ping, vibrate, and read out only messages from others — not the echo of our own send.
        if message.sender != displayName {
            cue(.message); Haptics.messageReceived()
            announce("\(message.sender) says \(message.text)")
        }
    }

    func signalingPeerMuted(peerId: String) { updatePeer(peerId) { $0.isMuted = true }; cue(.peerMute) }
    func signalingPeerUnmuted(peerId: String) { updatePeer(peerId) { $0.isMuted = false }; cue(.peerUnmute) }

    func signalingJoinRequests(_ event: JoinRequestsEvent) {
        joinRequests = event.requests.map { JoinRequest(id: $0.id, displayName: $0.displayName) }
        // Loop the knock while anyone is waiting to be let in.
        if settings.soundCues, !joinRequests.isEmpty {
            soundCues.startKnockLoop()
        } else {
            soundCues.stopKnockLoop()
        }
    }

    func signalingJoinApproved() { performJoin() }

    func signalingJoinDenied() {
        phase = .failed(loc("Your request to join was declined."))
        leave()
    }

    func signalingRoomBecamePublic() { isPublic = true }

    func signalingKickVote(_ event: KickVoteEvent) {
        updatePeer(event.targetId) { $0.kickVotes = event.votes }
    }

    func signalingPeerKicked(_ event: PeerKickedEvent) {
        peers.removeAll { $0.peerId == event.peerId }
        producerOwners = producerOwners.filter { $0.value.peerId != event.peerId }
        mediaEngine?.removeConsumers(forPeer: event.peerId)
        systemMessage("\(event.displayName) was removed from the room")
        cue(.leave)  // systemMessage already localized + announced
    }

    func signalingWasKicked() {
        phase = .kicked
        leave()
    }

    func signalingDuck(active: Bool) {
        voiceActive = active
        mediaEngine?.setDuckActive(active)
    }

    func signalingDuckingChanged(_ event: DuckingChangedEvent) {
        duckingEnabled = event.enabled
        mediaEngine?.setDuckingEnabled(event.enabled)
    }

    func signalingSwitchToSfu(_ event: SwitchToSfuEvent) {
        // We already pin SFU; nothing to rebuild.
        mode = .sfu
    }
}

// MARK: - MediaEngineDelegate

extension RoomSession: MediaEngineDelegate {
    func mediaEngineDidFail(_ error: Error) {
        phase = .failed(error.localizedDescription)
    }
}
