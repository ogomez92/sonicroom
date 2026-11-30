import Foundation
import Mediasoup
import WebRTC

/// The signaling operations the media engine needs. Implemented by an adapter over
/// `SignalingClient`. Methods take/return the JSON-string shapes mediasoup uses; the
/// adapter converts to/from the socket layer's `JSONValue`.
protocol MediaSignaling: Sendable {
    func createTransport(_ direction: TransportDirection) async throws -> TransportParams
    func connectTransport(_ direction: TransportDirection, dtlsParameters: String) async throws
    func produce(kind: String, rtpParameters: String, source: MediaSource, title: String?)
        async throws -> String
    func consume(producerId: String, rtpCapabilities: String) async throws -> ConsumeResult
}

@MainActor
protocol MediaEngineDelegate: AnyObject {
    func mediaEngineDidFail(_ error: Error)
}

/// Owns all WebRTC / mediasoup state. Because `createSendTransport` / `createProducer` /
/// `consume` block their calling thread until their delegate callbacks fire (and those
/// callbacks must round-trip a socket ack), every mediasoup call is serialised onto a
/// dedicated background thread — never the main actor. State is confined to that queue,
/// hence `@unchecked Sendable`.
final class MediaEngine: NSObject, @unchecked Sendable {
    weak var delegate: MediaEngineDelegate?

    private let signaling: MediaSignaling
    private let queue = DispatchQueue(label: "com.oriolgomez.sonicroom.media")

    private let factory: RTCPeerConnectionFactory
    private let device: Device
    private let micSource: RTCAudioSource
    private let micTrack: RTCAudioTrack
    /// Non-nil when the call opted into stereo capture: a custom ADM replaces the default
    /// (mono) one. We keep a strong reference so it outlives the factory's weak hold.
    private let stereoDevice: StereoAudioDevice?

    private var sendTransport: SendTransport?
    private var recvTransport: ReceiveTransport?
    private var voiceProducer: Producer?

    private struct ConsumerEntry {
        let consumer: Consumer
        let peerId: String
        let source: MediaSource
        /// Per-peer listener volume already folded with local-mute (0 = locally muted).
        var baseVolume: Double
    }
    private var consumers: [String: ConsumerEntry] = [:] // keyed by producerId

    // Listener-side mix state.
    private var deafened = false
    private var duckActive = false
    private var duckingEnabled = true

