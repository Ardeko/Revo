const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

const engineModule = import(pathToFileURL(path.resolve(__dirname, '../wwwroot/js/audio/audio-engine.js')).href);

function createGate(scope = {}) {
    let Processor;
    const messages = [];
    const context = {
        sampleRate: 48000,
        AudioWorkletProcessor: class { constructor() { this.port = { postMessage: message => messages.push(message) }; } },
        registerProcessor(name, type) { assert.equal(name, 'ardio-voice-gate'); Processor = type; },
        ...scope,
    };
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../wwwroot/js/audio/voice-gate.js'), 'utf8'), context);
    const gate = new Processor();
    return {
        gate, messages, context,
        configure(data) { gate.port.onmessage({ data: { type: 'configure', ...data } }); },
        frame(amplitude, blocks = 1, beforeBlock = () => {}) {
            let output;
            for (let block = 0; block < blocks; block++) {
                beforeBlock();
                output = new Float32Array(128);
                gate.process([[new Float32Array(128).fill(amplitude)]], [[output]]);
                if (typeof context.currentFrame === 'number') context.currentFrame += 128;
            }
            return output;
        },
    };
}

test('voice gate suppresses low noise, opens for speech and holds syllable endings', () => {
    const gate = createGate();
    assert.equal(gate.frame(0.001, 30).every(value => value === 0), true);
    // The 10 ms lookahead delivers the syllable after four blocks, already at full gain.
    assert.ok(gate.frame(0.1, 4).at(-1) > 0.09);
    assert.ok(gate.frame(0.001, 50).at(-1) > 0); // 133 ms remains audible.
    assert.equal(gate.frame(0.001, 120).every(value => value === 0), true); // Closed after the hold and fade.
});

test('RNNoise speech probability keeps residual noise out and still opens for speech', () => {
    const activity = { probability: 0.02, sequence: 0, frame: 0 };
    const gate = createGate({ ardioVoiceActivity: activity, currentFrame: 0 });
    // RNNoise publishes a new probability every 10 ms, roughly every fourth block.
    let block = 0;
    const publish = probability => () => {
        activity.probability = probability;
        if (block++ % 4 === 0) activity.sequence++;
        activity.frame = gate.context.currentFrame;
    };
    // Loud enough for the energy threshold, but RNNoise hears no speech.
    assert.equal(gate.frame(0.05, 40, publish(0.02)).every(value => value === 0), true);
    assert.equal(gate.messages.every(message => message.open === false), true);
    assert.ok(gate.messages.at(-1).voice >= 0 && gate.messages.at(-1).voice < 0.1);
    // Speech opens within two probability frames; lookahead keeps the onset.
    assert.ok(gate.frame(0.05, 20, publish(0.95)).at(-1) > 0.045);
    assert.equal(gate.messages.at(-1).open, true);
    assert.ok(gate.messages.at(-1).voice > 0.5);
});

// A gate whose RNNoise record reports the given speech probability on every block.
function createLevelerGate(settings, probability = () => 0.95) {
    const activity = { probability: 0, sequence: 0, frame: 0 };
    const gate = createGate({ ardioVoiceActivity: activity, currentFrame: 0 });
    gate.configure({ threshold: 0, ...settings });
    const publish = () => {
        activity.probability = probability();
        activity.sequence++;
        activity.frame = gate.context.currentFrame;
    };
    return { ...gate, speak: (amplitude, seconds) => gate.frame(amplitude, Math.round(seconds * 48000 / 128), publish) };
}

