import Foundation
import Mediasoup
import OSLog
import WebRTC

/// Shared logger for the broadcast extension. Filter Console.app on subsystem
/// `com.oriolgomez.sonicroom.broadcast` to trace the share pipeline on-device.
let shareLog = Logger(subsystem: "com.oriolgomez.sonicroom.broadcast", category: "share")

/// The signalling surface the publisher's media calls need. A trimmed copy of the app's
/// `MediaSignaling` (the extension doesn't link `MediaEngine`), backed by `SignalingClient`.
private protocol ShareSignaling: Sendable {
    func createTransport(_ direction: TransportDirection) async throws -> TransportParams
    func connectTransport(_ direction: TransportDirection, dtlsParameters: String) async throws
    func produce(rtpParameters: String, title: String?) async throws -> String
}

/// Headless mediasoup client that lives in the broadcast extension. It joins the room as its
/// **own** peer (reusing the main app's admission token so it skips knock-to-join), then
/// produces a single stereo `share` track whose audio is the fed `BroadcastAudioDevice`.
///
/// This mirrors `MediaEngine`'s threading contract: every mediasoup call runs on a dedicated
/// serial queue (never main), because `createSendTransport` / `createProducer` block until
/// their transport-delegate callbacks fire, and those callbacks block a semaphore while the
/// socket ack round-trips on the main actor.
@MainActor
final class SharePublisher: NSObject {

    private let adm = BroadcastAudioDevice()
    private var signaling: SignalingClient?
    private var adapter: Adapter?
    private var engine: ShareEngine?
    private var stopped = false

    private var connectContinuation: CheckedContinuation<Void, Error>?

    /// Watches the App-Group `active` flag; the extension is a separate process that outlives
    /// the host app, so this is how it learns the call ended (Leave button → `markInactive()`)
    /// and ends its own broadcast instead of lingering as a zombie peer.
    private var roomWatch: Task<Void, Never>?

    /// Set by `SampleHandler`: asks ReplayKit to end the broadcast (e.g. the room closed).
    var onRoomEnded: (@MainActor () -> Void)?

    /// Feeds one captured system-audio buffer to the share track.
    nonisolated func feed(_ sampleBuffer: CMSampleBuffer) {
        adm.feed(sampleBuffer)
    }

    /// Connects, joins as the share peer and produces the share track. Returns when the
    /// producer is live (or throws on failure).
    func start(config: SharedRoomConfig) async throws {
        guard let url = URL(string: config.instanceURL) else {
            throw SignalingError.server("Bad instance URL")
        }
        shareLog.log("start: connecting to \(config.instanceURL, privacy: .public)")
        let client = SignalingClient(instanceURL: url)
        client.delegate = self
        signaling = client
        client.connect()

        // Await the socket connect, but never hang the broadcast on it: if the extension
        // can't reach the server (e.g. Local Network privacy denies a LAN host), time out
        // with a real error so ReplayKit shows a failure instead of a live-but-silent share.
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            if client.isConnected {
                cont.resume()
            } else {
                connectContinuation = cont
                Task { @MainActor in
                    try? await Task.sleep(for: .seconds(10))
                    guard let pending = self.connectContinuation else { return }
                    self.connectContinuation = nil
                    shareLog.error("start: socket connect timed out (Local Network / ATS?)")
                    pending.resume(throwing: SignalingError.timeout)
                }
            }
        }
        shareLog.log("start: socket connected, joining room \(config.roomName, privacy: .public)")

        let joinResult = try await client.join(
            JoinParams(
                roomName: config.roomName,
                displayName: shareDisplayName(config.displayName),
                isPublic: config.isPublic,
                joinToken: config.joinToken,
                sharing: true))

        guard case .joined(let snapshot) = joinResult else {
            shareLog.error("start: join did not return .joined (\(String(describing: joinResult), privacy: .public))")
            throw SignalingError.server("Share peer could not join the room")
        }
        shareLog.log("start: joined as share peer, building media engine")

        let adapter = Adapter(client)
        self.adapter = adapter
        let engine = ShareEngine(adm: adm, signaling: adapter)
        self.engine = engine
        try await engine.start(routerRtpCapabilities: snapshot.rtpCapabilities)
        shareLog.log("start: share producer is live")
        startRoomWatch()
    }

    /// Polls the App-Group flag; ends the broadcast when the host app leaves the room.
    private func startRoomWatch() {
        roomWatch = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(2))
                guard let self, !self.stopped else { return }
                if SharedConfig.read()?.active != true {
                    shareLog.log("watch: room no longer active — ending broadcast")
                    self.onRoomEnded?()
                    return
                }
            }
        }
    }

    /// Tears down the share peer. Idempotent — called from `broadcastFinished` and possibly
    /// again via the room watcher. The socket disconnect must actually flush before the
    /// extension process is killed, so callers block on `stopAndFlush()`.
    func stop() {
        guard !stopped else { return }
        stopped = true
        roomWatch?.cancel()
        roomWatch = nil
        engine?.stop()
        engine = nil
        adapter = nil
        signaling?.disconnect()
        signaling = nil
        shareLog.log("stop: share peer disconnected")
    }

    /// Stops, then briefly lets the websocket close frame leave the device so the server drops
    /// the peer immediately instead of waiting for a ping timeout (the zombie-share cause).
    func stopAndFlush() async {
        stop()
        try? await Task.sleep(for: .milliseconds(500))
    }

    private func shareDisplayName(_ name: String) -> String {
        let base = name.isEmpty ? "Someone" : name
        return "\(base) (audio share)"
    }
}

