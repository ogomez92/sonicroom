import AVFAudio
import CoreMedia
import OSLog
import WebRTC

/// A custom WebRTC audio device for the broadcast extension. Unlike `StereoAudioDevice`
/// (which captures the mic via `AVAudioEngine`), this one is **fed**: ReplayKit hands the
/// extension system-audio `CMSampleBuffer`s, which we resample to canonical 48 kHz stereo
/// interleaved Int16 and push straight into WebRTC's ADM. Playout is a no-op — the share
/// peer only ever produces, it never consumes remote audio.
///
/// One ADM = one capture stream, which is exactly what we need here: the single fed stream
/// becomes the stereo `share` producer. Concurrency: ReplayKit drives `feed(_:)` from its
/// own serial queue; the conversion + `deliverRecordedData` happen there. `@unchecked
/// Sendable` mirrors the app's `MediaEngine`.
final class BroadcastAudioDevice: NSObject, RTCAudioDevice, @unchecked Sendable {

    private let sampleRate: Double = 48_000
    // Stereo. ReplayKit's `.audioApp` buffers carry up to 2 channels (iOS 13+); the converter
    // resamples whatever arrives (mono or stereo, any rate) to 48 kHz interleaved stereo. WebRTC
    // keeps the channel count the ADM reports (`num_channels = min(record, send)`), so with
    // `inputNumberOfChannels == 2`, `opusStereo` on the producer, and voice processing off, the
    // system audio reaches peers in real stereo. The earlier "2× speed" we saw delivering stereo
    // was WebRTC still sized for mono — fixed by `notifyAudioInputParametersChange()` in
    // `startRecording`, which forces it to re-read the channel count (see `StereoAudioDevice`).
    private let channels: AVAudioChannelCount = 2

    private var delegate: RTCAudioDeviceDelegate?
    private var initialized = false
    private var playoutInitialized = false
    private var recordingInitialized = false
    private var playing = false
    private var recording = false

    /// Canonical format WebRTC ingests: 48 kHz, interleaved, signed 16-bit, stereo.
    private lazy var outputFormat = AVAudioFormat(
        commonFormat: .pcmFormatInt16, sampleRate: sampleRate, channels: channels,
        interleaved: true)!

    // Converter is rebuilt whenever the incoming sample-buffer format changes.
    private var converter: AVAudioConverter?
    private var converterInputFormat: AVAudioFormat?

    private var renderFlags: AudioUnitRenderActionFlags = []
    private var sampleTime: Float64 = 0

    // ReplayKit hands us audio in irregular bursts (often ~1 s batches), but WebRTC's ADM must
    // be fed steady 10 ms frames in real time — otherwise the far end plays each burst then a
    // silent gap. So `feed()` only resamples into a ring buffer; a fixed 10 ms timer drains
    // exactly one frame per tick (silence on underrun), decoupling the two clocks.
    // All the buffer sizes below are in **interleaved Int16 samples** (frames × channels), derived
    // from `channels` so they stay correct if the channel count ever changes — the original mono
    // hardcoding is exactly what made delivering stereo read at the wrong cadence.
    private let framesPer10ms = 480                          // 48 kHz * 0.01 s
    private var samplesPer10ms: Int { framesPer10ms * Int(channels) }
    /// Interleaved samples per millisecond (48 frames/ms × channels) — for the depth→ms logging.
    private var samplesPerMs: Int { Int(sampleRate / 1000) * Int(channels) }
    /// ~250 ms of slack absorbs ReplayKit's burstiness before the timer starts draining (a
    /// one-time cushion; once draining we never re-arm it — see `deliverOneFrame`).
    private var prebufferSamples: Int { 250 * samplesPerMs }
    /// Hard cap (~1.5 s) so a fast producer can't grow latency/memory without bound.
    private var maxBufferedSamples: Int { 1_500 * samplesPerMs }
    /// Latency governor. ReplayKit hands the extension a backlog of everything captured while we
    /// were still joining the room (socket connect + mediasoup handshake = seconds). It arrives
    /// in a burst the moment WebRTC starts recording, filling the ring; since feed then tracks
    /// drain, the ring would sit at that depth forever and the share plays seconds behind live.
    /// So whenever the buffered audio climbs past the high-water mark we drop the oldest samples
    /// down to the target, snapping playback back to near-live. The marks sit well above normal
    /// jitter, so in steady state this never fires — only after a genuine backlog.
    private var latencyHighWaterSamples: Int { 400 * samplesPerMs }
    private var latencyTargetSamples: Int { 150 * samplesPerMs }

    private let fifoLock = NSLock()
    private var ring = [Int16](repeating: 0, count: 192_000) // 2 s @ 48 kHz stereo (frames×2)
    private var ringHead = 0
    private var ringCount = 0
    private var draining = false        // false until the initial prebuffer fills, then stays true