test('speech leveler brings quiet speech up toward -20 dBFS without overshoot or steps', () => {
    const gate = createLevelerGate({ autoLevel: true });
    // The first blocks carry the input's own onset; only the leveler's ramp is measured.
    let previous = gate.speak(0.03, 0.1).at(-1), maxJump = 0;
    for (let i = 0; i < 6 * 375; i++) {
        for (const value of gate.speak(0.03, 128 / 48000)) { maxJump = Math.max(maxJump, Math.abs(value - previous)); previous = value; }
    }
    // 0.03 is -30.5 dBFS; the target is 0.1 (+10.5 dB), capped at +10 dB.
    assert.ok(previous > 0.09 && previous < 0.1, `leveled output ${previous}`);
    assert.ok(Math.abs(gate.messages.at(-1).gainDb - 10) < 0.01);
    assert.ok(maxJump < 0.001, 'the gain ramps across each block instead of stepping');
});

test('speech leveler brings loud speech down quickly and the limiter keeps the ceiling', () => {
    const gate = createLevelerGate({ autoLevel: true });
    const first = gate.speak(0.25, 0.25).at(-1);
    assert.ok(first > 0.249, 'no adjustment before the warm-up has heard enough speech');
    const settled = gate.speak(0.25, 1.3).at(-1);
    // 0.25 is -12 dBFS: -8 dB to the target, reached at 8 dB/s.
    assert.ok(Math.abs(settled - 0.1) < 0.002, `leveled output ${settled}`);
    const capped = createLevelerGate({ autoLevel: true });
    // Never more than -10 dB, even for speech 14 dB over the target.
    assert.ok(Math.abs(capped.speak(0.5, 2).at(-1) - 0.5 * Math.pow(10, -10 / 20)) < 0.002);
    const peak = createLevelerGate({ autoLevel: true });
    assert.ok(peak.speak(1.5, 0.05).every(value => Math.abs(value) <= Math.pow(10, -1 / 20) + 1e-6));
});

test('speech leveler ignores non-speech and keeps the user gain as an offset', () => {
    const noise = createLevelerGate({ autoLevel: true }, () => 0.02);
    noise.speak(0.01, 3);
    assert.equal(noise.messages.at(-1).gainDb, 0, 'noise RNNoise rejects never raises the gain');
    // The gain node already applied 0.5 before the gate: 0.03 here is 0.06 at the microphone.
    const offset = createLevelerGate({ autoLevel: true, inputGain: 0.5 });
    const output = offset.speak(0.03, 4).at(-1);
    assert.ok(Math.abs(output - 0.05) < 0.002, `half gain should settle at half the target, got ${output}`);
    const off = createLevelerGate({ autoLevel: false });
    assert.ok(Math.abs(off.speak(0.03, 3).at(-1) - 0.03) < 1e-6, 'disabled leveler is transparent');
});

test('speech leveler returns to unity without RNNoise or when turned off', () => {
    const gate = createLevelerGate({ autoLevel: true });
    gate.speak(0.03, 5);
    assert.ok(gate.messages.at(-1).gainDb > 9);
    gate.configure({ autoLevel: false });
    gate.speak(0.03, 1.5);
    assert.equal(gate.messages.at(-1).gainDb, 0);
    const stale = createLevelerGate({ autoLevel: true });
    stale.speak(0.03, 5);
    // RNNoise stops publishing: no speech evidence, so the boost is withdrawn.
    stale.frame(0.03, Math.round(2 * 48000 / 128));
    assert.equal(stale.messages.at(-1).gainDb, 0);
});

test('voice gate falls back to energy when RNNoise stops publishing', () => {
    const activity = { probability: 0.02, sequence: 1, frame: 0 };
    const gate = createGate({ ardioVoiceActivity: activity, currentFrame: 0 });
    assert.equal(gate.frame(0.05, 20).every(value => value === 0), true);
    // After 100 ms without updates the probability is stale and no longer vetoes.
    assert.ok(gate.frame(0.05, 40).at(-1) > 0.045);
    assert.equal(gate.messages.at(-1).open, true);
    assert.equal(gate.messages.at(-1).voice, -1);
});

