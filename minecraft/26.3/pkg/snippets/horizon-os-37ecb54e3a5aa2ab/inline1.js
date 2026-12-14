
export function horizon_download(name, bytes) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([bytes.slice()]));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
export function horizon_clipboard_image(png) {
    try {
        const item = new ClipboardItem({ "image/png": new Blob([png.slice()], { type: "image/png" }) });
        navigator.clipboard.write([item]).catch(() => {});
        return true;
    } catch (e) {
        return false;
    }
}
let recorder = null;
let recordState = 0;
let recordError = "";
let recordStart = 0;
export function horizon_recorder_supported() {
    return !!(globalThis.MediaRecorder && HTMLCanvasElement.prototype.captureStream);
}
export function horizon_recorder_state() {
    return recordState;
}
export function horizon_recorder_error() {
    return recordError;
}
export function horizon_recorder_elapsed_ms() {
    return recordState === 2 ? performance.now() - recordStart : 0;
}
export function horizon_recorder_stop() {
    if (recorder && recorder.state !== "inactive") recorder.stop();
}
export function horizon_recorder_start(fps, kbps, gameVolume, mic, micVolume, name) {
    if (recordState !== 0) return;
    recordState = 1;
    recordError = "";
    (async () => {
        const canvas = document.querySelector("canvas");
        const video = canvas.captureStream(fps);
        const tracks = [...video.getVideoTracks()];
        const master = (globalThis.horizonAudioMasters || [])[0];
        let micStream = null;
        if (master) {
            const ctx = master.context;
            const out = ctx.createMediaStreamDestination();
            const game = ctx.createGain();
            game.gain.value = gameVolume;
            master.connect(game);
            game.connect(out);
            if (mic) {
                try {
                    micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
                    const source = ctx.createMediaStreamSource(micStream);
                    const gain = ctx.createGain();
                    gain.gain.value = micVolume;
                    source.connect(gain);
                    gain.connect(out);
                } catch (e) {
                    recordError = "The microphone wasn't allowed: recording without it.";
                }
            }
            tracks.push(...out.stream.getAudioTracks());
        }
        const types = ["video/mp4;codecs=avc1,mp4a", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm"];
        const type = types.find((t) => MediaRecorder.isTypeSupported(t)) || "";
        const chunks = [];
        recorder = new MediaRecorder(new MediaStream(tracks), { mimeType: type, videoBitsPerSecond: kbps * 1000 });
        recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
        recorder.onstop = () => {
            const ext = (recorder.mimeType || type).startsWith("video/mp4") ? ".mp4" : ".webm";
            const a = document.createElement("a");
            a.href = URL.createObjectURL(new Blob(chunks, { type: recorder.mimeType || type }));
            a.download = name + ext;
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 60000);
            if (micStream) micStream.getTracks().forEach((t) => t.stop());
            video.getTracks().forEach((t) => t.stop());
            recorder = null;
            recordState = 0;
        };
        recorder.start(1000);
        recordStart = performance.now();
        recordState = 2;
    })().catch((e) => {
        recordError = "Recording didn't start: " + e;
        recordState = 0;
    });
}
export function horizon_utc_offset_ms() {
    return -new Date().getTimezoneOffset() * 60000;
}
export function horizon_open_url(url) {
    window.open(url, "_blank", "noopener,noreferrer");
}
export function horizon_console(level, message) {
    if (level <= 1) console.error(message);
    else if (level === 2) console.warn(message);
    else console.log(message);
}

let wantLock = false;
let lostLock = false;
let hooked = null;
export function horizon_pointer_lock_lost() {
    const lost = lostLock;
    lostLock = false;
    return lost;
}
function lock(canvas) {
    // Refused outside a click or key press: by a rejected promise, or a throw.
    try {
        const p = canvas.requestPointerLock();
        if (p && p.catch) p.catch(() => {});
    } catch (e) {}
}
// Asked at every mouse motion (hundreds to thousands a second with a fast
// mouse): kept from the lock's events, not looked up each time. A lock the
// game really held and the browser took away is the Escape key the page never
// sees; a request the browser refused (no click or key yet) never held it and
// must wait for the next one instead.
let lockedCanvas = false;
if (typeof document !== "undefined") {
    document.addEventListener("pointerlockchange", () => {
        const canvas = document.querySelector("canvas");
        const locked = !!canvas && document.pointerLockElement === canvas;
        if (wantLock && !locked && lockedCanvas) lostLock = true;
        lockedCanvas = locked;
    });
}
export function horizon_pointer_locked() {
    return lockedCanvas;
}
export function horizon_pointer_lock(want) {
    wantLock = want;
    const canvas = document.querySelector("canvas");
    if (!canvas) return;
    if (hooked !== canvas) {
        hooked = canvas;
        // Browsers refuse the lock asked with Escape (no user gesture), and for
        // a moment after Escape let it go: the game then waits for the next
        // click or key. That click also reaches the game, so the first press
        // after a pause both takes the pointer and does what it would have.
        window.addEventListener("pointerdown", (e) => {
            if (wantLock && e.target === canvas && document.pointerLockElement !== canvas) {
                lock(canvas);
            }
        }, true);
        window.addEventListener("keydown", (e) => {
            if (wantLock && e.key !== "Escape" && document.pointerLockElement !== canvas) lock(canvas);
        }, true);
    }
    if (want) {
        if (document.pointerLockElement !== canvas) lock(canvas);
    } else if (document.pointerLockElement) {
        document.exitPointerLock();
    }
}