// MARK: - SignalingClientDelegate (mostly no-ops; the share peer doesn't consume)

extension SharePublisher: SignalingClientDelegate {
    func signalingDidConnect() {
        connectContinuation?.resume()
        connectContinuation = nil
    }
    func signalingDidDisconnect(reason: String) {}
    func signalingPeerJoined(_ event: PeerJoinedEvent) {}
    func signalingPeerLeft(_ event: PeerLeftEvent) {}
    func signalingNewProducer(_ event: NewProducerEvent) {}
    func signalingChatMessage(_ message: ChatMessageDTO) {}
    func signalingPeerMuted(peerId: String) {}
    func signalingPeerUnmuted(peerId: String) {}
    func signalingJoinRequests(_ event: JoinRequestsEvent) {}
    func signalingJoinApproved() {}
    func signalingJoinDenied() {}
    func signalingRoomBecamePublic() {}
    func signalingKickVote(_ event: KickVoteEvent) {}
    func signalingPeerKicked(_ event: PeerKickedEvent) {}
    func signalingWasKicked() {}
    func signalingDuck(active: Bool) {}
    func signalingDuckingChanged(_ event: DuckingChangedEvent) {}
    func signalingSwitchToSfu(_ event: SwitchToSfuEvent) {}
}

// MARK: - Adapter over SignalingClient

private final class Adapter: ShareSignaling {
    private let signaling: SignalingClient
    init(_ signaling: SignalingClient) { self.signaling = signaling }

    func createTransport(_ direction: TransportDirection) async throws -> TransportParams {
        try await signaling.createTransport(direction: direction)
    }
    func connectTransport(_ direction: TransportDirection, dtlsParameters: String) async throws {
        try await signaling.connectTransport(direction: direction, dtlsParameters: Self.parse(dtlsParameters))
    }
    func produce(rtpParameters: String, title: String?) async throws -> String {
        try await signaling.produce(
            kind: "audio", rtpParameters: Self.parse(rtpParameters), source: .share, title: title)
    }
    private static func parse(_ string: String) -> JSONValue {
        guard let data = string.data(using: .utf8),
            let object = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
        else { return .null }
        return JSONValue(any: object)
    }
}

// MARK: - Mediasoup engine (runs on a dedicated serial queue)

/// Owns the mediasoup `Device` / send transport / share producer. Confined to its own
/// serial queue (never main) for the same blocking reasons as the app's `MediaEngine`.
private final class ShareEngine: NSObject, @unchecked Sendable {
    private let signaling: ShareSignaling
    private let queue = DispatchQueue(label: "com.oriolgomez.sonicroom.broadcast.media")

    private let factory: RTCPeerConnectionFactory
    private let device: Device
    private let shareSource: RTCAudioSource
    private let shareTrack: RTCAudioTrack

    private var sendTransport: SendTransport?
    private var producer: Producer?

    init(adm: BroadcastAudioDevice, signaling: ShareSignaling) {
        self.signaling = signaling
        Self.initializeSSLOnce()
        // Default video codec factories are REQUIRED even though we only send audio: mediasoup's
        // Device.load() probes capabilities with an audio+video offer, and nil video factories
        // produce an empty video m-line that makes extractRtpCapabilities abort (SIGABRT in
        // nlohmann::json). Same fix as MediaEngine's stereo path.
        factory = RTCPeerConnectionFactory(
            encoderFactory: RTCDefaultVideoEncoderFactory(),
            decoderFactory: RTCDefaultVideoDecoderFactory(),
            audioDevice: adm)
        device = Device(pcFactory: factory)
        // Raw capture — the fed system audio must not be touched by voice processing.
        let constraints = RTCMediaConstraints(
            mandatoryConstraints: nil,
            optionalConstraints: [
                "googEchoCancellation": "false",
                "googNoiseSuppression": "false",
                "googAutoGainControl": "false",
                // Also off by default is REQUIRED for stereo: WebRtcVoiceEngine enables the
                // high-pass filter by default, and with any capture submodule active the APM
                // processes in mono and duplicates back to 2 channels — dual-mono share. All
                // capture submodules must be off for true stereo pass-through.
                "googHighpassFilter": "false",
            ])
        shareSource = factory.audioSource(with: constraints)
        shareTrack = factory.audioTrack(with: shareSource, trackId: "share0")
        super.init()
    }