    /// `stereoCapture` swaps the default mono ADM for a custom `StereoAudioDevice` so the mic
    /// is actually captured in 2 channels. Combined with `opusStereo` on the producer (set in
    /// `voiceCodecOptions`), this yields a genuine stereo Opus stream — stock WebRTC keeps the
    /// channels the ADM reports (`num_channels = min(record, send)`), so when both are 2 nothing
    /// is downmixed. Voice processing is forced off on the stereo path because Apple's processed
    /// input (and WebRTC's APM) is mono-only.
    init(signaling: MediaSignaling, voiceProcessing: Bool, stereoCapture: Bool) {
        self.signaling = signaling
        Self.initializeSSLOnce()
        if stereoCapture {
            let adm = StereoAudioDevice()
            stereoDevice = adm
            // Inject the custom ADM but keep the DEFAULT video codec factories. Passing nil
            // here strips all video codecs, and mediasoup's Device.load() probes capabilities
            // by adding an audio AND a video transceiver to a throwaway PeerConnection — with
            // an empty video m-line, extractRtpCapabilities does operator[] on a missing key
            // and aborts (SIGABRT in nlohmann::json). The no-arg RTCPeerConnectionFactory()
            // used on the mono path supplies these same defaults.
            factory = RTCPeerConnectionFactory(
                encoderFactory: RTCDefaultVideoEncoderFactory(),
                decoderFactory: RTCDefaultVideoDecoderFactory(),
                audioDevice: adm)
        } else {
            stereoDevice = nil
            // No-arg factory = default video codec factories + WebRTC's builtin (mono) ADM.
            factory = RTCPeerConnectionFactory()
        }
        // Drive the Device from our factory on BOTH paths and let WebRTC auto start/stop the
        // ADM with the call's tracks. We deliberately do NOT use Device(captureAudioSession:
        // true): its deinit unconditionally posts a `releaseAudioSession` task that captures the
        // Device while it's already being freed, so the WebRTC worker thread later retains
        // dangling memory → EXC_BAD_ACCESS at teardown. Device(pcFactory:)'s deinit is a clean
        // no-op, and the app always has a produce/consume track up in a room, so the builtin ADM
        // stays active for the whole call anyway.
        device = Device(pcFactory: factory)
        // Raw capture; Apple's voice-processing path is driven by the AVAudioSession mode. On
        // the stereo path we never want it (it would collapse to mono).
        let wantsProcessing = voiceProcessing && !stereoCapture
        let constraints = RTCMediaConstraints(
            mandatoryConstraints: nil,
            optionalConstraints: [
                "googEchoCancellation": wantsProcessing ? "true" : "false",
                "googNoiseSuppression": wantsProcessing ? "true" : "false",
                "googAutoGainControl": wantsProcessing ? "true" : "false",
                // The high-pass filter is ON by default in WebRtcVoiceEngine and is NOT covered
                // by the three constraints above. This matters for stereo: if ANY capture
                // submodule is active, the APM processes capture in mono (its pipeline's
                // multi_channel_capture defaults to false) and duplicates the result back to
                // 2 channels — so the "stereo" producer carries dual-mono. Only with every
                // capture submodule off does the APM pass the signal through untouched.
                "googHighpassFilter": wantsProcessing ? "true" : "false",
            ])
        micSource = factory.audioSource(with: constraints)
        micTrack = factory.audioTrack(with: micSource, trackId: "voice0")
        super.init()
    }

    // MARK: - Call lifecycle

    /// Loads the device, builds the receive transport (always) and — when `produceVoice` —
    /// the send transport plus the local voice producer.
    func start(
        routerRtpCapabilities: JSONValue, hifiVoice: Bool, micGain: Double, produceVoice: Bool
    ) async throws {
        try await onQueue {
            try self.device.load(with: routerRtpCapabilities.jsonString)
            self.micSource.volume = Self.clampVolume(micGain)

            self.recvTransport = try self.makeRecvTransport()

            guard produceVoice else { return }
            self.sendTransport = try self.makeSendTransport()
            let producer = try self.sendTransport!.createProducer(
                for: self.micTrack,
                encodings: nil,
                codecOptions: Self.voiceCodecOptions(hifi: hifiVoice, stereo: self.stereoDevice != nil),
                codec: nil,
                appData: nil)
            producer.delegate = self
            producer.resume()
            self.voiceProducer = producer
        }
    }

    /// Consumes a remote producer and starts playing it at the given base volume.
    func consume(producerId: String, peerId: String, source: MediaSource, baseVolume: Double)
        async throws
    {
        try await onQueue {
            guard let recv = self.recvTransport, self.consumers[producerId] == nil else { return }
            let caps = try self.device.rtpCapabilities()
            let result = try self.signaling.blockingConsume(
                producerId: producerId, rtpCapabilities: caps, on: self.queue)
            let consumer = try recv.consume(
                consumerId: result.consumerId,
                producerId: result.producerId,
                kind: .audio,
                rtpParameters: result.rtpParameters.jsonString,
                appData: nil)
            consumer.delegate = self
            consumer.resume()
            self.consumers[producerId] = ConsumerEntry(
                consumer: consumer, peerId: peerId, source: source, baseVolume: baseVolume)
            self.applyVolume(forProducer: producerId)
        }
    }

    func removeConsumer(producerId: String) {
        queue.async {
            self.consumers[producerId]?.consumer.close()
            self.consumers[producerId] = nil
        }
    }

