// Loads the game, installs the prepared resources and the player's saved
// files in its virtual filesystem, then starts it and keeps saving the
// player's files in the browser's storage (OPFS). A service worker (sw.js)
// keeps the large files for later visits.
import "./audio.js"; // before the game's glue, which keeps the AudioContext it finds

// The page's own boot marker, read by index.html's fallback: a module that never
// runs cannot install its error handlers.
window.__horizonMain = true;
sessionStorage.removeItem("horizon-boot-reload");

const ROOT = ".local/horizon-client/26.4.1";
const status = document.getElementById("status");
const notice = document.getElementById("notice");
// index.html's boot screen: the bar, the line under it, and the fade out once
// the game has started. Absent only if this page was built without it.
const boot = window.horizonBoot;
// A reason the game can't run, on the boot screen (or the plain line, if the
// page has no boot screen).
const failBoot = (text) => (boot ? boot.fail(text) : (status.textContent = text));
// The boot screen's line for a stage: 1 downloading, 2 unpacking, 3 installing.
// The screen keeps it moving forward and writes only a new line, so the two
// downloads reporting chunk by chunk cannot make it strobe.
const say = (text, phase) => (boot ? boot.say(text, phase) : (status.textContent = text));

// The browser's WebGPU adapter, which is what the game will draw with. Browsers
// hide the GPU's name, but they say when the adapter is a fallback: one that
// draws on the CPU (SwiftShader in Chromium, llvmpipe/lavapipe through Vulkan).
// That is seconds a frame for a world, and no graphics setting fixes it, so say
// what it is and how to get a real one instead of leaving a slideshow.
function onCpu(adapter) {
    const info = adapter.info ?? {};
    const label = [info.vendor, info.architecture, info.device, info.description]
        .filter(Boolean).join(" ");
    const cpu = adapter.isFallbackAdapter === true ||
        /swiftshader|llvmpipe|lavapipe|softpipe|software|warp/i.test(label);
    if (cpu) console.warn(`Horizon: WebGPU adapter is software (${label || "unnamed"})`);
    return cpu;
}

function softwareNotice() {
    const text = document.createElement("span");
    text.textContent = "Horizon is drawing with the CPU, not the GPU (WebGPU fell back to a software " +
        "rasterizer): a frame of the world takes seconds. Restart Chromium with " +
        "--enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist --enable-unsafe-webgpu, " +
        "then check ";
    const link = document.createElement("a");
    link.href = "/__diag";
    link.textContent = "/__diag";
    const tail = document.createElement("span");
    tail.textContent = " (on ChromeOS the GPU is used already: chrome://gpu says why it isn't).";
    const close = document.createElement("button");
    close.textContent = "Dismiss";
    close.addEventListener("click", () => { notice.hidden = true; });
    notice.replaceChildren(text, link, tail, close);
    notice.hidden = false;
}

// F3 opens the debug overlay (pass timings included). A keyboard with no
// function row sends the same key with Ctrl+Shift+` (on ChromeOS, Search+Refresh
// is F3), and the address's ?debug=1 turns it on at start. The game's input
// listens on the canvas and on the window (a real key reaches both through
// bubbling), so one event on the canvas is enough.
function debugOverlay() {
    const canvas = document.querySelector("canvas");
    if (!canvas) return false;
    for (const type of ["keydown", "keyup"]) {
        canvas.dispatchEvent(new KeyboardEvent(type, {
            key: "F3", code: "F3", keyCode: 114, which: 114, bubbles: true, cancelable: true,
        }));
    }
    return true;
}

addEventListener("keydown", (event) => {
    if (event.ctrlKey && event.shiftKey && event.code === "Backquote") {
        event.preventDefault();
        debugOverlay();
    }
});

// Returning from the browser's file chooser can leave the page without an
// animation frame: nudge the game's loop with a pointer event so the picked
// pack is taken (and its list drawn) without another click from the player.
function wakeGame() {
    const canvas = document.querySelector("canvas");
    if (!canvas) return;
    const r = canvas.getBoundingClientRect();
    try {
        canvas.dispatchEvent(new PointerEvent("pointermove", {
            bubbles: true,
            clientX: r.left + r.width / 2,
            clientY: r.top + r.height / 2,
            pointerType: "mouse",
        }));
    } catch {}
}
addEventListener("focus", wakeGame);
document.addEventListener("visibilitychange", () => {
    if (!document.hidden) wakeGame();
});

