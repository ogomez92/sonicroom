import Foundation

/// Pure additive synthesis of the short UI cue waveforms, ported from the web client's
/// `sounds.ts`. Each builder writes (adds) into a growing mono `Float` sample buffer at
/// `sampleRate`; `SoundCues` wraps the result in an in-memory WAV. There is no audio-engine or
/// actor state here — just math — so it stays trivially testable and the timbres match the web
/// client note-for-note (FM doorbell, synthesised closing door, portamento mute/unmute slides,
/// glassy chime, hard triple-rap knock).
struct CueSynth {
    let sampleRate: Double
    private(set) var samples: [Float] = []

    init(sampleRate: Double) { self.sampleRate = sampleRate }

    enum Wave { case sine, triangle, square, sawtooth }
    enum Filter { case lowpass, bandpass }

    // MARK: - Primitives

    /// A single oscillator note: optional exponential pitch glide, with a click-free gain
    /// envelope (fast fade-in, exponential fade-out, optional sustain when `release` is set).
    mutating func tone(
        freq: Double, glideTo: Double? = nil, dur: Double, type: Wave = .sine,
        gain: Double = 0.14, delay: Double = 0, attack: Double = 0.012, release: Double? = nil
    ) {
        let start = reserve(delay: delay, dur: dur)
        let count = frameCount(dur)
        var phase = 0.0
        for i in 0..<count {
            let time = Double(i) / sampleRate
            let freqAt = glideTo.map { freq * pow($0 / freq, time / dur) } ?? freq
            phase += 2 * .pi * freqAt / sampleRate
            let envGain = ampEnv(time: time, dur: dur, peak: gain, attack: attack, release: release)
            samples[start + i] += Float(waveform(type, phase) * envGain)
        }
    }

    /// 2-operator FM bell: a sine carrier whose pitch is modulated by a second sine whose
    /// depth decays fast — a bright metallic strike settling into a pure ring.
    mutating func bell(
        freq: Double, dur: Double, gain: Double = 0.2, delay: Double = 0,
        ratio: Double = 1.41, index: Double = 4
    ) {
        let start = reserve(delay: delay, dur: dur)
        let count = frameCount(dur)
        let startDepth = freq * ratio * index
        var carrierPhase = 0.0
        var modPhase = 0.0
        for i in 0..<count {
            let time = Double(i) / sampleRate
            let depth = expRamp(time, 0, dur * 0.5, startDepth, startDepth * 0.02)
            modPhase += 2 * .pi * (freq * ratio) / sampleRate
            let instantaneous = freq + sin(modPhase) * depth
            carrierPhase += 2 * .pi * instantaneous / sampleRate
            let envGain = ampEnv(time: time, dur: dur, peak: gain, attack: 0.006, release: nil)
            samples[start + i] += Float(sin(carrierPhase) * envGain)
        }
    }

    /// Filtered white-noise burst — the raw material for the door's air whoosh, wood thud
    /// and latch click. The biquad cutoff can sweep over the burst (`freqEnd`).
    mutating func noise(
        dur: Double, gain: Double = 0.2, delay: Double = 0, type: Filter = .lowpass,
        freq: Double, freqEnd: Double? = nil, qFactor: Double = 1, attack: Double = 0.005
    ) {
        let start = reserve(delay: delay, dur: dur)
        let count = frameCount(dur)
        var biquad = Biquad()
        for i in 0..<count {
            let time = Double(i) / sampleRate
            let cutoff = freqEnd.map { expRamp(time, 0, dur, freq, $0) } ?? freq
            biquad.update(type: type, freq: cutoff, qFactor: qFactor, sampleRate: sampleRate)
            let filtered = biquad.process(Double.random(in: -1...1))
            let envGain = ampEnv(time: time, dur: dur, peak: gain, attack: attack, release: nil)
            samples[start + i] += Float(filtered * envGain)
        }
    }

    /// A hinge creak: a sawtooth glides in pitch through a bandpass for the "eee" vowel while
    /// a fast square LFO chops its amplitude — that ratchety modulation is the stick-slip wood.
    mutating func creak(
        freq: Double, glideTo: Double? = nil, dur: Double, gain: Double = 0.16, delay: Double = 0,
        lfoRate: Double = 24, depth: Double = 0.45, filterFreq: Double = 760, qFactor: Double = 5
    ) {
        let start = reserve(delay: delay, dur: dur)
        let count = frameCount(dur)
        var biquad = Biquad()
        biquad.update(type: .bandpass, freq: filterFreq, qFactor: qFactor, sampleRate: sampleRate)
        let glissEnd = glideTo ?? freq
        var oscPhase = 0.0
        var lfoPhase = 0.0
        for i in 0..<count {
            let time = Double(i) / sampleRate
            let progress = time / dur
            let oscFreq = freq + (glissEnd - freq) * progress
            oscPhase += 2 * .pi * oscFreq / sampleRate
            let filtered = biquad.process(waveform(.sawtooth, oscPhase))
            let lfoFreq = lfoRate + lfoRate * 0.8 * progress  // accelerates lfoRate -> lfoRate * 1.8
            lfoPhase += 2 * .pi * lfoFreq / sampleRate
            let square = sin(lfoPhase) >= 0 ? 1.0 : -1.0
            let amplitude = (1 - depth) + depth * square
            let envGain = ampEnv(time: time, dur: dur, peak: gain, attack: 0.04, release: 0.06)
            samples[start + i] += Float(filtered * amplitude * envGain)
        }
    }