let picked = null;
export function horizon_pick_file(kind, accept) {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    // Chrome only opens a chooser for an input in the document, and an input that is not
    // referenced can be collected before its change event fires. Keep it until either event.
    input.style.display = "none";
    document.body.append(input);
    const done = () => input.remove();
    input.onchange = async () => {
        try {
            const file = input.files && input.files[0];
            if (file) picked = [kind, new Uint8Array(await file.arrayBuffer()), file.name];
        } finally {
            done();
        }
    };
    input.addEventListener("cancel", done);
    try {
        input.click();
    } catch (e) {
        done();
        throw e;
    }
}
export function horizon_function_key_chords() {
    let asked = null;
    try {
        asked = new URLSearchParams(globalThis.location.search).get("fchord");
    } catch (e) {}
    if (asked === "on") return true;
    if (asked === "off") return false;
    const nav = globalThis.navigator || {};
    const platform = (nav.userAgentData && nav.userAgentData.platform) || "";
    return /^chrome ?os$/i.test(platform) || /\bCrOS\b/.test(nav.userAgent || "");
}
export function horizon_take_picked() {
    const p = picked;
    picked = null;
    return p;
}
export function horizon_picked_kind() {
    return picked ? picked[0] : undefined;
}
// Files dropped on the page. winit's web backend has no DroppedFile event, so the
// pack screen's "Drag and drop files into this window" needs its own handler.
// Reading a File is async: the reads are chained so their order is kept, and
// the game takes whatever has arrived by the next frame.
let dropped = [];
let dropReads = Promise.resolve();
export function horizon_take_dropped() {
    const out = dropped;
    dropped = [];
    return out;
}
function installDropTarget() {
    if (typeof window === "undefined" || window.__horizonDropTarget) return;
    window.__horizonDropTarget = true;
    // Without preventDefault the browser opens the file instead of the game
    // seeing it drop.
    window.addEventListener("dragover", (e) => {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    });
    window.addEventListener("drop", (e) => {
        e.preventDefault();
        const files = e.dataTransfer ? Array.from(e.dataTransfer.files) : [];
        for (const file of files) {
            dropReads = dropReads.then(async () => {
                try {
                    dropped.push([file.name, new Uint8Array(await file.arrayBuffer())]);
                } catch (err) {
                    horizon_console(2, "Horizon: could not read the dropped file: " + err);
                }
            });
        }
    });
}
installDropTarget();
// Ctrl+V: the browser's paste event carries the system clipboard's text. The
// game takes it on the next frame and types it into the focused field
// (chat, a sign, a book, a search box). Copying in the game writes back.
let pastedText = "";
if (typeof document !== "undefined") {
    document.addEventListener("paste", (e) => {
        const text = e.clipboardData ? e.clipboardData.getData("text/plain") : "";
        if (text) pastedText += text;
        e.preventDefault();
    }, true);
}
export function horizon_take_paste() {
    const text = pastedText;
    pastedText = "";
    return text;
}
export function horizon_set_clipboard_text(text) {
    try {
        navigator.clipboard.writeText(text).catch(() => {});
    } catch (e) {}
}
// The game stops asking for frames while the page is hidden, so a background
// tab uses no GPU at all.
export function horizon_page_hidden() {
    return typeof document !== "undefined" && document.visibilityState === "hidden";
}
// Browsers cap `deviceMemory` at 8 GB; it is the nearest power of two below the
// machine's RAM. Without it, four threads or fewer is the next best sign.
export function horizon_low_memory() {
    const gb = navigator.deviceMemory;
    if (typeof gb === "number" && gb > 0) return gb <= 4;
    return (navigator.hardwareConcurrency || 8) <= 4;
}
