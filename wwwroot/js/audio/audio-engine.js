/* Capture -> high-pass -> RNNoise 0.2 -> user gain -> speech-aware voice gate + leveler + limiter -> WebRTC.
 * High quality mode: capture -> high-pass -> DeepFilterNet3 (worker) -> RNNoise speech detection -> same tail. */
export function finiteNumber(value, fallback, min, max) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

// RNNoise 0.2 (2024 model). Extracted from @jitsi/rnnoise-wasm by `npm run vendor`.
export const RNNOISE_MODEL_URL = "/js/noise-suppressor/rnnoise-0.2.wasm";

let noiseAssets;
async function loadNoiseAssets() {
    if (!noiseAssets) {
        noiseAssets = (async () => {
            const module = await import("../noise-suppressor/index.js");
            const response = await fetch(RNNOISE_MODEL_URL);
            if (!response.ok) throw new Error(`Ses modeli yüklenemedi: HTTP ${response.status}`);
            const wasmBinary = await response.arrayBuffer();
            if (!WebAssembly.validate(wasmBinary)) throw new Error("RNNoise dosyası geçersiz.");
            return { ...module, wasmBinary };
        })().catch((error) => { noiseAssets = null; throw error; });
    }
    return noiseAssets;
}

// DeepFilterNet3 (libDF, model baked in), gzip-compressed by `npm run vendor`.
// About 12 MB, so it loads only when someone picks the high quality mode.
export const DEEPFILTER_MODEL_URL = "/js/noise-suppressor/deepfilter/df3.wasm.gz";
export const DEEPFILTER_ATTEN_LIMIT_DB = 40;
const deepFilter = { state: "idle", module: null, promise: null, progress: 0, listeners: new Set() };

// "idle" | "loading" | "ready" | "failed", and download progress 0..1.
export function deepFilterStatus() {
    return { state: deepFilter.state, progress: deepFilter.progress };
}

export function onDeepFilterProgress(listener) {
    deepFilter.listeners.add(listener);
    return () => deepFilter.listeners.delete(listener);
}

function reportDeepFilter() {
    for (const listener of deepFilter.listeners) {
        try { listener(deepFilterStatus()); } catch { /* a listener must not stop the download */ }
    }
}

// Downloads, inflates and compiles the module once per page; workers reuse it.
export function loadDeepFilter() {
    if (deepFilter.promise) return deepFilter.promise;
    deepFilter.state = "loading";
    deepFilter.progress = 0;
    reportDeepFilter();
    deepFilter.promise = (async () => {
        if (typeof DecompressionStream !== "function" || typeof Worker !== "function" || typeof MessageChannel !== "function") {
            throw new Error("Bu tarayıcı DeepFilterNet3'ü desteklemiyor.");
        }
        const response = await fetch(DEEPFILTER_MODEL_URL);
        if (!response.ok || !response.body) throw new Error(`DeepFilterNet3 modeli yüklenemedi: HTTP ${response.status}`);
        const total = Number(response.headers.get("Content-Length")) || 0;
        let received = 0;
        const counted = response.body.pipeThrough(new TransformStream({
            transform(chunk, controller) {
                received += chunk.byteLength;
                if (total) { deepFilter.progress = Math.min(1, received / total); reportDeepFilter(); }
                controller.enqueue(chunk);
            },
        }));
        const inflated = counted.pipeThrough(new DecompressionStream("gzip"));
        if (typeof WebAssembly.compileStreaming === "function") {
            return WebAssembly.compileStreaming(new Response(inflated, { headers: { "Content-Type": "application/wasm" } }));
        }
        return WebAssembly.compile(await new Response(inflated).arrayBuffer());
    })().then((module) => {
        deepFilter.module = module;
        deepFilter.state = "ready";
        deepFilter.progress = 1;
        reportDeepFilter();
        return module;
    }, (error) => {
        deepFilter.state = "failed";
        deepFilter.promise = null;
        reportDeepFilter();
        throw error;
    });
    return deepFilter.promise;
}