    func removeConsumers(forPeer peerId: String) {
        queue.async {
            for (pid, entry) in self.consumers where entry.peerId == peerId {
                entry.consumer.close()
                self.consumers[pid] = nil
            }
        }
    }

    func stop() {
        queue.async {
            self.voiceProducer?.close()
            self.voiceProducer = nil
            for entry in self.consumers.values { entry.consumer.close() }
            self.consumers.removeAll()
            self.sendTransport?.close()
            self.recvTransport?.close()
            self.sendTransport = nil
            self.recvTransport = nil
            // Closing the transports detaches the tracks, so WebRTC stops the builtin ADM on
            // its own — nothing to release here.
        }
    }

    // MARK: - Local controls

    func setVoiceProducerPaused(_ paused: Bool) {
        queue.async { paused ? self.voiceProducer?.pause() : self.voiceProducer?.resume() }
    }

    func setMicGain(_ gain: Double) {
        queue.async { self.micSource.volume = Self.clampVolume(gain) }
    }

    func setBaseVolume(_ volume: Double, forProducer producerId: String) {
        queue.async {
            self.consumers[producerId]?.baseVolume = volume
            self.applyVolume(forProducer: producerId)
        }
    }

    func setDeafened(_ value: Bool) {
        queue.async { self.deafened = value; self.applyAllVolumes() }
    }

    func setDuckActive(_ value: Bool) {
        queue.async { self.duckActive = value; self.applyAllVolumes() }
    }

    func setDuckingEnabled(_ value: Bool) {
        queue.async { self.duckingEnabled = value; self.applyAllVolumes() }
    }

    // MARK: - Volume mix (runs on `queue`)

    private func applyAllVolumes() {
        for pid in consumers.keys { applyVolume(forProducer: pid) }
    }

    private func applyVolume(forProducer producerId: String) {
        guard let entry = consumers[producerId] else { return }
        var v = deafened ? 0 : entry.baseVolume
        if entry.source.isDuckable, duckActive, duckingEnabled { v *= Self.duckFactor }
        (entry.consumer.track as? RTCAudioTrack)?.source.volume = Self.clampVolume(v)
    }

    // MARK: - Transport construction (runs on `queue`)

    private func makeSendTransport() throws -> SendTransport {
        let p = try signaling.blockingCreateTransport(.send, on: queue)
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

    private func makeRecvTransport() throws -> ReceiveTransport {
        let p = try signaling.blockingCreateTransport(.recv, on: queue)
        let t = try device.createReceiveTransport(
            id: p.id,
            iceParameters: p.iceParameters.jsonString,
            iceCandidates: p.iceCandidates.jsonString,
            dtlsParameters: p.dtlsParameters.jsonString,
            sctpParameters: nil,
            iceServers: nil,
            iceTransportPolicy: .all,
            appData: nil)
        t.delegate = self
        return t
    }

    // MARK: - Helpers

    /// Bridges an async throwing body onto the serial media queue.
    private func onQueue(_ body: @escaping () throws -> Void) async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            queue.async {
                do { try body(); cont.resume() } catch { cont.resume(throwing: error) }
            }
        }
    }

    private static let sslInit: Void = { RTCInitializeSSL() }()
    private static func initializeSSLOnce() { _ = sslInit }

    private static let duckFactor: Double = 0.22

    /// Maps a 0...maxMicGain-style linear gain to WebRTC's RTCAudioSource volume (0...10).
    private static func clampVolume(_ v: Double) -> Double { min(max(v, 0), 10) }

    private static func voiceCodecOptions(hifi: Bool, stereo: Bool) -> String {
        var opts: [String: Any] = [
            "opusFec": true, "opusDtx": false, "opusMaxPlaybackRate": 48000,
        ]
        // `opusStereo` writes `stereo=1;sprop-stereo=1` into the producer fmtp, which makes
        // WebRTC's send stream 2-channel; paired with the `StereoAudioDevice` ADM (which delivers
        // 2 interleaved channels) the encoder sees real stereo. Only set it when we actually
        // capture stereo — flagging stereo on a mono source would just pay double bitrate for
        // duplicated channels. Either way hi-fi raises the bitrate ceiling so the codec has bits.
        if stereo { opts["opusStereo"] = true }
        if hifi || stereo {
            opts["opusMaxAverageBitrate"] = 128_000
        }
        let data = (try? JSONSerialization.data(withJSONObject: opts)) ?? Data("{}".utf8)
        return String(data: data, encoding: .utf8) ?? "{}"
    }
}

