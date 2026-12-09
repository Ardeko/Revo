/* Audio-thread voice gate, speech leveler and peak protection. No UI timers or per-frame allocation. */

// RNNoise, when it runs in the same AudioContext, publishes the speech
// probability of its latest 10 ms frame in globalThis.ardioVoiceActivity.
// Energy alone opens the gate for any residue loud enough to cross the
// threshold, most often at the low thresholds people pick to keep word
// onsets. Also requiring recent speech keeps that residue out whenever RNNoise
// hears no speech. On the speech fixture no loud speech frame is lost: the
// smoothed probability crosses the onset within one frame, which the 10 ms
// lookahead covers.
const VOICE_ONSET = 0.5;
const VOICE_SMOOTHING = 0.35; // per RNNoise frame, about a 23 ms time constant
const VOICE_HOLD_SECONDS = 0.08; // bridges single-frame dips inside a word
const VOICE_STALE_SAMPLES = 4800; // 100 ms without updates: RNNoise is not running

// Speech leveler (automatic gain after noise suppression). It learns only from
// blocks RNNoise calls speech, so silence, breaths and the room never pull the
// gain up. Each voice is brought to about -20 dBFS RMS; the user's input gain
// is then an offset on that, not something the leveler undoes. Rises slowly
// and falls faster, so it never pumps; the lookahead limiter still guards peaks.
const LEVEL_TARGET = 0.1; // -20 dBFS RMS speech
const LEVEL_MAX_DB = 10;
const LEVEL_MIN_DB = -10;
const LEVEL_RISE_DB_PER_SECOND = 3;
const LEVEL_FALL_DB_PER_SECOND = 8;
const LEVEL_WINDOW_SECONDS = 1; // speech time averaged per estimate
const LEVEL_WARMUP_SECONDS = 0.3; // speech needed before the first adjustment
const LEVEL_SILENT_POWER = 1e-8; // -80 dBFS: muted or disconnected input

class ArdioVoiceGate extends AudioWorkletProcessor {
    constructor() {
        super();
        this.threshold = 0.06;
        this.enabled = true;
        this.remaining = 0;
        this.gain = 0;
        this.levelEnergy = 0;
        this.levelSamples = 0;
        this.voice = 0;
        this.voiceSequence = -1;
        this.voiceHold = 0;
        this.voiceKnown = false;
        // A 250 ms hold keeps word endings; the fade that follows lets breath and
        // room decay trail off instead of stopping on a hard edge.
        this.holdSamples = Math.round(sampleRate * 0.25);
        this.attackStep = 1 / (sampleRate * 0.002);
        this.releaseStep = 1 / (sampleRate * 0.06);
        // 10 ms of pre-roll lets the gate open before a newly detected syllable
        // reaches the output. The same buffer gives peak protection lookahead.
        this.delaySamples = Math.max(1, Math.round(sampleRate * 0.01));
        this.delay = new Float32Array(this.delaySamples);
        this.delayCursor = 0;
        this.sampleIndex = 0;
        this.peakValues = new Float32Array(this.delaySamples + 2);
        this.peakIndices = new Float64Array(this.delaySamples + 2);
        this.peakHead = 0;
        this.peakTail = 0;
        this.limiterGain = 1;
        this.ceiling = Math.pow(10, -1 / 20); // -1 dBFS of headroom for encoding.
        this.limiterAttack = 1 - Math.exp(-1 / (sampleRate * 0.001));
        this.limiterRelease = 1 - Math.exp(-1 / (sampleRate * 0.06));
        this.autoLevel = false;
        this.inputGain = 1;
        this.levelDb = 0;
        this.levelGain = 1;
        this.speechPower = 0;
        this.speechSamples = 0;
        this.port.onmessage = ({ data }) => {
            if (!data || data.type !== "configure") return;
            if (Number.isFinite(data.threshold)) this.threshold = Math.max(0, Math.min(0.4, data.threshold));
            this.enabled = data.enabled !== false;
            if (typeof data.autoLevel === "boolean") this.autoLevel = data.autoLevel;
            if (Number.isFinite(data.inputGain)) this.inputGain = Math.max(0, Math.min(2, data.inputGain));
        };
    }

    // Moves levelDb toward the gain that brings recent speech to the target.
    // Returns the linear gain for the end of this block.
    updateLevel(speech, energy, length) {
        const seconds = length / sampleRate;
        if (!this.autoLevel || speech === null) {
            // Without RNNoise there is no speech evidence: return to unity, never boost noise.
            const step = LEVEL_FALL_DB_PER_SECOND * seconds;
            this.levelDb = this.levelDb > 0 ? Math.max(0, this.levelDb - step) : Math.min(0, this.levelDb + step);
            if (!this.autoLevel) { this.speechPower = 0; this.speechSamples = 0; }
            return Math.pow(10, this.levelDb / 20);
        }
        const power = energy / length;
        if (speech === true && power > LEVEL_SILENT_POWER && this.inputGain > 0) {
            const weight = 1 - Math.exp(-seconds / LEVEL_WINDOW_SECONDS);
            this.speechPower = this.speechSamples ? this.speechPower + (power - this.speechPower) * weight : power;
            this.speechSamples += length;
            if (this.speechSamples >= LEVEL_WARMUP_SECONDS * sampleRate) {
                // The measured level already includes the user's gain; keep it as an offset.
                const desired = 20 * Math.log10(LEVEL_TARGET * this.inputGain / Math.sqrt(this.speechPower));
                const wanted = Math.max(LEVEL_MIN_DB, Math.min(LEVEL_MAX_DB, desired));
                const change = wanted - this.levelDb;
                this.levelDb += change > 0
                    ? Math.min(change, LEVEL_RISE_DB_PER_SECOND * seconds)
                    : Math.max(change, -LEVEL_FALL_DB_PER_SECOND * seconds);
            }
        }
        return Math.pow(10, this.levelDb / 20);
    }

