import AudioToolbox
import AVFAudio
import OSLog
import WebRTC

/// Trace the custom stereo ADM on-device by filtering Console.app on subsystem
/// `com.oriolgomez.sonicroom` / category `stereo-adm`.
private let stereoLog = Logger(subsystem: "com.oriolgomez.sonicroom", category: "stereo-adm")

/// A custom WebRTC audio device (ADM) that captures the microphone in **stereo** and feeds
/// interleaved 16-bit PCM to WebRTC, while also rendering remote playout.
///
/// Why this exists: WebRTC's default iOS ADM records **mono** (and `.voiceChat` voice
/// processing is mono-only), so `opusStereo` on the producer is a no-op — the encoder only
/// ever sees one channel. The only supported way to hand WebRTC genuine 2-channel capture is
/// a custom `RTCAudioDevice` (the protocol's `deliverRecordedData` block explicitly accepts
/// interleaved stereo). See the canonical reference cited in `RTCAudioDevice.h`
/// (github.com/mstyura/RTCAudioDevice).
///
/// **Implementation: a single Remote I/O `AudioUnit`** — *not* `AVAudioEngine`. An earlier
/// version backed this with an `AVAudioEngine` (`AVAudioSinkNode` for capture + `AVAudioSourceNode`
/// for playout). On-device that produced periodic **send-side crackle** even though the session
/// reported a clean 48 kHz / 2-channel setup: the engine's capture tap and the playout node
/// share one render cycle, and doing per-sample float→Int16 deinterleaving on that thread
/// (alongside WebRTC's NetEQ pull during playout) overran the real-time deadline and dropped
/// capture samples. Remote I/O is the glitch-free reference design: ONE I/O unit whose input and
/// output callbacks are driven by the **same hardware clock** (no record/playout clock drift),
/// the unit's built-in converter delivers the mic already at our requested 48 kHz interleaved
/// Int16 (so WebRTC's `deviceInputSampleRate` always matches what's delivered), and the callbacks
/// hand buffers straight to `deliverRecordedData` / `getPlayoutData` with **zero per-sample work**
/// on the render thread.
///
/// Used **only** when the user opts into hi-fi/stereo voice; the default mono path keeps using
/// WebRTC's builtin ADM. NOTE: device-only — the simulator has no real stereo input.
///
/// Concurrency: WebRTC drives the protocol methods from one ADM thread; the two render callbacks
/// run on the Remote I/O real-time thread. State is plain (no locking on the audio thread, which
/// would risk priority inversion); `@unchecked Sendable` mirrors `MediaEngine`.
final class StereoAudioDevice: NSObject, RTCAudioDevice, @unchecked Sendable {

    // Canonical format WebRTC sees on both directions: interleaved Int16 at the rate the
    // session actually grants (`captureSampleRate`, read back after the unit is built — NOT a
    // hardcoded 48 kHz, which silently diverged from delivery if the SetProperty was rejected).
    // Playout is always stereo; capture uses however many channels the session actually grants.
    private let playoutChannels: UInt32 = 2
    /// The capture channel count the session actually granted, read in `buildUnitIfNeeded`.
    /// Claiming 2 channels over a mono input (Bluetooth HFP mic, no stereo data source, polar
    /// pattern rejected) makes the unit's converter fabricate the second channel — the far end
    /// gets one-sided/dual-mono "stereo" at stereo bitrate. Honest mono is correct there; the
    /// Opus encoder upmixes when the producer is stereo.
    private var captureChannels: UInt32 = 2
    /// The rate the Remote I/O unit actually delivers/accepts, read back from the live unit after
    /// `AudioUnitInitialize`. WebRTC reads `deviceInputSampleRate` from this and resamples to the
    /// Opus 48 kHz — so as long as this matches what the unit delivers, the clocks stay aligned.
    private var captureSampleRate: Double = 48_000
    /// Generous render-quantum ceiling; the I/O buffer (~10 ms @ 48 kHz ≈ 480 frames) is far below.
    private let maxFrames: UInt32 = 4_096

    private var audioUnit: AudioUnit?
    private var delegate: RTCAudioDeviceDelegate?

    // Lifecycle flags (read/written on WebRTC's ADM thread; read on the render thread).
    private var initialized = false
    private var playoutInitialized = false
    private var recordingInitialized = false
    private var playing = false
    private var recording = false