// Whether this browser can draw the game; says why not on the page.
async function webgpu() {
    if (!navigator.gpu) {
        // Browsers give WebGPU and shared memory only to secure pages, so a page
        // opened at a plain http address on the network has neither.
        failBoot(window.isSecureContext ?
            `Horizon needs WebGPU, which this browser doesn't offer.` :
            `Horizon needs WebGPU, and browsers offer it only to secure pages: https, localhost, or an\n` +
            `origin listed in chrome://flags/#unsafely-treat-insecure-origin-as-secure.\n\n` +
            `Add ${location.origin} to that list, restart the browser, and open this address again ` +
            `(or open /__diag on this address for a checklist).`);
        return false;
    }
    const adapter = await navigator.gpu.requestAdapter().catch(() => null);
    if (!adapter) {
        failBoot(
            "Horizon needs WebGPU, and this browser offers it but found no GPU to use " +
            `(it may be switched off, or the graphics driver not supported).`);
        return false;
    }
    if (onCpu(adapter)) softwareNotice();
    return true;
}

// Starts the service worker and, on a first visit, waits briefly for it to
// take over the page, so the large files it fetches are kept.
// A host that sends no isolation headers (a static host) gets them from the
// service worker: once it is active, a reload through it makes the page
// isolated. That also covers a first install slower than the wait and a hard
// reload, which skips the worker (it never takes over that page).
async function cacheWorker() {
    const workers = navigator.serviceWorker;
    if (!workers) return;
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let active = false;
    try {
        await workers.register("sw.js");
        if (!workers.controller) {
            await Promise.race([
                new Promise((resolve) => workers.addEventListener("controllerchange", resolve, { once: true })),
                wait(3000),
            ]);
        }
        active = !!workers.controller ||
            (!window.crossOriginIsolated && !!(await Promise.race([workers.ready, wait(30000)]))?.active);
    } catch (e) {
        console.warn(`Horizon: no service worker, files won't be kept for later visits: ${e}`);
        return;
    }
    if (
        !window.crossOriginIsolated &&
        active &&
        !sessionStorage.getItem("horizon-isolating") &&
        !sessionStorage.getItem("horizon-isolate-reloads")
    ) {
        // One isolation reload per tab: a host that still can't isolate would
        // otherwise reload the page every time it came back here.
        sessionStorage.setItem("horizon-isolate-reloads", "1");
        sessionStorage.setItem("horizon-isolating", "1");
        location.reload();
        await new Promise(() => {});
    }
    sessionStorage.removeItem("horizon-isolating");
}

// A failure after the game has started leaves the canvas black and nothing on screen: a Rust panic
// (the module is built with panic=abort, so it reaches the page as a trap), or an error the game
// reports and exits on, such as a lost graphics device. Say what happened over the canvas, with
// the message, instead of a black screen: the game keeps its log in the browser's files, not the
// console a Chromebook can show.
function showFailure(message) {
    if (document.getElementById("failure")) {
        document.getElementById("failure-detail").textContent = message;
        return;
    }
    const box = document.createElement("div");
    box.id = "failure";
    Object.assign(box.style, {
        position: "fixed", inset: "0", zIndex: "10", padding: "24px", overflow: "auto",
        background: "#101014", color: "#f88", font: "14px/1.5 monospace", whiteSpace: "pre-wrap",
    });
    const title = document.createElement("div");
    title.textContent = "Horizon stopped.";
    title.style.cssText = "font-size:18px;margin-bottom:12px;color:#fcc";
    const detail = document.createElement("div");
    detail.id = "failure-detail";
    detail.textContent = message;
    const hint = document.createElement("div");
    hint.style.cssText = "margin-top:16px;color:#aaa";
    hint.textContent = "The world was saved up to its last autosave. Reload the page to play again.";
    const close = document.createElement("button");
    close.textContent = "Dismiss (the game stays stopped)";
    close.style.cssText = "margin-top:16px";
    close.addEventListener("click", () => box.remove());
    box.replaceChildren(title, detail, hint, close);
    document.body.append(box);
    console.error(`Horizon stopped: ${message}`);
}

