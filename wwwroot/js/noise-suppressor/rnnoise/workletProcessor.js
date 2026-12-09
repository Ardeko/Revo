/* RNNoise in the audio thread.
 *
 * Ardio instantiates the RNNoise WebAssembly module itself instead of bundling
 * an Emscripten loader. The module needs only two memory helpers, so the same
 * processor runs any RNNoise build whose exports it recognizes (see
 * bindExports) and a model upgrade is a file swap.
 *
 * Every 10 ms frame also yields RNNoise's speech probability. It is published
 * in globalThis.ardioVoiceActivity so ardio-voice-gate, which shares this
 * AudioWorkletGlobalScope, can tell speech from clicks and other short noises
 * that pass the denoiser.
 */
const PROCESSOR_NAME = "@sapphi-red/web-noise-suppressor/rnnoise";
const QUANTUM = 128;
const FRAME = 480; // 10 ms at 48 kHz, RNNoise's fixed frame
const RING = 1920; // four frames, fifteen render quanta
const LATENCY = (Math.floor(FRAME / QUANTUM) + 1) * QUANTUM + QUANTUM; // 640 samples, 13.3 ms
const PCM_SCALE = 32767; // RNNoise works on 16-bit sample values
// Audio threads have no performance.now(). Date.now() ticks in whole
// milliseconds, but its rounding error averages out over a report period.
const LOAD_REPORT_FRAMES = 200; // every 2 s

function bindExports(exports) {
    if (typeof exports.rnnoise_process_frame === "function") {
        return {
            memory: exports.memory,
            start() { exports.emscripten_stack_init?.(); exports.__wasm_call_ctors?.(); },
            malloc: exports.malloc, free: exports.free,
            create: exports.rnnoise_create, destroy: exports.rnnoise_destroy, process: exports.rnnoise_process_frame,
        };
    }
    // Minified Emscripten build of @jitsi/rnnoise-wasm 0.2.1 (RNNoise 0.2 model);
    // the names come from that package's rnnoise-sync.js.
    if (exports.c instanceof WebAssembly.Memory && ["d", "e", "f", "h", "i", "j"].every((name) => typeof exports[name] === "function")) {
        return {
            memory: exports.c,
            start() { exports.d(); },
            malloc: exports.e, free: exports.f,
            create: exports.h, destroy: exports.i, process: exports.j,
        };
    }
    throw new Error("Tanınmayan RNNoise derlemesi.");
}

async function loadRnnoise(bytes) {
    let memory = null;
    const resizeHeap = (requested) => {
        const current = memory.buffer.byteLength;
        requested >>>= 0;
        if (requested <= current) return 1;
        try { memory.grow(Math.ceil((requested - current) / 65536)); return 1; } catch { return 0; }
    };
    const copy = (destination, source, count) => {
        new Uint8Array(memory.buffer).copyWithin(destination, source, source + count);
    };
    const fail = () => { throw new Error("RNNoise iç hatası."); };
    const module = await WebAssembly.compile(bytes);
    const imports = {};
    for (const { module: scope, name, kind } of WebAssembly.Module.imports(module)) {
        if (kind !== "function") throw new Error(`RNNoise beklenmeyen içe aktarma istiyor: ${scope}.${name}`);
        imports[scope] ||= {};
        // Minified builds name the same two helpers a and b.
        imports[scope][name] = name === "emscripten_resize_heap" || name === "a" ? resizeHeap
            : name === "emscripten_memcpy_big" || name === "b" ? copy : fail;
    }
    const { exports } = await WebAssembly.instantiate(module, imports);
    const api = bindExports(exports);
    memory = api.memory;
    api.start();
    return api;
}