test('voice gate supports zero threshold and push to talk without timers or document visibility', () => {
    const gate = createGate();
    gate.configure({ threshold: 0 });
    assert.ok(gate.frame(0.001, 10).at(-1) > 0);
    gate.configure({ threshold: 0.4, enabled: false });
    assert.ok(gate.frame(0.001, 150).at(-1) > 0);
    assert.ok(gate.messages.length >= 7);
    assert.equal(gate.messages.at(-1).open, true);
});

test('voice gate reports pre-gate levels so a closed gate can reopen', () => {
    const gate = createGate();
    gate.frame(0.005, 20);
    assert.equal(gate.messages.at(-1).open, false);
    assert.ok(Math.abs(gate.messages.at(-1).level - 0.025) < 0.0001);
    gate.frame(0.1, 20);
    assert.equal(gate.messages.at(-1).open, true);
});

test('voice gate smooths shutdown and handles disconnected input', () => {
    const gate = createGate();
    gate.frame(0.1, 10);
    // The lookahead first delivers the input's own step; only the gate's fade is measured.
    let previous = gate.frame(0.001, 4).at(-1), maxJump = 0;
    for (let i = 0; i < 140; i++) {
        for (const value of gate.frame(0.001)) { maxJump = Math.max(maxJump, Math.abs(value - previous)); previous = value; }
    }
    assert.equal(previous, 0, 'the gate closes after the hold');
    assert.ok(maxJump < 0.00001, 'a closed gate should fade instead of creating a click');
    const output = new Float32Array(128).fill(1);
    assert.equal(gate.gate.process([[]], [[output]]), true);
    assert.equal(output.every(value => value === 0), true);
});

class FakeTrack {
    constructor(settings = {}) { this.kind = 'audio'; this.enabled = true; this.readyState = 'live'; this.settings = settings; }
    clone() { return new FakeTrack(this.settings); }
    stop() { this.readyState = 'ended'; }
    async applyConstraints(constraints) { this.constraints = constraints; if (this.settings.supportsNoise) this.settings.noiseSuppression = constraints.noiseSuppression; }
    getSettings() { return this.settings; }
}
class FakeStream {
    constructor(tracks = [new FakeTrack()]) { this.tracks = tracks; }
    getAudioTracks() { return this.tracks; }
    getTracks() { return this.tracks; }
}
class FakeNode {
    constructor() {
        this.connections = [];
        this.gain = { setTargetAtTime: value => { this.gain.value = value; } };
        this.frequency = {};
        this.Q = {};
    }
    connect(node) { this.connections.push(node); return node; }
    disconnect(node) { this.connections = node ? this.connections.filter(connection => connection !== node) : []; }
    getFloatTimeDomainData(array) { array.fill(0.01); }
}
class FakeContext {
    constructor(options) { this.options = options; this.currentTime = 0; this.sampleRate = options.sampleRate; this.state = 'running'; }
    createMediaStreamSource() { return new FakeNode(); }
    createBiquadFilter() { return new FakeNode(); }
    createGain() { return new FakeNode(); }
    createAnalyser() { return new FakeNode(); }
    createMediaStreamDestination() { const node = new FakeNode(); node.stream = new FakeStream(); return node; }
    async close() { this.state = 'closed'; }
}

test('stored numeric zero is retained; malformed gain is bounded safely', async () => {
    const { finiteNumber } = await engineModule;
    assert.equal(finiteNumber('0', 1, 0, 2), 0);
    assert.equal(finiteNumber('NaN', 1, 0, 2), 1);
    assert.equal(finiteNumber(Infinity, 1, 0, 2), 1);
    assert.equal(finiteNumber(4, 1, 0, 2), 2);
    assert.equal(finiteNumber(-1, 1, 0, 2), 0);
});

