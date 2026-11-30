import Foundation
import SocketIO

/// Parameters for a `join` emit. The iOS client always sets `disableP2p: true` (SFU-only).
struct JoinParams {
    var roomName: String
    var displayName: String
    var isPublic: Bool
    var joinToken: String?
    var sharing: Bool = false
    var fileStreaming: Bool = false
    var extraMic: Bool = false
}

enum SignalingError: Error, LocalizedError {
    case notConnected
    case timeout
    case server(String)
    case malformedResponse

    var errorDescription: String? {
        switch self {
        case .notConnected: return "Not connected to the server."
        case .timeout: return "The server didn't respond in time."
        case .server(let m): return m
        case .malformedResponse: return "The server sent an unexpected response."
        }
    }
}

/// Events pushed by the server. Delivered on the main actor.
@MainActor
protocol SignalingClientDelegate: AnyObject {
    func signalingDidConnect()
    func signalingDidDisconnect(reason: String)
    func signalingPeerJoined(_ event: PeerJoinedEvent)
    func signalingPeerLeft(_ event: PeerLeftEvent)
    func signalingNewProducer(_ event: NewProducerEvent)
    func signalingChatMessage(_ message: ChatMessageDTO)
    func signalingPeerMuted(peerId: String)
    func signalingPeerUnmuted(peerId: String)
    func signalingJoinRequests(_ event: JoinRequestsEvent)
    func signalingJoinApproved()
    func signalingJoinDenied()
    func signalingRoomBecamePublic()
    func signalingKickVote(_ event: KickVoteEvent)
    func signalingPeerKicked(_ event: PeerKickedEvent)
    func signalingWasKicked()
    func signalingDuck(active: Bool)
    func signalingDuckingChanged(_ event: DuckingChangedEvent)
    func signalingSwitchToSfu(_ event: SwitchToSfuEvent)
}

/// Speaks the SonicRoom socket.io signaling protocol. Confined to the main actor; the
/// underlying socket.io client is configured to deliver all callbacks on the main queue,
/// so handler bodies run with main-actor isolation.
@MainActor
final class SignalingClient {
    weak var delegate: SignalingClientDelegate?

    private let manager: SocketManager
    private let socket: SocketIOClient
    private let ackTimeout: Double = 10

    init(instanceURL: URL) {
        manager = SocketManager(
            socketURL: instanceURL,
            config: [
                .forceWebsockets(true), // server is websocket-only (no long-polling)
                .version(.three), // socket.io v4 server speaks EIO4 via the .three mode
                .reconnects(true),
                .reconnectWaitMax(5),
                .handleQueue(.main),
                .compress,
            ])
        socket = manager.defaultSocket
        installCoreHandlers()
        installRoomHandlers()
    }

    // MARK: Lifecycle

    func connect() { socket.connect() }

    func disconnect() {
        socket.disconnect()
        manager.disconnect()
    }

    var isConnected: Bool { socket.status == .connected }

    // MARK: - Client → server (emit with ack)

    func join(_ params: JoinParams) async throws -> JoinResult {
        var payload: [String: Any] = [
            "roomName": params.roomName,
            "displayName": params.displayName,
            "disableP2p": true, // SFU-only
            "isPublic": params.isPublic,
            "sharing": params.sharing,
            "fileStreaming": params.fileStreaming,
            "extraMic": params.extraMic,
        ]
        if let token = params.joinToken { payload["joinToken"] = token }

        let data = try await emitWithAck("join", payload)
        let status: JoinStatusAck = try decode(data)
        if status.status == "pending" { return .pending }
        guard status.ok else { return .rejected(status.error ?? "unknown") }
        return .joined(try decode(data))
    }

    func createTransport(direction: TransportDirection) async throws -> TransportParams {
        let data = try await emitWithAck("create-transport", ["direction": direction.rawValue])
        try checkOK(data)
        let ack: CreateTransportAck = try decode(data)
        return ack.params
    }

    func connectTransport(direction: TransportDirection, dtlsParameters: JSONValue) async throws {
        let data = try await emitWithAck(
            "connect-transport",
            ["direction": direction.rawValue, "dtlsParameters": dtlsParameters.anyValue])
        try checkOK(data)
    }

    func produce(kind: String, rtpParameters: JSONValue, source: MediaSource, title: String?)
        async throws -> String
    {
        var payload: [String: Any] = [
            "kind": kind,
            "rtpParameters": rtpParameters.anyValue,
            "source": source.rawValue,
        ]
        if let title { payload["title"] = title }
        let data = try await emitWithAck("produce", payload)
        try checkOK(data)
        let result: ProduceResult = try decode(data)
        return result.producerId
    }

    func consume(producerId: String, rtpCapabilities: JSONValue) async throws -> ConsumeResult {
        let data = try await emitWithAck(
            "consume",
            ["producerId": producerId, "rtpCapabilities": rtpCapabilities.anyValue])
        try checkOK(data)
        return try decode(data)
    }

    func sendChat(text: String) async throws -> ChatMessage {
        let data = try await emitWithAck("chat-message", ["text": text])
        try checkOK(data)
        let ack: ChatAck = try decode(data)
        return ack.message.asChatMessage
    }

