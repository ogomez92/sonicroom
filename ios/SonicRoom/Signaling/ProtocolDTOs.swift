import Foundation

/// Wire DTOs for the SonicRoom socket.io protocol (server → client snapshots and
/// pushed events). All are decoded from the `[String: Any]` payloads socket.io hands us
/// by round-tripping through `JSONSerialization` + `JSONDecoder`. Opaque mediasoup blobs
/// are kept as `JSONValue` and forwarded to the media library untouched.
///
/// The iOS client is SFU-only: it always joins with `disableP2p: true`, so P2P-signal
/// and mode-switch-to-p2p paths from the web protocol are intentionally not modelled.

// MARK: - Ack envelope

/// Every emit-with-ack reply is `{ ok, error?, ...payload }`. Decoded into the concrete
/// payload type; `ok`/`error` are checked separately by the client.
struct AckStatus: Decodable {
    let ok: Bool
    let error: String?
}

/// `join` ack header — distinguishes joined / pending / rejected before full decode.
struct JoinStatusAck: Decodable {
    let ok: Bool
    let status: String?
    let error: String?
}

/// `create-transport` ack wraps the params under `params`.
struct CreateTransportAck: Decodable {
    let params: TransportParams
}

/// `chat-message` ack wraps the stored message.
struct ChatAck: Decodable {
    let message: ChatMessageDTO
}

// MARK: - Join

/// Result of a `join` emit. `status` distinguishes a full snapshot, a knock-pending hold,
/// and a rejection.
enum JoinResult {
    case joined(JoinSnapshot)
    case pending
    case rejected(String) // error code, e.g. "banned"
}

struct JoinSnapshot: Decodable {
    let rtpCapabilities: JSONValue
    let peers: [PeerSnapshot]
    let mode: RoomMode
    let isPublic: Bool
    let kickVotes: [KickTally]
    let recording: RecordingState?
    let streaming: Bool
    let voiceActive: Bool
    let duckingEnabled: Bool
    let messages: [ChatMessageDTO]
}

struct PeerSnapshot: Decodable {
    let peerId: String
    let displayName: String
    let muted: Bool
    let producers: [ProducerSnapshot]
}

struct ProducerSnapshot: Decodable {
    let producerId: String
    let source: MediaSource
    let title: String?

    private enum CodingKeys: String, CodingKey { case producerId, source, title }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        producerId = try c.decode(String.self, forKey: .producerId)
        // `source` defaults to "voice" when absent on the wire.
        source = try c.decodeIfPresent(MediaSource.self, forKey: .source) ?? .voice
        title = try c.decodeIfPresent(String.self, forKey: .title)
    }
}

struct KickTally: Decodable {
    let targetId: String
    let votes: Int
}

struct RecordingState: Decodable {
    let recordingId: String
}

// MARK: - Transport / media

/// Reply to `create-transport` — the WebRTC transport parameters to hand to the
/// mediasoup `Device.createSendTransport` / `createRecvTransport`.
struct TransportParams: Decodable {
    let id: String
    let iceParameters: JSONValue
    let iceCandidates: JSONValue
    let dtlsParameters: JSONValue
}

/// Reply to `produce`.
struct ProduceResult: Decodable {
    let producerId: String
}

/// Reply to `consume` — everything needed for `recvTransport.consume(...)`.
/// Consumers come back **unpaused** (no resume round-trip).
struct ConsumeResult: Decodable {
    let consumerId: String
    let producerId: String
    let kind: String
    let rtpParameters: JSONValue
}

// MARK: - Pushed events

struct PeerJoinedEvent: Decodable {
    let peerId: String
    let displayName: String
}

struct PeerLeftEvent: Decodable {
    let peerId: String
}

struct NewProducerEvent: Decodable {
    let peerId: String
    let producerId: String
    let kind: String
    let source: MediaSource
    let title: String?

    private enum CodingKeys: String, CodingKey { case peerId, producerId, kind, source, title }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        peerId = try c.decode(String.self, forKey: .peerId)
        producerId = try c.decode(String.self, forKey: .producerId)
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "audio"
        source = try c.decodeIfPresent(MediaSource.self, forKey: .source) ?? .voice
        title = try c.decodeIfPresent(String.self, forKey: .title)
    }
}

struct PeerIdEvent: Decodable {
    let peerId: String
}

struct ChatMessageDTO: Decodable {
    let id: String
    let sender: String
    let text: String
    let ts: Double // epoch milliseconds

    var asChatMessage: ChatMessage {
        ChatMessage(
            id: id, sender: sender, text: text,
            timestamp: Date(timeIntervalSince1970: ts / 1000), kind: .message)
    }
}

// MARK: Knock-to-join

struct JoinRequestsEvent: Decodable {
    struct Request: Decodable {
        let id: String
        let displayName: String
    }
    let requests: [Request]
}

// MARK: Vote-to-kick

struct KickVoteEvent: Decodable {
    let targetId: String
    let targetName: String
    let votes: Int
    let voterId: String?
    let voterName: String?
    let action: String // "cast" | "withdraw" | "recount"
}

struct PeerKickedEvent: Decodable {
    let peerId: String
    let displayName: String
}

// MARK: Ducking

struct DuckEvent: Decodable {
    let active: Bool
}

struct DuckingChangedEvent: Decodable {
    let enabled: Bool
    let by: String
}

// MARK: Mode switch (we pin SFU, but tolerate a server-initiated re-assert)

struct SwitchToSfuEvent: Decodable {
    let rtpCapabilities: JSONValue
}