    deinit {
        if let unit = audioUnit {
            AudioOutputUnitStop(unit)
            AudioUnitUninitialize(unit)
            AudioComponentInstanceDispose(unit)
        }
    }

    // MARK: - Reported device parameters

    var deviceInputSampleRate: Double { captureSampleRate }
    var deviceOutputSampleRate: Double { captureSampleRate }
    var inputIOBufferDuration: TimeInterval { AVAudioSession.sharedInstance().ioBufferDuration }
    var outputIOBufferDuration: TimeInterval { AVAudioSession.sharedInstance().ioBufferDuration }
    var inputNumberOfChannels: Int { Int(captureChannels) }
    var outputNumberOfChannels: Int { Int(playoutChannels) }
    var inputLatency: TimeInterval { AVAudioSession.sharedInstance().inputLatency }
    var outputLatency: TimeInterval { AVAudioSession.sharedInstance().outputLatency }

    var isInitialized: Bool { initialized }
    var isPlayoutInitialized: Bool { playoutInitialized }
    var isRecordingInitialized: Bool { recordingInitialized }
    var isPlaying: Bool { playing }
    var isRecording: Bool { recording }

    // MARK: - Init / terminate

    func initialize(with delegate: RTCAudioDeviceDelegate) -> Bool {
        guard !initialized else { return true }
        self.delegate = delegate
        initialized = true
        return true
    }

    func terminateDevice() -> Bool {
        _ = stopPlayout()
        _ = stopRecording()
        if let unit = audioUnit {
            AudioUnitUninitialize(unit)
            AudioComponentInstanceDispose(unit)
            audioUnit = nil
        }
        delegate = nil
        initialized = false
        playoutInitialized = false
        recordingInitialized = false
        return true
    }

    // MARK: - Playout

    func initializePlayout() -> Bool {
        guard initialized else { return false }
        configureSession()
        guard buildUnitIfNeeded() else { return false }
        playoutInitialized = true
        return true
    }

    func startPlayout() -> Bool {
        guard playoutInitialized, buildUnitIfNeeded() else { return false }
        playing = true
        let ok = startUnitIfNeeded()
        stereoLog.log("lifecycle: startPlayout (unit started=\(ok))")
        return ok
    }

    func stopPlayout() -> Bool {
        playing = false
        stopUnitIfIdle()
        stereoLog.log("lifecycle: stopPlayout")
        return true
    }

    // MARK: - Recording

    func initializeRecording() -> Bool {
        guard initialized else { return false }
        // Configure the session and build the Remote I/O unit now. We report a fixed 48 kHz
        // `deviceInputSampleRate` (WebRTC reads it on this same ADM thread the instant we return
        // and latches it for the session) — and that is exactly what we deliver, because the unit
        // converts the hardware mic rate to our 48 kHz client format. So the delivered clock and
        // WebRTC's encoder clock are aligned by construction; no starved buffer, no crackle.
        configureSession()
        guard buildUnitIfNeeded() else { return false }
        recordingInitialized = true
        let rate = Int(captureSampleRate)
        stereoLog.log(
            "lifecycle: initializeRecording — reporting \(rate)Hz, channels=\(Int(self.captureChannels))")
        return true
    }

    func startRecording() -> Bool {
        guard recordingInitialized, buildUnitIfNeeded() else { return false }
        // Make our record params (granted channel count + rate) authoritative SYNCHRONOUSLY,
        // before the first input callback delivers a frame: WebRTC sized its record format at
        // init (mono); `notifyAudioInputParametersChange` forces it to re-read ours and rebuild
        // its record buffer. `dispatchSync` is documented reentrancy-safe (RTCAudioDevice.h) and
        // we're on the ADM thread, so it can't deadlock. Then flip `recording` on and start.
        if let delegate {
            delegate.dispatchSync { delegate.notifyAudioInputParametersChange() }
            stereoLog.log(
                "lifecycle: notifyAudioInputParametersChange (sync) done (channels=\(Int(self.captureChannels)))")
        }
        recording = true
        let ok = startUnitIfNeeded()
        stereoLog.log("lifecycle: startRecording (unit started=\(ok))")
        return ok
    }

