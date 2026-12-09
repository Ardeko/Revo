/* Audio-thread side of DeepFilterNet3: frames out to the worker, denoised frames back in.
 *
 * The audio thread only copies samples. Each 480-sample (10 ms) frame goes to
 * df-worker.js over a MessagePort as a transferred buffer and comes back
 * denoised in the same buffer, which then returns to a small pool, so steady
 * state allocates nothing. Output starts once a cushion of processed audio is
 * queued (two frames, 20 ms), which absorbs worker scheduling jitter. If the
 * worker still falls behind, the output fades out instead of clicking, the
 * cushion grows by a frame and playback resumes with a fade in. Frames still
 * at the worker are counted: a worker that is slower than real time (or hung)
 * builds a queue, which would add latency, so past 150 ms of backlog the
 * bridge reports it and the pipeline returns to RNNoise.
 */
const FRAME = 480;
const START_CUSHION_FRAMES = 2;
const MAX_CUSHION_FRAMES = 6;
const OUT_CAPACITY = FRAME * 16; // 160 ms
const POOL_LIMIT = 12;
const UNDERRUN_DECAY = 0.96; // per sample: about 2 ms to silence
const MAX_IN_FLIGHT_FRAMES = 15; // 150 ms queued at the worker

class ArdioDeepFilterBridge extends AudioWorkletProcessor {
    constructor(options) {
        super();
        const requested = options?.processorOptions?.cushionFrames;
        const frames = Number.isFinite(requested) ? Math.max(1, Math.min(MAX_CUSHION_FRAMES, Math.round(requested))) : START_CUSHION_FRAMES;
        this.cushion = frames * FRAME;
        this.pool = [];
        this.frame = new Float32Array(FRAME);
        this.fill = 0;
        this.out = new Float32Array(OUT_CAPACITY);
        this.outRead = 0;
        this.outWrite = 0;
        this.outCount = 0;
        this.primed = false;
        this.fadeIn = true; // the first output also ramps up from silence
        this.tail = 0;
        this.underruns = 0;
        this.inFlight = 0;
        this.backlogReported = false;
        this.worker = null;
        this.stopped = false;
        this.port.onmessage = ({ data }) => {
            if (data?.type === "connect" && data.port) {
                this.worker = data.port;
                this.worker.onmessage = ({ data: message }) => this.receive(message);
            } else if (data === "destroy") {
                this.stopped = true;
                try { this.worker?.close(); } catch { /* already closed */ }
                this.worker = null;
            }
        };
    }

    receive(message) {
        if (!message?.buffer) return;
        this.inFlight = Math.max(0, this.inFlight - 1);
        const frame = new Float32Array(message.buffer);
        if (frame.length !== FRAME) return;
        // On overflow (output stalled) the oldest audio would be stale anyway: drop the frame.
        if (this.outCount + FRAME <= OUT_CAPACITY) {
            const first = Math.min(FRAME, OUT_CAPACITY - this.outWrite);
            this.out.set(frame.subarray(0, first), this.outWrite);
            if (first < FRAME) this.out.set(frame.subarray(first), 0);
            this.outWrite = (this.outWrite + FRAME) % OUT_CAPACITY;
            this.outCount += FRAME;
        }
        if (this.pool.length < POOL_LIMIT) this.pool.push(frame);
    }

    send(input) {
        let offset = 0;
        while (offset < input.length) {
            const take = Math.min(FRAME - this.fill, input.length - offset);
            this.frame.set(input.subarray(offset, offset + take), this.fill);
            this.fill += take;
            offset += take;
            if (this.fill === FRAME) {
                const full = this.frame;
                this.frame = this.pool.pop() || new Float32Array(FRAME);
                this.fill = 0;
                this.worker.postMessage({ buffer: full.buffer }, [full.buffer]);
                this.inFlight++;
                if (this.inFlight > MAX_IN_FLIGHT_FRAMES && !this.backlogReported) {
                    this.backlogReported = true;
                    this.port.postMessage({ type: "backlog", frames: this.inFlight });
                }
            }
        }
    }

    process(inputs, outputs) {
        if (this.stopped) return false;
        const input = inputs[0]?.[0];
        const output = outputs[0]?.[0];
        if (input && this.worker) this.send(input);
        if (!output) return true;
        if (!this.primed && this.outCount >= this.cushion) this.primed = true;
        if (this.primed && this.outCount >= output.length) {
            const length = output.length;
            for (let i = 0; i < length; i++) {
                const value = this.out[this.outRead];
                this.outRead = (this.outRead + 1) % OUT_CAPACITY;
                output[i] = this.fadeIn ? value * (i + 1) / length : value;
            }
            this.outCount -= length;
            this.fadeIn = false;
            this.tail = output[length - 1];
            return true;
        }
        if (this.primed) {
            // The worker fell behind: wait for a deeper cushion next time.
            this.primed = false;
            this.fadeIn = true;
            this.underruns++;
            this.cushion = Math.min(MAX_CUSHION_FRAMES * FRAME, this.cushion + FRAME);
            this.port.postMessage({ type: "underrun", underruns: this.underruns, cushionMs: this.cushion / 48 });
        }
        for (let i = 0; i < output.length; i++) {
            this.tail *= UNDERRUN_DECAY;
            output[i] = this.tail;
        }
        return true;
    }
}

registerProcessor("ardio-df-bridge", ArdioDeepFilterBridge);