// Starts a worker with the compiled module and a bridge node in ctx, joined by
// their own MessagePort so frames never pass through the page's main thread.
async function startDeepFilter(ctx, module, { onLoad, onUnderrun, onBacklog }) {
    const worker = new Worker("/js/noise-suppressor/deepfilter/df-worker.js");
    const channel = new MessageChannel();
    let node = null;
    const stop = () => {
        try { node?.port.postMessage("destroy"); } catch { /* closed */ }
        try { node?.disconnect(); } catch { /* detached */ }
        worker.terminate();
    };
    try {
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("DeepFilterNet3 hazırlanamadı.")), 15000);
            worker.onerror = (event) => { clearTimeout(timer); reject(new Error(event.message || "DeepFilterNet3 başlatılamadı.")); };
            worker.onmessage = ({ data }) => {
                if (data?.type === "ready") { clearTimeout(timer); resolve(); }
                if (data?.type === "error") { clearTimeout(timer); reject(new Error(data.message)); }
            };
            worker.postMessage({ type: "init", module, port: channel.port2, attenLimit: DEEPFILTER_ATTEN_LIMIT_DB }, [channel.port2]);
        });
        await ctx.audioWorklet.addModule("/js/noise-suppressor/deepfilter/bridge-processor.js");
        node = new AudioWorkletNode(ctx, "ardio-df-bridge", {
            numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit",
        });
        node.port.onmessage = ({ data }) => {
            if (data?.type === "underrun") onUnderrun(data);
            else if (data?.type === "backlog") onBacklog(data);
        };
        node.port.postMessage({ type: "connect", port: channel.port1 }, [channel.port1]);
        worker.onmessage = ({ data }) => { if (data?.type === "load" && Number.isFinite(data.frameMs)) onLoad(data); };
        return { node, worker, stop };
    } catch (error) {
        stop();
        throw error;
    }
}

function waitForWorklet(node, timeoutMs = 6000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error("RNNoise hazırlanamadı.")), timeoutMs);
        const finish = (error) => {
            clearTimeout(timer);
            node.port.removeEventListener("message", receive);
            node.removeEventListener("processorerror", failed);
            if (error) reject(error); else resolve();
        };
        const failed = () => finish(new Error("RNNoise ses işlemcisi başlatılamadı."));
        const receive = ({ data }) => {
            if (data?.type === "ready") finish();
            if (data?.type === "error") finish(new Error(data.message || "RNNoise başlatılamadı."));
        };
        node.port.addEventListener("message", receive);
        node.addEventListener("processorerror", failed);
        node.port.start();
    });
}

// Each underrun grows the bridge's cushion (up to 60 ms). Repeated underruns
// within a short window mean the device cannot keep up; the pipeline then
// returns to RNNoise. Isolated hiccups in a long call do not add up.
const DEEPFILTER_MAX_UNDERRUNS = 8;
const DEEPFILTER_UNDERRUN_WINDOW_MS = 30000;

