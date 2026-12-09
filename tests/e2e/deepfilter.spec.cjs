const { test, expect } = require('@playwright/test');
const path = require('node:path');

// Runs inside the page: builds a pipeline with the requested denoiser, plays the
// speech fixture (optionally with white noise) through it and records the raw
// and processed streams side by side to measure level, noise and delay.
async function measure(page, { denoiser, noise = 0, speech = true, seconds = 4 }) {
    await page.route('**/test-speech.wav', route => route.fulfill({ path: path.resolve(__dirname, '../fixtures/speech.wav'), contentType: 'audio/wav' }));
    return page.evaluate(async ({ denoiser, noise, speech, seconds }) => {
        const engine = await import('/js/audio/audio-engine.js');
        if (denoiser === 'deepfilter') await engine.loadDeepFilter();
        const ctx = new AudioContext({ sampleRate: 48000 });
        await ctx.resume();
        const raw = ctx.createMediaStreamDestination();
        const sources = [];
        if (speech) {
            const response = await fetch('/test-speech.wav');
            const voice = ctx.createBufferSource();
            voice.buffer = await ctx.decodeAudioData(await response.arrayBuffer());
            voice.loop = true;
            voice.connect(raw);
            sources.push(voice);
        }
        if (noise) {
            const buffer = ctx.createBuffer(1, 48000 * 2, 48000);
            const data = buffer.getChannelData(0);
            let seed = 12345;
            for (let i = 0; i < data.length; i++) {
                seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
                data[i] = ((seed / 4294967296) * 2 - 1) * noise;
            }
            const hiss = ctx.createBufferSource();
            hiss.buffer = buffer;
            hiss.loop = true;
            hiss.connect(raw);
            sources.push(hiss);
        }
        const pipeline = await engine.createAudioPipeline(raw.stream, { denoiser, noiseSuppression: true, threshold: 0, voiceActivity: false, inputGain: 1 });
        // Both streams enter this context the same way, so their offset is the pipeline's delay.
        const merger = ctx.createChannelMerger(2);
        ctx.createMediaStreamSource(raw.stream).connect(merger, 0, 0);
        ctx.createMediaStreamSource(pipeline.monitorStream).connect(merger, 0, 1);
        const recorder = ctx.createScriptProcessor(4096, 2, 1);
        const left = [], right = [];
        let recording = false;
        recorder.onaudioprocess = (event) => {
            if (!recording) return;
            left.push(new Float32Array(event.inputBuffer.getChannelData(0)));
            right.push(new Float32Array(event.inputBuffer.getChannelData(1)));
        };
        merger.connect(recorder);
        recorder.connect(ctx.destination);
        sources.forEach(source => source.start());
        try {
            await new Promise(resolve => setTimeout(resolve, 2500));
            recording = true;
            await new Promise(resolve => setTimeout(resolve, seconds * 1000));
            recording = false;
            const join = (parts) => { const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
            const input = join(left), output = join(right);
            const rms = (x) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);
            let best = -Infinity, lagSamples = 0;
            if (speech) {
                for (let lag = 0; lag <= 9600; lag += 24) {
                    let sum = 0;
                    for (let i = 0; i + lag < output.length; i += 8) sum += input[i] * output[i + lag];
                    if (sum > best) { best = sum; lagSamples = lag; }
                }
            }
            return {
                mode: pipeline.mode, load: pipeline.denoiserLoad, fallbackReason: pipeline.fallbackReason,
                inputRms: rms(input), outputRms: rms(output), delayMs: speech ? lagSamples / 48 : null,
                status: engine.deepFilterStatus(),
            };
        } finally {
            sources.forEach(source => source.stop());
            await pipeline.close();
            raw.stream.getTracks().forEach(track => track.stop());
            await ctx.close();
        }
    }, { denoiser, noise, speech, seconds });
}

