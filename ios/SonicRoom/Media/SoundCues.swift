import AVFAudio

/// Short, locally-played notification sounds for room events — the native analogue of the web
/// client's `playCue` / `startKnockLoop`. Each cue is synthesised once into an in-memory WAV
/// (`CueSynth`) and played with a pooled `AVAudioPlayer`, mixing into the same output route as
/// the call. They are never routed into the outgoing mic, so peers don't hear them. Share/file/
/// thunk cues from the web client are omitted — those features aren't in the native v1 scope.
@MainActor
final class SoundCues {

    enum Cue: Hashable {
        case mute, unmute          // your own mic, sustained portamento slides
        case join, leave           // a peer enters (doorbell) / leaves (closing door)
        case message               // incoming chat, glassy chime
        case peerMute, peerUnmute  // a remote peer toggled their mic, soft blip
    }

    private let sampleRate = 44_100.0
    private var cache: [Cue: Data] = [:]
    /// Live one-shot players, kept alive until they finish, then pruned on the next play.
    private var players: [AVAudioPlayer] = []
    private var knockPlayer: AVAudioPlayer?

    init() {}

    /// Pre-decode the cues so the first event of a call plays without a hitch. The cues mix into
    /// whatever route the call's (WebRTC-owned) audio session is using; this never touches it.
    func prepare() {
        for cue in [Cue.mute, .unmute, .join, .leave, .message, .peerMute, .peerUnmute] {
            _ = data(for: cue)
        }
    }

    func stop() {
        stopKnockLoop()
        for player in players { player.stop() }
        players.removeAll()
    }

    /// Play a one-shot cue. A fresh pooled player lets overlapping events (e.g. a join landing on
    /// a chat ping) sound together instead of cutting each other off.
    func play(_ cue: Cue) {
        players.removeAll { !$0.isPlaying }
        guard let player = try? AVAudioPlayer(data: data(for: cue)) else { return }
        player.prepareToPlay()
        player.play()
        players.append(player)
    }

    /// Loop a hard triple-rap knock while there are pending join requests, like the web client.
    func startKnockLoop() {
        guard knockPlayer == nil, let player = try? AVAudioPlayer(data: knockData()) else { return }
        player.numberOfLoops = -1
        player.prepareToPlay()
        player.play()
        knockPlayer = player
    }

    func stopKnockLoop() {
        knockPlayer?.stop()
        knockPlayer = nil
    }

    // MARK: - Cue synthesis

    private func data(for cue: Cue) -> Data {
        if let cached = cache[cue] { return cached }
        let wav = Self.wav(from: render(cue), sampleRate: sampleRate)
        cache[cue] = wav
        return wav
    }