// The game can block before its first frame (a lost device, a stuck storage write,
// a join that never finishes) and leave the canvas black with no error. Say so,
// and reload once: a fresh page recovers from most of them.
let bootStarted = 0;
let stalledDismissed = false;
let stalledReload = 0;
// The game started drawing while the warning was up: stop its reload and let
// the warning be read for a moment instead of snatching it away at once.
function recoverStalled() {
    if (stalledReload) {
        clearInterval(stalledReload);
        stalledReload = 0;
    }
    const box = document.getElementById("stalled");
    if (!box) return;
    const info = document.getElementById("stalled-info");
    if (info) info.textContent = "The game has started drawing. This message closes in a moment.";
    setTimeout(() => box.remove(), 4000);
}
function showStalled(detail) {
    if (stalledDismissed || document.getElementById("stalled")) return;
    const box = document.createElement("div");
    box.id = "stalled";
    Object.assign(box.style, {
        position: "fixed", inset: "0", zIndex: "9", padding: "24px", overflow: "auto",
        background: "rgba(8,8,12,.94)", color: "#ddd", font: "14px/1.6 system-ui, sans-serif",
        display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
        textAlign: "center", whiteSpace: "pre-wrap",
    });
    const title = document.createElement("div");
    title.textContent = "Horizon is taking too long to draw.";
    title.style.cssText = "font-size:20px;margin-bottom:10px;color:#fff";
    const info = document.createElement("div");
    info.id = "stalled-info";
    info.textContent = detail;
    info.style.cssText = "max-width:760px;color:#aaa";
    const reload = document.createElement("button");
    reload.textContent = "Reload";
    reload.style.cssText = "margin-top:18px;padding:6px 16px";
    reload.addEventListener("click", () => location.reload());
    const dismiss = document.createElement("button");
    dismiss.textContent = "Keep waiting";
    dismiss.style.cssText = "margin:8px 0 0;padding:6px 16px";
    dismiss.addEventListener("click", () => {
        stalledDismissed = true;
        if (stalledReload) clearInterval(stalledReload);
        stalledReload = 0;
        box.remove();
    });
    box.replaceChildren(title, info, reload, dismiss);
    document.body.append(box);
    console.warn(`Horizon: no frame after ${detail}`);
    // One automatic recovery per tab, ever: a slow start that recovers just in
    // time used to reload the page anyway, and the next slow start did it again.
    if (sessionStorage.getItem("horizon-stalled-reloads") !== "1") {
        sessionStorage.setItem("horizon-stalled-reloads", "1");
        let left = 8;
        info.textContent += `\n\nReloading in ${left} s…`;
        stalledReload = setInterval(() => {
            left -= 1;
            if (left <= 0) {
                clearInterval(stalledReload);
                stalledReload = 0;
                location.reload();
            } else {
                info.textContent = info.textContent.replace(/Reloading in \d+ s…$/, `Reloading in ${left} s…`);
            }
        }, 1000);
    }
}

function watchFirstFrame(glue) {
    const timer = setInterval(() => {
        if (!bootStarted || document.visibilityState !== "visible") return;
        let frames = 0;
        let status = "";
        try {
            status = glue.horizon_status ? glue.horizon_status() : "";
            frames = JSON.parse(status).frames ?? 0;
        } catch {}
        if (frames > 0) {
            clearInterval(timer);
            recoverStalled();
            return;
        }
        if (performance.now() - bootStarted > 20000) {
            showStalled(`No frame 20 s after starting.\n${status || "the game has not reported its status yet"}`);
        }
    }, 2000);
}

// Only what ends the game: a wasm trap or an abort. Missing files and refused storage are handled
// where they happen and must not cover the screen.
function fatal(event) {
    const text = `${event?.message ?? ""} ${event?.error ?? ""} ${event instanceof PromiseRejectionEvent ? event.reason : ""}`;
    return /unreachable|memory access out of bounds|RuntimeError|Aborted\(\)|abort/i.test(text);
}

addEventListener("error", (event) => {
    if (fatal(event)) {
        const at = event.filename ? `\n${event.filename}:${event.lineno}:${event.colno}` : "";
        showFailure(`${event.message}${at}`);
    }
});
addEventListener("unhandledrejection", (event) => {
    if (fatal(event)) showFailure(`${event.reason?.stack ?? event.reason}`);
});