    func start(routerRtpCapabilities: JSONValue) async throws {
        try await onQueue {
            try self.device.load(with: routerRtpCapabilities.jsonString)
            shareLog.log("engine: device loaded")
            self.sendTransport = try self.makeSendTransport()
            shareLog.log("engine: send transport created")
            let producer = try self.sendTransport!.createProducer(
                for: self.shareTrack,
                encodings: nil,
                codecOptions: Self.shareCodecOptions(),
                codec: nil,
                appData: nil)
            producer.delegate = self
            producer.resume()
            self.producer = producer
            shareLog.log("engine: producer \(producer.id, privacy: .public) resumed")
        }
    }

    func stop() {
        queue.async {
            self.producer?.close()
            self.producer = nil
            self.sendTransport?.close()
            self.sendTransport = nil
        }
    }

    private func makeSendTransport() throws -> SendTransport {
        let p = try signaling.blockingCreateTransport(.send)
        let t = try device.createSendTransport(
            id: p.id,
            iceParameters: p.iceParameters.jsonString,
            iceCandidates: p.iceCandidates.jsonString,
            dtlsParameters: p.dtlsParameters.jsonString,
            sctpParameters: nil,
            appData: nil)
        t.delegate = self
        return t
    }

    private func onQueue(_ body: @escaping () throws -> Void) async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            queue.async {
                do { try body(); cont.resume() } catch { cont.resume(throwing: error) }
            }
        }
    }

    private static let sslInit: Void = { RTCInitializeSSL() }()
    private static func initializeSSLOnce() { _ = sslInit }

    /// Hi-fi **stereo** share, 256 kbps ceiling. The `BroadcastAudioDevice` ADM delivers 2
    /// interleaved channels and reports `inputNumberOfChannels == 2`, so with `opusStereo` (→
    /// `stereo=1;sprop-stereo=1` fmtp) and voice processing off, system audio reaches peers in
    /// real stereo. System audio (music, video) is the prime use case for stereo, so the bitrate
    /// ceiling is higher than voice; `opusDtx` stays off (no silence gating on continuous media).
    private static func shareCodecOptions() -> String {
        let opts: [String: Any] = [
            "opusStereo": true, "opusDtx": false, "opusFec": true,
            "opusMaxPlaybackRate": 48000, "opusMaxAverageBitrate": 256_000,
        ]
        let data = (try? JSONSerialization.data(withJSONObject: opts)) ?? Data("{}".utf8)
        return String(data: data, encoding: .utf8) ?? "{}"
    }
}

extension ShareEngine: TransportDelegate {
    func onConnect(transport: Transport, dtlsParameters: String) {
        try? signaling.blockingConnect(.send, dtlsParameters: dtlsParameters)
    }
    func onConnectionStateChange(transport: Transport, connectionState: TransportConnectionState) {}
}

extension ShareEngine: SendTransportDelegate {
    func onProduce(
        transport: Transport, kind: MediaKind, rtpParameters: String, appData: String,
        callback: @escaping (String?) -> Void
    ) {
        let id = try? signaling.blockingProduce(rtpParameters: rtpParameters, title: "System Audio")
        callback(id)
    }
    func onProduceData(
        transport: Transport, sctpParameters: String, label: String, protocol dataProtocol: String,
        appData: String, callback: @escaping (String?) -> Void
    ) {
        callback(nil)
    }
}

extension ShareEngine: ProducerDelegate {
    func onTransportClose(in producer: Producer) {}
}

// MARK: - Synchronous bridges over the async signalling (same pattern as MediaEngine)

extension ShareSignaling {
    func blockingCreateTransport(_ direction: TransportDirection) throws -> TransportParams {
        try blocking { try await self.createTransport(direction) }
    }
    func blockingConnect(_ direction: TransportDirection, dtlsParameters: String) throws {
        _ = try blocking {
            try await self.connectTransport(direction, dtlsParameters: dtlsParameters); return true
        }
    }
    func blockingProduce(rtpParameters: String, title: String?) throws -> String {
        try blocking { try await self.produce(rtpParameters: rtpParameters, title: title) }
    }

    private func blocking<T: Sendable>(_ op: @escaping @Sendable () async throws -> T) throws -> T {
        let semaphore = DispatchSemaphore(value: 0)
        let box = ShareResultBox<T>()
        Task {
            do { box.value = .success(try await op()) } catch { box.value = .failure(error) }
            semaphore.signal()
        }
        semaphore.wait()
        switch box.value {
        case .success(let v): return v
        case .failure(let e): throw e
        case .none: throw SignalingError.malformedResponse
        }
    }
}

private final class ShareResultBox<T: Sendable>: @unchecked Sendable {
    var value: Result<T, Error>?
}