    private func render(_ cue: Cue) -> [Float] {
        var synth = CueSynth(sampleRate: sampleRate)
        switch cue {
        // Mute/unmute are sustained pitch SLIDES (portamento): a mellow triangle sweep with a
        // faint octave on top. Up = unmute, down = mute.
        case .unmute:
            synth.tone(freq: 320, glideTo: 680, dur: 0.22, type: .triangle, gain: 0.22, attack: 0.02, release: 0.06)
            synth.tone(freq: 640, glideTo: 1360, dur: 0.22, type: .sine, gain: 0.06, attack: 0.02, release: 0.06)
        case .mute:
            synth.tone(freq: 680, glideTo: 300, dur: 0.22, type: .triangle, gain: 0.22, attack: 0.02, release: 0.06)
            synth.tone(freq: 1360, glideTo: 600, dur: 0.22, type: .sine, gain: 0.06, attack: 0.02, release: 0.06)
        // Someone enters → a descending two-tone doorbell ("ding-dong"), inharmonic FM bells.
        case .join:
            synth.bell(freq: 660, dur: 0.5, gain: 0.24, ratio: 1.41, index: 4)
            synth.bell(freq: 523, dur: 0.62, gain: 0.24, delay: 0.32, ratio: 1.41, index: 4)
        // Someone leaves → a door easing shut: a hinge creak swinging down in pitch, then a hard
        // wooden thunk, a bright latch click and the strike-plate rattle.
        case .leave:
            synth.creak(
                freq: 300, glideTo: 150, dur: 0.42, gain: 0.26, lfoRate: 22, depth: 0.5, filterFreq: 900, qFactor: 6)
            synth.tone(freq: 175, glideTo: 70, dur: 0.09, type: .sine, gain: 0.32, delay: 0.42, attack: 0.002)
            synth.noise(dur: 0.06, gain: 0.22, delay: 0.42, type: .lowpass, freq: 320, qFactor: 0.8, attack: 0.002)
            synth.noise(dur: 0.018, gain: 0.3, delay: 0.43, type: .bandpass, freq: 2900, qFactor: 3)
            synth.noise(dur: 0.03, gain: 0.2, delay: 0.46, type: .bandpass, freq: 1850, qFactor: 2)
        // Incoming chat → a bright two-note glassy chime (ascending fifth) with a bell ring.
        case .message:
            synth.bell(freq: 880, dur: 0.32, gain: 0.18, ratio: 2, index: 2)
            synth.bell(freq: 1320, dur: 0.42, gain: 0.18, delay: 0.1, ratio: 2, index: 2)
        // A remote peer toggled their mic → a short, soft pitch blip (down = muted, up = unmuted),
        // quieter/briefer than the self slides so "someone else" reads differently from "me".
        case .peerMute:
            synth.tone(freq: 520, glideTo: 340, dur: 0.12, type: .triangle, gain: 0.1, release: 0.05)
        case .peerUnmute:
            synth.tone(freq: 340, glideTo: 520, dur: 0.12, type: .triangle, gain: 0.1, release: 0.05)
        }
        return synth.limited()
    }

    private func knockData() -> Data {
        var synth = CueSynth(sampleRate: sampleRate)
        // Three hard, rapid raps — a fist pounding the door: each a low pitch-dropping thud with a
        // wooden lowpass body and a bright bandpass crack on top.
        for offset in [0.0, 0.13, 0.26] {
            synth.tone(freq: 220, glideTo: 80, dur: 0.08, type: .sine, gain: 0.34, delay: offset, attack: 0.001)
            synth.noise(dur: 0.06, gain: 0.26, delay: offset, type: .lowpass, freq: 800, qFactor: 0.8, attack: 0.001)
            synth.noise(dur: 0.02, gain: 0.22, delay: offset, type: .bandpass, freq: 2600, qFactor: 2, attack: 0.001)
        }
        synth.pad(to: 1.7)  // the looping period, so the knock repeats with a natural gap
        return Self.wav(from: synth.limited(), sampleRate: sampleRate)
    }

    // MARK: - WAV container

    /// Wrap mono Float samples in a 16-bit PCM WAV `Data` that `AVAudioPlayer` can decode.
    private static func wav(from samples: [Float], sampleRate: Double) -> Data {
        let bytesPerSample = 2
        let dataSize = samples.count * bytesPerSample
        var data = Data(capacity: 44 + dataSize)

        func appendString(_ string: String) { data.append(contentsOf: string.utf8) }
        func appendUInt32(_ value: UInt32) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
        func appendUInt16(_ value: UInt16) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }

        appendString("RIFF")
        appendUInt32(UInt32(36 + dataSize))
        appendString("WAVE")
        appendString("fmt ")
        appendUInt32(16)                              // PCM header size
        appendUInt16(1)                               // format = PCM
        appendUInt16(1)                               // mono
        appendUInt32(UInt32(sampleRate))              // sample rate
        appendUInt32(UInt32(sampleRate) * UInt32(bytesPerSample))  // byte rate
        appendUInt16(UInt16(bytesPerSample))          // block align
        appendUInt16(16)                              // bits per sample
        appendString("data")
        appendUInt32(UInt32(dataSize))
        for sample in samples {
            let clamped = max(-1, min(1, sample))
            appendUInt16(UInt16(bitPattern: Int16(clamped * 32_767)))
        }
        return data
    }
}