// The large files' and the page's scripts' addresses with their content hash
// (build.json), which the service worker keeps them by. Every file that must
// match the WebAssembly is asked for by its hash, so a browser or CDN cache
// that kept an older one (only the wasm's address changed) can't pair it with
// this build's module.
async function versioned() {
    const files = await fetch("build.json", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : {}))
        .catch(() => ({}));
    const at = (path) => (files[path] ? `${path}?v=${files[path]}` : path);
    // The workers load the same glue as the page (horizon-os's workers.rs).
    const glue = files["pkg/horizon-client.js"];
    globalThis.horizonWorkerScript = glue ? `worker.js?v=${files["worker.js"] ?? ""}&glue=${glue}` : "worker.js";
    return { wasm: at("pkg/horizon-client_bg.wasm"), packed: at("pkg/horizon-client_bg.wasm.gz"),
        boot: at("fs/boot.tar.gz"), glue: `./${at("pkg/horizon-client.js")}`,
        manifest: at("fs/manifest.txt") };
}

// The downloads that run at once, by label, for one bar over both: the module
// and the resources arrive together, and a bar that filled from one of them
// while the other was still half way would look stuck.
const loads = new Map();
// How many of them are still streaming. The module finishes first on a slow
// connection; the line must keep saying the download is going while the
// resources are still arriving, not switch to unpacking the finished one.
let downloading = 0;

async function download(url, label) {
    // Counted before the request is sent: a stream whose headers are still on
    // their way is downloading too, and the other one's end must not say the
    // unpacking has begun while this one has not received a byte yet.
    downloading += 1;
    let response;
    try {
        response = await fetch(url);
    } catch (e) {
        downloading -= 1;
        throw e;
    }
    if (!response.ok) {
        downloading -= 1;
        throw new Error(`${url}: ${response.status} ${response.statusText}`);
    }
    const total = Number(response.headers.get("Content-Length")) || 0;
    let received = 0;
    if (total) loads.set(label, { received: 0, total });
    const counted = response.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
            received += chunk.length;
            if (total) {
                loads.set(label, { received, total });
                let done = 0;
                let size = 0;
                for (const load of loads.values()) {
                    done += load.received;
                    size += load.total;
                }
                say("Downloading the game…", 1);
                // 99% until every stream has ended: one file's last byte does
                // not make the bar full while the other is still arriving.
                boot?.progress(size ? Math.min(done / size, 0.99) : 0);
            }
            controller.enqueue(chunk);
        },
        // The body ended: with the last one, the downloads are done and the
        // rest is unpacking.
        flush() {
            downloading -= 1;
            if (downloading === 0) {
                boot?.progress(1);
                say("Unpacking…", 2);
            }
        },
    }));
    return counted;
}

// The player's files (options, saves) live under this folder of the
// origin's private file system, laid out as in the virtual filesystem. Where
// that is refused, in IndexedDB instead, one record per path.
async function savedRoot() {
    try {
        return await (await navigator.storage.getDirectory()).getDirectoryHandle("horizon", { create: true });
    } catch (e) {
        try {
            return await idbOpen();
        } catch (e2) {
            console.warn(`Horizon: no browser storage, nothing will be saved: ${e}; ${e2}`);
            return null;
        }
    }
}