    private let renderQueue = DispatchQueue(
        label: "com.oriolgomez.sonicroom.broadcast.render", qos: .userInteractive)
    private var renderTimer: DispatchSourceTimer?
    /// Wall-clock anchor for self-correcting delivery: the extension's timer is not a reliable
    /// audio clock (CPU-budgeted, descheduled), so each tick delivers as many 10 ms frames as
    /// real time says are due — pinning the average feed rate to WebRTC's encoder clock.
    private var renderStartNanos: UInt64 = 0
    private var deliveredFrames = 0
    /// Reused 10 ms buffer handed to WebRTC each tick (filled from the ring, or zeroed).
    private lazy var chunkBuffer = AVAudioPCMBuffer(
        pcmFormat: outputFormat, frameCapacity: AVAudioFrameCount(framesPer10ms))!
    /// Reused resample target (avoids allocating an AVAudioPCMBuffer per ReplayKit buffer).
    private lazy var resampleBuffer = AVAudioPCMBuffer(
        pcmFormat: outputFormat, frameCapacity: 16_384)!

    // Diagnostics.
    private var underrunTicks = 0
    private var overflowDrops = 0
    private var governorDrops = 0
    private var renderTicks = 0

    // MARK: - Feed (called from ReplayKit's sample-buffer queue)

    /// Converts one system-audio sample buffer to canonical PCM and delivers it to WebRTC.
    func feed(_ sampleBuffer: CMSampleBuffer) {
        guard recording else { return }
        // Build the input format from the FULL CM format description (not the bare ASBD): this
        // preserves the channel layout + interleaved/planar flag, so the wrapped buffer matches
        // the sample buffer's real layout. ReplayKit's `.audioApp` stereo arrives **planar**
        // (2 separate channel buffers); the old `AVAudioFormat(streamDescription:)` + copy path
        // collapsed it to dual-mono (both channels identical) — which is why the share was "mono".
        guard let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer) else { return }
        let inputFormat = AVAudioFormat(cmAudioFormatDescription: formatDesc)

        if converter == nil || converterInputFormat != inputFormat {
            converter = AVAudioConverter(from: inputFormat, to: outputFormat)
            converterInputFormat = inputFormat
            let inHz = Int(inputFormat.sampleRate)
            let inCh = inputFormat.channelCount
            let ilv = inputFormat.isInterleaved
            shareLog.log("adm.feed: input \(inHz)Hz \(inCh)ch interleaved=\(ilv) -> 48kHz stereo")
        }
        guard let converter else { return }

