import Foundation

/// Adapts the main-actor `SignalingClient` to the `MediaSignaling` interface the media
/// engine calls from its background queue. Converts the mediasoup JSON-string params into
/// the `JSONValue` shapes the socket layer emits, and back.
final class SignalingMediaAdapter: MediaSignaling {
    private let signaling: SignalingClient

    init(_ signaling: SignalingClient) { self.signaling = signaling }

    func createTransport(_ direction: TransportDirection) async throws -> TransportParams {
        try await signaling.createTransport(direction: direction)
    }

    func connectTransport(_ direction: TransportDirection, dtlsParameters: String) async throws {
        try await signaling.connectTransport(direction: direction, dtlsParameters: Self.parse(dtlsParameters))
    }

    func produce(kind: String, rtpParameters: String, source: MediaSource, title: String?)
        async throws -> String
    {
        try await signaling.produce(
            kind: kind, rtpParameters: Self.parse(rtpParameters), source: source, title: title)
    }

    func consume(producerId: String, rtpCapabilities: String) async throws -> ConsumeResult {
        try await signaling.consume(producerId: producerId, rtpCapabilities: Self.parse(rtpCapabilities))
    }

    private static func parse(_ string: String) -> JSONValue {
        guard let data = string.data(using: .utf8),
            let object = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
        else { return .null }
        return JSONValue(any: object)
    }
}