    func stopRecording() -> Bool {
        recording = false
        stopUnitIfIdle()
        stereoLog.log("lifecycle: stopRecording")
        return true
    }

    // MARK: - Remote I/O unit

    /// Our client stream format: interleaved, signed 16-bit, at `captureSampleRate`. The
    /// packed+signed-integer flags WITHOUT `kAudioFormatFlagIsNonInterleaved` is interleaved
    /// (one buffer, L,R,L,R…) — which is exactly what `deliverRecordedData` expects.
    private func clientFormat(channels: UInt32) -> AudioStreamBasicDescription {
        let bytesPerFrame = UInt32(MemoryLayout<Int16>.size) * channels
        return AudioStreamBasicDescription(
            mSampleRate: captureSampleRate,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
            mBytesPerPacket: bytesPerFrame,
            mFramesPerPacket: 1,
            mBytesPerFrame: bytesPerFrame,
            mChannelsPerFrame: channels,
            mBitsPerChannel: 16,
            mReserved: 0)
    }

    /// Creates and initializes the Remote I/O unit with input + output enabled, our 48 kHz stereo
    /// interleaved client format on both scopes, and the two render callbacks. Idempotent.
    private func buildUnitIfNeeded() -> Bool {
        guard audioUnit == nil else { return true }

        var desc = AudioComponentDescription(
            componentType: kAudioUnitType_Output,
            componentSubType: kAudioUnitSubType_RemoteIO,
            componentManufacturer: kAudioUnitManufacturer_Apple,
            componentFlags: 0, componentFlagsMask: 0)
        guard let component = AudioComponentFindNext(nil, &desc) else { return false }
        var unit: AudioUnit?
        guard AudioComponentInstanceNew(component, &unit) == noErr, let unit else { return false }

        // Match our client rate to whatever the session actually granted (read after setActive in
        // configureSession). Forcing a hardcoded 48 kHz here was a bug: if the unit's converter
        // rejected it, it kept a different rate while we still told WebRTC 48 kHz → drift + gaps.
        let session = AVAudioSession.sharedInstance()
        let sessionRate = session.sampleRate
        if sessionRate > 0 { captureSampleRate = sessionRate }
        // Same principle for the capture channel count: deliver (and report) what the session
        // actually granted. If stereo didn't engage, forcing a 2-channel client format makes the
        // unit's converter invent the second channel — fake stereo, twice the bitrate.
        let grantedInputs = session.inputNumberOfChannels
        captureChannels = UInt32(min(2, max(1, grantedInputs)))

        var enable: UInt32 = 1
        // Bus 1 = input (mic); bus 0 = output (speaker).
        setProperty(unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &enable,
                    "enable input IO")
        setProperty(unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Output, 0, &enable,
                    "enable output IO")

        var inputFormat = clientFormat(channels: captureChannels)
        // Format the unit delivers TO us on the input bus (output scope of bus 1).
        setProperty(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &inputFormat,
                    "input-bus format")
        var outputFormat = clientFormat(channels: playoutChannels)
        // Format we provide to the output bus (input scope of bus 0).
        setProperty(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &outputFormat,
                    "output-bus format")

        var maxFr = maxFrames
        setProperty(unit, kAudioUnitProperty_MaximumFramesPerSlice, kAudioUnitScope_Global, 0,
                    &maxFr, "maxFramesPerSlice")

        let refCon = Unmanaged.passUnretained(self).toOpaque()
        // Capture: invoked when a mic slice is ready; we pull it with AudioUnitRender.
        var inputCb = AURenderCallbackStruct(inputProc: recordCallback, inputProcRefCon: refCon)
        setProperty(unit, kAudioOutputUnitProperty_SetInputCallback, kAudioUnitScope_Global, 0,
                    &inputCb, "input callback")
        // Playout: invoked when the unit needs a slice for the speaker; we fill it from WebRTC.
        var renderCb = AURenderCallbackStruct(inputProc: playoutCallback, inputProcRefCon: refCon)
        setProperty(unit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0,
                    &renderCb, "render callback")

        guard AudioUnitInitialize(unit) == noErr else {
            AudioComponentInstanceDispose(unit)
            return false
        }
        audioUnit = unit
        logNegotiatedFormat(unit, scope: kAudioUnitScope_Output, bus: 1, label: "input-bus(mic)")
        logNegotiatedFormat(unit, scope: kAudioUnitScope_Input, bus: 0, label: "output-bus(spk)")
        return true
    }