function idbRequest(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

function idbOpen() {
    const request = indexedDB.open("horizon", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("files");
    return idbRequest(request);
}

// A path's record: { data, modified } for a file, { data: null } for a folder.
async function idbLoad(glue, db) {
    const files = db.transaction("files").objectStore("files");
    const [paths, records] = await Promise.all([idbRequest(files.getAllKeys()), idbRequest(files.getAll())]);
    // In key order: a folder before what it holds.
    paths.forEach((path, i) => {
        const { data, modified } = records[i];
        if (data) glue.horizon_install_saved_file(path, data, modified);
        else glue.horizon_install_saved_dir(path);
    });
    return records.filter((r) => r.data).length;
}

async function idbApply(db, path, kind, data) {
    const transaction = db.transaction("files", "readwrite");
    const files = transaction.objectStore("files");
    if (kind !== "dir") files.delete(IDBKeyRange.bound(`${path}/`, `${path}/\uffff`));
    if (kind === "gone") files.delete(path);
    else files.put(kind === "file" ? { data, modified: Date.now() } : { data: null }, path);
    await new Promise((resolve, reject) => {
        transaction.oncomplete = resolve;
        transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
}

async function loadSaved(glue, dir, path) {
    if (dir instanceof IDBDatabase) return idbLoad(glue, dir);
    let files = 0;
    for await (const [name, handle] of dir.entries()) {
        const at = `${path}/${name}`;
        if (handle.kind === "directory") {
            glue.horizon_install_saved_dir(at);
            files += await loadSaved(glue, handle, at);
        } else {
            const file = await handle.getFile();
            glue.horizon_install_saved_file(at, new Uint8Array(await file.arrayBuffer()), file.lastModified);
            files += 1;
        }
    }
    return files;
}

// The folder holding `parts`, made when `create`; null when it's missing.
async function folder(root, parts, create) {
    let dir = root;
    for (const part of parts) {
        try {
            dir = await dir.getDirectoryHandle(part, { create });
        } catch (e) {
            if (create && e.name === "TypeMismatchError") {
                // A file where a folder goes now.
                await dir.removeEntry(part);
                dir = await dir.getDirectoryHandle(part, { create });
            } else if (e.name === "NotFoundError") {
                return null;
            } else {
                throw e;
            }
        }
    }
    return dir;
}

async function apply(root, path, kind, data) {
    if (root instanceof IDBDatabase) return idbApply(root, path, kind, data);
    const parts = path.split("/").filter(Boolean);
    if (kind === "gone") {
        const dir = await folder(root, parts.slice(0, -1), false);
        await dir?.removeEntry(parts.at(-1), { recursive: true }).catch((e) => {
            if (e.name !== "NotFoundError") throw e;
        });
    } else if (kind === "file") {
        const dir = await folder(root, parts.slice(0, -1), true);
        const name = parts.at(-1);
        let handle;
        try {
            handle = await dir.getFileHandle(name, { create: true });
        } catch (e) {
            if (e.name !== "TypeMismatchError") throw e;
            // A folder where a file goes now.
            await dir.removeEntry(name, { recursive: true });
            handle = await dir.getFileHandle(name, { create: true });
        }
        // Written to a scratch file and swapped in on close: never half a file.
        const writable = await handle.createWritable();
        await writable.write(data);
        await writable.close();
    } else {
        if (kind === "cleardir") {
            const dir = await folder(root, parts.slice(0, -1), false);
            await dir?.removeEntry(parts.at(-1), { recursive: true }).catch(() => {});
        }
        await folder(root, parts, true);
    }
}

// Saves what the game changed since the last time, one batch at a time.
let saving = null;
function saveChanges(glue, root) {
    saving ??= (async () => {
        for (const [path, kind, data] of glue.horizon_take_changes()) {
            try {
                await apply(root, path, kind, data);
            } catch (e) {
                console.error(`Horizon: could not save ${path}: ${e}`);
            }
        }
    })().finally(() => {
        saving = null;
    });
    return saving;
}

// The module, downloaded compressed and unpacked here: gzip takes it from 57 to 20 MB, which is the
// first visit's largest wait on a slow connection. A host without the packed file (or a browser
// without DecompressionStream) gets the wasm itself, as before.
async function wasmBytes(packed, raw) {
    try {
        const stream = await download(packed, "Downloading the game");
        if (typeof DecompressionStream !== "function") throw new Error("no DecompressionStream");
        return await new Response(stream.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    } catch (e) {
        console.warn(`Horizon: the packed module was not usable (${e}); downloading it uncompressed`);
        return await new Response(await download(raw, "Downloading the game")).arrayBuffer();
    }
}

// The game's glue, its module and the resources, from the server.
async function served() {
    await cacheWorker();
    // The game's threads share memory, which browsers allow only on a
    // cross-origin isolated page.
    if (!window.crossOriginIsolated) throw new Error("the page can't share memory with the game's threads");
    const files = await versioned();
    say("Loading the game…", 1);
    // The resources download and unpack while the module downloads and
    // compiles (a first visit waited for one, then the other).
    const started = performance.now();
    const tar = download(files.boot, "Downloading resources")
        .then((gz) => new Response(gz.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
    const wasm = wasmBytes(files.packed, files.wasm);
    const manifest = fetch(files.manifest).then((r) => r.text());
    // A failure while the module loads leaves these unread: not unhandled.
    tar.catch(() => {});
    wasm.catch(() => {});
    manifest.catch(() => {});
    const glue = await import(files.glue);
    console.log(`Horizon: module loaded in ${Math.round(performance.now() - started)} ms`);
    globalThis.horizon = glue; // horizon.horizon_status() and the like, from the console
    // A closed tab says so at once: the relay would keep the last beat for its
    // timeout, and the other device would show this one online for that long.
    // `keepalive` lets the GET finish after the page is gone; the relay's HTTP
    // parser takes GET only (`sendBeacon` sends POST). `cors` rather than
    // `no-cors`: the page is cross-origin isolated (COEP `require-corp`), which
    // drops an opaque cross-origin response; the relay answers with
    // `Access-Control-Allow-Origin`, so this one is read and sent. A page going
    // into the back/forward cache is not closing, so it keeps its beat.
    const offline = (event) => {
        if (event.persisted) return;
        try {
            const url = glue.horizon_unload_url?.();
            if (url) fetch(url, { method: "GET", keepalive: true, mode: "cors" }).catch(() => {});
        } catch {}
    };
    addEventListener("pagehide", offline);
    // Runs the game's main, which only registers the game to start.
    const instance = await glue.default({ module_or_path: await wasm });
    // The page's thread may not wait in wasm: the module's `memory.atomic.wait32`
    // guard spins there instead of trapping. Workers keep the flag at 0.
    if (instance?.horizon_page_thread) instance.horizon_page_thread.value = 1;
    else console.warn("Horizon: the module has no page-thread guard");
    console.log(`Horizon: wasm ready in ${Math.round(performance.now() - started)} ms`);
    const resources = new Uint8Array(await tar);
    console.log(`Horizon: resources unpacked in ${Math.round(performance.now() - started)} ms`);
    return { glue, tar: resources, manifest: await manifest, base: "fs/res/" };
}

async function main() {
    if (!(await webgpu())) return;
    const { glue, tar, manifest, base } = await served();
    say("Installing resources…", 3);
    const t0 = performance.now();
    const installed = glue.horizon_install_tar(ROOT, tar);
    glue.horizon_install_manifest(ROOT, base, manifest);
    console.log(`Horizon: ${installed} files installed in ${Math.round(performance.now() - t0)} ms`);

    const root = await savedRoot();
    if (root) {
        const t1 = performance.now();
        const saved = await loadSaved(glue, root, "");
        console.log(`Horizon: ${saved} saved files loaded in ${Math.round(performance.now() - t1)} ms`);
        setInterval(() => saveChanges(glue, root), 2000);
        document.addEventListener("visibilitychange", () => {
            if (document.hidden) saveChanges(glue, root);
        });
        addEventListener("pagehide", () => saveChanges(glue, root));
    }

    say("Loading resources…", 3);
    // Let the status paint before the game blocks the page while it loads.
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    status.textContent = "";
    // The game owns the screen from here: the boot screen fades away.
    boot?.done();
    // The game's command-line arguments, from the address: ?args=--world%20T
    const args = (new URLSearchParams(location.search).get("args") ?? "").split(" ").filter(Boolean);
    // F3's `Tick spike:` line is where a slow server tick says which step took it, and a
    // Chromebook has no console to read the log from: the page always keeps them (the game's
    // `--spikes` flag, which a browser cannot set through the environment), unless the address
    // names a threshold of its own.
    if (!args.includes("--spikes")) args.push("--spikes", "50");
    // ?debug=1: turn the overlay on as soon as the window (its canvas) exists.
    if (new URLSearchParams(location.search).has("debug")) {
        const timer = setInterval(() => { if (debugOverlay()) clearInterval(timer); }, 500);
        setTimeout(() => clearInterval(timer), 60000);
    }
    bootStarted = performance.now();
    watchFirstFrame(glue);
    try {
        glue.horizon_start(args);
    } catch (e) {
        // winit leaves Rust's stack by throwing once its event loop is set up.
        if (!String(e).includes("Using exceptions for control flow")) throw e;
    }
}

main().catch((e) => {
    console.error(e);
    // The game's workers share memory, which browsers allow only on a
    // cross-origin isolated page.
    const isolation = window.crossOriginIsolated ? "" : !window.isSecureContext ?
        `\n\n${location.origin} isn't a secure context: browsers give WebGPU and shared memory only to ` +
        "https, to localhost, or to an origin listed in " +
        "chrome://flags/#unsafely-treat-insecure-origin-as-secure (add it there, then restart)." :
        "\n\nThe page isn't cross-origin isolated: its server must send " +
        "Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.";
    failBoot(`Horizon could not start:\n${e}${isolation}`);
});