// MARK: - Transport delegates (called synchronously on the media queue thread)

// TransportDelegate is shared by send + recv; one instance is the delegate for both
// transports, so we branch on the transport identity.
extension MediaEngine: TransportDelegate {
    func onConnect(transport: Transport, dtlsParameters: String) {
        // Block until the server has connected the transport, preserving ordering before produce.
        let direction: TransportDirection = (transport.id == recvTransport?.id) ? .recv : .send
        try? signaling.blockingConnect(direction, dtlsParameters: dtlsParameters, on: queue)
    }

    func onConnectionStateChange(transport: Transport, connectionState: TransportConnectionState) {}
}

extension MediaEngine: SendTransportDelegate {
    func onProduce(
        transport: Transport, kind: MediaKind, rtpParameters: String, appData: String,
        callback: @escaping (String?) -> Void
    ) {
        let id = try? signaling.blockingProduce(
            kind: kind == .audio ? "audio" : "video",
            rtpParameters: rtpParameters, source: .voice, title: nil, on: queue)
        callback(id)
    }

    func onProduceData(
        transport: Transport, sctpParameters: String, label: String, protocol dataProtocol: String,
        appData: String, callback: @escaping (String?) -> Void
    ) {
        callback(nil)
    }
}

extension MediaEngine: ReceiveTransportDelegate {}

extension MediaEngine: ProducerDelegate {
    func onTransportClose(in producer: Producer) {}
}

extension MediaEngine: ConsumerDelegate {
    func onTransportClose(in consumer: Consumer) {
        queue.async {
            if let pid = self.consumers.first(where: { $0.value.consumer === consumer })?.key {
                self.consumers[pid] = nil
            }
        }
    }
}

// MARK: - Synchronous bridges over the async signaling

/// The mediasoup delegate callbacks are synchronous but need to round-trip an async socket
/// ack. Since they run on the media queue (not main), we can block them on a semaphore while
/// the async work proceeds on the main actor.
extension MediaSignaling {
    func blockingCreateTransport(_ direction: TransportDirection, on queue: DispatchQueue)
        throws -> TransportParams
    {
        try blocking { try await self.createTransport(direction) }
    }

    func blockingConnect(_ direction: TransportDirection, dtlsParameters: String, on queue: DispatchQueue)
        throws
    {
        _ = try blocking { try await self.connectTransport(direction, dtlsParameters: dtlsParameters); return true }
    }

    func blockingProduce(
        kind: String, rtpParameters: String, source: MediaSource, title: String?,
        on queue: DispatchQueue
    ) throws -> String {
        try blocking {
            try await self.produce(kind: kind, rtpParameters: rtpParameters, source: source, title: title)
        }
    }

    func blockingConsume(producerId: String, rtpCapabilities: String, on queue: DispatchQueue)
        throws -> ConsumeResult
    {
        try blocking { try await self.consume(producerId: producerId, rtpCapabilities: rtpCapabilities) }
    }

    /// Runs an async throwing operation to completion synchronously by blocking the current
    /// (non-main) thread. MUST NOT be called from the main thread.
    private func blocking<T: Sendable>(_ op: @escaping @Sendable () async throws -> T) throws -> T {
        let semaphore = DispatchSemaphore(value: 0)
        let box = ResultBox<T>()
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

/// Minimal box to ferry an async result back across the semaphore.
private final class ResultBox<T: Sendable>: @unchecked Sendable {
    var value: Result<T, Error>?
}