export async function createAudioPipeline(rawStream, options = {}) {
    // denoiser: "rnnoise" or "deepfilter". DeepFilterNet3 is used only when its
    // module is already loaded (loadDeepFilter); otherwise RNNoise runs.
    const { noiseSuppression = true, denoiser: requestedDenoiser = "rnnoise", onLevel = () => {}, onStatus = () => {} } = options;
    const track = rawStream.getAudioTracks()[0];
    if (!track) throw new Error("Mikrofon ses kanalı bulunamadı.");
    if (track.readyState === "ended") throw new Error("Mikrofon bağlantısı kesildi.");
    let ctx, source, filter, gain, gate, denoiser, destination, analyser, deep = null;
    let meterTimer, closed = false, mode = "off", fallingBack = false, denoiserLoad = null, fallbackReason = null;
    const nodes = [];

    // DeepFilterNet3 failed at runtime: the RNNoise detector becomes the denoiser.
    function leaveDeepFilter(reason) {
        if (closed || !deep) return;
        console.warn("DeepFilterNet3 durduruldu; RNNoise 0.2 kullanılacak:", reason);
        const failed = deep;
        deep = null;
        try { filter.disconnect(failed.node); } catch { /* detached */ }
        failed.stop();
        fallbackReason = String(reason?.message || reason);
        denoiserLoad = null;
        if (denoiser) {
            denoiser.port.postMessage({ type: "analyzeOnly", value: false });
            filter.connect(denoiser);
            mode = "rnnoise";
            onStatus(mode);
        } else {
            // RNNoise had already failed as well: last resort is the browser's filter.
            filter.connect(gain);
            browserSuppression().then((next) => { mode = next; if (!closed) onStatus(mode); });
        }
    }

    async function browserSuppression() {
        if (!noiseSuppression) return "off";
        try {
            if (typeof track.applyConstraints === "function") {
                await track.applyConstraints({ ...track.getConstraints?.(), noiseSuppression: true });
            }
            const settings = track.getSettings?.() || {};
            return settings.noiseSuppression === true ? "browser" : "unavailable";
        } catch { return "unavailable"; }
    }

    const pipeline = {
        stream: null,
        monitorStream: null,
        rawStream,
        get context() { return ctx; },
        get mode() { return mode; },
        get supportsGain() { return !!gain; },
        get supportsGate() { return !!gate; },
        // { frameMs, share } measured every 2 s where the denoiser runs, or null.
        get denoiserLoad() { return mode === "rnnoise" || mode === "deepfilter" ? denoiserLoad : null; },
        // Why the requested DeepFilterNet3 is not running, if it stopped.
        get fallbackReason() { return fallbackReason; },
        configure({ inputGain = 1, threshold = 0.06, voiceActivity = true, autoLevel = false } = {}) {
            const userGain = finiteNumber(inputGain, 1, 0, 2);
            if (gain) gain.gain.setTargetAtTime(userGain, ctx.currentTime, 0.015);
            // The leveler needs the user's gain so it can keep it as an offset.
            gate?.port.postMessage({ type: "configure", threshold, enabled: voiceActivity, autoLevel: !!autoLevel, inputGain: userGain });
        },
        resume() {
            if (ctx?.state === "suspended") ctx.resume().catch(() => {});
        },
        async close() {
            if (closed) return;
            closed = true;
            clearInterval(meterTimer);
            deep?.stop();
            deep = null;
            try { denoiser?.destroy(); } catch { /* failed processor */ }
            for (const node of nodes) {
                try { node.disconnect(); } catch { /* already detached */ }
                try { node.port?.close(); } catch { /* already closed */ }
            }
            pipeline.stream?.getTracks().forEach((t) => t.stop());
            pipeline.monitorStream?.getTracks().forEach((t) => t.stop());
            if (ctx && ctx.state !== "closed") await ctx.close().catch(() => {});
        },
    };

    try {
        const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!Context) throw new Error("Web Audio desteklenmiyor.");
        ctx = new Context({ sampleRate: 48000, latencyHint: "interactive" });
        source = ctx.createMediaStreamSource(rawStream);
        filter = ctx.createBiquadFilter();
        filter.type = "highpass";
        filter.frequency.value = 70;
        filter.Q.value = 0.707;
        gain = ctx.createGain();
        source.connect(filter);
        nodes.push(source, filter, gain);
        destination = ctx.createMediaStreamDestination();
        destination.channelCount = 1;
        nodes.push(destination);
        let tail = filter;

        if (ctx.audioWorklet && typeof AudioWorkletNode !== "undefined") {
            try {
                await ctx.audioWorklet.addModule("/js/audio/voice-gate.js");
                gate = new AudioWorkletNode(ctx, "ardio-voice-gate", { outputChannelCount: [1], channelCount: 1, channelCountMode: "explicit" });
                gate.port.onmessage = ({ data }) => { if (!closed && data?.type === "level") onLevel(data.level, data.open, data.voice); };
                nodes.push(gate);
            } catch (error) { console.warn("Ses etkinliği işleme kullanılamıyor:", error); }

            if (noiseSuppression && ctx.sampleRate === 48000) {
                try {
                    const assets = await loadNoiseAssets();
                    await ctx.audioWorklet.addModule("/js/noise-suppressor/rnnoise/workletProcessor.js");
                    const wantDeepFilter = requestedDenoiser === "deepfilter" && deepFilter.module !== null;
                    // With DeepFilterNet3, RNNoise only detects speech on its output, so the
                    // gate's speech probability stays aligned with the audio it gates.
                    denoiser = new assets.RnnoiseWorkletNode(ctx, { maxChannels: 1, wasmBinary: assets.wasmBinary, analyzeOnly: wantDeepFilter });
                    nodes.push(denoiser);
                    await waitForWorklet(denoiser);
                    denoiser.port.addEventListener("message", ({ data }) => {
                        if (data?.type === "load" && Number.isFinite(data.frameMs) && mode === "rnnoise") denoiserLoad = { frameMs: data.frameMs, share: data.share };
                    });
                    if (wantDeepFilter) {
                        try {
                            const underrunTimes = [];
                            deep = await startDeepFilter(ctx, deepFilter.module, {
                                onLoad: (load) => { if (mode === "deepfilter") denoiserLoad = { frameMs: load.frameMs, share: load.share }; },
                                onUnderrun: () => {
                                    const now = performance.now();
                                    underrunTimes.push(now);
                                    while (now - underrunTimes[0] > DEEPFILTER_UNDERRUN_WINDOW_MS) underrunTimes.shift();
                                    if (underrunTimes.length >= DEEPFILTER_MAX_UNDERRUNS) leaveDeepFilter(new Error("Cihaz DeepFilterNet3'e yetişemedi."));
                                },
                                // Slower than real time or hung: the queue would only add latency.
                                onBacklog: () => leaveDeepFilter(new Error("Cihaz DeepFilterNet3'e yetişemedi.")),
                            });
                            deep.worker.addEventListener("error", (event) => leaveDeepFilter(event.message || "DeepFilterNet3 hatası"));
                            deep.node.addEventListener("processorerror", () => leaveDeepFilter("DeepFilterNet3 ses köprüsü durdu"));
                            filter.connect(deep.node);
                            deep.node.connect(denoiser);
                            mode = "deepfilter";
                        } catch (error) {
                            console.warn("DeepFilterNet3 başlatılamadı; RNNoise 0.2 kullanılacak:", error);
                            fallbackReason = String(error?.message || error);
                            deep = null;
                            denoiser.port.postMessage({ type: "analyzeOnly", value: false });
                        }
                    }
                    if (!deep) {
                        filter.connect(denoiser);
                        mode = "rnnoise";
                    }
                    tail = denoiser;
                } catch (error) {
                    console.warn("RNNoise yerine tarayıcı gürültü engellemesi kullanılacak:", error);
                    try { denoiser?.destroy(); } catch { /* failed processor */ }
                    try { denoiser?.disconnect(); denoiser?.port.close(); } catch { /* failed processor */ }
                    denoiser = null;
                    mode = await browserSuppression();
                }
            } else mode = await browserSuppression();
        } else mode = await browserSuppression();

        // User volume must not change the signal presented to the trained denoiser.
        // Keep it after suppression; the gate also protects amplified peaks.
        tail.connect(gain);
        gain.connect(gate || destination);
        if (gate) gate.connect(destination);
        const startFallbackMeter = () => {
            if (closed || meterTimer) return;
            // Metering only: a throttled UI timer must never control outgoing speech.
            analyser = ctx.createAnalyser();
            analyser.fftSize = 1024;
            const meterSource = ctx.createMediaStreamSource(destination.stream);
            meterSource.connect(analyser);
            nodes.push(meterSource, analyser);
            const samples = new Float32Array(analyser.fftSize);
            meterTimer = setInterval(() => {
                if (closed) return;
                analyser.getFloatTimeDomainData(samples);
                let energy = 0;
                for (const sample of samples) energy += sample * sample;
                onLevel(Math.min(1, Math.sqrt(energy / samples.length) * 5), true);
            }, 50);
        };
        if (mode === "rnnoise" || mode === "deepfilter") {
            denoiser.addEventListener("processorerror", async () => {
                if (closed || fallingBack) return;
                fallingBack = true;
                try { filter.disconnect(denoiser); } catch { /* failed graph */ }
                try { denoiser.disconnect(); } catch { /* failed graph */ }
                denoiser = null;
                if (deep) {
                    // DeepFilterNet3 keeps denoising; only speech detection is lost.
                    try { deep.node.disconnect(); } catch { /* failed graph */ }
                    deep.node.connect(gain);
                    tail = deep.node;
                    if (!closed) onStatus(mode);
                    return;
                }
                tail = filter;
                filter.connect(gain);
                mode = await browserSuppression();
                if (!closed) onStatus(mode);
            });
        }
        if (gate) {
            gate.addEventListener("processorerror", () => {
                if (closed || !gate) return;
                try { gain.disconnect(gate); } catch { /* failed graph */ }
                try { gate.disconnect(); gate.port.close(); } catch { /* failed graph */ }
                gain.connect(destination);
                gate = null;
                startFallbackMeter();
                onStatus(mode);
            });
        } else {
            startFallbackMeter();
        }
        pipeline.monitorStream = destination.stream;
        pipeline.stream = new MediaStream(destination.stream.getAudioTracks().map((t) => t.clone()));
        // Sender track is always closed until the caller applies its mute/PTT state.
        pipeline.stream.getAudioTracks().forEach((t) => { t.enabled = false; t.contentHint = "speech"; });
        pipeline.configure(options);
        pipeline.resume();
        return pipeline;
    } catch (error) {
        await pipeline.close();
        console.warn("İşlenmiş ses kullanılamıyor; mikrofon doğrudan aktarılacak:", error);
        mode = await browserSuppression();
        const stream = new MediaStream(rawStream.getAudioTracks().map((t) => t.clone()));
        stream.getAudioTracks().forEach((t) => { t.enabled = false; });
        return {
            stream, rawStream, monitorStream: rawStream, mode, supportsGain: false, supportsGate: false,
            configure() {}, resume() {},
            async close() { stream.getTracks().forEach((t) => t.stop()); },
        };
    }
}