    /// Sets one audio-unit property and logs any failure (rather than silently ignoring it, which
    /// is how the first RemoteIO cut shipped a format the unit never accepted). `inout` so we can
    /// take the address of value types of any size.
    private func setProperty<T>(
        _ unit: AudioUnit, _ id: AudioUnitPropertyID, _ scope: AudioUnitScope,
        _ element: AudioUnitElement, _ value: inout T, _ label: String
    ) {
        let status = AudioUnitSetProperty(
            unit, id, scope, element, &value, UInt32(MemoryLayout<T>.size))
        if status != noErr {
            stereoLog.error("unit: set \(label, privacy: .public) failed: \(status)")
        }
    }

    /// Reads back the format the unit ACTUALLY negotiated for a scope/bus and logs it, so a
    /// rejected SetProperty (e.g. the unit keeping non-interleaved planar instead of our requested
    /// interleaved) is visible on-device instead of silently corrupting channel layout.
    private func logNegotiatedFormat(
        _ unit: AudioUnit, scope: AudioUnitScope, bus: UInt32, label: String
    ) {
        var asbd = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        guard AudioUnitGetProperty(unit, kAudioUnitProperty_StreamFormat, scope, bus, &asbd, &size)
            == noErr
        else { return }
        let interleaved = (asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) == 0
        let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
        stereoLog.log(
            """
            unit: \(label, privacy: .public) negotiated \(Int(asbd.mSampleRate))Hz ch=\(asbd.mChannelsPerFrame) \
            bitsPerCh=\(asbd.mBitsPerChannel) bytesPerFrame=\(asbd.mBytesPerFrame) \
            interleaved=\(interleaved) float=\(isFloat)
            """)
    }

    private func startUnitIfNeeded() -> Bool {
        guard let unit = audioUnit else { return false }
        return AudioOutputUnitStart(unit) == noErr
    }

    private func stopUnitIfIdle() {
        guard !playing, !recording, let unit = audioUnit else { return }
        AudioOutputUnitStop(unit)
    }

    // MARK: - Render callbacks (real-time Remote I/O thread)

    /// Hands one mic slice to WebRTC via the **renderBlock** variant of `deliverRecordedData`
    /// (NOT the pre-filled `inputData` variant). This is load-bearing for stereo: WebRTC M140's
    /// pre-filled-`inputData` record path counts the sample buffer as `num_frames` instead of
    /// `num_frames * channels` (objc_audio_device.mm), so interleaved stereo is consumed at half
    /// rate → 2× fast + channel skew + periodic gaps. The renderBlock path sizes its buffer as
    /// `num_frames * channels` correctly. WebRTC hands the block a correctly-sized interleaved
    /// buffer and we `AudioUnitRender` the mic straight into it — no per-sample work, no scratch.
    fileprivate func renderRecord(
        flags: UnsafeMutablePointer<AudioUnitRenderActionFlags>,
        timestamp: UnsafePointer<AudioTimeStamp>, bus: UInt32, frameCount: UInt32
    ) -> OSStatus {
        guard recording, let unit = audioUnit, let delegate, frameCount <= maxFrames else {
            return noErr
        }
        // Forward the unit's own (host-time valid) timestamp — the real capture clock. The
        // renderBlock runs synchronously inside this call, so capturing the I/O-thread pointers is
        // safe (the block is NS_NOESCAPE).
        return delegate.deliverRecordedData(
            flags, timestamp, 0, frameCount, nil, nil
        ) { _, _, _, frames, inputData, _ in
            AudioUnitRender(unit, flags, timestamp, bus, frames, inputData)
        }
    }

    /// Fills the unit's output buffer from WebRTC playout. No per-sample work — `getPlayoutData`
    /// writes interleaved Int16 straight into the buffer the unit handed us.
    fileprivate func renderPlayout(
        flags: UnsafeMutablePointer<AudioUnitRenderActionFlags>,
        timestamp: UnsafePointer<AudioTimeStamp>, frameCount: UInt32,
        ioData: UnsafeMutablePointer<AudioBufferList>?
    ) -> OSStatus {
        guard let ioData else { return noErr }
        guard playing, let delegate else {
            for buffer in UnsafeMutableAudioBufferListPointer(ioData) {
                memset(buffer.mData, 0, Int(buffer.mDataByteSize))
            }
            return noErr
        }
        return delegate.getPlayoutData(flags, timestamp, 0, frameCount, ioData)
    }
}