    // true: speech is likely, false: RNNoise hears no speech, null: no RNNoise.
    speechLikely(length) {
        const activity = globalThis.ardioVoiceActivity;
        const now = globalThis.currentFrame;
        if (!activity || typeof now !== "number" || !(now - activity.frame <= VOICE_STALE_SAMPLES)) {
            this.voiceKnown = false;
            this.voice = 0;
            this.voiceHold = 0;
            this.voiceSequence = -1;
            return null;
        }
        this.voiceKnown = true;
        if (activity.sequence !== this.voiceSequence) {
            this.voiceSequence = activity.sequence;
            const probability = Number.isFinite(activity.probability) ? activity.probability : 0;
            this.voice += (probability - this.voice) * VOICE_SMOOTHING;
        }
        if (this.voice >= VOICE_ONSET) this.voiceHold = Math.round(sampleRate * VOICE_HOLD_SECONDS);
        else this.voiceHold = Math.max(0, this.voiceHold - length);
        return this.voiceHold > 0;
    }

    report(level, open) {
        this.port.postMessage({ type: "level", level, open, voice: this.voiceKnown ? this.voice : -1, gainDb: this.levelDb });
    }

    process(inputs, outputs) {
        const input = inputs[0]?.[0];
        const output = outputs[0]?.[0];
        if (!output) return true;
        if (!input) {
            output.fill(0);
            this.remaining = 0;
            this.gain = 0;
            this.delay.fill(0);
            this.peakHead = this.peakTail = 0;
            this.limiterGain = 1;
            this.levelEnergy = 0;
            this.levelSamples += output.length;
            if (this.levelSamples >= sampleRate / 20) {
                this.report(0, false);
                this.levelSamples = 0;
            }
            return true;
        }
        let energy = 0;
        for (let i = 0; i < input.length; i++) {
            const value = Number.isFinite(input[i]) ? input[i] : 0;
            energy += value * value;
        }
        const level = Math.min(1, Math.sqrt(energy / input.length) * 5);
        const speech = this.speechLikely(input.length);
        const gated = this.enabled && this.threshold > 0;
        // A lower closing threshold and the hold preserve word endings.
        const threshold = this.remaining > 0 ? this.threshold * 0.65 : this.threshold;
        if (!gated || (level >= threshold && speech !== false)) {
            this.remaining = this.holdSamples;
        } else {
            this.remaining = Math.max(0, this.remaining - input.length);
        }
        const open = !gated || this.remaining > 0;
        // The leveler gain ramps across the block, so a change never steps.
        const startGain = this.levelGain;
        const endGain = this.updateLevel(speech, energy, input.length);
        this.levelGain = endGain;
        const gainStep = (endGain - startGain) / output.length;
        for (let i = 0; i < output.length; i++) {
            const value = Number.isFinite(input[i]) ? input[i] : 0;
            const delayed = this.delay[this.delayCursor];
            this.delay[this.delayCursor] = value;
            this.delayCursor = (this.delayCursor + 1) % this.delaySamples;

            // Sliding maximum includes the delayed sample and its entire future
            // window. A monotonic queue keeps the work bounded per audio sample.
            const capacity = this.peakValues.length;
            const oldest = this.sampleIndex - this.delaySamples;
            while (this.peakHead !== this.peakTail && this.peakIndices[this.peakHead] < oldest) {
                this.peakHead = (this.peakHead + 1) % capacity;
            }
            // Peaks are judged after the leveler; it moves only a few dB per second,
            // so the gain at input time matches the gain at output time.
            const magnitude = Math.abs(value) * endGain;
            while (this.peakHead !== this.peakTail) {
                const previous = (this.peakTail + capacity - 1) % capacity;
                if (this.peakValues[previous] > magnitude) break;
                this.peakTail = previous;
            }
            this.peakValues[this.peakTail] = magnitude;
            this.peakIndices[this.peakTail] = this.sampleIndex++;
            this.peakTail = (this.peakTail + 1) % capacity;
            const peak = this.peakValues[this.peakHead];
            const target = peak > this.ceiling ? this.ceiling / peak : 1;
            const smoothing = target < this.limiterGain ? this.limiterAttack : this.limiterRelease;
            this.limiterGain += (target - this.limiterGain) * smoothing;
            // Only a final numerical/transient guard: the lookahead envelope has
            // already reduced gain before the overload arrives. Never amplify.
            const leveled = delayed * (startGain + gainStep * (i + 1));
            const safeGain = Math.abs(leveled) > this.ceiling ? this.ceiling / Math.abs(leveled) : 1;
            this.gain = open ? Math.min(1, this.gain + this.attackStep) : Math.max(0, this.gain - this.releaseStep);
            // A smoothstep curve removes the corners at both ends of the fade.
            const shaped = this.gain * this.gain * (3 - 2 * this.gain);
            output[i] = leveled * Math.min(this.limiterGain, safeGain) * shaped;
        }
        this.levelEnergy += energy;
        this.levelSamples += input.length;
        if (this.levelSamples >= sampleRate / 20) {
            this.report(Math.min(1, Math.sqrt(this.levelEnergy / this.levelSamples) * 5), open);
            this.levelEnergy = 0;
            this.levelSamples = 0;
        }
        return true;
    }
}

registerProcessor("ardio-voice-gate", ArdioVoiceGate);