        // Read the sample buffer's ACTUAL AudioBufferList, sized for the real (possibly multi-buffer
        // planar) layout, and wrap it without copying. `blockBuffer` owns the sample memory and must
        // stay alive until the converter has consumed it (it does — `convert` runs synchronously
        // below), hence `withExtendedLifetime`.
        let maxBuffers = max(1, Int(inputFormat.channelCount))
        let abl = AudioBufferList.allocate(maximumBuffers: maxBuffers)
        defer { free(abl.unsafeMutablePointer) }
        var blockBuffer: CMBlockBuffer?
        let status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer,
            bufferListSizeNeededOut: nil,
            bufferListOut: abl.unsafeMutablePointer,
            bufferListSize: AudioBufferList.sizeInBytes(maximumBuffers: maxBuffers),
            blockBufferAllocator: kCFAllocatorDefault,
            blockBufferMemoryAllocator: kCFAllocatorDefault,
            flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
            blockBufferOut: &blockBuffer)
        guard status == noErr, let blockBuffer,
            let inputBuffer = AVAudioPCMBuffer(pcmFormat: inputFormat, bufferListNoCopy: abl.unsafePointer)
        else { return }

        // Resample/convert into the reused output buffer (block API handles rate change).
        let outputBuffer = resampleBuffer
        withExtendedLifetime(blockBuffer) {
            var fed = false
            var error: NSError?
            let result = converter.convert(to: outputBuffer, error: &error) { _, outStatus in
                if fed {
                    outStatus.pointee = .noDataNow
                    return nil
                }
                fed = true
                outStatus.pointee = .haveData
                return inputBuffer
            }
            guard result != .error, outputBuffer.frameLength > 0 else { return }
            enqueue(outputBuffer)
        }
    }

    // MARK: - Ring buffer (written on the feed queue, read on the render queue)

    /// Appends a resampled (48 kHz interleaved Int16) buffer to the ring buffer.
    private func enqueue(_ buffer: AVAudioPCMBuffer) {
        let ab = UnsafeMutableAudioBufferListPointer(buffer.mutableAudioBufferList)[0]
        guard let data = ab.mData else { return }
        var count = Int(ab.mDataByteSize) / MemoryLayout<Int16>.size
        var src = data.assumingMemoryBound(to: Int16.self)
        guard count > 0 else { return }

        fifoLock.lock()
        defer { fifoLock.unlock() }

        // If a single burst is larger than the cap, keep only its newest tail.
        if count > maxBufferedSamples {
            src = src.advanced(by: count - maxBufferedSamples)
            count = maxBufferedSamples
            ringHead = 0; ringCount = 0
        }
        // Drop the oldest samples if we'd overrun the cap — keeps latency bounded.
        if ringCount + count > maxBufferedSamples {
            let drop = ringCount + count - maxBufferedSamples
            ringHead = (ringHead + drop) % ring.count
            ringCount -= drop
            overflowDrops += drop
        }
        let writeStart = (ringHead + ringCount) % ring.count
        ring.withUnsafeMutableBufferPointer { dst in
            let first = min(count, dst.count - writeStart)
            dst.baseAddress!.advanced(by: writeStart).update(from: src, count: first)
            if count > first {
                dst.baseAddress!.update(from: src.advanced(by: first), count: count - first)
            }
        }
        ringCount += count
    }

    // MARK: - Render timer (steady 10 ms cadence into WebRTC)

    private func startRenderTimer() {
        renderStartNanos = DispatchTime.now().uptimeNanoseconds
        deliveredFrames = 0
        // Tick faster than 10 ms (every 5 ms): the wall-clock math in `renderTick` decides how
        // many frames are actually due, so over-ticking just tightens timing, never over-delivers.
        let timer = DispatchSource.makeTimerSource(queue: renderQueue)
        timer.schedule(
            deadline: .now() + .milliseconds(5), repeating: .milliseconds(5),
            leeway: .nanoseconds(0))
        timer.setEventHandler { [weak self] in self?.renderTick() }
        renderTimer = timer
        timer.resume()
    }

    private func stopRenderTimer() {
        renderTimer?.cancel()
        renderTimer = nil
    }

    /// Delivers however many 10 ms frames real time says are now due (usually 0–2), so the feed
    /// rate tracks WebRTC's encoder clock even when our timer is descheduled. Runs on `renderQueue`.
    private func renderTick() {
        guard recording, let delegate else { return }
        let now = DispatchTime.now().uptimeNanoseconds
        let dueFrames = Int((now &- renderStartNanos) / 10_000_000) // # of 10 ms frames since start
        var toDeliver = dueFrames - deliveredFrames
        guard toDeliver > 0 else { return }                         // timer fired early — nothing due yet
        toDeliver = min(toDeliver, 8)                               // cap catch-up to 80 ms after a stall

        for _ in 0..<toDeliver {
            deliverOneFrame(to: delegate)
            deliveredFrames += 1
        }
    }

    /// Pulls one 10 ms frame from the ring (or silence on underrun) and hands it to WebRTC.
    private func deliverOneFrame(to delegate: RTCAudioDeviceDelegate) {
        let dst = UnsafeMutableAudioBufferListPointer(chunkBuffer.mutableAudioBufferList)[0]
        guard let dstData = dst.mData?.assumingMemoryBound(to: Int16.self) else { return }
        chunkBuffer.frameLength = AVAudioFrameCount(framesPer10ms)

        fifoLock.lock()
        // Latency governor: if a backlog burst (or slow clock drift) has pushed the buffer past
        // the high-water mark, discard the oldest samples down to the target so the share stays
        // near-live instead of playing seconds behind.
        if ringCount > latencyHighWaterSamples {
            let drop = ringCount - latencyTargetSamples
            ringHead = (ringHead + drop) % ring.count
            ringCount -= drop
            governorDrops += drop
        }
        // Wait for the initial 250 ms cushion ONCE, then drain forever. The old code reset
        // `draining` every time the ring momentarily ran dry, forcing a fresh prebuffer (40 ms,
        // or 250 ms on the first fill) before resuming — and in this CPU-budgeted extension the
        // 5 ms timer is regularly descheduled, so the ring ran dry often and each re-prebuffer
        // injected a discrete block of silence: *that* was the chunky crackle. Now a transient
        // dry spell silence-pads only the single missing 10 ms frame (below) and resumes the
        // instant samples return — no re-armed cushion, no periodic silence blocks.
        if !draining, ringCount >= prebufferSamples { draining = true }
        let serve = draining && ringCount >= samplesPer10ms
        if serve {
            ring.withUnsafeBufferPointer { rb in
                let base = rb.baseAddress!
                let first = min(samplesPer10ms, ring.count - ringHead)
                dstData.update(from: base.advanced(by: ringHead), count: first)
                if first < samplesPer10ms {
                    dstData.advanced(by: first).update(from: base, count: samplesPer10ms - first)
                }
            }
            ringHead = (ringHead + samplesPer10ms) % ring.count
            ringCount -= samplesPer10ms
        }
        let depth = ringCount
        let willLog = (renderTicks + 1) % 200 == 0 // ~ every 2 s
        fifoLock.unlock()

        if !serve {
            underrunTicks += 1
            memset(dstData, 0, samplesPer10ms * MemoryLayout<Int16>.size)
        }

        var timestamp = AudioTimeStamp()
        timestamp.mFlags = .sampleTimeValid
        timestamp.mSampleTime = sampleTime
        sampleTime += Float64(framesPer10ms)
        // Deliver via the renderBlock variant, NOT pre-filled inputData: WebRTC M140's pre-filled
        // record path counts the buffer as num_frames instead of num_frames*channels, so our
        // interleaved stereo would be consumed at half rate (2× fast + channel skew + gaps —
        // objc_audio_device.mm). The renderBlock path sizes the buffer as num_frames*channels; we
        // copy this tick's interleaved Int16 slice (already in `chunkBuffer`) into it. The block is
        // NS_NOESCAPE / synchronous, so capturing the slice pointer is safe.
        let copyBytes = samplesPer10ms * MemoryLayout<Int16>.size
        _ = delegate.deliverRecordedData(
            &renderFlags, &timestamp, 0, AVAudioFrameCount(framesPer10ms), nil, nil
        ) { _, _, _, _, inputData, _ in
            guard let webrtcDst = inputData.pointee.mBuffers.mData else { return noErr }
            memcpy(webrtcDst, dstData, min(Int(inputData.pointee.mBuffers.mDataByteSize), copyBytes))
            return noErr
        }

        renderTicks += 1
        if willLog {
            let buf = depth / samplesPerMs, under = underrunTicks
            let drop = overflowDrops, gov = governorDrops / samplesPerMs
            shareLog.log("adm.render: ~\(buf)ms buffered, underruns=\(under), drops=\(drop), gov=\(gov)ms")
        }
    }

    // MARK: - Reported parameters

    var deviceInputSampleRate: Double { sampleRate }
    var deviceOutputSampleRate: Double { sampleRate }
    var inputIOBufferDuration: TimeInterval { 0.01 }
    var outputIOBufferDuration: TimeInterval { 0.01 }
    var inputNumberOfChannels: Int { Int(channels) }
    var outputNumberOfChannels: Int { Int(channels) }
    var inputLatency: TimeInterval { 0 }
    var outputLatency: TimeInterval { 0 }

    var isInitialized: Bool { initialized }
    var isPlayoutInitialized: Bool { playoutInitialized }
    var isRecordingInitialized: Bool { recordingInitialized }
    var isPlaying: Bool { playing }
    var isRecording: Bool { recording }

    // MARK: - Lifecycle (driven by WebRTC)

    func initialize(with delegate: RTCAudioDeviceDelegate) -> Bool {
        self.delegate = delegate
        initialized = true
        return true
    }

    func terminateDevice() -> Bool {
        playing = false
        recording = false
        stopRenderTimer()
        delegate = nil
        initialized = false
        playoutInitialized = false
        recordingInitialized = false
        return true
    }

    func initializePlayout() -> Bool { playoutInitialized = true; return true }
    func startPlayout() -> Bool { playing = true; return true }
    func stopPlayout() -> Bool { playing = false; return true }

    func initializeRecording() -> Bool { recordingInitialized = true; return true }
    func startRecording() -> Bool {
        fifoLock.lock()
        ringHead = 0; ringCount = 0; draining = false
        fifoLock.unlock()
        // Force WebRTC to re-read our audio params — crucially `inputNumberOfChannels` = 2. WebRTC
        // sizes its record format at ADM init (mono); without this it would read our interleaved
        // stereo frames at mono cadence → 2× speed + crackle. Do it **synchronously, before
        // `recording`/the render timer start**, so the re-read (and WebRTC's record-buffer
        // rebuild) completes before the first frame is delivered. `dispatchSync` is documented as
        // reentrancy-safe (RTCAudioDevice.h) and we are on the ADM thread, so it cannot deadlock.
        if let delegate {
            delegate.dispatchSync { delegate.notifyAudioInputParametersChange() }
        }
        recording = true
        startRenderTimer()
        shareLog.log("adm: WebRTC startRecording — timer running, channels=2 (sync notify done)")
        return true
    }
    func stopRecording() -> Bool {
        recording = false
        stopRenderTimer()
        return true
    }
}