test('DeepFilterNet3 removes steady noise in a worker and reports its load', async ({ page }, testInfo) => {
    test.setTimeout(120000);
    await page.goto('/Chat/Login');
    const result = await measure(page, { denoiser: 'deepfilter', noise: 0.05, speech: false });
    await testInfo.attach('deepfilter-noise', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
    expect(result.mode).toBe('deepfilter');
    expect(result.inputRms).toBeGreaterThan(0.02);
    // White noise at -31 dBFS; the 40 dB limit leaves it far below audibility.
    expect(result.outputRms).toBeLessThan(result.inputRms * 0.05);
    expect(result.load.frameMs).toBeGreaterThan(0);
    expect(result.load.share).toBeLessThan(0.5);
});

test('DeepFilterNet3 keeps speech and its added delay stays bounded', async ({ page }, testInfo) => {
    test.setTimeout(120000);
    await page.goto('/Chat/Login');
    const deep = await measure(page, { denoiser: 'deepfilter' });
    const standard = await measure(page, { denoiser: 'rnnoise' });
    await testInfo.attach('deepfilter-speech', { body: JSON.stringify({ deep, standard }, null, 2), contentType: 'application/json' });
    expect(deep.mode).toBe('deepfilter');
    expect(standard.mode).toBe('rnnoise');
    expect(deep.outputRms / deep.inputRms).toBeGreaterThan(0.4);
    expect(deep.outputRms / deep.inputRms).toBeLessThan(1.5);
    // DeepFilterNet3's 30 ms algorithmic delay plus framing and the worker cushion.
    expect(deep.delayMs - standard.delayMs).toBeLessThan(90);
});

test('an unavailable DeepFilterNet3 model leaves RNNoise 0.2 running', async ({ page }) => {
    await page.route('**/deepfilter/df3.wasm.gz', route => route.fulfill({ status: 404, body: 'missing' }));
    await page.goto('/Chat/Login');
    const result = await page.evaluate(async () => {
        const engine = await import('/js/audio/audio-engine.js');
        const error = await engine.loadDeepFilter().then(() => null, e => e.message);
        const ctx = new AudioContext({ sampleRate: 48000 });
        const raw = ctx.createMediaStreamDestination();
        const pipeline = await engine.createAudioPipeline(raw.stream, { denoiser: 'deepfilter', noiseSuppression: true });
        const mode = pipeline.mode;
        await pipeline.close();
        await ctx.close();
        return { error, mode, status: engine.deepFilterStatus().state };
    });
    expect(result.error).toContain('404');
    expect(result.status).toBe('failed');
    expect(result.mode).toBe('rnnoise');
});

async function enterRoomWithSettings(page) {
    await page.goto('/Chat/Login');
    await page.locator('#usernameInput').fill('Arda');
    await page.locator('.mode-tab[data-mode=create]').click();
    await page.locator('#createForm button[type=submit]').click();
    await expect(page.locator('#statusDot')).toHaveClass(/connected/);
    await page.locator('#settingsButton').click();
    await expect(page.locator('#settingsOverlay')).toBeVisible();
}

test('settings switch the live microphone to DeepFilterNet3 and remember it', async ({ page }, testInfo) => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await enterRoomWithSettings(page);
    const status = page.locator('#audioProcessingStatus');
    await expect(status).toContainText('RNNoise 0.2');
    await page.locator('#noiseModelSelect').selectOption('deepfilter');
    await expect(status).toContainText('DeepFilterNet3 · yüksek kalite', { timeout: 30000 });
    await page.locator('#noiseModelSelect').scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath('settings-deepfilter.png') });
    expect(await page.evaluate(() => localStorage.getItem('ardio_ns_model'))).toBe('deepfilter');

    await page.reload();
    await expect(page.locator('#statusDot')).toHaveClass(/connected/);
    await page.locator('#settingsButton').click();
    await expect(page.locator('#noiseModelSelect')).toHaveValue('deepfilter');
    await expect(status).toContainText('DeepFilterNet3 · yüksek kalite', { timeout: 30000 });

    await page.locator('#noiseModelSelect').selectOption('rnnoise');
    await expect(status).toHaveText(/^RNNoise 0\.2/);
    expect(await page.evaluate(() => localStorage.getItem('ardio_ns_model'))).toBe('rnnoise');
    expect(errors).toEqual([]);
});

test('a failed DeepFilterNet3 download keeps the room on RNNoise 0.2 and says so', async ({ page }) => {
    await page.route('**/deepfilter/df3.wasm.gz', route => route.fulfill({ status: 404, body: 'missing' }));
    await enterRoomWithSettings(page);
    const status = page.locator('#audioProcessingStatus');
    await expect(status).toContainText('RNNoise 0.2');
    await page.locator('#noiseModelSelect').selectOption('deepfilter');
    await expect(page.getByText('DeepFilterNet3 yüklenemedi; RNNoise 0.2 kullanılıyor.')).toBeVisible();
    await expect(status).toContainText('RNNoise 0.2');
    await expect(status).toContainText('DeepFilterNet3 kullanılamadı');
});

// Stand-in workers that speak df-worker.js's protocol but misbehave.
function fakeWorker(frameHandler) {
    return `self.onmessage = ({ data }) => {
        if (data?.type !== 'init') return;
        const port = data.port;
        port.onmessage = ${frameHandler};
        self.postMessage({ type: 'ready', frameLength: 480 });
    };`;
}

for (const [name, handler] of [
    ['hangs', '() => {}'],
    ['runs slower than real time', `({ data }) => { const end = performance.now() + 14; while (performance.now() < end) {} port.postMessage({ buffer: data.buffer }, [data.buffer]); }`],
]) {
    test(`a DeepFilterNet3 worker that ${name} hands the voice back to RNNoise 0.2`, async ({ page }) => {
        await page.route('**/deepfilter/df-worker.js', route => route.fulfill({ body: fakeWorker(handler), contentType: 'text/javascript' }));
        await page.goto('/Chat/Login');
        const result = await measure(page, { denoiser: 'deepfilter', seconds: 2 });
        expect(result.mode).toBe('rnnoise');
        expect(result.fallbackReason).toContain('yetişemedi');
        // Speech keeps flowing through RNNoise after the switch (RNNoise alone measures ~0.5).
        expect(result.outputRms / result.inputRms).toBeGreaterThan(0.2);
    });
}