    func pauseVoiceProducer() async throws { try checkOK(try await emitWithAck("producer-pause", [:])) }
    func resumeVoiceProducer() async throws { try checkOK(try await emitWithAck("producer-resume", [:])) }

    func setDucking(enabled: Bool) async throws {
        try checkOK(try await emitWithAck("set-ducking", ["enabled": enabled]))
    }

    func voteKick(targetId: String, vote: Bool) async throws {
        try checkOK(try await emitWithAck("vote-kick", ["targetId": targetId, "vote": vote]))
    }

    func decideJoin(requestId: String, allow: Bool) async throws {
        try checkOK(try await emitWithAck("join-decision", ["requestId": requestId, "allow": allow]))
    }

    // MARK: - Emit/ack plumbing

    /// Emits with an ack and returns the first ack element serialised as JSON `Data`
    /// (Sendable, so it crosses the continuation boundary cleanly). Decodes happen on the
    /// awaiting (main-actor) side.
    private func emitWithAck(_ event: String, _ payload: [String: Any]) async throws -> Data {
        guard isConnected else { throw SignalingError.notConnected }
        return try await withCheckedThrowingContinuation { continuation in
            socket.emitWithAck(event, payload).timingOut(after: ackTimeout) { data in
                // Timeout / no-ack arrives as a sentinel string, not a JSON object.
                guard let first = data.first, JSONSerialization.isValidJSONObject(first),
                    let json = try? JSONSerialization.data(withJSONObject: first)
                else {
                    continuation.resume(throwing: SignalingError.timeout)
                    return
                }
                continuation.resume(returning: json)
            }
        }
    }

    private func checkOK(_ data: Data) throws {
        let status = try JSONDecoder().decode(AckStatus.self, from: data)
        if status.ok { return }
        throw SignalingError.server(status.error ?? "Request failed")
    }

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        try JSONDecoder().decode(T.self, from: data)
    }

    // MARK: - Server → client handlers

    private func installCoreHandlers() {
        socket.on(clientEvent: .connect) { [weak self] _, _ in
            MainActor.assumeIsolated { self?.delegate?.signalingDidConnect() }
        }
        socket.on(clientEvent: .disconnect) { [weak self] data, _ in
            MainActor.assumeIsolated {
                let reason = (data.first as? String) ?? "disconnected"
                self?.delegate?.signalingDidDisconnect(reason: reason)
            }
        }
    }

    private func installRoomHandlers() {
        onDecoded("peer-joined") { $0.delegate?.signalingPeerJoined($1 as PeerJoinedEvent) }
        onDecoded("peer-left") { $0.delegate?.signalingPeerLeft($1 as PeerLeftEvent) }
        onDecoded("new-producer") { $0.delegate?.signalingNewProducer($1 as NewProducerEvent) }
        onDecoded("chat-message") { $0.delegate?.signalingChatMessage($1 as ChatMessageDTO) }
        onDecoded("peer-muted") { $0.delegate?.signalingPeerMuted(peerId: ($1 as PeerIdEvent).peerId) }
        onDecoded("peer-unmuted") { $0.delegate?.signalingPeerUnmuted(peerId: ($1 as PeerIdEvent).peerId) }
        onDecoded("join-requests") { $0.delegate?.signalingJoinRequests($1 as JoinRequestsEvent) }
        onDecoded("kick-vote") { $0.delegate?.signalingKickVote($1 as KickVoteEvent) }
        onDecoded("peer-kicked") { $0.delegate?.signalingPeerKicked($1 as PeerKickedEvent) }
        onDecoded("duck") { $0.delegate?.signalingDuck(active: ($1 as DuckEvent).active) }
        onDecoded("ducking-changed") { $0.delegate?.signalingDuckingChanged($1 as DuckingChangedEvent) }
        onDecoded("switch-to-sfu") { $0.delegate?.signalingSwitchToSfu($1 as SwitchToSfuEvent) }

        // Payload-less / fire signals.
        onSignal("join-approved") { $0.delegate?.signalingJoinApproved() }
        onSignal("join-denied") { $0.delegate?.signalingJoinDenied() }
        onSignal("room-public") { $0.delegate?.signalingRoomBecamePublic() }
        onSignal("you-were-kicked") { $0.delegate?.signalingWasKicked() }
    }

    /// Registers a handler that decodes the first payload element into `T` and invokes `body`
    /// on the main actor.
    private func onDecoded<T: Decodable>(
        _ event: String, _ body: @escaping @MainActor (SignalingClient, T) -> Void
    ) {
        socket.on(event) { [weak self] data, _ in
            MainActor.assumeIsolated {
                guard let self, let first = data.first,
                    JSONSerialization.isValidJSONObject(first),
                    let json = try? JSONSerialization.data(withJSONObject: first),
                    let value: T = try? self.decode(json)
                else { return }
                body(self, value)
            }
        }
    }

    /// Registers a payload-less signal handler.
    private func onSignal(_ event: String, _ body: @escaping @MainActor (SignalingClient) -> Void) {
        socket.on(event) { [weak self] _, _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                body(self)
            }
        }
    }
}

enum TransportDirection: String {
    case send
    case recv
}