    /// Pad the buffer out to `seconds` with silence (used to give the looping knock its period).
    mutating func pad(to seconds: Double) {
        let needed = Int((seconds * sampleRate).rounded(.up))
        if samples.count < needed {
            samples.append(contentsOf: repeatElement(0, count: needed - samples.count))
        }
    }

    /// Soft-limit the finished cue so overlapping voices can't clip the output.
    func limited() -> [Float] {
        samples.map { Float(tanh(Double($0))) }
    }

    // MARK: - Helpers

    /// Grow the buffer to fit a primitive at `delay` lasting `dur`, returning its start index.
    private mutating func reserve(delay: Double, dur: Double) -> Int {
        let start = Int(delay * sampleRate)
        let end = start + frameCount(dur) + 1
        if samples.count < end {
            samples.append(contentsOf: repeatElement(0, count: end - samples.count))
        }
        return start
    }

    private func frameCount(_ dur: Double) -> Int { Int(dur * sampleRate) }

    private func waveform(_ type: Wave, _ phase: Double) -> Double {
        let twoPi = 2 * Double.pi
        var angle = phase.truncatingRemainder(dividingBy: twoPi)
        if angle < 0 { angle += twoPi }
        switch type {
        case .sine: return sin(angle)
        case .triangle: return 2 / .pi * asin(sin(angle))
        case .square: return angle < .pi ? 1 : -1
        case .sawtooth: return angle / .pi - 1
        }
    }

    /// Click-free amplitude envelope matching the web client's `exponentialRampToValueAtTime`
    /// shape: fade up to `peak` over `attack`, optional sustain, then exponential fade to silence.
    private func ampEnv(time: Double, dur: Double, peak: Double, attack: Double, release: Double?) -> Double {
        let floorValue = 0.0001
        let rise = max(attack, 0.0005)
        if let release {
            let hold = max(rise, dur - release)
            if time < rise { return expRamp(time, 0, rise, floorValue, peak) }
            if time < hold { return peak }
            return expRamp(time, hold, dur, peak, floorValue)
        }
        if time < rise { return expRamp(time, 0, rise, floorValue, peak) }
        return expRamp(time, rise, dur, peak, floorValue)
    }

    /// Exponential interpolation between two positive control points (clamped outside the span).
    private func expRamp(_ time: Double, _ start: Double, _ end: Double, _ from: Double, _ toValue: Double) -> Double {
        if time <= start { return from }
        if time >= end { return toValue }
        return from * pow(toValue / from, (time - start) / (end - start))
    }
}

/// A direct-form biquad (RBJ cookbook) for the noise/creak filters — recomputed per sample so
/// the cutoff can sweep during a burst.
private struct Biquad {
    private var feedForward0 = 1.0, feedForward1 = 0.0, feedForward2 = 0.0
    private var feedBack1 = 0.0, feedBack2 = 0.0
    private var inputHistory1 = 0.0, inputHistory2 = 0.0
    private var outputHistory1 = 0.0, outputHistory2 = 0.0

    mutating func update(type: CueSynth.Filter, freq: Double, qFactor: Double, sampleRate: Double) {
        let omega = 2 * .pi * freq / sampleRate
        let cosOmega = cos(omega)
        let alpha = sin(omega) / (2 * max(qFactor, 0.0001))
        let numerator0: Double, numerator1: Double, numerator2: Double
        switch type {
        case .lowpass:
            numerator0 = (1 - cosOmega) / 2; numerator1 = 1 - cosOmega; numerator2 = (1 - cosOmega) / 2
        case .bandpass:  // constant 0 dB peak gain, matching WebAudio's "bandpass"
            numerator0 = alpha; numerator1 = 0; numerator2 = -alpha
        }
        let denominator = 1 + alpha
        feedForward0 = numerator0 / denominator
        feedForward1 = numerator1 / denominator
        feedForward2 = numerator2 / denominator
        feedBack1 = -2 * cosOmega / denominator
        feedBack2 = (1 - alpha) / denominator
    }

    mutating func process(_ input: Double) -> Double {
        let output = feedForward0 * input + feedForward1 * inputHistory1 + feedForward2 * inputHistory2
            - feedBack1 * outputHistory1 - feedBack2 * outputHistory2
        inputHistory2 = inputHistory1; inputHistory1 = input
        outputHistory2 = outputHistory1; outputHistory1 = output
        return output
    }
}