test('processed sender starts muted, is separate from monitor, and cleanup leaves raw capture to its owner', async () => {
    global.AudioContext = FakeContext;
    global.MediaStream = FakeStream;
    const { createAudioPipeline } = await engineModule;
    const raw = new FakeStream();
    const pipeline = await createAudioPipeline(raw, { noiseSuppression: false, inputGain: 0 });
    assert.equal(pipeline.context.options.sampleRate, 48000);
    assert.equal(pipeline.mode, 'off');
    assert.equal(pipeline.supportsGain, true);
    assert.equal(pipeline.supportsGate, false);
    assert.equal(pipeline.stream.getAudioTracks()[0].enabled, false);
    assert.notEqual(pipeline.stream.getAudioTracks()[0], pipeline.monitorStream.getAudioTracks()[0]);
    pipeline.stream.getAudioTracks()[0].enabled = false;
    assert.equal(pipeline.monitorStream.getAudioTracks()[0].enabled, true);
    await pipeline.close();
    await pipeline.close();
    assert.equal(pipeline.stream.getAudioTracks()[0].readyState, 'ended');
    assert.equal(pipeline.monitorStream.getAudioTracks()[0].readyState, 'ended');
    assert.equal(raw.getAudioTracks()[0].readyState, 'live');
    assert.equal(pipeline.context.state, 'closed');
});

test('unsupported worklets use verified browser suppression and never claim RNNoise', async () => {
    global.AudioContext = FakeContext;
    global.MediaStream = FakeStream;
    const { createAudioPipeline } = await engineModule;
    const raw = new FakeStream([new FakeTrack({ supportsNoise: true })]);
    const pipeline = await createAudioPipeline(raw, { noiseSuppression: true });
    assert.equal(pipeline.mode, 'browser');
    assert.equal(raw.getAudioTracks()[0].constraints.noiseSuppression, true);
    await pipeline.close();
    const unsupported = await createAudioPipeline(new FakeStream(), { noiseSuppression: true });
    assert.equal(unsupported.mode, 'unavailable');
    await unsupported.close();
});

test('Web Audio initialization failure retains a usable, initially muted raw clone', async () => {
    global.AudioContext = class { constructor() { throw new Error('Audio context unavailable'); } };
    global.MediaStream = FakeStream;
    const { createAudioPipeline } = await engineModule;
    const raw = new FakeStream();
    const pipeline = await createAudioPipeline(raw, { noiseSuppression: false });
    assert.equal(pipeline.mode, 'off');
    assert.equal(pipeline.supportsGain, false);
    assert.equal(pipeline.stream.getAudioTracks()[0].enabled, false);
    await pipeline.close();
    assert.equal(raw.getAudioTracks()[0].readyState, 'live');
});

test('browser suppression reports unavailable when the browser ignores or refuses it', async () => {
    global.AudioContext = FakeContext;
    global.MediaStream = FakeStream;
    global.HTMLMediaElement = class {};
    const { createAudioPipeline } = await engineModule;
    for (const settings of [{ noiseSuppression: false }, {}]) {
        const pipeline = await createAudioPipeline(new FakeStream([new FakeTrack(settings)]));
        assert.equal(pipeline.mode, 'unavailable');
        await pipeline.close();
    }
    delete global.HTMLMediaElement;
});

test('browser fallback preserves echo cancellation and capture constraints', async () => {
    global.AudioContext = FakeContext;
    global.MediaStream = FakeStream;
    const { createAudioPipeline } = await engineModule;
    const track = new FakeTrack({ supportsNoise: true });
    track.getConstraints = () => ({ echoCancellation: false, autoGainControl: false, deviceId: { exact: 'headset' } });
    const pipeline = await createAudioPipeline(new FakeStream([track]));
    assert.deepEqual(track.constraints, { echoCancellation: false, autoGainControl: false, deviceId: { exact: 'headset' }, noiseSuppression: true });
    await pipeline.close();
});

test('a disconnected microphone is rejected instead of creating a live but silent sender', async () => {
    const { createAudioPipeline } = await engineModule;
    const track = new FakeTrack();
    track.stop();
    await assert.rejects(createAudioPipeline(new FakeStream([track])), /bağlantısı kesildi/);
});

