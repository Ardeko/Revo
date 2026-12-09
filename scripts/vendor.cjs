const { copyFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { gzipSync } = require('node:zlib');
const { resolve } = require('node:path');

const root = resolve(__dirname, '..');
const source = resolve(root, 'node_modules/@microsoft/signalr');
const target = resolve(root, 'wwwroot/lib/signalr');
mkdirSync(target, { recursive: true });
for (const file of ['signalr.min.js', 'signalr.min.js.map']) {
    copyFileSync(resolve(source, 'dist/browser', file), resolve(target, file));
}
// The npm distribution omits LICENSE.txt; its upstream MIT license is checked in.
console.log('SignalR browser assets copied to wwwroot/lib/signalr.');

// RNNoise 0.2 (xiph, 2024 model) as compiled by @jitsi/rnnoise-wasm. Only the
// package's single-file build carries the 0.2 model weights, and it inlines the
// module as base64, so the module is extracted from it. The worklet in
// wwwroot/js/noise-suppressor/rnnoise instantiates it directly; its minified
// export names are checked here so a package update cannot silently break it.
const rnnoise = resolve(root, 'node_modules/@jitsi/rnnoise-wasm');
const noiseTarget = resolve(root, 'wwwroot/js/noise-suppressor');
const script = readFileSync(resolve(rnnoise, 'dist/rnnoise-sync.js'), 'utf8');
const inline = script.match(/data:application\/octet-stream;base64,([A-Za-z0-9+/=]+)/);
if (!inline) throw new Error('RNNoise module not found in @jitsi/rnnoise-wasm/dist/rnnoise-sync.js.');
const wasm = Buffer.from(inline[1], 'base64');
if (!WebAssembly.validate(wasm)) throw new Error('Extracted RNNoise module is not valid WebAssembly.');
const exported = WebAssembly.Module.exports(new WebAssembly.Module(wasm)).map(entry => entry.name).join(',');
if (exported !== 'c,d,e,f,g,h,i,j,k') {
    throw new Error(`Unexpected RNNoise exports (${exported}); update bindExports in rnnoise/workletProcessor.js.`);
}
writeFileSync(resolve(noiseTarget, 'rnnoise-0.2.wasm'), wasm);
copyFileSync(resolve(rnnoise, 'LICENSE'), resolve(noiseTarget, 'rnnoise-wasm.LICENSE.txt'));
console.log(`RNNoise 0.2 module (${wasm.length} bytes) extracted to wwwroot/js/noise-suppressor.`);

// DeepFilterNet3 (libDF with the model baked in) from @lofcz/deepfilternet-web.
// The debug name section is a fifth of the file and unused, so it is dropped.
// The module is shipped gzip-compressed and inflated by the browser with
// DecompressionStream, which works on any static file server, HTTP included.
const deepFilter = resolve(root, 'node_modules/@lofcz/deepfilternet-web');
const deepFilterTarget = resolve(noiseTarget, 'deepfilter');
mkdirSync(deepFilterTarget, { recursive: true });
const dfWasm = stripCustomSections(readFileSync(resolve(deepFilter, 'dist/df_bg.wasm')), ['name']);
const dfModule = new WebAssembly.Module(dfWasm);
const dfExports = new Set(WebAssembly.Module.exports(dfModule).map(entry => entry.name));
for (const name of ['memory', 'df_create_default', 'df_get_frame_length', 'df_process_frame', 'df_set_atten_lim',
    '__wbindgen_start', '__wbindgen_externrefs', '__wbindgen_malloc_command_export']) {
    if (!dfExports.has(name)) throw new Error(`DeepFilterNet module lacks ${name}; update deepfilter/df-worker.js.`);
}
const dfImports = WebAssembly.Module.imports(dfModule).map(entry => entry.name.replace(/_[0-9a-f]{16}$/, ''));
const knownImports = ['__wbg_new_from_slice', '__wbg_getRandomValues', '__wbg___wbindgen_throw', '__wbindgen_init_externref_table'];
if (dfImports.some(name => !knownImports.includes(name))) {
    throw new Error(`Unexpected DeepFilterNet imports (${dfImports.join(', ')}); update deepfilter/df-worker.js.`);
}
const dfCompressed = gzipSync(dfWasm, { level: 9 });
writeFileSync(resolve(deepFilterTarget, 'df3.wasm.gz'), dfCompressed);
copyFileSync(resolve(deepFilter, 'LICENSE-MIT'), resolve(deepFilterTarget, 'LICENSE-MIT.txt'));
copyFileSync(resolve(deepFilter, 'LICENSE-APACHE'), resolve(deepFilterTarget, 'LICENSE-APACHE.txt'));
console.log(`DeepFilterNet3 module (${dfWasm.length} bytes, ${dfCompressed.length} gzip) written to wwwroot/js/noise-suppressor/deepfilter.`);

// Returns the module without the named custom sections. Custom sections carry
// no code, so removing them cannot change behavior.
function stripCustomSections(bytes, names) {
    const parts = [bytes.subarray(0, 8)];
    let offset = 8;
    while (offset < bytes.length) {
        const start = offset;
        const id = bytes[offset++];
        let size = 0, shift = 0, byte;
        do { byte = bytes[offset++]; size |= (byte & 0x7f) << shift; shift += 7; } while (byte & 0x80);
        const end = offset + size;
        let drop = false;
        if (id === 0) {
            let length = 0, s = 0, at = offset;
            do { byte = bytes[at++]; length |= (byte & 0x7f) << s; s += 7; } while (byte & 0x80);
            drop = names.includes(bytes.toString('utf8', at, at + length));
        }
        if (!drop) parts.push(bytes.subarray(start, end));
        offset = end;
    }
    return Buffer.concat(parts);
}
