const { selectTracks, transfer } = require("./direct");
const express = require("express");
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const fs = require("fs");
const crypto = require("crypto");
const { createInterface } = require("node:readline");

// -------------------- FORMATS CACHE (speed-up) --------------------
// Cache formats per-URL for a short time so repeated pastes load instantly.
const formatCache = new Map();
function getCachedFormats(url) {
    const c = formatCache.get(url);
    if (!c) return null;
    if (Date.now() > c.expires) {
        formatCache.delete(url);
        return null;
    }
    return c;
}
function setCachedFormats(url, data, info) {
    // Keep signed media URLs in memory only. Never pass them to the renderer.
    if (info.is_live || info.is_upcoming) return;
    if (formatCache.size >= 4) formatCache.delete(formatCache.keys().next().value);
    formatCache.set(url, {
        expires: Date.now() + 3 * 60 * 1000,
        data,
        info: JSON.stringify(info)
    });
}

const { app: electronApp, dialog, shell, BrowserWindow } = require("electron");

const app = express();
app.use((req, res, next) => {
    const host = `127.0.0.1:${req.socket.localPort}`;
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`)) {
        return res.sendStatus(403);
    }
    if (req.method === "POST" && !req.is("application/json")) return res.sendStatus(415);
    next();
});
app.use(express.json());
app.get("/icon.png", (req, res) => res.sendFile(path.join(__dirname, "..", "assets", "icon.png")));

let selectedFolder;
function downloadFolder() {
    return selectedFolder || electronApp.getPath("downloads");
}

app.get("/api/settings", (req, res) => {
    res.json({ folder: downloadFolder(), version: electronApp.getVersion() });
});

app.post("/api/folder", async (req, res, next) => {
    try {
        const choice = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow(), {
            title: "Choose download folder",
            defaultPath: downloadFolder(),
            properties: ["openDirectory", "createDirectory"]
        });
        if (!choice.canceled) selectedFolder = choice.filePaths[0];
        res.json({ ok: true, folder: downloadFolder() });
    } catch (error) {
        next(error);
    }
});
app.use(express.static(path.join(__dirname, "..", "public")));

/* -------------------- BINARIES -------------------- */

function getBinaries() {
    const win = process.platform === "win32";
    const target = `${win ? "win" : process.platform}-${process.arch}`;
    const bin = electronApp.isPackaged
        ? path.join(process.resourcesPath, "bin")
        : path.join(__dirname, "..", ".cache", "tools", target);
    const executable = name => path.join(bin, win ? name + ".exe" : name);
    const ytdlp = executable("yt-dlp");
    const ffmpeg = executable("ffmpeg");
    const node = executable("node");
    for (const file of [ytdlp, ffmpeg, node]) {
        try {
            fs.accessSync(file, fs.constants.X_OK);
        } catch {
            throw new Error(`Cannot run ${path.basename(file)}. Reinstall VidWerk to restore it.`);
        }
    }
    return {
        ytdlp, ffmpeg,
        runtimeArgs: [
            "--ignore-config", "--js-runtimes", `node:${node}`,
            "--ffmpeg-location", ffmpeg, "--no-playlist", "--playlist-items", "1"
        ]
    };
}

/* -------------------- PYINSTALLER TEMP FIX -------------------- */

function getTempEnv() {
    let tempBase;

    if (process.platform === "win32") {
        tempBase = path.join(os.tmpdir(), "yt-downloader-temp");
    } else {
        tempBase = path.join(
            os.homedir(),
            "Library",
            "Caches",
            "yt-downloader-temp"
        );
    }

    fs.mkdirSync(tempBase, { recursive: true });

    return {
        ...process.env,
        TMPDIR: tempBase,
        TEMP: tempBase,
        TMP: tempBase,
    };
}

/* -------------------- HELPERS -------------------- */

function isWebUrl(url) {
    return typeof url === "string" && URL.canParse(url) && /^https?:\/\//i.test(url);
}

function toMiB(bytes) {
    if (!bytes || bytes <= 0) return null;
    return (bytes / (1024 * 1024)).toFixed(1);
}
function safeNum(n) {
    return typeof n === "number" && !Number.isNaN(n) ? n : null;
}

// Standard tiers so UI shows normal values (720/1080/etc)
const TIERS = [144, 240, 360, 480, 720, 1080, 1440, 2160, 4320];
function normalizeHeight(h) {
    if (!h || h < 100) return 0;
    let best = TIERS[0];
    let bestDiff = Math.abs(h - best);
    for (const t of TIERS) {
        const diff = Math.abs(h - t);
        if (diff < bestDiff) {
            best = t;
            bestDiff = diff;
        }
    }
    return best;
}

/**
 * Estimate filesize if yt-dlp didn't provide it.
 * size ≈ (tbr kbps * duration sec) / 8  -> bytes
 */
function estimateBytesFromBitrateAndDuration(format, durationSec) {
    const tbr = safeNum(format.tbr);
    if (!tbr || !durationSec) return 0;
    return (tbr * 1000 * durationSec) / 8;
}

/**
 * Kill yt-dlp AND any children (ffmpeg).
 * - Windows: taskkill /T kills process tree
 * - mac/linux: kill process group using negative PID
 */
function killProcessTree(proc) {
    if (!proc || proc.killed || proc.exitCode !== null || proc.signalCode !== null) return;
    const pid = proc.pid;
    if (!pid) return;

    if (process.platform === "win32") {
        try {
            spawn("taskkill", ["/PID", String(pid), "/T", "/F"]);
        } catch {
            try { proc.kill(); } catch {}
        }
    } else {
        try {
            process.kill(-pid, "SIGTERM");
        } catch {
            try { proc.kill("SIGTERM"); } catch {}
        }

        setTimeout(() => {
            if (proc.exitCode === null && proc.signalCode === null) {
                try { process.kill(-pid, "SIGKILL"); } catch {}
            }
        }, 1000);
    }
}

/** Create per-job hidden temp download folder */
function makeJobTempDir(jobId) {
    const base =
        process.platform === "win32"
            ? path.join(os.tmpdir(), "local-video-downloader")
            : path.join(os.homedir(), "Library", "Caches", "local-video-downloader");

    fs.mkdirSync(base, { recursive: true });

    const dir = path.join(base, `job-${jobId}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

/** Delete temp dir safely */
function cleanupTempDir(dir) {
    if (!dir) return;
    try {
        fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
}

// Publish only the final converted file. A failed copy must never look like a successful download.
function saveDownload(tempDir, downloadsDir, type) {
    const file = fs.readdirSync(tempDir).find(name => name.endsWith("." + type));
    if (!file) throw new Error(`No finished ${type.toUpperCase()} file was produced.`);
    const source = path.join(tempDir, file);
    const target = path.join(downloadsDir, file);
    if (!fs.statSync(source).size) throw new Error("The downloaded file is empty.");
    try {
        fs.linkSync(source, target);
    } catch (error) {
        if (error.code === "EEXIST") throw error;
        fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    }
    return target;
}

/* -------------------- FORMATS -------------------- */

function formatChoices(info) {
    const durationSec = safeNum(info.duration) || 0;
    const formats = Array.isArray(info.formats) ? info.formats : [];

    const rawVideo = [];
    const audio = [];

    for (const f of formats) {
        const id = f.format_id;
        if (!id) continue;

        const ext = (f.ext || "").toUpperCase();
        const isAudioOnly = f.vcodec === "none";
        const hasVideo = f.vcodec && f.vcodec !== "none";
        const hasAudio = f.acodec && f.acodec !== "none";

        let filesizeBytes = f.filesize || f.filesize_approx || 0;
        if (!filesizeBytes) {
            filesizeBytes = estimateBytesFromBitrateAndDuration(f, durationSec);
        }
        const sizeMiB = toMiB(filesizeBytes);

        if (hasAudio && isAudioOnly) {
            const abr = safeNum(f.abr) ? `${Math.round(f.abr)} kbps` : "audio";
            audio.push({ id, label: `${ext} Audio (${abr})${sizeMiB ? ` • ${sizeMiB} MiB` : ""}` });
        }

        if (hasVideo) {
            const heightRaw = safeNum(f.height) || 0;
            const heightStd = normalizeHeight(heightRaw);
            const fps = safeNum(f.fps) || 0;

            rawVideo.push({
                id,
                ext,
                direct: ["https", "http"].includes(f.protocol),
                h264: /^avc|^h264/.test(f.vcodec),
                hasAudio,
                heightStd,
                fps,
                sizeMiB
            });
        }
    }

    // Some sources offer audio only as part of their combined video stream.
    if (!audio.length) {
        for (const format of rawVideo) {
            if (format.hasAudio) audio.push({ id: format.id, label: `${format.ext} Audio (${format.heightStd}p source)` });
        }
    }

    // Prefer a direct file over hundreds of small HLS requests at the same resolution.
    function score(video) {
        let points = video.direct ? 1000 : 0;
        if (video.ext === "MP4") points += 500;
        if (video.h264) points += 250;
        if (video.hasAudio) points += 100;
        return points + video.fps / 10;
    }
    const byTier = new Map();
    for (const v of rawVideo) {
        if (!v.heightStd) continue;

        const existing = byTier.get(v.heightStd);
        if (!existing || score(v) > score(existing)) {
            byTier.set(v.heightStd, v);
        }
    }

    const video = Array.from(byTier.values())
        .sort((a, b) => b.heightStd - a.heightStd)
        .map(v => ({
            id: v.id,
            hasAudio: v.hasAudio,
            height: v.heightStd,
            fps: v.fps,
            label: `${v.heightStd}p ${v.ext}${v.sizeMiB ? ` • ${v.sizeMiB} MiB` : ""}`
        }));

    audio.sort((a, b) => b.label.localeCompare(a.label));

    return { ok: true, video, audio, title: info.title, duration: durationSec };
}

const pending = new Map();
function isYouTube(url) {
    return /(^|[.])(youtube[.]com|youtu[.]be|youtube-nocookie[.]com)$/i.test(new URL(url).hostname);
}

// A preview and a download can subscribe to the same process. The last
// subscriber leaving (cleared URL or Cancel) stops the entire process tree.
function lookup(url, signal) {
    const cached = getCachedFormats(url);
    if (cached) return Promise.resolve(cached);
    let task = pending.get(url);
    if (!task) {
        const { ytdlp, runtimeArgs } = getBinaries();
        const args = [...runtimeArgs, "-j", "--simulate", "--socket-timeout", "8",
            "--extractor-retries", "0", "--retries", "1"];
        if (isYouTube(url)) {
            args.push("--no-check-formats", "--extractor-args",
                "youtube:player_skip=configs,initial_data;skip=translated_subs");
        }
        const proc = spawn(ytdlp, [...args, "--", url], {
            env: getTempEnv(), detached: process.platform !== "win32"
        });
        task = { proc, subscribers: new Set() };
        pending.set(url, task);
        let stdout = "", stderr = "";
        const complete = (error, value) => {
            clearTimeout(timeout);
            if (pending.get(url) !== task) return;
            pending.delete(url);
            for (const subscriber of task.subscribers) subscriber.finish(error, value);
        };
        const timeout = setTimeout(() => {
            killProcessTree(proc);
            complete(new Error("Video lookup timed out. Check your connection and retry."));
        }, 40000);
        task.timeout = timeout;
        proc.stdout.setEncoding("utf8").on("data", chunk => stdout += chunk);
        proc.stderr.setEncoding("utf8").on("data", chunk => stderr = (stderr + chunk).slice(-8000));
        proc.on("error", complete);
        proc.on("close", code => {
            if (pending.get(url) !== task) return;
            if (code !== 0) return complete(new Error(stderr.trim() || "Could not load the video."));
            try {
                const info = JSON.parse(stdout);
                const data = formatChoices(info);
                setCachedFormats(url, data, info);
                complete(null, getCachedFormats(url) || { data, info: stdout });
            } catch (error) {
                complete(error);
            }
        });
    }
    return new Promise((resolve, reject) => {
        const subscriber = {
            finish(error, value) {
                signal.removeEventListener("abort", abort);
                task.subscribers.delete(subscriber);
                if (error) reject(error);
                else resolve(value);
            }
        };
        function abort() {
            subscriber.finish(signal.reason);
            if (!task.subscribers.size && pending.get(url) === task) {
                pending.delete(url);
                clearTimeout(task.timeout);
                killProcessTree(task.proc);
            }
        }
        task.subscribers.add(subscriber);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
    });
}

app.post("/api/formats", async (req, res) => {
    const { url } = req.body;
    if (!isWebUrl(url)) return res.status(400).json({ ok: false, error: "Enter an HTTP or HTTPS video link." });
    const controller = new AbortController();
    res.on("close", () => { if (!res.writableEnded) controller.abort(); });
    try {
        const { data } = await lookup(url, controller.signal);
        if (!res.destroyed) res.json(data);
    } catch (error) {
        if (!res.destroyed) res.json({ ok: false, error: error.message });
    }
});

/* -------------------- PROGRESS JOBS -------------------- */

const jobs = Object.create(null);
let latestDownload;

function newJob() {
    const id = crypto.randomBytes(8).toString("hex");
    jobs[id] = {
        status: "running",
        progress: { percent: 0, speed: "", eta: "" },
        controller: new AbortController(),
        listeners: new Set(),
        proc: null,
        result: null,
        tempDir: null
    };
    return id;
}

function push(jobId, event) {
    const job = jobs[jobId];
    if (!job) return;
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of job.listeners) res.write(payload);
}

function closeListeners(jobId) {
    const job = jobs[jobId];
    if (!job) return;
    for (const res of job.listeners) res.end();
    job.listeners.clear();
}

function finishJob(jobId, result) {
    const job = jobs[jobId];
    job.result = result;
    job.proc = null;
    push(jobId, result);
    closeListeners(jobId);
    setTimeout(() => delete jobs[jobId], 5 * 60 * 1000).unref();
}

function parseProgress(line) {
    if (!line.startsWith("vidwerk|")) return null;
    const [, percent, speed, eta, bytes] = line.split("|").map(value => value.trim());
    return {
        percent: parseFloat(percent) || 0,
        bytes: Number(bytes) || 0,
        speed: speed?.includes("/s") ? speed : "",
        eta: /^[0-9:]+$/.test(eta) ? eta : ""
    };
}

/* -------------------- SSE PROGRESS -------------------- */

app.get("/api/progress/:jobId", (req, res) => {
    const job = jobs[req.params.jobId];
    if (!job) return res.status(404).end();

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    if (job.result) return res.end(`data: ${JSON.stringify(job.result)}\n\n`);
    res.flushHeaders?.();

    job.listeners.add(res);
    res.write(`data: ${JSON.stringify({ type: "progress", ...job.progress })}\n\n`);

    res.on("close", () => job.listeners.delete(res));
});

/* -------------------- REVEAL IN FOLDER -------------------- */

app.post("/api/reveal", (req, res) => {
    const { filePath } = req.body;
    if (!filePath || filePath !== latestDownload || !fs.existsSync(filePath)) {
        return res.status(404).json({ ok: false, error: "This file is no longer available." });
    }
    shell.showItemInFolder(filePath);
    res.json({ ok: true });
});

/* -------------------- CANCEL DOWNLOAD -------------------- */

app.post("/api/cancel/:jobId", (req, res) => {
    const { jobId } = req.params;
    const job = jobs[jobId];

    if (!job) {
        return res.status(404).json({ ok: false, error: "Job not found" });
    }
    if (job.status !== "running") {
        return res.json({ ok: false, error: "Job is not running" });
    }

    job.controller.abort();
    killProcessTree(job.proc);

    job.status = "cancelled";
    finishJob(jobId, { type: "cancelled" });

    res.json({ ok: true });
});

/* -------------------- DOWNLOAD (ASYNC + PROGRESS) -------------------- */

app.post("/api/download", (req, res) => {
    const { url, format = "", type = "mp4", hasAudio } = req.body;
    if (!isWebUrl(url)) return res.status(400).json({ ok: false, error: "Enter an HTTP or HTTPS video link." });

    if (!["mp4", "mp3"].includes(type) || typeof format !== "string") {
        return res.status(400).json({ ok: false, error: "Choose MP4 or MP3." });
    }
    const downloadsDir = downloadFolder();
    const { ytdlp, ffmpeg, runtimeArgs } = getBinaries();

    const jobId = newJob();
    const job = jobs[jobId];
    let env;
    try {
        fs.mkdirSync(downloadsDir, { recursive: true });
        env = getTempEnv();
        job.tempDir = makeJobTempDir(jobId);
    } catch (error) {
        delete jobs[jobId];
        return res.status(500).json({ ok: false, error: `Could not prepare the download: ${error.message}` });
    }

    const args = [
        ...runtimeArgs,
        "-P", job.tempDir,
        "--newline", "--socket-timeout", "10", "--retries", "2", "--fragment-retries", "2",
        "--extractor-retries", "1", "--abort-on-unavailable-fragments",
        "--concurrent-fragments", "6",
        "--buffer-size", "256K",
        "--progress-delta", "0.3",
        "--progress-template", "download:vidwerk|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress.downloaded_bytes)s",
        "--trim-filenames", "180",

        // always unique filename per run
        "-o", `%(title).140B-${jobId.slice(0, 8)}.%(ext)s`
    ];

    if (type === "mp3") {
        if (format) args.push("-f", format);
        args.push("-x", "--audio-format", "mp3", "--audio-quality", "0");
    } else {
        const preset = /^max-(2160|1440|1080|720|480|360)$/.exec(format);
        if (preset) {
            const limit = preset[1];
            args.push("-f", `bv[height<=${limit}]+ba/b[height<=?${limit}]/bv[height<=?${limit}]`);
        } else if (format) {
            args.push("-f", hasAudio ? format : `${format}+ba[ext=m4a]/${format}+ba/${format}`);
        }
        args.push("-S", "res,proto,vcodec:h264,acodec:aac", "--merge-output-format", "mp4", "--remux-video", "mp4");
    }

    const signal = job.controller.signal;
    function report(progress) {
        if (signal.aborted) return;
        job.progress = progress;
        push(jobId, { type: "progress", ...progress });
    }
    const stage = message => report({ message });

    function run(binary, options, input) {
        signal.throwIfAborted();
        return new Promise((resolve, reject) => {
            const proc = spawn(binary, options, { env, detached: process.platform !== "win32" });
            job.proc = proc;
            let stderr = "", failure, watchdog;
            function arm() {
                clearTimeout(watchdog);
                watchdog = setTimeout(() => {
                    failure = new Error("The server stopped sending data. Check your connection and retry.");
                    killProcessTree(proc);
                }, 40000);
            }
            if (binary === ytdlp) arm();
            proc.on("error", error => { failure = error; });
            proc.stdin.on("error", error => { if (error.code !== "EPIPE") failure = error; });
            proc.stdin.end(input);
            createInterface({ input: proc.stdout }).on("line", line => {
                const progress = parseProgress(line);
                if (progress) {
                    arm();
                    report(progress);
                } else if (/^\[(Merger|ExtractAudio|VideoRemuxer|Fixup)/.test(line)) {
                    clearTimeout(watchdog);
                    stage("Finishing " + type.toUpperCase() + "…");
                } else if (line.startsWith("[download] Destination:")) {
                    stage("Connecting to media server…");
                }
            });
            proc.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-8000); });
            proc.on("close", code => {
                clearTimeout(watchdog);
                job.proc = null;
                if (failure || code !== 0) reject(failure || new Error(stderr.trim() || "Download failed."));
                else resolve();
            });
        });
    }

    async function download() {
        let cached = getCachedFormats(url);
        if (!cached && (pending.has(url) || isYouTube(url))) {
            stage("Checking available streams…");
            cached = await lookup(url, signal);
        }
        signal.throwIfAborted();
        const info = cached && JSON.parse(cached.info);
        const tracks = info && selectTracks(info, cached.data, type, format);
        stage("Connecting to media server…");
        if (tracks) {
            let inputs;
            try {
                inputs = await transfer(tracks, job.tempDir, signal, report);
            } catch (error) {
                signal.throwIfAborted();
                if (["ENOSPC", "EACCES", "EPERM"].includes(error.code)) throw error;
                for (const index of tracks.keys()) {
                    fs.rmSync(path.join(job.tempDir, index + ".part"), { force: true });
                }
                stage("Retrying with the standard downloader…");
            }
            if (inputs) {
                stage(type === "mp3" ? "Converting audio…" : "Finishing video…");
                const title = (info.title || "Video").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim();
                let name = "";
                for (const char of title) {
                    if (Buffer.byteLength(name + char) > 140) break;
                    name += char;
                }
                const file = path.join(job.tempDir, (name || "Video") + "-" + jobId.slice(0, 8) + "." + type);
                const output = type === "mp3" ? ["-vn", "-codec:a", "libmp3lame", "-q:a", "0"] : ["-c", "copy"];
                return run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostdin",
                    ...inputs.flatMap(input => ["-protocol_whitelist", "file", "-i", input]), ...output, file]);
            }
        }
        if (cached && !info.is_live && !info.is_upcoming) args.push("--load-info-json", "-");
        else args.push("--", url);
        await run(ytdlp, args, cached?.info);
    }

    // Subscribe to an existing lookup before the renderer closes its preview.
    const work = download();
    res.json({ ok: true, jobId });
    work.then(() => {
        signal.throwIfAborted();
        latestDownload = saveDownload(job.tempDir, downloadsDir, type);
        job.status = "done";
        finishJob(jobId, { type: "done", filePath: latestDownload });
    }).catch(error => {
        if (signal.aborted) return;
        formatCache.delete(url);
        job.status = "error";
        finishJob(jobId, { type: "error", message: error.message });
    }).finally(() => cleanupTempDir(job.tempDir));
});

app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    res.status(error.status || 500).json({ ok: false, error: error.message });
});

module.exports = app;
