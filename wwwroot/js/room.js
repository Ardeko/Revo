/* Ardio: SignalR + WebRTC, local RNNoise and audio-thread voice activity. */

function ardioFatal(label, detail) {
    console.error(label, detail);
    var box = document.getElementById("messagesList");
    if (!box) return;
    var el = document.createElement("div");
    el.className = "message system";
    el.dataset.kind = "error";
    el.textContent = label + ": " + detail;
    box.classList.add("has-chat");
    box.appendChild(el);
    box.scrollTop = box.scrollHeight;
}

window.addEventListener("error", function (e) {
    ardioFatal("Betik hatası", (e.message || "bilinmiyor") + " — " + (e.filename || "?") + ":" + (e.lineno || 0));
});

window.addEventListener("unhandledrejection", function (e) {
    ardioFatal("İşlenmemiş hata", (e.reason && e.reason.message) || String(e.reason));
});

(function () {
    "use strict";

    const boot = window.Ardio_BOOT || {};
    const currentUsername = boot.username || "Misafir";
    let currentRoomCode = boot.roomCode || "";
    let currentRoomName = boot.roomName || currentRoomCode;
    const currentRoomPassword = boot.roomPassword || null;
    const currentAvatarUrl = sessionStorage.getItem("ardioAvatar") || null;

    let configuration = {
        iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }],
        iceCandidatePoolSize: 4,
    };

    const iceServersReady = (async () => {
        try {
            const res = await fetch("/ice/servers", { cache: "no-store" });
            if (!res.ok) throw new Error("HTTP " + res.status);
            const data = await res.json();
            if (Array.isArray(data.iceServers) && data.iceServers.length) {
                configuration = { ...configuration, iceServers: data.iceServers };
            }
        } catch (err) {
            console.warn("ICE sunucu listesi alınamadı, STUN ile devam ediliyor:", err);
        }
    })();

    const STORE = {
        devices: "ardio_devices",
        ptt: "ardio_ptt_key",
        micMode: "ardio_mic_mode",
        vad: "ardio_vad",
        master: "ardio_master_vol",
        echo: "ardio_echo",
        agc: "ardio_agc",
        sfx: "ardio_sfx",
        ns: "ardio_ns",
        nsModel: "ardio_ns_model",
        inputGain: "ardio_input_gain",
        cameraQuality: "ardio_camera_quality",
        audioQuality: "ardio_audio_quality",
    };

    function readStore(key, fallback) {
        try {
            const raw = localStorage.getItem(key);
            return raw === null ? fallback : raw;
        } catch {
            return fallback;
        }
    }

    function writeStore(key, value) {
        try { localStorage.setItem(key, value); } catch { /* gizli tarama */ }
    }

    function readDevices() {
        try { return JSON.parse(readStore(STORE.devices, "{}")) || {}; } catch { return {}; }
    }

    function writeDevices(next) {
        writeStore(STORE.devices, JSON.stringify(next));
    }

    const savedDevices = readDevices();
    let selectedMicId = savedDevices.mic || "";
    let selectedSpeakerId = savedDevices.speaker || "";
    let selectedCamId = savedDevices.camera || "";
    let echoCancellation = readStore(STORE.echo, "1") !== "0";
    let autoGainControl = readStore(STORE.agc, "1") !== "0";
    let soundFxEnabled = readStore(STORE.sfx, "1") !== "0";
    function storedNumber(key, fallback, min, max) {
        const value = Number(readStore(key, String(fallback)));
        return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
    }
    let masterVolume = storedNumber(STORE.master, 1, 0, 1);
    let vadThreshold = storedNumber(STORE.vad, 0.06, 0, 0.4);
    let inputGain = storedNumber(STORE.inputGain, 1, 0, 2);
    let cameraQuality = readStore(STORE.cameraQuality, "720");
    if (!["360", "720", "1080"].includes(cameraQuality)) cameraQuality = "720";
    // Opus bitrate this client sends. Every client advertises that it can receive
    // up to MAX_AUDIO_BITRATE, so each sender picks its own quality and a change
    // applies through setParameters without renegotiating.
    const AUDIO_BITRATES = [48000, 64000, 128000];
    const MAX_AUDIO_BITRATE = 128000;
    let audioBitrate = Number(readStore(STORE.audioQuality, "64000"));
    if (!AUDIO_BITRATES.includes(audioBitrate)) audioBitrate = 64000;

    let localStream = null;
    let rawStream = null;
    let cleanStream = null;
    let noiseSuppressionEnabled = readStore(STORE.ns, "1") === "1";
    // "rnnoise" (RNNoise 0.2, default) or "deepfilter" (DeepFilterNet3, downloaded on first use).
    let noiseModel = readStore(STORE.nsModel, "rnnoise") === "deepfilter" ? "deepfilter" : "rnnoise";
    let audioPipeline = null;
    let audioQueue = Promise.resolve();
    let ensureAudioPromise = null;
    let audioChanging = false;
    let microphoneIssue = null;
    let micTestAudio = null;
    let micTestActive = false;
    let micTestRequest = 0;
    let outputQueue = Promise.resolve();
    let outputProbe = null;
    let settingsActive = false;
    let leaving = false;
    const audioEngine = import("/js/audio/audio-engine.js");
    let loadedEngine = null;
    audioEngine.then((engine) => { loadedEngine = engine; }, () => {});
    let isMuted = false;
    let isDeafened = false;
    let mutedBeforeDeafen = false;
    let sharedAudioCtx = null;
    let isModerator = false;

    let cameraStream = null;
    let isCameraOn = false;
    let cameraPreviewStream = null;
    let cameraPreviewRequest = 0;
    let cameraPreviewPending = false;
    let cameraQueue = Promise.resolve();

    let screenStream = null;
    let isScreenSharing = false;

    let micMode = readStore(STORE.micMode, "always") === "ptt" ? "ptt" : "always";
    let pttActive = false;
    let pttKey = readStore(STORE.ptt, "Space") || "Space";
    let vadOpen = true;
    let selfLevel = 0;

    const participants = new Map();
    const levelMeterTokens = new Map();
    const typingUntil = new Map();
    let lastChat = { user: null, at: 0 };
    let chatPinnedToBottom = true;
    let typingNotifyAt = 0;

    const supportsSinkId = typeof HTMLMediaElement !== "undefined"
        && HTMLMediaElement.prototype
        && typeof HTMLMediaElement.prototype.setSinkId === "function";

    const connection = new signalR.HubConnectionBuilder()
        .withUrl("/chatHub")
        .withAutomaticReconnect()
        .build();

    const roomLayout = document.getElementById("roomLayout");
    const stageEl = document.getElementById("screenShareStage");
    const stageMainEl = document.getElementById("stageMain");
    const stageVideoEl = document.getElementById("screenShareVideo");
    const stageLabelEl = document.getElementById("screenShareLabel");
    const stageStopButton = document.getElementById("stageStopButton");
    const stageFullscreenButton = document.getElementById("stageFullscreenButton");
    const videoGalleryEl = document.getElementById("videoGallery");
    const settingsOverlay = document.getElementById("settingsOverlay");
    const confirmOverlay = document.getElementById("confirmOverlay");
    const userMenuEl = document.getElementById("userMenu");
    const micSelect = document.getElementById("micSelect");
    const speakerSelect = document.getElementById("speakerSelect");
    const camSelect = document.getElementById("camSelect");
    const settingsMicMeter = document.getElementById("settingsMicMeter");
    const settingsCamPreview = document.getElementById("settingsCamPreview");
    const settingsPreviewWrap = document.getElementById("settingsPreviewWrap");
    const toastEl = document.getElementById("toast");
    const masterVolumeSlider = document.getElementById("masterVolume");
    const vadSlider = document.getElementById("vadThreshold");
    const echoCancelCheck = document.getElementById("echoCancelCheck");
    const autoGainCheck = document.getElementById("autoGainCheck");
    const soundFxCheck = document.getElementById("soundFxCheck");
    const noiseSuppressCheck = document.getElementById("noiseSuppressCheck");

    const ICON = {
        micOff: '<svg class="is-off" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 9v3a3 3 0 0 0 5.1 2.1"/><path d="M15 5.1V4a3 3 0 0 0-5.8-1"/><path d="M12 19v4"/><path d="M8 23h8"/><path d="M19 10v2a7 7 0 0 1-1.3 4.1"/><path d="M5 10v2a7 7 0 0 0 11 5.2"/><line x1="2" y1="2" x2="22" y2="22"/></svg>',
        deafen: '<svg class="is-off" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 14v-2a9 9 0 0 1 16.5-5"/><path d="M21 12v2"/><path d="M21 16v2a2 2 0 0 1-2 2h-1v-4"/><path d="M3 16v2a2 2 0 0 0 2 2h1v-6H5"/><line x1="3" y1="3" x2="21" y2="21"/></svg>',
        cam: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14"/></svg>',
        screen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="2" y="4" width="20" height="13"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
    };

    function setStatus(connected) {
        document.getElementById("statusDot").classList.toggle("connected", connected);
        document.getElementById("statusText").textContent = connected ? "Bağlandı" : "Yeniden bağlanıyor";
        const pill = document.getElementById("statusPill");
        if (pill) pill.dataset.state = connected ? "connected" : "reconnecting";
        applyLevelToRow("__self__", selfLevel);
    }

    // The same person keeps the same colour in the grid and in chat, wherever
    // they sit and whoever leaves.
    function avatarHue(name) {
        let hash = 0;
        for (const char of (name || "").trim().toLocaleLowerCase("tr-TR")) hash = (Math.imul(hash, 31) + char.codePointAt(0)) >>> 0;
        return String(hash % 6);
    }

    function buildAvatar(name, avatarUrl) {
        if (avatarUrl) {
            const img = document.createElement("img");
            img.className = "avatar";
            img.src = avatarUrl;
            img.alt = "";
            img.dataset.hue = avatarHue(name);
            return img;
        }
        const el = document.createElement("span");
        el.className = "avatar";
        el.dataset.hue = avatarHue(name);
        el.textContent = (name || "?").trim().charAt(0).toLocaleUpperCase("tr-TR");
        return el;
    }

    document.getElementById("selfChip").prepend(buildAvatar(currentUsername, currentAvatarUrl));
    document.getElementById("selfChipName").textContent = currentUsername;

    function persistDevices() {
        writeDevices({ mic: selectedMicId, speaker: selectedSpeakerId, camera: selectedCamId });
    }

    function isTypingInField() {
        const el = document.activeElement;
        if (!el) return false;
        const tag = el.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
        return el.isContentEditable;
    }

    function overlayOpen() {
        return !settingsOverlay.hidden || !confirmOverlay.hidden;
    }

    const overlayCloseTimers = new WeakMap();
    let toastTimer = 0;
    let toastHideTimer = 0;
    let settingsFocusReturn = null;

    function overlayMotionMs() {
        return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 450;
    }

    function setOverlayOpen(el, open) {
        const pending = overlayCloseTimers.get(el);
        if (pending) {
            clearTimeout(pending);
            overlayCloseTimers.delete(el);
        }
        if (open) {
            el.hidden = false;
            void el.offsetWidth;
            el.classList.add("is-open");
            return;
        }
        el.classList.remove("is-open");
        const wait = overlayMotionMs();
        const hide = () => {
            el.hidden = true;
            overlayCloseTimers.delete(el);
        };
        if (wait === 0) {
            hide();
            return;
        }
        overlayCloseTimers.set(el, setTimeout(hide, wait));
    }

    // kind: "info", "success" or "error"; it only changes the accent.
    function showToast(text, kind = "info") {
        if (!toastEl) return;
        clearTimeout(toastTimer);
        clearTimeout(toastHideTimer);
        const replacing = !toastEl.hidden && toastEl.classList.contains("is-on");
        toastEl.textContent = text;
        toastEl.dataset.kind = kind;
        toastEl.hidden = false;
        // A replaced message pops again so the change is noticed.
        if (replacing) { toastEl.classList.remove("is-on"); void toastEl.offsetWidth; }
        requestAnimationFrame(() => toastEl.classList.add("is-on"));
        // Long messages stay up long enough to be read.
        toastTimer = setTimeout(() => {
            toastEl.classList.remove("is-on");
            toastHideTimer = setTimeout(() => { toastEl.hidden = true; }, overlayMotionMs() ? 320 : 0);
        }, Math.min(6500, 1900 + text.length * 40));
    }

    async function copyInvite(feedbackEl) {
        const inviteUrl = `${window.location.origin}/Chat/Login?roomCode=${encodeURIComponent(currentRoomCode)}`;
        try {
            await navigator.clipboard.writeText(inviteUrl);
            showToast("Davet bağlantısı kopyalandı", "success");
            if (!feedbackEl) return;
            const original = feedbackEl.dataset.copyLabel || feedbackEl.textContent;
            const control = feedbackEl.closest("button");
            feedbackEl.dataset.copyLabel = original;
            feedbackEl.textContent = "Kopyalandı ✓";
            control?.classList.add("is-copied");
            clearTimeout(feedbackEl._copyTimer);
            feedbackEl._copyTimer = setTimeout(() => {
                feedbackEl.textContent = original;
                control?.classList.remove("is-copied");
            }, 1600);
        } catch (err) {
            console.error("Kopyalama hatası:", err);
            showToast("Kopyalanamadı. Oda kodunu elle paylaşabilirsin.", "error");
        }
    }

    function markChatHasContent() {
        const list = document.getElementById("messagesList");
        if (list) list.classList.add("has-chat");
    }

    function resetChat() {
        const list = document.getElementById("messagesList");
        list.innerHTML = "";
        list.classList.remove("has-chat");
        const empty = document.createElement("div");
        empty.className = "chat-empty";
        empty.id = "chatEmpty";
        empty.textContent = "Frekans açık. İlk cümleyi sen kur.";
        list.appendChild(empty);
        lastChat = { user: null, at: 0 };
        document.getElementById("jumpLatest").classList.remove("is-visible");
    }

    function syncSelfState() {
        const el = document.getElementById("selfChipState");
        if (!el) return;
        const unavailable = microphoneAvailability();
        const label = isDeafened ? "Kulaklık kapalı" : unavailable?.label
            || (micTestActive ? "Mikrofon testi · Sesin odaya gitmiyor" : isMuted ? "Mikrofon kapalı"
                : isScreenSharing ? "Ekran paylaşımı" : isCameraOn ? "Kamera açık" : "Görüşmeye hazır");
        if (el.textContent !== label) el.textContent = label;
        const state = isDeafened ? "deafened" : unavailable?.state || (micTestActive ? "testing" : isMuted ? "muted" : "ready");
        if (el.dataset.state !== state) el.dataset.state = state;
        const microphoneButton = document.getElementById("muteButton");
        const microphoneLabel = isDeafened || isMuted ? "Mikrofonu aç" : unavailable ? "Mikrofonu etkinleştir" : "Mikrofonu kapat";
        if (microphoneButton?.getAttribute("aria-label") !== microphoneLabel) microphoneButton?.setAttribute("aria-label", microphoneLabel);
    }

    function syncPreviewWrap() {
        if (!settingsPreviewWrap) return;
        const stream = settingsCamPreview.srcObject;
        const live = !!(stream && typeof stream.getVideoTracks === "function"
            && stream.getVideoTracks().some((t) => t.readyState === "live"));
        settingsPreviewWrap.classList.toggle("has-stream", live);
        const button = document.getElementById("cameraPreviewButton");
        if (button) {
            button.disabled = cameraPreviewPending;
            button.textContent = cameraPreviewPending ? "Kamera açılıyor…" : live ? "Önizlemeyi kapat" : "Önizlemeyi aç";
            button.setAttribute("aria-pressed", String(live));
        }
    }

    function setRoomChrome(code, name) {
        if (code) currentRoomCode = code;
        if (name) currentRoomName = name;
        const title = currentRoomName || currentRoomCode || "Oda";
        const nameEl = document.getElementById("roomDisplayName");
        if (nameEl) nameEl.textContent = title;
        const codeEl = document.getElementById("roomCodeText");
        if (codeEl) codeEl.textContent = currentRoomCode;
        document.title = "Ardio — " + title;
    }

    function ensureSalonInvite() {
        let wrap = document.getElementById("salonInvite");
        if (!wrap) {
            const salon = document.getElementById("salon");
            if (!salon) return;
            wrap = document.createElement("div");
            wrap.className = "salon-invite";
            wrap.id = "salonInvite";
            wrap.hidden = true;
            wrap.innerHTML = '<button type="button" class="salon-invite__btn" id="salonInviteCopy">Daveti kopyala</button>';
            salon.appendChild(wrap);
        }
        const extra = wrap.querySelector(".salon-invite__line");
        if (extra) extra.remove();
    }

    function syncSalonMeta() {
        ensureSalonInvite();
        const n = participants.size + 1;
        const label = n === 1 ? "1 kişi" : n + " kişi";
        const el = document.getElementById("salonTagline");
        if (el) el.textContent = n === 1 ? "Frekans açık" : label;
        const count = document.getElementById("participantCount");
        if (count) count.textContent = label;
        const invite = document.getElementById("salonInvite");
        if (invite) {
            const media = roomLayout && roomLayout.classList.contains("is-media");
            invite.hidden = n !== 1 || media;
        }
    }

    function atmosphereVideo() {
        let vid = document.getElementById("roomAtmosphereVideo");
        const host = document.querySelector(".room-atmosphere");
        if (!vid && host) {
            vid = document.createElement("video");
            vid.id = "roomAtmosphereVideo";
            vid.className = "room-atmosphere__video";
            vid.autoplay = true;
            vid.muted = true;
            vid.loop = true;
            vid.playsInline = true;
            vid.setAttribute("playsinline", "");
            vid.preload = "metadata";
            vid.disablePictureInPicture = true;
            vid.poster = "/media/echoid-poster.png";
            const src = document.createElement("source");
            src.src = "/media/echoid-hero.mp4";
            src.type = "video/mp4";
            vid.appendChild(src);
            host.insertBefore(vid, host.firstChild);
        }
        return vid;
    }

    function playAtmosphere() {
        const vid = atmosphereVideo();
        if (!vid) return;
        const rest = document.hidden || document.body.classList.contains("is-media")
            || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        if (rest) {
            vid.pause();
            return;
        }
        const play = vid.play();
        if (play && typeof play.catch === "function") play.catch(() => {});
    }

    function syncAtmosphere(mediaOn) {
        document.body.classList.toggle("is-media", mediaOn);
        playAtmosphere();
    }

    atmosphereVideo();
    playAtmosphere();
    document.addEventListener("visibilitychange", playAtmosphere);

    function clockLabel(date) {
        return date.toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });
    }

    function audioDeviceFeedback(message, error = false) {
        const status = document.getElementById("audioDeviceStatus");
        if (status) { status.textContent = message; status.dataset.state = error ? "error" : "ready"; }
    }

    function reportOutputError(error) {
        console.warn("Ses çıkışı uygulanamadı:", error);
        const message = error?.name === "NotAllowedError"
            ? "Ses çıkışı için izin verilmedi. Site izinlerini kontrol et veya sistem varsayılanını seç."
            : "Ses çıkışı değiştirilemedi. Aygıt bağlantısını kontrol et veya sistem varsayılanını seç.";
        audioDeviceFeedback(message, true);
        showToast(message, "error");
    }

    // Interface sounds come from one small synthesiser. It plays through a media
    // element like the voices do, so cues and the speaker test use the selected
    // output device, including browsers without AudioContext.setSinkId.
    // Notes are [frequency, start offset in seconds]; rising cues confirm "on".
    const CUES = {
        join: { notes: [[659.25, 0], [987.77, 0.085]], level: 0.12, decay: 0.6, brightness: 5200 },
        leave: { notes: [[783.99, 0], [523.25, 0.09]], level: 0.09, decay: 0.55, brightness: 3200 },
        mute: { notes: [[415.3, 0]], level: 0.08, decay: 0.18, brightness: 2600, glide: 0.8 },
        unmute: { notes: [[554.37, 0]], level: 0.08, decay: 0.18, brightness: 3800, glide: 1.2 },
        deafen: { notes: [[523.25, 0], [349.23, 0.075]], level: 0.08, decay: 0.24, brightness: 2600 },
        undeafen: { notes: [[349.23, 0], [523.25, 0.075]], level: 0.08, decay: 0.24, brightness: 3800 },
        test: { notes: [[523.25, 0], [659.25, 0.12], [783.99, 0.24], [1046.5, 0.36]], level: 0.1, decay: 1.1, brightness: 6400 },
    };
    // A soft bell: the fundamental, an octave that fades sooner and a faint
    // inharmonic partial for shimmer. [frequency ratio, level, share of decay]
    const CUE_PARTIALS = [[1, 1, 1], [2, 0.28, 0.55], [3.98, 0.07, 0.3]];
    const cuePlayer = { ctx: null, input: null, audio: null, voices: new Set(), idleTimer: 0 };

    function createCueRoom(ctx) {
        // 0.9 s of decaying noise gives the bells a short, soft room instead of a dry beep.
        const length = Math.round(ctx.sampleRate * 0.9);
        const impulse = ctx.createBuffer(2, length, ctx.sampleRate);
        let seed = 0x5eed;
        for (let channel = 0; channel < 2; channel++) {
            const data = impulse.getChannelData(channel);
            for (let i = 0; i < length; i++) {
                seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
                data[i] = ((seed / 4294967296) * 2 - 1) * Math.pow(1 - i / length, 3.2);
            }
        }
        const room = ctx.createConvolver();
        room.buffer = impulse;
        return room;
    }

    function ensureCuePlayer() {
        if (cuePlayer.ctx && cuePlayer.ctx.state !== "closed") return cuePlayer;
        const Context = window.AudioContext || window.webkitAudioContext;
        if (!Context) throw new DOMException("Ses testi desteklenmiyor.", "NotSupportedError");
        const ctx = new Context({ latencyHint: "interactive" });
        const destination = ctx.createMediaStreamDestination();
        const input = ctx.createGain();
        const roomTone = ctx.createBiquadFilter();
        roomTone.type = "lowpass";
        roomTone.frequency.value = 3800;
        const roomLevel = ctx.createGain();
        roomLevel.gain.value = 0.22;
        input.connect(destination);
        input.connect(createCueRoom(ctx)).connect(roomTone).connect(roomLevel).connect(destination);
        const audio = new Audio();
        audio.srcObject = destination.stream;
        Object.assign(cuePlayer, { ctx, input, audio });
        return cuePlayer;
    }

    function scheduleCueIdle() {
        clearTimeout(cuePlayer.idleTimer);
        if (cuePlayer.voices.size || !cuePlayer.ctx) return;
        // Let the room ring out, then park the audio thread until the next cue.
        cuePlayer.idleTimer = setTimeout(() => {
            if (!cuePlayer.voices.size && cuePlayer.ctx?.state === "running") cuePlayer.ctx.suspend().catch(() => {});
        }, 1500);
    }

    function stopCues(kind) {
        for (const voice of [...cuePlayer.voices]) if (!kind || voice.kind === kind) voice.stop();
    }

    function closeCuePlayer() {
        stopCues();
        clearTimeout(cuePlayer.idleTimer);
        if (cuePlayer.audio) { cuePlayer.audio.pause(); cuePlayer.audio.srcObject = null; }
        cuePlayer.ctx?.close().catch(() => {});
        cuePlayer.ctx = cuePlayer.input = cuePlayer.audio = null;
    }

    function scheduleCueVoice(player, kind, cue) {
        const { ctx } = player;
        const start = ctx.currentTime + 0.02;
        const out = ctx.createGain();
        const tone = ctx.createBiquadFilter();
        tone.type = "lowpass";
        tone.frequency.value = cue.brightness;
        tone.connect(out).connect(player.input);
        const nodes = [tone, out];
        let end = start;
        for (const [frequency, offset] of cue.notes) {
            const at = start + offset;
            for (const [ratio, level, share] of CUE_PARTIALS) {
                const decay = cue.decay * share;
                const oscillator = ctx.createOscillator();
                const envelope = ctx.createGain();
                oscillator.frequency.setValueAtTime(frequency * ratio, at);
                if (cue.glide) oscillator.frequency.exponentialRampToValueAtTime(frequency * ratio * cue.glide, at + 0.09);
                envelope.gain.setValueAtTime(0.0001, at);
                envelope.gain.exponentialRampToValueAtTime(cue.level * level, at + 0.006);
                envelope.gain.exponentialRampToValueAtTime(0.0001, at + decay);
                oscillator.connect(envelope).connect(tone);
                oscillator.start(at);
                oscillator.stop(at + decay + 0.05);
                nodes.push(oscillator, envelope);
                end = Math.max(end, at + decay + 0.05);
            }
        }
        const voice = { kind, stopped: false, timer: 0 };
        voice.stop = () => {
            if (voice.stopped) return;
            voice.stopped = true;
            clearTimeout(voice.timer);
            player.voices.delete(voice);
            if (ctx.state !== "closed") out.gain.setTargetAtTime(0, ctx.currentTime, 0.015);
            setTimeout(() => nodes.forEach((node) => {
                try { node.stop?.(); } catch { /* already ended */ }
                try { node.disconnect(); } catch { /* already detached */ }
            }), 90);
            scheduleCueIdle();
        };
        voice.timer = setTimeout(voice.stop, (end - ctx.currentTime) * 1000 + 60);
        player.voices.add(voice);
    }

    async function playTone(kind) {
        const cue = CUES[kind];
        if (!cue) return;
        if (leaving || (isDeafened && kind !== "deafen") || masterVolume === 0) {
            if (kind === "test") audioDeviceFeedback(isDeafened ? "Kulaklık kapalı. Test için kulaklığı aç." : "Çıkış ses düzeyi %0. Testi duymak için sesi yükselt.");
            return;
        }
        const player = ensureCuePlayer();
        clearTimeout(player.idleTimer);
        player.audio.volume = masterVolume;
        // Never silently test a different device than the one voices use.
        await applyAudioOutput(player.audio);
        if (leaving || !player.ctx || (kind === "test" && !settingsActive)) return;
        // Without user activation resume() can stay pending; a cue that late would
        // no longer match what happened, so it is dropped instead.
        if (player.ctx.state === "suspended") await Promise.race([player.ctx.resume(), new Promise((resolve) => setTimeout(resolve, 300))]);
        if (!player.ctx || player.ctx.state !== "running") return;
        if (player.audio.paused) await player.audio.play();
        scheduleCueVoice(player, kind, cue);
        if (kind === "test") audioDeviceFeedback("Test sesi seçili çıkış aygıtında çalınıyor.");
    }

    function playCue(kind) {
        if (!soundFxEnabled) return;
        // Interface sounds are optional: a blocked autoplay must not raise an alarm.
        playTone(kind).catch((error) => { if (error?.name !== "NotAllowedError") reportOutputError(error); });
    }

    async function playTestSound() {
        stopCues("test");
        await playTone("test");
    }

    function askConfirm(title, text, okLabel) {
        return new Promise((resolve) => {
            document.getElementById("confirmTitle").textContent = title;
            document.getElementById("confirmText").textContent = text;
            document.getElementById("confirmOk").textContent = okLabel || "Onayla";
            setOverlayOpen(confirmOverlay, true);

            const finish = (value) => {
                setOverlayOpen(confirmOverlay, false);
                document.getElementById("confirmOk").removeEventListener("click", onOk);
                document.getElementById("confirmCancel").removeEventListener("click", onCancel);
                confirmOverlay.removeEventListener("click", onBackdrop);
                resolve(value);
            };
            const onBackdrop = (e) => {
                if (e.target === confirmOverlay) finish(false);
            };
            confirmOverlay.addEventListener("click", onBackdrop);
            const onOk = () => finish(true);
            const onCancel = () => finish(false);
            const cancel = document.getElementById("confirmCancel");
            document.getElementById("confirmOk").addEventListener("click", onOk);
            cancel.addEventListener("click", onCancel);
            // Destructive questions start on "Vazgeç"; a notice starts on its only button.
            (cancel.hidden ? document.getElementById("confirmOk") : cancel).focus({ preventScroll: true });
        });
    }

    async function showNotice(title, text) {
        const cancel = document.getElementById("confirmCancel");
        cancel.hidden = true;
        try {
            await askConfirm(title, text, "Tamam");
        } finally {
            cancel.hidden = false;
        }
    }

    function messagesNearBottom() {
        const list = document.getElementById("messagesList");
        return list.scrollHeight - list.scrollTop - list.clientHeight < 72;
    }

    function scrollMessagesIfPinned() {
        const list = document.getElementById("messagesList");
        if (chatPinnedToBottom) {
            list.scrollTop = list.scrollHeight;
            document.getElementById("jumpLatest").classList.remove("is-visible");
        } else {
            document.getElementById("jumpLatest").classList.add("is-visible");
        }
    }

    // kind: "info", "join", "leave" or "error"; it only chooses the marker.
    function appendSystemMessage(text, kind = "info") {
        const el = document.createElement("div");
        el.className = "message system";
        el.dataset.kind = kind;
        el.textContent = text;
        document.getElementById("messagesList").appendChild(el);
        lastChat = { user: null, at: 0 };
        markChatHasContent();
        scrollMessagesIfPinned();
    }

    function mentionIn(text) {
        if (!currentUsername) return false;
        const escaped = currentUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp("(^|[^\\w])@" + escaped + "\\b", "i").test(text)
            || new RegExp("(^|[^\\w])" + escaped + "\\b", "i").test(text);
    }

    // Messages from the same connection within two minutes share one header;
    // grouped lines show their time on hover.
    function appendChatMessage(user, text, avatarUrl, sender = {}) {
        const now = Date.now();
        const author = sender.id || user;
        const grouped = lastChat.user === author && (now - lastChat.at) < 120000;
        const el = document.createElement("div");
        el.className = "message" + (grouped ? " grouped" : "") + (sender.self ? " message--self" : "")
            + (!sender.self && mentionIn(text) ? " message--mention" : "");
        const when = document.createElement("time");
        when.className = grouped ? "when when--hover" : "when";
        when.textContent = clockLabel(new Date());

        if (!grouped) {
            el.appendChild(buildAvatar(user, avatarUrl));
            const meta = document.createElement("div");
            meta.className = "message__meta";
            const who = document.createElement("span");
            who.className = "who";
            who.textContent = user;
            meta.append(who, when);
            el.appendChild(meta);
        } else el.appendChild(when);

        const body = document.createElement("div");
        body.className = "message__text";
        body.textContent = text;
        el.appendChild(body);
        document.getElementById("messagesList").appendChild(el);
        lastChat = { user: author, at: now };
        markChatHasContent();
        scrollMessagesIfPinned();
    }

    function renderTyping() {
        const now = Date.now();
        const names = [];
        for (const [id, until] of typingUntil.entries()) {
            if (until < now) {
                typingUntil.delete(id);
                continue;
            }
            const p = participants.get(id);
            if (p) names.push(p.username);
        }
        const el = document.getElementById("typingIndicator");
        let label = el.querySelector(".typing__text");
        if (!label) {
            el.innerHTML = '<span class="typing__dots" aria-hidden="true"><i></i><i></i><i></i></span><span class="typing__text"></span>';
            label = el.querySelector(".typing__text");
        }
        el.classList.toggle("is-active", names.length > 0);
        const who = names.length === 1 ? names[0]
            : names.length === 2 ? `${names[0]} ve ${names[1]}`
            : `${names[0]}, ${names[1]} ve ${names.length - 2} kişi daha`;
        const text = names.length ? who + " yazıyor" : "";
        if (label.textContent !== text) label.textContent = text;
    }

    function getOrCreateParticipant(connectionId, name, avatarUrl) {
        let p = participants.get(connectionId);
        if (!p) {
            p = {
                username: name || "Katılımcı",
                avatarUrl: avatarUrl || null,
                pc: null,
                audioEl: null,
                muted: false,
                deafened: false,
                camera: false,
                screen: false,
                volume: 1,
                localMuted: false,
                cameraStreamId: null,
                screenStreamId: null,
                pendingVideos: [],
                pendingCandidates: [],
                makingOffer: false,
                ignoreOffer: false,
                settingRemoteAnswer: false,
                needsNegotiation: false,
                restartTimer: null,
                restartAttempts: 0,
            };
            participants.set(connectionId, p);
        } else {
            if (name) p.username = name;
            if (avatarUrl) p.avatarUrl = avatarUrl;
        }
        return p;
    }

    function applyParticipantGain(p) {
        if (!p || !p.audioEl) return;
        p.audioEl.muted = isDeafened || p.localMuted;
        p.audioEl.volume = Math.max(0, Math.min(1, p.volume * masterVolume));
    }

    function applyAllGains() {
        for (const p of participants.values()) applyParticipantGain(p);
    }

    function queueOutputChange(action) {
        const result = outputQueue.then(() => { if (!leaving) return action(); });
        outputQueue = result.catch(() => {});
        return result;
    }

    function outputElements() {
        if (!outputProbe) outputProbe = new Audio();
        return [...new Set([outputProbe, ...[...participants.values()].map(p => p.audioEl), micTestAudio,
            cuePlayer.audio].filter(Boolean))];
    }

    function applyAudioOutput(el) {
        if (!el || !supportsSinkId) return Promise.resolve();
        return queueOutputChange(() => el.setSinkId(selectedSpeakerId || ""));
    }

    function switchAudioOutput(deviceId, announce = true) {
        const requested = deviceId || "";
        return queueOutputChange(async () => {
            if (!supportsSinkId) {
                if (requested) throw new DOMException("Bu tarayıcı çıkış seçimini desteklemiyor.", "NotSupportedError");
                selectedSpeakerId = "";
                persistDevices();
                return;
            }
            const previous = selectedSpeakerId;
            const changed = [];
            try {
                // The probe validates permissions even when the room is empty.
                for (const el of outputElements()) { await el.setSinkId(requested); changed.push(el); }
                selectedSpeakerId = requested;
                speakerSelect.value = requested;
                persistDevices();
                if (announce) audioDeviceFeedback("Ses çıkışı güncellendi. Seçimini hoparlör testiyle dinleyebilirsin.");
            } catch (error) {
                const restored = await Promise.allSettled(changed.map(el => el.setSinkId(previous)));
                if (restored.some(result => result.status === "rejected")) {
                    // A removed old device cannot be restored. Converge every output
                    // on the default route and report that change explicitly.
                    const fallback = await Promise.allSettled(outputElements().map(el => el.setSinkId("")));
                    if (fallback.every(result => result.status === "fulfilled")) {
                        selectedSpeakerId = "";
                        persistDevices();
                        showToast("Önceki ses çıkışı kullanılamıyor. Sistem varsayılanına geçildi.");
                    }
                }
                speakerSelect.value = selectedSpeakerId;
                throw error;
            }
        });
    }

    function setParticipantVolume(connectionId, volume) {
        const p = participants.get(connectionId);
        if (!p) return;
        p.volume = volume;
        applyParticipantGain(p);
    }

    function refreshMediaLayout() {
        const hasScreen = !!stageEl.dataset.ownerConnectionId;
        const hasCams = videoGalleryEl.childElementCount > 0;
        const mediaChanged = roomLayout.classList.contains("is-media") !== (hasScreen || hasCams);
        roomLayout.classList.toggle("is-media", hasScreen || hasCams);
        if (mediaChanged) fitParticipantGrid();
        roomLayout.classList.toggle("is-sharing", hasScreen);
        roomLayout.classList.toggle("has-cameras", hasCams);
        document.body.classList.toggle("is-sharing", hasScreen);
        syncAtmosphere(hasScreen || hasCams);
        stageMainEl.hidden = !hasScreen;
        if (!hasScreen && hasCams) {
            stageLabelEl.textContent = videoGalleryEl.childElementCount === 1 ? "Kamera" : "Kameralar";
            stageStopButton.hidden = true;
        }
        syncSalonMeta();
    }

    function upsertCameraTile(id, name, stream, isSelf) {
        const tileId = "cam-" + id;
        let tile = document.getElementById(tileId);
        if (!tile) {
            tile = document.createElement("div");
            tile.className = "cam-tile";
            tile.id = tileId;
            const video = document.createElement("video");
            video.autoplay = true;
            video.playsInline = true;
            video.muted = true;
            if (isSelf) video.classList.add("is-self");
            const label = document.createElement("div");
            label.className = "cam-tile__name";
            tile.appendChild(video);
            tile.appendChild(label);
            videoGalleryEl.appendChild(tile);
            if (!motionReduced()) {
                tile.animate([{ opacity: 0, transform: "scale(.94)" }, { opacity: 1, transform: "none" }],
                    { duration: 420, easing: "cubic-bezier(.22, 1, .36, 1)" });
            }
        }
        const video = tile.querySelector("video");
        if (video.srcObject !== stream) video.srcObject = stream;
        tile.querySelector(".cam-tile__name").textContent = isSelf ? name + " (Sen)" : name;
        refreshMediaLayout();
    }

    function removeCameraTile(id) {
        const tile = document.getElementById("cam-" + id);
        if (!tile) return;
        const video = tile.querySelector("video");
        if (video) video.srcObject = null;
        tile.remove();
        refreshMediaLayout();
    }

    function markCameraSpeaking(connectionId, speaking) {
        const tile = document.getElementById("cam-" + connectionId);
        if (tile && tile.classList.contains("speaking") !== speaking) {
            tile.classList.toggle("speaking", speaking);
        }
    }

    function resolveVideoKind(p, stream, track) {
        const streamId = stream && stream.id;
        if (streamId && p.screenStreamId && streamId === p.screenStreamId) return "screen";
        if (streamId && p.cameraStreamId && streamId === p.cameraStreamId) return "camera";
        if (track && track.contentHint === "detail") return "screen";
        if (track && track.contentHint === "motion") return "camera";
        if (p.screen && !p.camera) return "screen";
        if (p.camera && !p.screen) return "camera";
        return null;
    }

    function attachRemoteVideo(connectionId, stream, track) {
        const p = getOrCreateParticipant(connectionId);
        const kind = resolveVideoKind(p, stream, track);
        if (!kind) {
            p.pendingVideos.push({ stream, track });
            setTimeout(() => flushPendingVideo(connectionId, stream, track), 700);
            return;
        }
        if (kind === "screen") {
            showRemoteScreenShare(connectionId, p.username, stream, track);
        } else {
            p.camera = true;
            upsertCameraTile(connectionId, p.username, stream, false);
            track.addEventListener("ended", () => {
                p.camera = false;
                removeCameraTile(connectionId);
                renderParticipantList();
            });
        }
        renderParticipantList();
    }

    function flushPendingVideo(connectionId, stream, track) {
        const p = participants.get(connectionId);
        if (!p) return;
        const idx = p.pendingVideos.findIndex((x) => x.track === track);
        if (idx === -1) return;
        p.pendingVideos.splice(idx, 1);
        const kind = resolveVideoKind(p, stream, track) || (p.screen ? "screen" : "camera");
        if (kind === "screen") showRemoteScreenShare(connectionId, p.username, stream, track);
        else {
            p.camera = true;
            upsertCameraTile(connectionId, p.username, stream, false);
            track.addEventListener("ended", () => {
                p.camera = false;
                removeCameraTile(connectionId);
                renderParticipantList();
            });
        }
        renderParticipantList();
        refreshMediaLayout();
    }

    function flushAllPending(connectionId) {
        const p = participants.get(connectionId);
        if (!p || !p.pendingVideos.length) return;
        const pending = p.pendingVideos.splice(0);
        pending.forEach(({ stream, track }) => {
            const kind = resolveVideoKind(p, stream, track) || "camera";
            if (kind === "screen") showRemoteScreenShare(connectionId, p.username, stream, track);
            else {
                p.camera = true;
                upsertCameraTile(connectionId, p.username, stream, false);
                track.addEventListener("ended", () => {
                    p.camera = false;
                    removeCameraTile(connectionId);
                    renderParticipantList();
                });
            }
        });
        refreshMediaLayout();
        renderParticipantList();
    }

    function participantPresence(state, isYou, speaking) {
        if (state.status !== "connected") {
            const trouble = ["failed", "disconnected", "closed"].includes(state.status);
            return { label: trouble ? "Bağlantı sorunu" : "Bağlanıyor", state: trouble ? "error" : "connecting" };
        }
        if (state.deafened) return { label: "Kulaklık kapalı", state: "deafened" };
        if (state.muted) return { label: "Mikrofon kapalı", state: "muted" };
        if (isYou && !microphoneReady()) {
            return { label: audioChanging ? "Mikrofon hazırlanıyor" : microphoneIssue ? "Dinleyici" : "Bağlanıyor", state: "listener" };
        }
        if (isYou && micTestActive) return { label: "Mikrofon testi", state: "testing" };
        if (isYou && micMode === "ptt" && !pttActive) speaking = false;
        return { label: speaking ? "Konuşuyor" : "Dinliyor", state: speaking ? "speaking" : "listening" };
    }

    function syncParticipantPresence(row, state, isYou, speaking) {
        const presence = participantPresence(state, isYou, speaking);
        const status = row.querySelector(".participant-status");
        if (status && status.textContent !== presence.label) status.textContent = presence.label;
        if (row.dataset.voiceState !== presence.state) row.dataset.voiceState = presence.state;
        const active = presence.state === "speaking";
        if (row.classList.contains("speaking") !== active) row.classList.toggle("speaking", active);
        return active;
    }

    // Cards are kept per connection and updated in place, so they can animate in,
    // out and between grid slots instead of being rebuilt on every state change.
    const participantList = document.getElementById("participantList");
    const participantRows = new Map();
    const compactRoomQuery = window.matchMedia("(max-width: 640px)");
    const cardMotion = new WeakMap();
    let inviteSlotEl = null;

    function motionReduced() {
        return document.documentElement.classList.contains("reduce-motion")
            || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    }

    function createParticipantRow(connectionId, isYou) {
        const li = document.createElement("li");
        li.className = "voice-card participant" + (isYou ? " you" : "");
        li.dataset.connectionId = connectionId;
        for (const className of ["avatar-wrap", "name", "participant-status", "state-icons"]) {
            const part = document.createElement("span");
            part.className = className;
            li.appendChild(part);
        }
        const meter = document.createElement("span");
        meter.className = "meter";
        meter.setAttribute("aria-hidden", "true");
        for (let i = 0; i < 5; i++) {
            const bar = document.createElement("span");
            bar.className = "bar";
            meter.appendChild(bar);
        }
        li.appendChild(meter);

        if (!isYou) {
            li.tabIndex = 0;
            li.setAttribute("role", "button");
            li.setAttribute("aria-haspopup", "dialog");
            li.addEventListener("click", (e) => {
                e.stopPropagation();
                openUserMenu(connectionId, e);
            });
            li.addEventListener("keydown", (e) => {
                if (e.key !== "Enter" && e.key !== " ") return;
                e.preventDefault();
                e.stopPropagation();
                const bounds = li.getBoundingClientRect();
                openUserMenu(connectionId, { clientX: bounds.left + bounds.width / 2, clientY: bounds.bottom });
                document.getElementById("userMenuVolume").focus();
            });
        }
        return li;
    }

    function updateParticipantRow(li, connectionId, name, avatarUrl, isYou, state) {
        if (li.classList.contains("muted") !== !!state.muted) li.classList.toggle("muted", !!state.muted);
        let chip = li.querySelector(".mod-chip");
        if (isYou && isModerator && !chip) {
            chip = document.createElement("span");
            chip.className = "mod-chip";
            chip.textContent = "Kurucu";
            li.prepend(chip);
        } else if (!(isYou && isModerator) && chip) chip.remove();

        const identity = name + "\n" + (avatarUrl || "");
        if (li._identity !== identity) {
            li._identity = identity;
            li.dataset.hue = avatarHue(name);
            li.querySelector(".avatar-wrap").replaceChildren(buildAvatar(name, avatarUrl));
            li.querySelector(".name").textContent = name;
            if (!isYou) li.setAttribute("aria-label", `${name} için ses ayarları`);
        }

        const icons = [state.muted && ICON.micOff, state.deafened && ICON.deafen, state.camera && ICON.cam, state.screen && ICON.screen].filter(Boolean).join("");
        if (li._icons !== icons) {
            li._icons = icons;
            li.querySelector(".state-icons").innerHTML = icons;
        }
        syncParticipantPresence(li, state, isYou, (speakingUntil.get(connectionId) || 0) > performance.now());
    }

    function participantEntries() {
        const entries = [["__self__", currentUsername, currentAvatarUrl, true, {
            muted: isMuted,
            deafened: isDeafened,
            camera: isCameraOn,
            screen: isScreenSharing,
            status: connection.state === signalR.HubConnectionState.Connected ? "connected" : "pending",
        }]];
        for (const [connectionId, p] of participants.entries()) {
            entries.push([connectionId, p.username, p.avatarUrl, false, {
                muted: p.muted,
                deafened: p.deafened,
                camera: p.camera,
                screen: p.screen,
                status: p.pc ? p.pc.connectionState : "pending",
            }]);
        }
        return entries;
    }

    function ensureInviteSlot() {
        if (inviteSlotEl) return inviteSlotEl;
        inviteSlotEl = document.createElement("li");
        inviteSlotEl.className = "voice-card invite-slot";
        inviteSlotEl.innerHTML = '<button type="button" aria-label="Oda davetini kopyala"><span class="invite-slot__icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg></span><span class="invite-slot__label">Bir yer de onlar için.</span><span class="invite-slot__action">Arkadaşını davet et ↗</span></button>';
        inviteSlotEl.querySelector("button").addEventListener("click", () => copyInvite(inviteSlotEl.querySelector(".invite-slot__action")));
        return inviteSlotEl;
    }

    function liveCards() {
        return [...participantList.children].filter((el) => !el.classList.contains("is-leaving"));
    }

    function captureCardRects() {
        const rects = new Map();
        for (const el of liveCards()) rects.set(el, el.getBoundingClientRect());
        return rects;
    }

    function animateCard(el, keyframes, options) {
        cardMotion.get(el)?.cancel();
        const animation = el.animate(keyframes, options);
        cardMotion.set(el, animation);
        return animation;
    }

    // FLIP: cards start where they were and glide to their new slot and size.
    function playCardFlip(before) {
        for (const [el, first] of before) {
            if (!el.isConnected || el.classList.contains("is-leaving")) continue;
            const last = el.getBoundingClientRect();
            if (!last.width || !last.height) continue;
            const dx = first.left - last.left, dy = first.top - last.top;
            const sx = first.width / last.width, sy = first.height / last.height;
            if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) continue;
            animateCard(el, [
                { transformOrigin: "0 0", transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` },
                { transformOrigin: "0 0", transform: "none" },
            ], { duration: 460, easing: "cubic-bezier(.22, 1, .36, 1)" });
        }
    }

    function retireParticipantRow(row, animate) {
        // Only live cards answer to .participant; a leaving card is a fading picture.
        row.classList.remove("participant", "speaking");
        row.classList.add("is-leaving");
        row.removeAttribute("data-connection-id");
        row.removeAttribute("role");
        row.removeAttribute("tabindex");
        row.setAttribute("aria-hidden", "true");
        row.inert = true;
        if (!animate) { row.remove(); return; }
        // Leave the grid at once so the others can move, but fade out in place.
        const { offsetLeft, offsetTop, offsetWidth, offsetHeight } = row;
        Object.assign(row.style, { position: "absolute", left: offsetLeft + "px", top: offsetTop + "px", width: offsetWidth + "px", height: offsetHeight + "px", margin: "0" });
        animateCard(row, [
            { opacity: 1, transform: "scale(1)", filter: "blur(0)" },
            { opacity: 0, transform: "scale(.9)", filter: "blur(4px)" },
        ], { duration: 320, easing: "cubic-bezier(.4, 0, .2, 1)", fill: "forwards" })
            .finished.catch(() => {}).then(() => row.remove());
    }

    const TILE = { minWidth: 150, maxWidth: 300, minHeight: 150, maxHeight: 250, aspect: 1.18 };

    // Few people get large cards in the middle of the room; many people share it
    // evenly. Phones and the camera/screen layout keep their own simpler grids.
    function fitParticipantGrid() {
        const list = participantList;
        const count = liveCards().length;
        const fitted = count > 0 && !compactRoomQuery.matches && !roomLayout.classList.contains("is-media");
        if (!fitted) {
            list.classList.remove("is-fitted", "is-overflowing");
            for (const name of ["--cols", "--tile-w", "--tile-h"]) list.style.removeProperty(name);
            return;
        }
        const style = getComputedStyle(list);
        const gap = parseFloat(style.columnGap) || 12;
        const width = list.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        const height = list.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
        if (width <= 0 || height <= 0) return;
        let best = null;
        for (let cols = 1; cols <= count; cols++) {
            const rows = Math.ceil(count / cols);
            const cellWidth = (width - gap * (cols - 1)) / cols;
            const cellHeight = (height - gap * (rows - 1)) / rows;
            if (cellWidth < TILE.minWidth) break;
            const tileWidth = Math.min(cellWidth, TILE.maxWidth, cellHeight * TILE.aspect);
            const tileHeight = Math.min(TILE.maxHeight, Math.max(TILE.minHeight, tileWidth / TILE.aspect));
            const fits = tileHeight <= cellHeight + 0.5 && tileWidth >= TILE.minWidth;
            if (fits && (!best || tileWidth * tileHeight > best.width * best.height)) best = { cols, width: tileWidth, height: tileHeight };
        }
        let overflowing = false;
        if (!best) {
            // Not everyone fits at the smallest size: keep that size and scroll.
            const cols = Math.max(1, Math.floor((width + gap) / (TILE.minWidth + gap)));
            best = { cols, width: Math.min(TILE.maxWidth, (width - gap * (cols - 1)) / cols), height: TILE.minHeight };
            overflowing = true;
        }
        list.classList.add("is-fitted");
        list.classList.toggle("is-overflowing", overflowing);
        list.style.setProperty("--cols", String(best.cols));
        list.style.setProperty("--tile-w", Math.floor(best.width) + "px");
        list.style.setProperty("--tile-h", Math.floor(best.height) + "px");
    }

    function renderParticipantList() {
        const list = participantList;
        const entries = participantEntries();
        const wanted = new Set(entries.map(([id]) => id));
        const structural = !inviteSlotEl?.isConnected || entries.length !== participantRows.size
            || entries.some(([id]) => !participantRows.has(id));
        const animate = structural && !motionReduced() && list.getClientRects().length > 0;
        const before = animate ? captureCardRects() : null;

        for (const [id, row] of participantRows) {
            if (wanted.has(id)) continue;
            participantRows.delete(id);
            levelVisuals.delete(id);
            retireParticipantRow(row, animate);
        }

        const ordered = [];
        const entering = [];
        for (const [id, name, avatarUrl, isYou, state] of entries) {
            let row = participantRows.get(id);
            if (!row) {
                row = createParticipantRow(id, isYou);
                participantRows.set(id, row);
                entering.push(row);
            }
            updateParticipantRow(row, id, name, avatarUrl, isYou, state);
            ordered.push(row);
        }
        ordered.push(ensureInviteSlot());

        const nextLive = (el) => {
            while (el && el.classList.contains("is-leaving")) el = el.nextElementSibling;
            return el;
        };
        let cursor = nextLive(list.firstElementChild);
        for (const row of ordered) {
            if (row === cursor) cursor = nextLive(cursor.nextElementSibling);
            else list.insertBefore(row, cursor);
        }

        if (structural) fitParticipantGrid();
        if (animate) {
            playCardFlip(before);
            entering.forEach((row, index) => animateCard(row, [
                { opacity: 0, transform: "translateY(14px) scale(.92)" },
                { opacity: 1, transform: "none" },
            ], { duration: 560, delay: Math.min(index, 6) * 55, easing: "cubic-bezier(.34, 1.36, .64, 1)", fill: "backwards" }));
        }
        document.getElementById("participantCount").textContent = `${participants.size + 1} kişi`;
        syncSalonMeta();
    }

    new ResizeObserver(() => fitParticipantGrid()).observe(participantList);
    compactRoomQuery.addEventListener("change", fitParticipantGrid);

    let userMenuTarget = null;

    function closeUserMenu() {
        const restoreFocus = userMenuEl.contains(document.activeElement);
        const target = userMenuTarget;
        userMenuEl.hidden = true;
        userMenuTarget = null;
        if (restoreFocus && target) document.querySelector(`[data-connection-id="${CSS.escape(target)}"]`)?.focus({ preventScroll: true });
    }

    function syncUserMenu(p) {
        const volume = Math.round(p.volume * 100);
        const slider = document.getElementById("userMenuVolume");
        slider.value = String(volume);
        slider.style.setProperty("--fill", volume + "%");
        const output = document.getElementById("userMenuVolumeValue");
        if (output) output.textContent = volume + "%";
        const mute = document.getElementById("userMenuMute");
        mute.setAttribute("aria-pressed", String(p.localMuted));
        (mute.querySelector("span") || mute).textContent = p.localMuted ? "Sesi aç" : "Sessize al";
    }

    function openUserMenu(connectionId, event) {
        const p = participants.get(connectionId);
        if (!p) return;
        userMenuTarget = connectionId;
        document.getElementById("userMenuName").textContent = p.username;
        document.getElementById("userMenuAvatar")?.replaceChildren(buildAvatar(p.username, p.avatarUrl));
        syncUserMenu(p);
        document.getElementById("userMenuKick").hidden = !isModerator;
        userMenuEl.hidden = false;
        // Open beside the pointer, above it near the bottom edge, never off screen.
        const margin = 12;
        const { offsetWidth: width, offsetHeight: height } = userMenuEl;
        const titlebar = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--tb-height")) || 0;
        const x = Math.max(margin, Math.min(event.clientX - 24, window.innerWidth - width - margin));
        const above = event.clientY + height + margin + 8 > window.innerHeight;
        const y = Math.max(titlebar + margin, above ? event.clientY - height - 8 : event.clientY + 8);
        userMenuEl.style.left = x + "px";
        userMenuEl.style.top = y + "px";
        userMenuEl.style.transformOrigin = `${Math.round(Math.max(0, Math.min(width, event.clientX - x)))}px ${above ? "100%" : "0"}`;
    }

    document.getElementById("userMenuVolume").addEventListener("input", () => {
        if (!userMenuTarget) return;
        setParticipantVolume(userMenuTarget, Number(document.getElementById("userMenuVolume").value) / 100);
        const p = participants.get(userMenuTarget);
        if (p) syncUserMenu(p);
    });

    document.getElementById("userMenuMute").addEventListener("click", () => {
        if (!userMenuTarget) return;
        const p = participants.get(userMenuTarget);
        if (!p) return;
        p.localMuted = !p.localMuted;
        applyParticipantGain(p);
        syncUserMenu(p);
        participantRows.get(userMenuTarget)?.classList.toggle("is-silenced", p.localMuted);
    });

    document.getElementById("userMenuKick").addEventListener("click", async () => {
        if (!userMenuTarget || !isModerator) return;
        const p = participants.get(userMenuTarget);
        if (!p) return;
        const id = userMenuTarget;
        closeUserMenu();
        const ok = await askConfirm("Odadan at", p.username + " kişisini odadan atmak istediğine emin misin?", "At");
        if (ok) {
            connection.invoke("KickUser", id).catch((err) => console.error("Kick hatası:", err));
        }
    });

    document.addEventListener("click", (e) => {
        if (!userMenuEl.hidden && !userMenuEl.contains(e.target)) closeUserMenu();
    });

    const speakingUntil = new Map();

    function applyLevelToRow(connectionId, level) {
        const row = participantRows.get(connectionId);
        if (!row) return;
        const isYou = connectionId === "__self__";
        const participant = participants.get(connectionId);
        const state = isYou ? { muted: isMuted, deafened: isDeafened, status: connection.state === signalR.HubConnectionState.Connected ? "connected" : "pending" }
            : { muted: participant?.muted, deafened: participant?.deafened, status: participant?.pc?.connectionState || "pending" };
        const maySpeak = participantPresence(state, isYou, true).state === "speaking";
        if (!maySpeak) { level = 0; speakingUntil.delete(connectionId); }
        showLevel(connectionId, level);
        const now = performance.now();
        if (level > 0.07) speakingUntil.set(connectionId, now + 420);
        const speaking = syncParticipantPresence(row, state, isYou, (speakingUntil.get(connectionId) || 0) > now);
        markCameraSpeaking(connectionId, speaking);
    }

    // One animation loop eases every voice level and writes it as --level on the
    // card, camera tile and (for you) the console, where the avatar and the
    // microphone glyph read it. CSS turns it into the
    // halo and equaliser, so a level change costs a single style write.
    const levelVisuals = new Map();
    let levelFrame = 0;
    let roomEnergy = 0;

    function showLevel(connectionId, level) {
        let visual = levelVisuals.get(connectionId);
        if (!visual) levelVisuals.set(connectionId, visual = { target: 0, value: 0, drawn: -1 });
        visual.target = Math.max(0, Math.min(1, level || 0));
        if (!levelFrame && !document.hidden) levelFrame = requestAnimationFrame(drawLevels);
    }

    function drawLevels() {
        levelFrame = 0;
        let settling = false;
        for (const [connectionId, visual] of levelVisuals) {
            // Fast attack, slower release: a syllable blooms, then relaxes.
            visual.value += (visual.target - visual.value) * (visual.target > visual.value ? 0.45 : 0.12);
            if (Math.abs(visual.target - visual.value) < 0.004) visual.value = visual.target;
            else settling = true;
            if (Math.abs(visual.value - visual.drawn) < 0.008 && (visual.value !== 0 || visual.drawn === 0)) continue;
            visual.drawn = visual.value;
            const text = visual.value.toFixed(3);
            participantRows.get(connectionId)?.style.setProperty("--level", text);
            document.getElementById("cam-" + connectionId)?.style.setProperty("--level", text);
            if (connectionId === "__self__") document.querySelector(".console")?.style.setProperty("--level", text);
        }
        // The loudest voice in the room gently lights the wallpaper.
        let peak = 0;
        for (const visual of levelVisuals.values()) peak = Math.max(peak, visual.value);
        if (Math.abs(peak - roomEnergy) >= 0.02 || (peak === 0 && roomEnergy !== 0)) {
            roomEnergy = peak;
            window.ArdioAmbientScene?.setEnergy(peak);
        }
        if (settling && !document.hidden) levelFrame = requestAnimationFrame(drawLevels);
    }

    // voice: RNNoise's smoothed speech probability, or -1 when it is not running.
    function noteSelfLevel(level, open = true, voice = -1) {
        selfLevel = level;
        vadOpen = open;
        if (settingsMicMeter) settingsMicMeter.style.width = Math.min(100, Math.round(level * 140)) + "%";
        if (settingsActive) syncMicMeterState(level, open, voice);
        const transmitting = microphoneReady() && !isMuted && !isDeafened && !micTestActive && (micMode !== "ptt" || pttActive);
        if (!document.hidden) applyLevelToRow("__self__", transmitting && open ? level : 0);
        syncTransmitIndicator();
    }

    // Shows what the voice gate does with the sound it hears, so the threshold
    // can be tuned by ear and by eye.
    function syncMicMeterState(level, open, voice) {
        const meter = settingsMicMeter?.parentElement;
        if (!meter) return;
        const gated = micMode === "always" && vadThreshold > 0;
        const loud = level >= Math.max(vadThreshold, 0.02);
        const state = !loud ? "idle" : !gated || open ? "open" : "blocked";
        if (meter.dataset.state !== state) meter.dataset.state = state;
        const hint = document.getElementById("micMeterHint");
        if (!hint) return;
        const text = state === "idle" ? "Konuşarak kontrol et"
            : state === "blocked" ? "Gürültü · konuşma sayılmadı"
            : micMode === "ptt" ? "Bas-konuş · tuşa basınca iletilir"
            : !gated ? "Filtre kapalı · her ses iletilir"
            : voice >= 0.5 ? "Konuşma algılandı · iletiliyor" : "Ses iletiliyor";
        if (hint.textContent !== text) hint.textContent = text;
    }

    function stopLevelMeter(connectionId) {
        const token = levelMeterTokens.get(connectionId);
        if (token) {
            cancelAnimationFrame(token.frame);
            try { token.source.disconnect(); token.analyser.disconnect(); } catch { /* detached */ }
        }
        levelMeterTokens.delete(connectionId);
        speakingUntil.delete(connectionId);
    }

    function startLevelMeter(stream, connectionId) {
        if (!sharedAudioCtx) {
            sharedAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
        }
        if (sharedAudioCtx.state === "suspended") {
            sharedAudioCtx.resume().catch(() => {});
        }

        stopLevelMeter(connectionId);
        const token = {};
        levelMeterTokens.set(connectionId, token);

        const source = sharedAudioCtx.createMediaStreamSource(stream);
        const analyser = sharedAudioCtx.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.45;
        source.connect(analyser);
        token.source = source;
        token.analyser = analyser;
        const td = new Uint8Array(analyser.fftSize);

        (function tick() {
            if (levelMeterTokens.get(connectionId) !== token) return;
            token.frame = requestAnimationFrame(tick);
            if (document.hidden) return;
            if (sharedAudioCtx.state === "suspended") {
                sharedAudioCtx.resume().catch(() => {});
            }
            analyser.getByteTimeDomainData(td);
            let energy = 0;
            for (let i = 0; i < td.length; i++) {
                const v = (td[i] - 128) / 128;
                energy += v * v;
            }
            const level = Math.min(1, Math.sqrt(energy / td.length) * 5);
            if (connectionId === "__self__") noteSelfLevel(level);
            if (!document.hidden) applyLevelToRow(connectionId, level);
        })();
    }

    function addLocalTracksTo(pc) {
        if (localStream) {
            localStream.getTracks().forEach((track) => {
                const sender = pc.addTrack(track, localStream);
                if (track.kind === "audio") tuneAudioSender(sender);
            });
        } else {
            // A listener who denied capture still needs an audio m-line to receive speech.
            pc.addTransceiver("audio", { direction: "recvonly" });
        }
        if (cameraStream) {
            cameraStream.getVideoTracks().forEach((track) => {
                const sender = pc.addTrack(track, cameraStream);
                tuneVideoSender(sender, false);
            });
        }
        if (screenStream) {
            screenStream.getVideoTracks().forEach((track) => {
                const sender = pc.addTrack(track, screenStream);
                tuneVideoSender(sender, true);
            });
        }
    }

    function createPeerConnectionFor(connectionId) {
        const p = getOrCreateParticipant(connectionId);
        if (p.pc) return p.pc;

        const pc = new RTCPeerConnection(configuration);

        pc.onicecandidate = (event) => {
            if (event.candidate) {
                connection.invoke("SendICECandidate", connectionId, JSON.stringify(event.candidate))
                    .catch((err) => console.error("ICE gönderim hatası:", err));
            }
        };

        pc.ontrack = (event) => {
            if (event.track.kind === "video") {
                attachRemoteVideo(connectionId, event.streams[0], event.track);
                return;
            }
            if (!p.audioEl) {
                const audioEl = document.createElement("audio");
                audioEl.autoplay = true;
                audioEl.playsInline = true;
                audioEl.setAttribute("playsinline", "");
                audioEl.setAttribute("autoplay", "");
                const host = document.getElementById("remoteAudios") || document.body;
                host.appendChild(audioEl);
                p.audioEl = audioEl;
                applyAudioOutput(audioEl);
            }
            const remote = event.streams[0] || new MediaStream([event.track]);
            if (p.audioEl.srcObject !== remote) {
                p.audioEl.srcObject = remote;
            }
            const play = p.audioEl.play();
            if (play && typeof play.catch === "function") play.catch(() => {});
            applyParticipantGain(p);
            startLevelMeter(remote, connectionId);
        };

        pc.onnegotiationneeded = () => negotiatePeer(connectionId).catch((error) => console.warn("Ses bağlantısı yenilenemedi:", error));
        pc.onsignalingstatechange = () => {
            if (pc.signalingState === "stable" && p.needsNegotiation) {
                negotiatePeer(connectionId).catch((error) => console.warn("Görüşme güncellenemedi:", error));
            }
        };
        pc.onconnectionstatechange = () => {
            renderParticipantList();
            refreshConnectionStats();
            if (pc.connectionState === "connected") {
                clearTimeout(p.restartTimer);
                p.restartTimer = null;
                p.restartAttempts = 0;
            } else if (["failed", "disconnected"].includes(pc.connectionState) && !p.restartTimer) {
                p.restartTimer = setTimeout(() => {
                    p.restartTimer = null;
                    if (pc.signalingState === "closed" || pc.connectionState === "connected" || p.restartAttempts >= 3) return;
                    p.restartAttempts++;
                    pc.restartIce();
                }, pc.connectionState === "failed" ? 1000 : 8000);
            }
        };

        addLocalTracksTo(pc);

        p.pc = pc;
        renderParticipantList();
        return pc;
    }

    function tuneAudioSender(sender) {
        if (!sender || typeof sender.getParameters !== "function") return;
        try {
            const params = sender.getParameters();
            if (!params.encodings || !params.encodings.length) {
                params.encodings = [{}];
            }
            params.encodings[0].maxBitrate = audioBitrate;
            // Voice wins bandwidth over camera and screen when the link is tight.
            // networkPriority is left alone: it only marks DSCP, which Chrome keeps
            // off by default, and together with RED it held Opus near 46 kbps
            // under a 64 kbps cap.
            params.encodings[0].priority = "high";
            sender.setParameters(params).catch((err) => {
                console.warn("Ses gönderim parametreleri uygulanamadı:", err);
            });
        } catch (err) {
            console.warn("Ses gönderim parametreleri okunamadı:", err);
        }
    }

    function tuneVideoSender(sender, isScreen) {
        if (!sender || typeof sender.getParameters !== "function") return;
        try {
            const params = sender.getParameters();
            if (!params.encodings || !params.encodings.length) {
                params.encodings = [{}];
            }
            params.encodings[0].maxBitrate = isScreen ? 2500000 : ({ "360": 500000, "720": 1500000, "1080": 3000000 }[cameraQuality]);
            sender.setParameters(params).catch(() => {});
        } catch { /* */ }
    }

    function tuneAllAudioSenders() {
        for (const p of participants.values()) {
            p.pc?.getSenders().forEach((sender) => { if (sender.track?.kind === "audio") tuneAudioSender(sender); });
        }
    }

    function setAudioQuality(value) {
        const next = Number(value);
        if (!AUDIO_BITRATES.includes(next)) return;
        audioBitrate = next;
        writeStore(STORE.audioQuality, String(next));
        tuneAllAudioSenders();
    }

    // RED (RFC 2198) repeats the previous Opus frame in every packet, so a single
    // lost packet is rebuilt instead of concealed. It roughly doubles the audio
    // bitrate, which is still small next to video. Peers without RED negotiate
    // plain Opus from the same list.
    function preferResilientAudio(pc) {
        if (typeof RTCRtpTransceiver === "undefined" || typeof RTCRtpTransceiver.prototype.setCodecPreferences !== "function") return;
        const codecs = typeof RTCRtpReceiver.getCapabilities === "function" ? RTCRtpReceiver.getCapabilities("audio")?.codecs : null;
        if (!codecs?.some((codec) => codec.mimeType.toLowerCase() === "audio/red")) return;
        const rank = (codec) => ({ "audio/red": 0, "audio/opus": 1 })[codec.mimeType.toLowerCase()] ?? 2;
        const ordered = [...codecs].sort((a, b) => rank(a) - rank(b));
        for (const transceiver of pc.getTransceivers()) {
            if (transceiver.stopped || transceiver.receiver.track?.kind !== "audio") continue;
            try { transceiver.setCodecPreferences(ordered); } catch (error) { console.warn("Ses kodek tercihi uygulanamadı:", error); }
        }
    }

    function tuneOpusSdp(sdp) {
        if (!sdp) return sdp;
        return sdp.replace(/a=fmtp:(\d+) ([^\r\n]*minptime[^\r\n]*)/g, (match, pt, params) => {
            const wanted = {
                useinbandfec: "1",
                usedtx: "0",
                stereo: "0",
                maxaveragebitrate: String(MAX_AUDIO_BITRATE),
                maxplaybackrate: "48000",
                "sprop-maxcapturerate": "48000",
            };
            const parts = params.split(";").map((s) => s.trim()).filter(Boolean);
            const seen = new Set(parts.map((s) => s.split("=")[0]));
            for (const [key, value] of Object.entries(wanted)) {
                if (!seen.has(key)) parts.push(`${key}=${value}`);
            }
            return `a=fmtp:${pt} ${parts.join(";")}`;
        });
    }

    // The automatic gain setting covers both the browser's capture AGC and the
    // speech leveler that runs after RNNoise.
    function pipelineSettings() {
        return { inputGain, threshold: vadThreshold, voiceActivity: micMode === "always", autoLevel: autoGainControl };
    }

    function configurePipeline() {
        audioPipeline?.configure(pipelineSettings());
    }

    function audioConstraints() {
        const audio = {
            echoCancellation, autoGainControl,
            // RNNoise handles suppression. Browser suppression is enabled only if RNNoise fails.
            noiseSuppression: false,
            channelCount: { ideal: 1 }, sampleRate: { ideal: 48000 },
        };
        if (selectedMicId) audio.deviceId = { exact: selectedMicId };
        return { audio, video: false };
    }

    function microphoneReady() {
        return !leaving && !!rawStream?.getAudioTracks().some((track) => track.readyState === "live")
            && !!localStream?.getAudioTracks().some((track) => track.readyState === "live");
    }

    function microphoneAvailability() {
        if (leaving) return { label: "Odadan ayrılıyor", state: "leaving" };
        if (microphoneReady()) return null;
        if (audioChanging) return { label: "Mikrofon hazırlanıyor", state: "preparing" };
        const reasons = {
            NotAllowedError: "Mikrofon izni yok",
            SecurityError: "Mikrofon izni yok",
            NotFoundError: "Mikrofon bulunamadı",
            OverconstrainedError: "Mikrofon bulunamadı",
            NotReadableError: "Mikrofon kullanılamıyor",
            NotSupportedError: "Mikrofon desteklenmiyor",
            disconnected: "Mikrofon bağlantısı kesildi"
        };
        if (microphoneIssue) return { label: "Dinleyici · " + (reasons[microphoneIssue] || "Mikrofon açılamadı"), state: "listener" };
        return { label: "Mikrofon bekleniyor", state: "preparing" };
    }

    function syncTransmitIndicator() {
        syncSelfState();
        const indicator = document.getElementById("txIndicator");
        if (!indicator) return;
        const ready = microphoneReady();
        const transmitting = ready && !isMuted && !isDeafened && !micTestActive
            && (micMode === "ptt" ? pttActive : vadOpen);
        const unavailable = microphoneAvailability();
        const label = isDeafened ? "kulaklık kapalı" : unavailable?.label
            || (micTestActive ? "mikrofon testi" : isMuted ? "mikrofon kapalı"
            : transmitting ? "ses aktarılıyor" : micMode === "ptt" ? "tuş bekleniyor" : "ses bekleniyor");
        if (indicator.textContent !== label) indicator.textContent = label;
        const nextClass = "tx-indicator" + (transmitting ? " on" : " gated");
        if (indicator.className !== nextClass) indicator.className = nextClass;
        const state = isDeafened ? "deafened" : unavailable?.state || (micTestActive ? "testing" : isMuted ? "muted" : transmitting ? "speaking" : "listening");
        if (indicator.dataset.state !== state) indicator.dataset.state = state;
    }

    function updateEffectiveMicState() {
        const transmit = microphoneReady() && !isMuted && !isDeafened && !micTestActive && (micMode !== "ptt" || pttActive);
        localStream?.getAudioTracks().forEach((track) => { track.enabled = transmit; });
        for (const participant of participants.values()) {
            if (!participant.pc) continue;
            participant.pc.getSenders().forEach((sender) => {
                if (sender?.track && sender.track.kind === "audio") {
                    sender.track.enabled = transmit;
                }
            });
        }
        configurePipeline();
        syncTransmitIndicator();
        applyLevelToRow("__self__", selfLevel);
    }

    function setMicMode(mode) {
        micMode = mode === "ptt" ? "ptt" : "always";
        pttActive = false;
        writeStore(STORE.micMode, micMode);
        document.querySelectorAll(".mode-pill").forEach((btn) => {
            btn.classList.toggle("active", btn.dataset.mode === micMode);
            btn.setAttribute("aria-pressed", String(btn.dataset.mode === micMode));
        });
        const group = document.getElementById("micModeRow");
        if (group) group.dataset.mode = micMode;
        updateEffectiveMicState();
    }

    function syncNsButton() {
        const btn = document.getElementById("noiseSuppressionButton");
        if (btn) {
            btn.disabled = audioChanging;
            btn.setAttribute("aria-pressed", String(noiseSuppressionEnabled));
            btn.setAttribute("aria-label", noiseSuppressionEnabled ? "Gürültü engellemeyi kapat" : "Gürültü engellemeyi aç");
        }
        const check = document.getElementById("noiseSuppressCheck");
        if (check) { check.checked = noiseSuppressionEnabled; check.disabled = audioChanging; }
        const modelSelect = document.getElementById("noiseModelSelect");
        if (modelSelect) { modelSelect.value = noiseModel; modelSelect.disabled = audioChanging || !noiseSuppressionEnabled; }
        const labels = { rnnoise: "RNNoise 0.2 · yapay zekâ gürültü engelleme ve konuşma algılama etkin", deepfilter: "DeepFilterNet3 · yüksek kalite gürültü engelleme ve RNNoise konuşma algılama etkin", browser: "Tarayıcı gürültü engellemesi etkin", off: "Gürültü engelleme kapalı", unavailable: "Gürültü engelleme bu tarayıcıda kullanılamıyor" };
        const status = document.getElementById("audioProcessingStatus");
        if (status) {
            const mode = audioPipeline?.mode || "unavailable";
            status.textContent = audioChanging ? "Ses işleniyor…" : audioPipeline ? (labels[mode] || labels.unavailable) : "Mikrofon bekleniyor";
            if (!audioChanging && noiseModel === "deepfilter" && noiseSuppressionEnabled && mode !== "deepfilter") {
                const model = loadedEngine?.deepFilterStatus();
                if (model?.state === "loading") status.textContent += ` · DeepFilterNet3 indiriliyor %${Math.round(model.progress * 100)}`;
                else if (model?.state === "failed" || audioPipeline?.fallbackReason) status.textContent += " · DeepFilterNet3 kullanılamadı";
            }
            if (audioPipeline && !audioPipeline.supportsGate) status.textContent += " · Ses etkinliği filtresi desteklenmiyor";
        }
        const gain = document.getElementById("inputGain");
        if (gain) gain.disabled = !!audioPipeline && !audioPipeline.supportsGain;
        if (vadSlider) vadSlider.disabled = !!audioPipeline && !audioPipeline.supportsGate;
    }

    async function acquireMicStream() {
        if (!navigator.mediaDevices?.getUserMedia) throw new DOMException("Mikrofon için HTTPS veya localhost gerekli.", "NotSupportedError");
        try { return await navigator.mediaDevices.getUserMedia(audioConstraints()); }
        catch (err) {
            if (selectedMicId && ["NotFoundError", "OverconstrainedError"].includes(err.name)) {
                selectedMicId = "";
                showToast("Seçili mikrofon bulunamadı; sistem varsayılanı kullanılıyor.");
                return navigator.mediaDevices.getUserMedia(audioConstraints());
            }
            throw err;
        }
    }

    function resumeAudioGraph() {
        if (sharedAudioCtx?.state === "suspended") sharedAudioCtx.resume().catch(() => {});
        audioPipeline?.resume();
        for (const p of participants.values()) {
            if (p.audioEl?.paused && p.audioEl.srcObject) p.audioEl.play().catch(() => {});
        }
    }

    async function replaceAudioTrackEverywhere(stream) {
        const newTrack = stream.getAudioTracks()[0];
        const changes = [];
        try {
            for (const p of participants.values()) {
                if (!p.pc || p.pc.signalingState === "closed") continue;
                const sender = p.pc.getSenders().find((s) => s.track?.kind === "audio");
                if (sender) {
                    const oldTrack = sender.track;
                    await sender.replaceTrack(newTrack);
                    changes.push({ pc: p.pc, sender, oldTrack });
                } else {
                    const next = p.pc.addTrack(newTrack, stream);
                    tuneAudioSender(next);
                    changes.push({ pc: p.pc, sender: next });
                }
            }
        } catch (error) {
            // A failed device change must not tear down the microphone still in use.
            for (const change of changes) {
                try {
                    if (change.oldTrack) await change.sender.replaceTrack(change.oldTrack);
                    else change.pc.removeTrack(change.sender);
                } catch { /* disconnected peer */ }
            }
            throw error;
        }
        return changes.some((change) => !change.oldTrack);
    }

    function queueAudioChange(action) {
        const result = audioQueue.then(action);
        audioQueue = result.catch(() => {});
        return result;
    }

    async function rebuildAudio(deviceId, suppression) {
        if (leaving) throw new Error("Odadan ayrılınıyor.");
        const oldDevice = selectedMicId;
        const oldSuppression = noiseSuppressionEnabled;
        selectedMicId = deviceId || "";
        noiseSuppressionEnabled = suppression;
        audioChanging = true;
        syncNsButton();
        syncTransmitIndicator();
        applyLevelToRow("__self__", selfLevel);
        let nextRaw, nextPipeline, fallbackShown = false;
        const noteFallback = (text) => {
            if (fallbackShown || noiseModel !== "deepfilter") return;
            fallbackShown = true;
            showToast(text, "error");
        };
        try {
            const engine = await audioEngine;
            nextRaw = await acquireMicStream();
            nextPipeline = await engine.createAudioPipeline(nextRaw, {
                noiseSuppression: suppression, denoiser: noiseModel, ...pipelineSettings(),
                onLevel: (level, open, voice) => { if (audioPipeline === nextPipeline) noteSelfLevel(level, open, voice); },
                onStatus: () => {
                    if (audioPipeline !== nextPipeline) return;
                    syncNsButton();
                    if (nextPipeline.fallbackReason) noteFallback("DeepFilterNet3 bu cihazda yetişemedi; RNNoise 0.2'ye geçildi.");
                },
            });
            if (leaving) throw new Error("Odadan ayrılınıyor.");
            const renegotiate = await replaceAudioTrackEverywhere(nextPipeline.stream);
            const oldPipeline = audioPipeline;
            const oldRaw = rawStream;
            if (micTestActive || micTestAudio) stopMicTest();
            audioPipeline = nextPipeline;
            rawStream = nextRaw;
            localStream = nextPipeline.stream;
            cleanStream = nextPipeline.monitorStream;
            microphoneIssue = null;
            updateEffectiveMicState();
            await oldPipeline?.close();
            oldRaw?.getTracks().forEach((track) => track.stop());
            nextRaw.getAudioTracks()[0].addEventListener("ended", () => {
                if (rawStream !== nextRaw || leaving) return;
                microphoneIssue = "disconnected";
                stopMicTest();
                noteSelfLevel(0, false);
                showToast("Mikrofon bağlantısı kesildi. Varsayılan aygıt deneniyor.", "error");
                switchAudioInput("").catch(reportMicError);
            });
            persistDevices();
            writeStore(STORE.ns, noiseSuppressionEnabled ? "1" : "0");
            if (nextPipeline.fallbackReason) noteFallback("DeepFilterNet3 başlatılamadı; RNNoise 0.2 kullanılıyor.");
            else if (deepFilterPending()) prepareDeepFilter();
            if (renegotiate) await renegotiateAll();
            await refreshDeviceLists();
            return localStream;
        } catch (error) {
            if (nextPipeline !== audioPipeline) {
                await nextPipeline?.close();
                nextRaw?.getTracks().forEach((track) => track.stop());
            }
            selectedMicId = oldDevice;
            noiseSuppressionEnabled = oldSuppression;
            micSelect.value = selectedMicId;
            if (!microphoneReady()) microphoneIssue = error.name || "error";
            throw error;
        } finally {
            audioChanging = false;
            syncNsButton();
            syncTransmitIndicator();
            applyLevelToRow("__self__", selfLevel);
        }
    }

    // DeepFilterNet3 is wanted but the running pipeline is not using it yet.
    // A pipeline where it already failed is only retried on an explicit choice.
    function deepFilterPending(retry = false) {
        return noiseModel === "deepfilter" && noiseSuppressionEnabled && microphoneReady()
            && audioPipeline?.mode !== "deepfilter" && (retry || !audioPipeline?.fallbackReason);
    }

    // The microphone starts on RNNoise 0.2 and moves to DeepFilterNet3 once its
    // ~12 MB module has downloaded and compiled (later visits use the HTTP cache).
    let deepFilterPreparing = null;
    function prepareDeepFilter(retry = false) {
        if (deepFilterPreparing || noiseModel !== "deepfilter") return deepFilterPreparing;
        deepFilterPreparing = (async () => {
            const engine = await audioEngine;
            const unsubscribe = engine.onDeepFilterProgress(() => syncNsButton());
            try {
                await engine.loadDeepFilter();
            } catch (error) {
                console.warn("DeepFilterNet3 yüklenemedi:", error);
                if (noiseModel === "deepfilter") showToast("DeepFilterNet3 yüklenemedi; RNNoise 0.2 kullanılıyor.", "error");
                return;
            } finally {
                unsubscribe();
            }
            if (!deepFilterPending(retry)) return;
            await queueAudioChange(() => (deepFilterPending(retry) ? rebuildAudio(selectedMicId, noiseSuppressionEnabled) : undefined))
                .catch(reportMicError);
        })().finally(() => { deepFilterPreparing = null; syncNsButton(); });
        return deepFilterPreparing;
    }

    function setNoiseModel(value) {
        noiseModel = value === "deepfilter" ? "deepfilter" : "rnnoise";
        writeStore(STORE.nsModel, noiseModel);
        syncNsButton();
        if (noiseModel === "deepfilter") return prepareDeepFilter(true);
        if (microphoneReady() && audioPipeline?.mode === "deepfilter") {
            return queueAudioChange(() => rebuildAudio(selectedMicId, noiseSuppressionEnabled)).catch(reportMicError);
        }
        return null;
    }

    function ensureLocalStream() {
        if (microphoneReady()) return Promise.resolve(localStream);
        if (!ensureAudioPromise) {
            ensureAudioPromise = queueAudioChange(() => rebuildAudio(selectedMicId, noiseSuppressionEnabled))
                .finally(() => { ensureAudioPromise = null; });
        }
        return ensureAudioPromise;
    }

    function switchAudioInput(deviceId) {
        return queueAudioChange(() => rebuildAudio(deviceId, noiseSuppressionEnabled));
    }

    function setNoiseSuppression(enabled) {
        return queueAudioChange(() => rebuildAudio(selectedMicId, !!enabled)).catch((error) => {
            reportMicError(error);
            syncNsButton();
        });
    }

    function toggleNoiseSuppression() { return setNoiseSuppression(!noiseSuppressionEnabled); }

    function reportMicError(error) {
        console.error("Mikrofon ayarı uygulanamadı:", error);
        showToast(["NotAllowedError", "SecurityError"].includes(error.name) ? "Mikrofon izni verilmedi. Tarayıcı site izinlerini kontrol et."
            : error.name === "NotReadableError" ? "Mikrofon başka bir uygulamada kullanılıyor olabilir."
            : error.name === "NotFoundError" ? "Mikrofon bulunamadı. Aygıtını bağlayıp mikrofon düğmesinden yeniden deneyebilirsin."
            : microphoneReady() ? "Mikrofon ayarı uygulanamadı. Önceki ayarlar korunuyor."
            : "Mikrofon açılamadı. Dinleyici olarak devam edebilir, mikrofon düğmesinden yeniden deneyebilirsin.", "error");
    }

    function stopMicTest() {
        micTestRequest++;
        micTestActive = false;
        if (micTestAudio) { micTestAudio.pause(); micTestAudio.srcObject = null; micTestAudio = null; }
        const button = document.getElementById("micTestButton");
        if (button) { button.disabled = false; button.textContent = "Mikrofonu test et"; button.setAttribute("aria-pressed", "false"); }
        const status = document.getElementById("micTestStatus");
        if (status) status.textContent = "Kulaklık kullanarak işlenmiş sesini dinle. Test sırasında odadakilere ses gönderilmez.";
        updateEffectiveMicState();
    }

    async function toggleMicTest() {
        if (micTestActive) { stopMicTest(); return; }
        const request = ++micTestRequest;
        const button = document.getElementById("micTestButton");
        if (button) { button.disabled = true; button.textContent = "Mikrofon hazırlanıyor…"; }
        try {
            await ensureLocalStream();
            if (request !== micTestRequest || !settingsActive || leaving) return;
            micTestActive = true;
            updateEffectiveMicState();
            micTestAudio = new Audio();
            micTestAudio.srcObject = audioPipeline.monitorStream;
            micTestAudio.volume = masterVolume;
            if (supportsSinkId) await micTestAudio.setSinkId(selectedSpeakerId || "");
            if (request !== micTestRequest) return;
            await micTestAudio.play();
            if (request !== micTestRequest) return;
            if (button) { button.textContent = "Testi durdur"; button.setAttribute("aria-pressed", "true"); }
            const status = document.getElementById("micTestStatus");
            if (status) status.textContent = "Kendi işlenmiş sesini duyuyorsun. Odaya ses gönderilmiyor.";
        } catch (error) {
            if (request === micTestRequest) { stopMicTest(); reportMicError(error); }
        } finally {
            if (request === micTestRequest && button) button.disabled = false;
        }
    }

    function fillSelect(select, devices, selected, fallbackLabel) {
        const current = selected || "";
        select.innerHTML = "";
        const def = document.createElement("option");
        def.value = "";
        def.textContent = fallbackLabel;
        select.appendChild(def);
        devices.forEach((d, i) => {
            const opt = document.createElement("option");
            opt.value = d.deviceId;
            opt.textContent = d.label || ("Aygıt " + (i + 1));
            select.appendChild(opt);
        });
        if (current && [...select.options].some((o) => o.value === current)) {
            select.value = current;
        } else {
            select.value = "";
        }
    }

    async function refreshDeviceLists() {
        if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
        let devices = [];
        try {
            devices = await navigator.mediaDevices.enumerateDevices();
        } catch (err) {
            console.warn("Aygıt listesi alınamadı:", err);
            return;
        }
        fillSelect(micSelect, devices.filter((d) => d.kind === "audioinput"), selectedMicId, "Sistem varsayılanı");
        fillSelect(speakerSelect, devices.filter((d) => d.kind === "audiooutput"), selectedSpeakerId, "Sistem varsayılanı");
        fillSelect(camSelect, devices.filter((d) => d.kind === "videoinput"), selectedCamId, "Sistem varsayılanı");
        speakerSelect.disabled = !supportsSinkId;
        document.getElementById("testSpeakerBtn").disabled = false;
        if (!supportsSinkId) {
            speakerSelect.title = "Bu tarayıcı hoparlör seçimini desteklemiyor";
        }
    }

    async function stopCameraPreview() {
        cameraPreviewRequest++;
        cameraPreviewPending = false;
        if (cameraPreviewStream && cameraPreviewStream !== cameraStream) {
            cameraPreviewStream.getTracks().forEach((t) => t.stop());
        }
        cameraPreviewStream = null;
        settingsCamPreview.srcObject = null;
        syncPreviewWrap();
    }

    async function startCameraPreview() {
        const request = ++cameraPreviewRequest;
        if (!settingsActive || leaving) return false;
        if (isCameraOn && cameraStream) {
            cameraPreviewStream = cameraStream;
            settingsCamPreview.srcObject = cameraStream;
            syncPreviewWrap();
            return true;
        }
        cameraPreviewPending = true;
        syncPreviewWrap();
        try {
            const video = { width: { ideal: 640 }, height: { ideal: 360 } };
            if (selectedCamId) video.deviceId = { exact: selectedCamId };
            const stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
            if (request !== cameraPreviewRequest || !settingsActive || leaving) {
                stream.getTracks().forEach((track) => track.stop());
                return false;
            }
            if (cameraPreviewStream && cameraPreviewStream !== cameraStream) {
                cameraPreviewStream.getTracks().forEach((t) => t.stop());
            }
            cameraPreviewStream = stream;
            settingsCamPreview.srcObject = stream;
            stream.getVideoTracks()[0]?.addEventListener("ended", () => {
                if (cameraPreviewStream === stream) stopCameraPreview();
            });
            syncPreviewWrap();
            return true;
        } catch (err) {
            console.warn("Kamera önizlemesi açılamadı:", err);
            if (request === cameraPreviewRequest) showToast(err.name === "NotAllowedError" ? "Kamera izni verilmedi. Site izinlerini kontrol et." : "Kamera önizlemesi açılamadı.", "error");
            return false;
        } finally {
            if (request === cameraPreviewRequest) { cameraPreviewPending = false; syncPreviewWrap(); }
        }
    }

    async function openSettings() {
        settingsActive = true;
        pttActive = false;
        updateEffectiveMicState();
        settingsFocusReturn = document.activeElement;
        masterVolumeSlider.value = String(Math.round(masterVolume * 100));
        vadSlider.value = String(Math.round(vadThreshold * 100));
        echoCancelCheck.checked = echoCancellation;
        autoGainCheck.checked = autoGainControl;
        soundFxCheck.checked = soundFxEnabled;
        syncNsButton();
        setOverlayOpen(settingsOverlay, true);
        if (!document.getElementById("echoCancelHint") && echoCancelCheck && echoCancelCheck.parentElement) {
            const hint = document.createElement("p");
            hint.className = "hint";
            hint.id = "echoCancelHint";
            hint.textContent = "Aynı PC’de iki pencere deniyorsan yankı iptalini kapat veya kulaklık tak — hoparlör, senin sesini eko sanıp mikrofona kilit vurur.";
            echoCancelCheck.parentElement.after(hint);
        }
        ensureNsSettingsRow();
        bindNsCheck(document.getElementById("noiseSuppressCheck"));
        syncSettingValues();
        try { await ensureLocalStream(); } catch { /* izin yoksa liste boş kalır */ }
        await refreshDeviceLists();
        if (!settingsActive || leaving) return;
        if (isCameraOn) await startCameraPreview();
        setTimeout(() => {
            if (settingsActive) (settingsOverlay.querySelector('[role="tab"][aria-selected="true"]') || micSelect).focus();
        }, 40);
    }

    async function closeSettings() {
        settingsActive = false;
        isListeningForPttKey = false;
        updatePttKeyButton();
        setOverlayOpen(settingsOverlay, false);
        stopMicTest();
        await stopCameraPreview();
        const back = settingsFocusReturn;
        settingsFocusReturn = null;
        if (back && typeof back.focus === "function") {
            setTimeout(() => back.focus(), overlayMotionMs());
        }
    }

    function videoConstraints() {
        const video = {
            width: { ideal: Math.round(Number(cameraQuality) * 16 / 9) },
            height: { ideal: Number(cameraQuality) },
            frameRate: { ideal: 30, max: 30 },
        };
        if (selectedCamId) video.deviceId = { exact: selectedCamId };
        return { video, audio: false };
    }

    async function acquireCameraStream() {
        try {
            return await navigator.mediaDevices.getUserMedia(videoConstraints());
        } catch (err) {
            if (selectedCamId && ["NotFoundError", "OverconstrainedError"].includes(err.name)) {
                selectedCamId = "";
                persistDevices();
                return await navigator.mediaDevices.getUserMedia(videoConstraints());
            }
            throw err;
        }
    }

    async function negotiatePeer(connectionId) {
        const p = participants.get(connectionId);
        const pc = p?.pc;
        if (!pc || pc.signalingState === "closed" || connection.state !== signalR.HubConnectionState.Connected) return;
        if (p.makingOffer || pc.signalingState !== "stable") { p.needsNegotiation = true; return; }
        p.needsNegotiation = false;
        p.makingOffer = true;
        try {
            preferResilientAudio(pc);
            const offer = await pc.createOffer();
            // A polite peer may have received an offer while createOffer was pending.
            if (pc.signalingState !== "stable") return;
            offer.sdp = tuneOpusSdp(offer.sdp);
            await pc.setLocalDescription(offer);
            await connection.invoke("SendOffer", connectionId, JSON.stringify(pc.localDescription));
        } finally { p.makingOffer = false; }
    }

    async function renegotiateAll() {
        await Promise.allSettled([...participants.keys()].map((id) => negotiatePeer(id)));
    }

    async function flushCandidates(p) {
        const candidates = p.pendingCandidates.splice(0);
        for (const candidate of candidates) {
            try { await p.pc.addIceCandidate(candidate); }
            catch (error) { if (!p.ignoreOffer) console.warn("ICE adayı uygulanamadı:", error); }
        }
    }

    function queueCameraChange(action) {
        const result = cameraQueue.then(async () => {
            if (leaving) return;
            const controls = [document.getElementById("cameraButton"), camSelect, document.getElementById("cameraQualitySelect")].filter(Boolean);
            controls.forEach((control) => { control.disabled = true; });
            try { return await action(); }
            finally { controls.forEach((control) => { control.disabled = false; }); }
        });
        cameraQueue = result.catch(() => {});
        return result;
    }

    function watchCameraEnded(stream) {
        stream.getVideoTracks()[0]?.addEventListener("ended", () => {
            if (cameraStream === stream && !leaving) queueCameraChange(stopCamera).catch(() => {});
        });
    }

    async function startCamera() {
        await stopCameraPreview();
        const stream = await acquireCameraStream();
        if (leaving) { stream.getTracks().forEach((track) => track.stop()); return; }
        cameraStream = stream;
        const track = cameraStream.getVideoTracks()[0];
        track.contentHint = "motion";
        watchCameraEnded(stream);
        isCameraOn = true;

        await connection.invoke("AnnounceMedia", "camera", cameraStream.id).catch(() => {});
        await connection.invoke("ToggleCamera", true).catch(() => {});

        for (const p of participants.values()) {
            if (!p.pc || p.pc.signalingState === "closed") continue;
            const sender = p.pc.addTrack(track, cameraStream);
            tuneVideoSender(sender, false);
        }
        await renegotiateAll();

        upsertCameraTile("__self__", currentUsername, cameraStream, true);
        if (settingsActive) {
            cameraPreviewStream = cameraStream;
            settingsCamPreview.srcObject = cameraStream;
        }
        syncPreviewWrap();
        const btn = document.getElementById("cameraButton");
        btn.setAttribute("aria-pressed", "true");
        btn.setAttribute("aria-label", "Kamerayı kapat");
        syncSelfState();
        renderParticipantList();
        await refreshDeviceLists();
    }

    async function stopCamera() {
        if (!cameraStream) return;
        await stopCameraPreview();
        const track = cameraStream.getVideoTracks()[0];
        for (const p of participants.values()) {
            if (!p.pc || p.pc.signalingState === "closed") continue;
            const sender = p.pc.getSenders().find((s) => s.track === track);
            if (sender) p.pc.removeTrack(sender);
        }
        cameraStream.getTracks().forEach((t) => t.stop());
        cameraStream = null;
        isCameraOn = false;
        removeCameraTile("__self__");
        await connection.invoke("ToggleCamera", false).catch(() => {});
        await renegotiateAll();
        const btn = document.getElementById("cameraButton");
        btn.setAttribute("aria-pressed", "false");
        btn.setAttribute("aria-label", "Kamerayı aç");
        syncSelfState();
        renderParticipantList();
        settingsCamPreview.srcObject = null;
        syncPreviewWrap();
    }

    async function toggleCamera() {
        try {
            await queueCameraChange(async () => {
                if (isCameraOn) await stopCamera();
                else {
                    try { await startCamera(); }
                    catch (error) { if (cameraStream) await stopCamera(); throw error; }
                }
            });
        } catch (err) {
            console.error("Kamera hatası:", err);
            showToast(err.name === "NotAllowedError" ? "Kamera izni verilmedi. Site izinlerini kontrol et." : "Kamera açılamadı.", "error");
        }
    }

    function switchCameraDevice(deviceId) {
        return queueCameraChange(async () => {
            const previousDevice = selectedCamId;
            selectedCamId = deviceId || "";
            let next;
            const replacements = [];
            const previousStream = cameraStream;
            const oldTrack = previousStream?.getVideoTracks()[0];
            try {
                if (isCameraOn) {
                    next = await acquireCameraStream();
                    if (leaving) { next.getTracks().forEach((track) => track.stop()); return; }
                    const newTrack = next.getVideoTracks()[0];
                    newTrack.contentHint = "motion";
                    for (const p of participants.values()) {
                        if (!p.pc || p.pc.signalingState === "closed") continue;
                        const sender = p.pc.getSenders().find((s) => s.track === oldTrack);
                        if (sender) {
                            await sender.replaceTrack(newTrack);
                            replacements.push(sender);
                            tuneVideoSender(sender, false);
                        }
                    }
                    cameraStream = next;
                    watchCameraEnded(next);
                    previousStream.getTracks().forEach((track) => track.stop());
                    upsertCameraTile("__self__", currentUsername, cameraStream, true);
                    if (settingsActive && cameraPreviewStream) {
                        cameraPreviewStream = cameraStream;
                        settingsCamPreview.srcObject = cameraStream;
                    }
                    syncPreviewWrap();
                    await connection.invoke("AnnounceMedia", "camera", cameraStream.id).catch(() => {});
                } else if (settingsActive && cameraPreviewStream) {
                    if (!await startCameraPreview()) throw new Error("Kamera önizlemesi değiştirilemedi.");
                }
                persistDevices();
                await refreshDeviceLists();
            } catch (error) {
                for (const sender of replacements) { try { await sender.replaceTrack(oldTrack); } catch { /* closed peer */ } }
                if (next !== cameraStream) next?.getTracks().forEach((track) => track.stop());
                selectedCamId = previousDevice;
                camSelect.value = previousDevice;
                throw error;
            }
        });
    }

    function openScreenShareStage(ownerId, labelText, stream, isSelf) {
        stageVideoEl.srcObject = stream;
        stageEl.dataset.ownerConnectionId = ownerId;
        stageLabelEl.textContent = labelText;
        stageStopButton.hidden = !isSelf;
        refreshMediaLayout();
    }

    function clearScreenShareStage() {
        exitStageFullscreen();
        stageVideoEl.srcObject = null;
        delete stageEl.dataset.ownerConnectionId;
        stageStopButton.hidden = true;
        refreshMediaLayout();
    }

    function showRemoteScreenShare(connectionId, username, stream, track) {
        const p = participants.get(connectionId);
        if (p) p.screen = true;
        openScreenShareStage(connectionId, `${username} ekranını paylaşıyor`, stream, false);
        renderParticipantList();
        track.addEventListener("ended", () => {
            if (stageEl.dataset.ownerConnectionId === connectionId) {
                clearScreenShareStage();
            }
            if (p) {
                p.screen = false;
                renderParticipantList();
            }
        });
    }

    function hideRemoteScreenShareIfFrom(connectionId) {
        if (stageEl.dataset.ownerConnectionId === connectionId) {
            clearScreenShareStage();
        }
        const p = participants.get(connectionId);
        if (p) p.screen = false;
    }

    let stageIdleTimer = null;

    function stageIsFullscreen() {
        return document.fullscreenElement === stageEl || stageEl.classList.contains("is-faux-fullscreen");
    }

    function syncFullscreenUi() {
        const on = stageIsFullscreen();
        stageFullscreenButton.setAttribute("aria-label", on ? "Tam ekrandan çık" : "Tam ekran");
        stageFullscreenButton.title = on ? "Tam ekrandan çık (Esc)" : "Tam ekran";
        if (!on) {
            stageEl.classList.remove("is-idle");
            clearTimeout(stageIdleTimer);
        } else {
            armStageIdleTimer();
        }
    }

    function armStageIdleTimer() {
        clearTimeout(stageIdleTimer);
        stageEl.classList.remove("is-idle");
        if (!stageIsFullscreen()) return;
        stageIdleTimer = setTimeout(() => stageEl.classList.add("is-idle"), 2500);
    }

    async function enterStageFullscreen() {
        if (!roomLayout.classList.contains("is-media")) return;
        if (stageEl.requestFullscreen) {
            try {
                await stageEl.requestFullscreen({ navigationUI: "hide" });
                syncFullscreenUi();
                return;
            } catch (err) {
                console.warn("Fullscreen API reddedildi, kendi tam ekranımıza düşülüyor:", err);
            }
        }
        stageEl.classList.add("is-faux-fullscreen");
        syncFullscreenUi();
    }

    function exitStageFullscreen() {
        if (document.fullscreenElement === stageEl) {
            document.exitFullscreen().catch(() => {});
        }
        stageEl.classList.remove("is-faux-fullscreen");
        syncFullscreenUi();
    }

    function toggleStageFullscreen() {
        if (stageIsFullscreen()) exitStageFullscreen();
        else enterStageFullscreen();
    }

    stageFullscreenButton.addEventListener("click", toggleStageFullscreen);
    stageVideoEl.addEventListener("dblclick", toggleStageFullscreen);
    stageStopButton.addEventListener("click", () => { toggleScreenShare(); });
    stageEl.addEventListener("mousemove", armStageIdleTimer);
    document.addEventListener("fullscreenchange", syncFullscreenUi);
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && stageEl.classList.contains("is-faux-fullscreen")) {
            exitStageFullscreen();
        }
    });

    async function startScreenShare() {
        screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
        const track = screenStream.getVideoTracks()[0];
        track.contentHint = "detail";

        await connection.invoke("AnnounceMedia", "screen", screenStream.id).catch(() => {});
        await connection.invoke("ToggleScreenShare", true).catch(() => {});

        for (const p of participants.values()) {
            if (!p.pc) continue;
            const sender = p.pc.addTrack(track, screenStream);
            tuneVideoSender(sender, true);
        }
        await renegotiateAll();

        track.addEventListener("ended", () => stopScreenShare());
        openScreenShareStage("self", "Ekranını paylaşıyorsun", screenStream, true);

        isScreenSharing = true;
        const btn = document.getElementById("screenShareButton");
        btn.setAttribute("aria-pressed", "true");
        btn.setAttribute("aria-label", "Ekran paylaşımını durdur");
        syncSelfState();
        renderParticipantList();
    }

    async function stopScreenShare() {
        if (!screenStream) return;
        const track = screenStream.getVideoTracks()[0];

        for (const p of participants.values()) {
            if (!p.pc) continue;
            const sender = p.pc.getSenders().find((s) => s.track === track);
            if (sender) p.pc.removeTrack(sender);
        }
        screenStream.getTracks().forEach((t) => t.stop());
        screenStream = null;

        if (stageEl.dataset.ownerConnectionId === "self") {
            clearScreenShareStage();
        }

        await connection.invoke("ToggleScreenShare", false).catch(() => {});
        await renegotiateAll();

        isScreenSharing = false;
        const btn = document.getElementById("screenShareButton");
        btn.setAttribute("aria-pressed", "false");
        btn.setAttribute("aria-label", "Ekranını paylaş");
        syncSelfState();
        renderParticipantList();
    }

    async function toggleScreenShare() {
        if (!isScreenSharing && typeof navigator.mediaDevices?.getDisplayMedia !== "function") {
            showToast("Bu tarayıcı ekran paylaşımını desteklemiyor. Masaüstü uygulamasını veya destekleyen bir masaüstü tarayıcısını kullan.");
            return;
        }
        try {
            if (isScreenSharing) await stopScreenShare();
            else await startScreenShare();
        } catch (err) {
            if (!["NotAllowedError", "AbortError"].includes(err.name)) {
                console.error("Ekran paylaşımı hatası:", err);
                showToast(err.name === "NotReadableError"
                    ? "Ekran görüntüsüne erişilemedi. Sistem ekran kaydı izinlerini kontrol et."
                    : "Ekran paylaşımı başlatılamadı. Yeniden deneyebilirsin.", "error");
            }
        }
    }

    async function callUser(connectionId) {
        createPeerConnectionFor(connectionId);
        await negotiatePeer(connectionId);
    }

    function teardownParticipant(connectionId) {
        const p = participants.get(connectionId);
        if (!p) return;
        clearTimeout(p.restartTimer);
        if (p.pc) {
            hideRemoteScreenShareIfFrom(connectionId);
            p.pc.close();
        }
        if (p.audioEl) { p.audioEl.pause(); p.audioEl.srcObject = null; p.audioEl.remove(); }
        removeCameraTile(connectionId);
        stopLevelMeter(connectionId);
        levelVisuals.delete(connectionId);
        typingUntil.delete(connectionId);
        participants.delete(connectionId);
    }

    async function announceLocalMedia() {
        if (isMuted) connection.invoke("ToggleMute", true).catch(() => {});
        if (isDeafened) connection.invoke("ToggleDeafen", true).catch(() => {});
        if (isCameraOn && cameraStream) {
            await connection.invoke("AnnounceMedia", "camera", cameraStream.id).catch(() => {});
            await connection.invoke("ToggleCamera", true).catch(() => {});
        }
        if (isScreenSharing && screenStream) {
            await connection.invoke("AnnounceMedia", "screen", screenStream.id).catch(() => {});
            await connection.invoke("ToggleScreenShare", true).catch(() => {});
        }
    }

    function syncMuteButton() {
        const btn = document.getElementById("muteButton");
        btn.setAttribute("aria-pressed", String(isMuted));
        btn.setAttribute("aria-label", isMuted ? "Mikrofonu aç" : "Mikrofonu kapat");
        const deafenBtn = document.getElementById("deafenButton");
        deafenBtn.setAttribute("aria-pressed", String(isDeafened));
        deafenBtn.setAttribute("aria-label", isDeafened ? "Kulaklığı aç" : "Kulaklığı kapat");
        syncSelfState();
    }

    async function setMuted(next, fromDeafen) {
        if (!next) {
            try { await ensureLocalStream(); }
            catch (error) { reportMicError(error); return; }
        }
        const changed = isMuted !== next;
        isMuted = next;
        updateEffectiveMicState();
        syncMuteButton();
        connection.invoke("ToggleMute", isMuted).catch((err) => console.error("Mute bildirim hatası:", err));
        renderParticipantList();
        if (!fromDeafen && changed) playCue(isMuted ? "mute" : "unmute");
    }

    async function setDeafened(next) {
        if (next) {
            mutedBeforeDeafen = isMuted;
            isDeafened = true;
            stopMicTest();
            await setMuted(true, true);
        } else {
            isDeafened = false;
            await setMuted(mutedBeforeDeafen, true);
        }
        playCue(isDeafened ? "deafen" : "undeafen");
        applyAllGains();
        connection.invoke("ToggleDeafen", isDeafened).catch((err) => console.error("Deafen bildirim hatası:", err));
        updateEffectiveMicState();
        syncMuteButton();
        renderParticipantList();
    }

    connection.on("JoinedRoom", (roomCode, moderator) => {
        isModerator = moderator;
        renderParticipantList();
    });

    connection.on("JoinError", async (reason) => {
        await showNotice("Odaya girilemedi", reason || "Odaya katılamadın.");
        window.location.href = `/Chat/Login?roomCode=${encodeURIComponent(currentRoomCode)}`;
    });

    connection.on("KickedFromRoom", async () => {
        await showNotice("Odadan çıkarıldın", "Bu odanın kurucusu seni çıkardı.");
        window.location.href = "/Chat/Login";
    });

    connection.on("ExistingUsers", async (users) => {
        try {
            await ensureLocalStream();
        } catch (err) {
            console.error("Mikrofon erişim hatası:", err);
            appendSystemMessage("Dinleyici olarak bağlısın. Konuşmak için ayarlardan mikrofon izni verebilirsin.");
        }
        for (const u of users) {
            const p = getOrCreateParticipant(u.connectionId, u.username, u.avatarUrl);
            p.muted = !!u.muted;
            p.deafened = !!u.deafened;
            p.camera = !!u.camera;
            p.screen = !!u.screen;
            p.cameraStreamId = u.cameraStreamId || null;
            p.screenStreamId = u.screenStreamId || null;
            try { await callUser(u.connectionId); }
            catch (error) { console.warn("Katılımcıya bağlanılamadı:", error); }
        }
        renderParticipantList();
    });

    connection.on("UserJoined", (connectionId, name, avatarUrl) => {
        getOrCreateParticipant(connectionId, name, avatarUrl);
        renderParticipantList();
        appendSystemMessage(`${name} odaya katıldı.`, "join");
        playCue("join");
    });

    connection.on("ReceiveOffer", async (senderConnectionId, offerStr) => {
        try {
            try { await ensureLocalStream(); } catch (error) { reportMicError(error); }
            const offer = JSON.parse(offerStr);
            const pc = createPeerConnectionFor(senderConnectionId);
            const p = participants.get(senderConnectionId);
            const ready = !p.makingOffer && (pc.signalingState === "stable" || p.settingRemoteAnswer);
            const collision = !ready;
            const polite = String(connection.connectionId).localeCompare(senderConnectionId) > 0;
            p.ignoreOffer = !polite && collision;
            if (p.ignoreOffer) { p.pendingCandidates.length = 0; return; }
            await pc.setRemoteDescription(offer);
            await flushCandidates(p);
            preferResilientAudio(pc);
            const answer = await pc.createAnswer();
            answer.sdp = tuneOpusSdp(answer.sdp);
            await pc.setLocalDescription(answer);
            await connection.invoke("SendAnswer", senderConnectionId, JSON.stringify(pc.localDescription));
        } catch (error) { console.warn("Gelen bağlantı teklifi işlenemedi:", error); }
    });

    connection.on("ReceiveAnswer", async (senderConnectionId, answerStr) => {
        const p = participants.get(senderConnectionId);
        if (!p?.pc || p.pc.signalingState !== "have-local-offer") return;
        try {
            p.settingRemoteAnswer = true;
            await p.pc.setRemoteDescription(JSON.parse(answerStr));
            p.ignoreOffer = false;
            await flushCandidates(p);
        } catch (error) { console.warn("Bağlantı yanıtı işlenemedi:", error); }
        finally { p.settingRemoteAnswer = false; }
    });

    connection.on("ReceiveICECandidate", async (senderConnectionId, candidateStr) => {
        const p = getOrCreateParticipant(senderConnectionId);
        if (p.ignoreOffer) return;
        try {
            const candidate = JSON.parse(candidateStr);
            if (!p.pc?.remoteDescription) {
                if (p.pendingCandidates.length < 128) p.pendingCandidates.push(candidate);
                return;
            }
            await p.pc.addIceCandidate(candidate);
        } catch (error) { if (!p.ignoreOffer) console.warn("ICE ekleme hatası:", error); }
    });

    connection.on("ModeratorChanged", (connectionId) => {
        isModerator = connectionId === connection.connectionId;
        renderParticipantList();
    });

    connection.on("UserMuteChanged", (connectionId, muted) => {
        const p = participants.get(connectionId);
        if (p) {
            p.muted = muted;
            renderParticipantList();
        }
    });

    connection.on("UserDeafenChanged", (connectionId, deafened) => {
        const p = participants.get(connectionId);
        if (p) {
            p.deafened = deafened;
            if (deafened) p.muted = true;
            renderParticipantList();
        }
    });

    connection.on("UserCameraChanged", (connectionId, on) => {
        const p = participants.get(connectionId);
        if (!p) return;
        p.camera = on;
        if (!on) {
            p.cameraStreamId = null;
            removeCameraTile(connectionId);
        }
        renderParticipantList();
    });

    connection.on("UserScreenShareChanged", (connectionId, on) => {
        const p = participants.get(connectionId);
        if (!p) return;
        p.screen = on;
        if (!on) hideRemoteScreenShareIfFrom(connectionId);
        renderParticipantList();
    });

    connection.on("UserMediaAnnounced", (connectionId, kind, streamId) => {
        const p = getOrCreateParticipant(connectionId);
        if (kind === "camera") {
            p.camera = true;
            p.cameraStreamId = streamId;
        } else if (kind === "screen") {
            p.screen = true;
            p.screenStreamId = streamId;
        }
        flushAllPending(connectionId);
        renderParticipantList();
    });

    connection.on("UserTyping", (connectionId) => {
        typingUntil.set(connectionId, Date.now() + 3200);
        renderTyping();
    });

    connection.on("UserLeft", (connectionId, name) => {
        teardownParticipant(connectionId);
        renderParticipantList();
        renderTyping();
        appendSystemMessage(`${name} odadan ayrıldı.`, "leave");
        playCue("leave");
    });

    connection.on("ReceiveMessage", (senderConnectionId, user, message) => {
        const isSelf = senderConnectionId === connection.connectionId;
        const avatarUrl = isSelf ? currentAvatarUrl : (participants.get(senderConnectionId)?.avatarUrl || null);
        const pinned = chatPinnedToBottom;
        appendChatMessage(user, message, avatarUrl, { id: senderConnectionId, self: isSelf });
        document.dispatchEvent(new CustomEvent("ardio:message", { detail: { self: isSelf } }));
        if (!isSelf && !pinned && mentionIn(message)) {
            document.getElementById("jumpLatest").classList.add("is-visible");
        }
    });

    document.getElementById("messagesList").addEventListener("scroll", () => {
        chatPinnedToBottom = messagesNearBottom();
        if (chatPinnedToBottom) {
            document.getElementById("jumpLatest").classList.remove("is-visible");
        }
    });

    document.getElementById("jumpLatest").addEventListener("click", () => {
        chatPinnedToBottom = true;
        const list = document.getElementById("messagesList");
        list.scrollTop = list.scrollHeight;
        document.getElementById("jumpLatest").classList.remove("is-visible");
    });

    document.getElementById("messageForm").addEventListener("submit", (e) => {
        e.preventDefault();
        const input = document.getElementById("messageInput");
        const message = input.value.trim();
        if (!message) return;
        if (connection.state !== signalR.HubConnectionState.Connected) { showToast("Bağlantı kurulana kadar mesajın korunuyor."); return; }
        const button = document.getElementById("sendButton");
        if (button?.disabled) return;
        if (button) button.disabled = true;
        connection.invoke("SendMessage", message).then(() => {
            if (input.value.trim() === message) input.value = "";
        }).catch(() => showToast("Mesaj gönderilemedi. Tekrar dene.", "error")).finally(() => { if (button) button.disabled = false; });
    });

    document.getElementById("messageInput").addEventListener("input", () => {
        const now = Date.now();
        if (now - typingNotifyAt < 1800) return;
        typingNotifyAt = now;
        connection.invoke("Typing").catch(() => {});
    });

    document.getElementById("muteButton").addEventListener("click", () => {
        if (isDeafened) {
            mutedBeforeDeafen = false;
            setDeafened(false);
            return;
        }
        if (!microphoneReady()) {
            setMuted(false, false);
            return;
        }
        setMuted(!isMuted, false);
    });

    document.getElementById("deafenButton").addEventListener("click", () => {
        setDeafened(!isDeafened);
    });

    document.getElementById("noiseSuppressionButton").addEventListener("click", () => {
        toggleNoiseSuppression().catch((err) => console.error("Gürültü engelleme değiştirme hatası:", err));
    });

    document.getElementById("screenShareButton").addEventListener("click", () => {
        toggleScreenShare();
    });

    document.getElementById("cameraButton").addEventListener("click", () => {
        toggleCamera();
    });

    document.getElementById("settingsButton").addEventListener("click", () => openSettings());
    document.getElementById("settingsClose").addEventListener("click", () => closeSettings());
    settingsOverlay.addEventListener("click", (e) => {
        if (e.target === settingsOverlay) closeSettings();
    });

    micSelect.addEventListener("change", () => {
        switchAudioInput(micSelect.value).catch((err) => {
            console.error("Mikrofon değiştirilemedi:", err);
            appendSystemMessage("Mikrofon değiştirilemedi.", "error");
        });
    });

    speakerSelect.addEventListener("change", () => {
        switchAudioOutput(speakerSelect.value).catch(reportOutputError);
    });

    camSelect.addEventListener("change", () => {
        switchCameraDevice(camSelect.value).catch((err) => {
            console.error("Kamera değiştirilemedi:", err);
            appendSystemMessage("Kamera değiştirilemedi.", "error");
        });
    });

    document.getElementById("testSpeakerBtn").addEventListener("click", () => {
        playTestSound().catch(reportOutputError);
    });

    masterVolumeSlider.addEventListener("input", () => {
        masterVolume = Number(masterVolumeSlider.value) / 100;
        writeStore(STORE.master, String(masterVolume));
        applyAllGains();
        if (micTestAudio) micTestAudio.volume = masterVolume;
        if (cuePlayer.audio) cuePlayer.audio.volume = masterVolume;
        syncSettingValues();
    });

    vadSlider.addEventListener("input", () => {
        vadThreshold = Number(vadSlider.value) / 100;
        writeStore(STORE.vad, String(vadThreshold));
        configurePipeline();
        syncSettingValues();
    });

    function syncSettingValues() {
        const values = { masterVolumeValue: Math.round(masterVolume * 100) + "%", inputGainValue: Math.round(inputGain * 100) + "%", vadThresholdValue: vadThreshold === 0 ? "Filtre kapalı" : Math.round(vadThreshold * 100) + "%" };
        for (const [id, value] of Object.entries(values)) {
            const el = document.getElementById(id);
            if (el) el.textContent = value;
        }
        // The meter uses the same scale as the level bar: level × 140 %.
        settingsMicMeter?.parentElement?.style.setProperty("--threshold", Math.min(100, vadThreshold * 140) + "%");
        const quality = document.getElementById("audioQualitySelect");
        if (quality && quality.value !== String(audioBitrate)) quality.value = String(audioBitrate);
    }

    document.getElementById("inputGain")?.addEventListener("input", (event) => {
        inputGain = Math.max(0, Math.min(2, Number(event.target.value) / 100));
        writeStore(STORE.inputGain, String(inputGain));
        configurePipeline();
        syncSettingValues();
    });
    document.getElementById("micTestButton")?.addEventListener("click", toggleMicTest);
    document.getElementById("cameraPreviewButton")?.addEventListener("click", async () => {
        if (cameraPreviewStream) await stopCameraPreview();
        else await startCameraPreview();
    });
    document.getElementById("audioQualitySelect")?.addEventListener("change", (event) => {
        setAudioQuality(event.target.value);
    });
    document.getElementById("cameraQualitySelect")?.addEventListener("change", async (event) => {
        const previous = cameraQuality;
        cameraQuality = event.target.value;
        try { await switchCameraDevice(selectedCamId); writeStore(STORE.cameraQuality, cameraQuality); }
        catch (error) { cameraQuality = previous; event.target.value = previous; showToast("Kamera kalitesi değiştirilemedi.", "error"); }
    });

    async function changeCaptureSetting(kind, value) {
        return queueAudioChange(async () => {
            const previous = kind === "echo" ? echoCancellation : autoGainControl;
            if (kind === "echo") echoCancellation = value; else autoGainControl = value;
            try {
                await rebuildAudio(selectedMicId, noiseSuppressionEnabled);
                writeStore(kind === "echo" ? STORE.echo : STORE.agc, value ? "1" : "0");
            } catch (error) {
                if (kind === "echo") echoCancellation = previous; else autoGainControl = previous;
                echoCancelCheck.checked = echoCancellation;
                autoGainCheck.checked = autoGainControl;
                reportMicError(error);
            }
        });
    }

    echoCancelCheck.addEventListener("change", () => {
        changeCaptureSetting("echo", echoCancelCheck.checked);
    });

    function ensureNsSettingsRow() {
        if (document.getElementById("noiseSuppressCheck")) return;
        const host = autoGainCheck && autoGainCheck.parentElement && autoGainCheck.parentElement.parentElement;
        if (!host) return;
        const label = document.createElement("label");
        label.className = "check";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.id = "noiseSuppressCheck";
        input.checked = !!noiseSuppressionEnabled;
        label.appendChild(input);
        label.appendChild(document.createTextNode(" Gürültü engelleme"));
        const hint = document.createElement("p");
        hint.className = "hint";
        hint.id = "noiseSuppressHint";
        hint.textContent = "RNNoise arka plan gürültüsünü cihazında azaltır. Kullanılamazsa tarayıcı filtresine geçilir.";
        host.insertBefore(label, autoGainCheck.parentElement);
        host.insertBefore(hint, autoGainCheck.parentElement);
        bindNsCheck(input);
    }

    function bindNsCheck(el) {
        if (!el || el.dataset.nsBound === "1") return;
        el.dataset.nsBound = "1";
        el.addEventListener("change", () => {
            setNoiseSuppression(el.checked).catch((err) => console.error(err));
        });
    }
    bindNsCheck(noiseSuppressCheck);
    document.getElementById("noiseModelSelect")?.addEventListener("change", (event) => {
        Promise.resolve(setNoiseModel(event.target.value)).catch((error) => console.error(error));
    });
    // Start the download early so the first microphone pipeline can already use it.
    if (noiseModel === "deepfilter") prepareDeepFilter();

    autoGainCheck.addEventListener("change", () => {
        changeCaptureSetting("agc", autoGainCheck.checked);
    });

    soundFxCheck.addEventListener("change", () => {
        soundFxEnabled = soundFxCheck.checked;
        writeStore(STORE.sfx, soundFxEnabled ? "1" : "0");
    });

    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
        navigator.mediaDevices.addEventListener("devicechange", async () => {
            await refreshDeviceLists();
            if (selectedMicId && ![...micSelect.options].some((option) => option.value === selectedMicId)) {
                switchAudioInput("").catch(reportMicError);
            }
            if (selectedSpeakerId && ![...speakerSelect.options].some((option) => option.value === selectedSpeakerId)) {
                switchAudioOutput("", false)
                    .then(() => showToast("Ses çıkışı sistem varsayılanına geçirildi."))
                    .catch(reportOutputError);
            }
        });
    }

    document.querySelectorAll(".mode-pill").forEach((btn) => {
        btn.addEventListener("click", async () => {
            try {
                await ensureLocalStream();
            } catch {
                appendSystemMessage("Mikrofona erişim izni vermelisin.", "error");
                return;
            }
            setMicMode(btn.dataset.mode);
        });
    });

    function pttKeyLabel(code) {
        if (code === "Space") return "Boşluk";
        if (code.startsWith("Key")) return code.slice(3);
        if (code.startsWith("Digit")) return code.slice(5);
        return code;
    }

    let isListeningForPttKey = false;

    function updatePttKeyButton() {
        const btn = document.getElementById("pttKeyButton");
        btn.textContent = isListeningForPttKey ? "Bir tuşa bas…" : pttKeyLabel(pttKey);
        btn.classList.toggle("listening", isListeningForPttKey);
    }

    document.getElementById("pttKeyButton").addEventListener("click", () => {
        isListeningForPttKey = true;
        updatePttKeyButton();
    });

    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
            if (!userMenuEl.hidden) closeUserMenu();
            if (!settingsOverlay.hidden) closeSettings();
            if (!confirmOverlay.hidden) document.getElementById("confirmCancel").click();
        }

        if (isListeningForPttKey) {
            if (e.code === "Escape") {
                isListeningForPttKey = false;
                updatePttKeyButton();
                return;
            }
            e.preventDefault();
            pttKey = e.code;
            writeStore(STORE.ptt, pttKey);
            isListeningForPttKey = false;
            updatePttKeyButton();
            return;
        }

        if (overlayOpen() || isTypingInField()) return;

        if (e.ctrlKey && e.shiftKey && e.code === "KeyM") {
            e.preventDefault();
            document.getElementById("muteButton").click();
            return;
        }
        if (e.ctrlKey && e.shiftKey && e.code === "KeyD") {
            e.preventDefault();
            document.getElementById("deafenButton").click();
            return;
        }
        if (e.ctrlKey && e.shiftKey && e.code === "KeyV") {
            e.preventDefault();
            document.getElementById("cameraButton").click();
            return;
        }
        if (e.ctrlKey && e.code === "Comma") {
            e.preventDefault();
            if (settingsOverlay.hidden) openSettings();
            else closeSettings();
            return;
        }

        if (e.code !== pttKey || micMode !== "ptt" || e.repeat) return;
        e.preventDefault();
        pttActive = true;
        updateEffectiveMicState();
    });

    document.addEventListener("keyup", (e) => {
        if (e.code !== pttKey || micMode !== "ptt") return;
        pttActive = false;
        updateEffectiveMicState();
    });

    updatePttKeyButton();
    setMicMode(micMode);
    syncNsButton();

    window.addEventListener("blur", () => {
        if (pttActive) {
            pttActive = false;
            updateEffectiveMicState();
        }
    });

    document.getElementById("leaveButton").addEventListener("click", () => {
        window.location.href = "/Chat/Login";
    });

    document.getElementById("roomCodeBadge").addEventListener("click", () => {
        const icon = document.querySelector("#roomCodeBadge .copy-icon");
        copyInvite(icon);
    });

    ensureSalonInvite();
    const salonInviteCopy = document.getElementById("salonInviteCopy");
    if (salonInviteCopy) {
        salonInviteCopy.addEventListener("click", () => copyInvite(salonInviteCopy));
    }

    const typingTimer = setInterval(renderTyping, 800);

    let reconnectTimer = null;
    let reconnectAttempt = 0;
    let startingConnection = false;

    function releaseMedia() {
        if (leaving) return;
        leaving = true;
        clearTimeout(reconnectTimer);
        clearInterval(typingTimer);
        clearInterval(connectionStatsTimer);
        cameraPreviewRequest++;
        stopMicTest();
        audioPipeline?.close();
        rawStream?.getTracks().forEach((track) => track.stop());
        cameraStream?.getTracks().forEach((track) => track.stop());
        cameraPreviewStream?.getTracks().forEach((track) => track.stop());
        screenStream?.getTracks().forEach((track) => track.stop());
        for (const id of [...participants.keys()]) teardownParticipant(id);
        sharedAudioCtx?.close().catch(() => {});
        closeCuePlayer();
        connection.stop().catch(() => {});
    }
    window.addEventListener("pagehide", releaseMedia);
    window.addEventListener("beforeunload", releaseMedia);

    async function joinCurrentRoom() {
        await connection.invoke("JoinRoom", currentRoomCode, currentUsername, currentRoomPassword, currentAvatarUrl);
        setStatus(true);
        reconnectAttempt = 0;
        renderParticipantList();
        try { await ensureLocalStream(); }
        catch (error) { reportMicError(error); appendSystemMessage("Dinleyici olarak katıldın. Mikrofon iznini ayarlardan verebilirsin."); }
        await announceLocalMedia();
    }

    function scheduleReconnect() {
        if (leaving || reconnectTimer) return;
        const delay = Math.min(30000, 1000 * Math.pow(2, Math.min(reconnectAttempt++, 5)));
        reconnectTimer = setTimeout(() => { reconnectTimer = null; startConnection(); }, delay);
    }

    async function startConnection() {
        if (leaving || startingConnection || connection.state !== signalR.HubConnectionState.Disconnected) return;
        startingConnection = true;
        try {
            await iceServersReady;
            await connection.start();
            await joinCurrentRoom();
        } catch (error) {
            console.warn("Bağlantı kurulamadı; yeniden denenecek:", error);
            setStatus(false);
            if (connection.state !== signalR.HubConnectionState.Disconnected) await connection.stop().catch(() => {});
            scheduleReconnect();
        } finally { startingConnection = false; }
    }

    connection.onreconnecting(() => setStatus(false));
    connection.onreconnected(async () => {
        for (const id of [...participants.keys()]) teardownParticipant(id);
        try { await joinCurrentRoom(); }
        catch (error) { setStatus(false); await connection.stop(); scheduleReconnect(); }
    });
    connection.onclose(() => { setStatus(false); scheduleReconnect(); });
    window.addEventListener("online", () => {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
        startConnection();
    });
    startConnection();

    const connectionStatSamples = new WeakMap();
    let refreshingConnectionStats = false;

    async function refreshConnectionStats() {
        const quality = document.getElementById("connectionQuality");
        const latency = document.getElementById("connectionLatency");
        if ((!quality && !latency) || document.hidden || leaving || refreshingConnectionStats) return;
        refreshingConnectionStats = true;
        try {
            let roundTrip = null, lost = 0, received = 0, relay = false;
            const peers = [...participants.values()].filter(p => p.pc?.connectionState === "connected");
            const failed = [...participants.values()].filter(p => ["failed", "disconnected"].includes(p.pc?.connectionState)).length;
            const pending = [...participants.values()].some(p => p.pc && ["new", "connecting"].includes(p.pc.connectionState));
            await Promise.all(peers.map(async (p) => {
                try {
                    const stats = await p.pc.getStats();
                    let pair, incomingLost = 0, incomingReceived = 0;
                    stats.forEach((stat) => {
                        if (stat.type === "transport" && stat.selectedCandidatePairId) pair = stats.get(stat.selectedCandidatePairId);
                        if (!pair && stat.type === "candidate-pair" && stat.state === "succeeded" && stat.nominated) pair = stat;
                        if (stat.type === "inbound-rtp" && (stat.kind === "audio" || stat.mediaType === "audio")) {
                            incomingLost += Math.max(0, stat.packetsLost || 0);
                            incomingReceived += stat.packetsReceived || 0;
                        }
                    });
                    if (Number.isFinite(pair?.currentRoundTripTime)) roundTrip = Math.max(roundTrip ?? 0, pair.currentRoundTripTime);
                    if (pair) relay ||= [stats.get(pair.localCandidateId), stats.get(pair.remoteCandidateId)].some(candidate => candidate?.candidateType === "relay");
                    const previous = connectionStatSamples.get(p.pc);
                    if (previous) {
                        lost += Math.max(0, incomingLost - previous.lost);
                        received += Math.max(0, incomingReceived - previous.received);
                    }
                    connectionStatSamples.set(p.pc, { lost: incomingLost, received: incomingReceived });
                } catch { /* peer left during poll */ }
            }));
            if (leaving) return;
            const ratio = lost / Math.max(1, received + lost);
            const signalingReady = connection.state === signalR.HubConnectionState.Connected;
            if (latency) latency.textContent = peers.length && roundTrip !== null ? Math.round(roundTrip * 1000) + " ms" : "—";
            if (quality) {
                quality.textContent = !signalingReady ? "Odaya yeniden bağlanıyor" : failed ? "Ses bağlantısı yeniden kuruluyor"
                    : !peers.length ? (pending ? "Ses bağlantısı kuruluyor" : "Görüşmeye hazır")
                    : ratio > 0.08 || roundTrip > 0.5 ? "Bağlantı zayıf" : ratio > 0.02 || roundTrip > 0.2 ? "Bağlantı orta" : "Ses bağlantısı iyi";
                quality.dataset.route = peers.length ? (relay ? "relay" : "direct") : "none";
                quality.title = peers.length ? `${peers.length} ses bağlantısı · Son ölçümde paket kaybı: %${Math.round(ratio * 100)}${relay ? " · Aktarıcı üzerinden" : ""}` : "Karşılıklı ses bağlantısı kurulunca ölçülür.";
            }
        } finally { refreshingConnectionStats = false; }
    }
    const connectionStatsTimer = setInterval(refreshConnectionStats, 5000);
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
            pttActive = false;
            updateEffectiveMicState();
        } else refreshConnectionStats();
    });

    masterVolumeSlider.value = String(Math.round(masterVolume * 100));
    vadSlider.value = String(Math.round(vadThreshold * 100));
    echoCancelCheck.checked = echoCancellation;
    autoGainCheck.checked = autoGainControl;
    soundFxCheck.checked = soundFxEnabled;
    const inputGainSlider = document.getElementById("inputGain");
    if (inputGainSlider) inputGainSlider.value = String(Math.round(inputGain * 100));
    const qualitySelect = document.getElementById("cameraQualitySelect");
    if (qualitySelect) qualitySelect.value = cameraQuality;
    syncSettingValues();

    settingsCamPreview.addEventListener("playing", syncPreviewWrap);
    settingsCamPreview.addEventListener("emptied", syncPreviewWrap);
    setRoomChrome(currentRoomCode, currentRoomName);
    syncSelfState();
    renderParticipantList();
    document.addEventListener("pointerdown", resumeAudioGraph);
    document.addEventListener("keydown", resumeAudioGraph);
})();