class FakeWorkletNode extends FakeNode {
    static nodes = [];
    static pendingReady = null;
    constructor(context, name) {
        super();
        this.name = name;
        this.events = new Map();
        this.portEvents = new Map();
        this.port = {
            addEventListener: (type, callback) => this.portEvents.set(type, callback),
            removeEventListener: type => this.portEvents.delete(type),
            start() {}, close: () => { this.portClosed = true; }, postMessage() {},
        };
        FakeWorkletNode.nodes.push(this);
        if (name.includes('/rnnoise')) {
            const ready = () => this.portEvents.get('message')?.({ data: { type: 'ready' } });
            if (FakeWorkletNode.pendingReady) FakeWorkletNode.pendingReady(ready);
            else queueMicrotask(ready);
        }
    }
    addEventListener(type, callback) {
        if (!this.events.has(type)) this.events.set(type, new Set());
        this.events.get(type).add(callback);
    }
    removeEventListener(type, callback) { this.events.get(type)?.delete(callback); }
    async fail() { await Promise.all([...this.events.get('processorerror') || []].map(callback => callback())); }
}

class FakeWorkletContext extends FakeContext {
    constructor(options) { super(options); this.audioWorklet = { addModule: async () => {} }; }
    createGain() { this.inputGain = super.createGain(); return this.inputGain; }
    createMediaStreamDestination() { this.output = super.createMediaStreamDestination(); return this.output; }
}

function setupWorklets() {
    global.AudioContext = FakeWorkletContext;
    global.AudioWorkletNode = FakeWorkletNode;
    global.MediaStream = FakeStream;
    global.fetch = async () => ({ ok: true, arrayBuffer: async () => new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]).buffer });
    FakeWorkletNode.nodes = [];
}

test('RNNoise initialization waits for worklet readiness before returning the sender', async () => {
    setupWorklets();
    const { createAudioPipeline } = await engineModule;
    let markReady;
    const waiting = new Promise(resolve => { FakeWorkletNode.pendingReady = ready => { markReady = ready; resolve(); }; });
    let returned = false;
    const result = createAudioPipeline(new FakeStream()).then(pipeline => { returned = true; return pipeline; });
    await waiting;
    assert.equal(returned, false);
    markReady();
    const pipeline = await result;
    assert.equal(pipeline.mode, 'rnnoise');
    assert.equal(pipeline.stream.getAudioTracks()[0].enabled, false);
    await pipeline.close();
    FakeWorkletNode.pendingReady = null;
});

test('either order of runtime denoiser and gate failure preserves the outgoing graph and meter', async () => {
    const { createAudioPipeline } = await engineModule;
    for (const gateFirst of [false, true]) {
        setupWorklets();
        const readings = [];
        const pipeline = await createAudioPipeline(new FakeStream([new FakeTrack({ supportsNoise: true })]), {
            onLevel: (level, open) => readings.push({ level, open }),
        });
        const gate = FakeWorkletNode.nodes.find(node => node.name === 'ardio-voice-gate');
        const denoiser = FakeWorkletNode.nodes.find(node => node.name.includes('/rnnoise'));
        await (gateFirst ? gate : denoiser).fail();
        await (gateFirst ? denoiser : gate).fail();
        assert.equal(pipeline.mode, 'browser');
        assert.equal(pipeline.supportsGate, false);
        assert.deepEqual(pipeline.context.inputGain.connections, [pipeline.context.output]);
        assert.equal(pipeline.stream.getAudioTracks()[0].enabled, false, 'failure must not unmute the sender');
        await new Promise(resolve => setTimeout(resolve, 65));
        assert.ok(readings.some(reading => reading.level > 0 && reading.open), 'meter survives gate failure');
        await pipeline.close();
        assert.equal(gate.portClosed, true);
        assert.equal(denoiser.portClosed, true);
    }
});
