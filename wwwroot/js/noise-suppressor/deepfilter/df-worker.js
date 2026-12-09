/* DeepFilterNet3 inference off the audio thread.
 *
 * The audio thread (ardio-df-bridge) sends 10 ms frames straight to this worker
 * through a MessagePort and gets them back denoised, so model work never
 * competes with audio rendering. The worker receives an already compiled
 * WebAssembly.Module and supplies the four imports the libDF wasm-bindgen
 * build needs; nothing here can reach the network.
 *
 * Messages from the page:  { type: "init", module, port, attenLimit }
 *                          { type: "atten", value }
 * Messages to the page:    { type: "ready", frameLength } | { type: "error", message }
 *                          { type: "load", frameMs, share } every 2 s
 * Port (bridge) protocol:  { buffer } in, the same buffer back, denoised in place.
 */
"use strict";

const LOAD_REPORT_FRAMES = 200;
let wasm = null, state = 0, frameLength = 0, port = null;
let busy = 0, frames = 0;

function instantiate(module) {
    let exports = null;
    const floats = () => new Float32Array(exports.memory.buffer);
    const bytes = () => new Uint8Array(exports.memory.buffer);
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
    const known = {
        __wbg_new_from_slice: (ptr, len) => new Float32Array(floats().subarray(ptr >>> 2, (ptr >>> 2) + len)),
        __wbg_getRandomValues: (ptr, len) => { crypto.getRandomValues(bytes().subarray(ptr >>> 0, (ptr >>> 0) + len)); },
        __wbg___wbindgen_throw: (ptr, len) => { throw new Error(decoder.decode(bytes().subarray(ptr >>> 0, (ptr >>> 0) + len))); },
        __wbindgen_init_externref_table: () => {
            const table = exports.__wbindgen_externrefs;
            const offset = table.grow(4);
            table.set(0, undefined);
            table.set(offset, undefined);
            table.set(offset + 1, null);
            table.set(offset + 2, true);
            table.set(offset + 3, false);
        },
    };
    const imports = {};
    for (const { module: scope, name } of WebAssembly.Module.imports(module)) {
        // wasm-bindgen appends a hash to import names: __wbg_new_from_slice_b6858b48…
        const handler = known[name.replace(/_[0-9a-f]{16}$/, "")];
        if (!handler) throw new Error(`DeepFilterNet beklenmeyen içe aktarma istiyor: ${name}`);
        (imports[scope] ||= {})[name] = handler;
    }
    exports = new WebAssembly.Instance(module, imports).exports;
    exports.__wbindgen_start();
    return { exports, floats };
}

function processFrame({ data }) {
    if (!data?.buffer || !wasm) return;
    const frame = new Float32Array(data.buffer);
    if (frame.length === frameLength) {
        const started = performance.now();
        // libDF frees the input slice itself; the result is a fresh Float32Array.
        const pointer = wasm.exports.__wbindgen_malloc_command_export(frameLength * 4, 4) >>> 0;
        wasm.floats().set(frame, pointer >>> 2);
        frame.set(wasm.exports.df_process_frame(state, pointer, frameLength));
        busy += performance.now() - started;
        if (++frames >= LOAD_REPORT_FRAMES) {
            const frameMs = busy / frames;
            self.postMessage({ type: "load", frameMs, share: frameMs / 10 });
            busy = 0;
            frames = 0;
        }
    }
    port.postMessage({ buffer: data.buffer }, [data.buffer]);
}

self.onmessage = ({ data }) => {
    if (data?.type === "init") {
        try {
            wasm = instantiate(data.module);
            state = wasm.exports.df_create_default(Number.isFinite(data.attenLimit) ? data.attenLimit : 40) >>> 0;
            frameLength = wasm.exports.df_get_frame_length(state) >>> 0;
            if (frameLength !== 480) throw new Error(`DeepFilterNet çerçevesi 480 olmalı (${frameLength}).`);
            port = data.port;
            port.onmessage = processFrame;
            self.postMessage({ type: "ready", frameLength });
        } catch (error) {
            wasm = null;
            self.postMessage({ type: "error", message: String(error?.message || error) });
        }
    } else if (data?.type === "atten" && wasm && Number.isFinite(data.value)) {
        wasm.exports.df_set_atten_lim(state, data.value);
    }
};