// MARK: - AVAudioSession configuration

extension StereoAudioDevice {

    private func configureSession() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(
            .playAndRecord, mode: .default,
            options: [.allowBluetooth, .allowBluetoothA2DP, .allowAirPlay])
        try? session.setPreferredSampleRate(48_000)
        // Ask for a ~10 ms I/O buffer to match WebRTC's frame cadence.
        try? session.setPreferredIOBufferDuration(0.01)
        // Best-effort stereo input; if it doesn't engage, `buildUnitIfNeeded` reads the granted
        // channel count and falls back to honest mono capture.
        try? session.setPreferredInputNumberOfChannels(2)
        // Asking for 2 channels is NOT sufficient for genuine built-in-mic stereo: iOS also needs
        // the built-in mic selected and its data source set to the `.stereo` polar pattern
        // (WWDC20 "Capture and process stereo audio"). Without this the mic delivers mono and we
        // only ever get dual-mono. Best-effort — any failure leaves the mono fallback, which is
        // correct (just not true stereo) and must not break the session.
        configureBuiltInMicStereo(session)
        try? session.setActive(true)
        // Re-assert the stereo pattern + channel count on the now-ACTIVE session. Apple's stereo
        // capture flow applies these to an active session; on some devices the pre-activation
        // preference doesn't stick, which left `inputNumberOfChannels` at 1 (dual-mono capture).
        configureBuiltInMicStereo(session)
        try? session.setPreferredInputNumberOfChannels(2)
        // `selectedPolarPattern` (not `preferred…`) is the ground truth for whether stereo
        // beamforming actually engaged — check it on-device when the image sounds mono.
        let pattern = session.currentRoute.inputs.first?.selectedDataSource?.selectedPolarPattern
        stereoLog.log(
            """
            session: active rate=\(Int(session.sampleRate))Hz \
            inputChannels=\(session.inputNumberOfChannels) \
            pattern=\(pattern?.rawValue ?? "none", privacy: .public)
            """)
    }

    /// Selects the built-in mic and its stereo data source so 2 decorrelated channels actually
    /// arrive. Leaves the mono fallback (with a log, so the failure is visible on-device) on
    /// inputs/devices that don't support stereo.
    private func configureBuiltInMicStereo(_ session: AVAudioSession) {
        guard let builtInMic = session.availableInputs?.first(where: { $0.portType == .builtInMic })
        else {
            stereoLog.log("session: no built-in mic available — keeping current input (mono)")
            return
        }
        guard let stereoSource = builtInMic.dataSources?.first(where: {
            $0.supportedPolarPatterns?.contains(.stereo) ?? false
        }) else {
            stereoLog.log("session: built-in mic has no stereo data source — mono capture")
            return
        }
        do {
            try session.setPreferredInput(builtInMic)
            try stereoSource.setPreferredPolarPattern(.stereo)
            try builtInMic.setPreferredDataSource(stereoSource)
            // Stereo capture is oriented; pin a sensible default so L/R are well-defined.
            try session.setPreferredInputOrientation(.portrait)
        } catch {
            stereoLog.error(
                "session: stereo mic config failed: \(error.localizedDescription, privacy: .public)")
        }
    }
}

// MARK: - C callback trampolines (no captures, so usable as C function pointers)

private let recordCallback: AURenderCallback = { refCon, flags, timestamp, bus, frameCount, _ in
    let device = Unmanaged<StereoAudioDevice>.fromOpaque(refCon).takeUnretainedValue()
    return device.renderRecord(flags: flags, timestamp: timestamp, bus: bus, frameCount: frameCount)
}

private let playoutCallback: AURenderCallback = { refCon, flags, timestamp, _, frameCount, ioData in
    let device = Unmanaged<StereoAudioDevice>.fromOpaque(refCon).takeUnretainedValue()
    return device.renderPlayout(
        flags: flags, timestamp: timestamp, frameCount: frameCount, ioData: ioData)
}