// Buffers 128-sample render quanta into 480-sample frames with a fixed delay,
// without allocating in the audio callback.
function createDenoiser(api) {
    const state = api.create(0);
    if (!state) throw new Error("RNNoise durumu oluşturulamadı.");
    const input = api.malloc(FRAME * 4), output = api.malloc(FRAME * 4);
    if (!input || !output) throw new Error("RNNoise belleği ayrılamadı.");
    const ring = new Float32Array(RING);
    let heap = null, write = 0, read = RING - FRAME * 2, voice = 0, sequence = 0, busy = 0;
    const view = () => {
        // malloc may have grown the memory, which detaches older views.
        if (!heap || heap.buffer !== api.memory.buffer) heap = new Float32Array(api.memory.buffer);
        return heap;
    };
    return {
        get voice() { return voice; },
        get sequence() { return sequence; },
        // Milliseconds spent in RNNoise since the last call.
        takeBusy() { const value = busy; busy = 0; return value; },
        // analyzeOnly: compute the speech probability but pass the audio through,
        // with the same delay, for use beside another denoiser.
        process(samples, out, analyzeOnly) {
            ring.set(samples, write);
            write = (write + QUANTUM) % RING;
            if (write === 128 || write === 512 || write === 1024 || write === 1536) {
                read = (read + FRAME) % RING;
                const pcm = ring.subarray(read, read + FRAME);
                let memoryView = view();
                const inputIndex = input >> 2, outputIndex = output >> 2;
                for (let i = 0; i < FRAME; i++) {
                    const value = pcm[i];
                    memoryView[inputIndex + i] = Number.isFinite(value) ? value * PCM_SCALE : 0;
                }
                const started = Date.now();
                const probability = api.process(state, output, input);
                busy += Date.now() - started;
                memoryView = view();
                if (!analyzeOnly) for (let i = 0; i < FRAME; i++) pcm[i] = memoryView[outputIndex + i] / PCM_SCALE;
                voice = Number.isFinite(probability) ? Math.min(1, Math.max(0, probability)) : 0;
                sequence++;
            }
            const start = (write + RING - LATENCY) % RING;
            out.set(ring.subarray(start, start + QUANTUM));
        },
        destroy() {
            api.destroy(state);
            api.free?.(input);
            api.free?.(output);
        },
    };
}

class ArdioRnnoiseProcessor extends AudioWorkletProcessor {
    constructor(options) {
        super();
        this.destroyed = false;
        this.channels = null;
        this.loadStart = 0;
        this.analyzeOnly = options.processorOptions.analyzeOnly === true;
        // One shared record per AudioContext; the gate treats it as stale after 100 ms.
        this.activity = globalThis.ardioVoiceActivity ||= { probability: 0, sequence: 0, frame: -Infinity };
        this.port.onmessage = ({ data }) => {
            if (data === "destroy") this.destroy();
            // Lets the engine promote a detector to the denoiser if the other one fails.
            else if (data?.type === "analyzeOnly") this.analyzeOnly = data.value === true;
        };
        (async () => {
            try {
                const api = await loadRnnoise(options.processorOptions.wasmBinary);
                if (this.destroyed) return;
                const count = Math.max(1, options.processorOptions.maxChannels || 1);
                this.channels = Array.from({ length: count }, () => createDenoiser(api));
                this.loadStart = 0;
                this.port.postMessage({ type: "ready" });
            } catch (error) {
                this.port.postMessage({ type: "error", message: String(error?.message || error) });
            }
        })();
    }

    process(inputs, outputs) {
        if (this.destroyed) return false;
        const input = inputs[0], output = outputs[0];
        if (input?.length && output?.length) {
            if (this.channels) {
                const count = Math.min(input.length, output.length, this.channels.length);
                for (let channel = 0; channel < count; channel++) this.channels[channel].process(input[channel], output[channel], this.analyzeOnly);
                const first = this.channels[0];
                this.activity.probability = first.voice;
                this.activity.sequence = first.sequence;
                this.activity.frame = currentFrame;
                if (first.sequence - this.loadStart >= LOAD_REPORT_FRAMES) {
                    // Share of real time spent denoising: 10 ms of audio per frame.
                    const frames = first.sequence - this.loadStart;
                    const frameMs = this.channels.reduce((sum, channel) => sum + channel.takeBusy(), 0) / frames;
                    this.loadStart = first.sequence;
                    this.port.postMessage({ type: "load", frameMs, share: frameMs / 10 });
                }
            } else output[0].set(input[0]);
        }
        return true;
    }

    destroy() {
        this.destroyed = true;
        this.channels?.forEach((channel) => channel.destroy());
        this.channels = null;
    }
}

registerProcessor(PROCESSOR_NAME, ArdioRnnoiseProcessor);
