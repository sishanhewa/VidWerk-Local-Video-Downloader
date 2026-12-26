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
        ytdlp,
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
    if (!proc || proc.killed) return;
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
            try { process.kill(-pid, "SIGKILL"); } catch {}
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

app.post("/api/formats", (req, res) => {
    const { url } = req.body;
    if (!isWebUrl(url)) return res.status(400).json({ ok: false, error: "Enter an HTTP or HTTPS video link." });

    // ✅ return cached formats instantly if available
    const cached = getCachedFormats(url);
    if (cached) return res.json(cached.data);

    const { ytdlp, runtimeArgs } = getBinaries();
    const proc = spawn(ytdlp, [...runtimeArgs, "-j", "--skip-download", "--socket-timeout", "12", "--extractor-retries", "1", "--", url], {
        env: getTempEnv(),
        detached: process.platform !== "win32"
    });
    const timeout = setTimeout(() => {
        res.status(504).json({ ok: false, error: "Looking up this link took too long. Check your connection and retry." });
        killProcessTree(proc);
    }, 29000);
    res.on("close", () => {
        clearTimeout(timeout);
        if (!res.writableEnded) killProcessTree(proc);
    });

    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", d => stdout += d.toString());
    proc.stderr.on("data", d => stderr += d.toString());
    proc.on("error", error => {
        if (res.headersSent || res.destroyed) return;
        res.status(500).json({ ok: false, error: `Could not start yt-dlp: ${error.message}` });
    });

    proc.on("close", code => {
        if (res.headersSent || res.destroyed) return;
        if (code !== 0) {
            return res.json({ ok: false, error: (stderr || stdout).trim() || "yt-dlp stopped before returning formats." });
        }

        let info;
        try {
            info = JSON.parse(stdout.trim());
        } catch {
            // Try to recover JSON if yt-dlp pollutes stdout
            const start = stdout.indexOf("{");
            const end = stdout.lastIndexOf("}");
            if (start !== -1 && end !== -1 && end > start) {
                try {
                    info = JSON.parse(stdout.slice(start, end + 1));
                } catch {
                    return res.json({ ok: false, error: "Could not parse yt-dlp JSON output." });
                }
            } else {
                return res.json({ ok: false, error: "Could not parse yt-dlp JSON output." });
            }
        }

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

        const payload = { ok: true, video, audio, title: info.title, duration: durationSec };
        setCachedFormats(url, payload, info);
        res.json(payload);
    });
});

/* -------------------- PROGRESS JOBS -------------------- */

const jobs = Object.create(null);
let latestDownload;

function newJob() {
    const id = crypto.randomBytes(8).toString("hex");
    jobs[id] = {
        status: "running",
        progress: { percent: 0, speed: "", eta: "" },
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
    const [, percent, speed, eta] = line.split("|").map(value => value.trim());
    return {
        percent: parseFloat(percent) || 0,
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
    if (job.status !== "running" || !job.proc) {
        return res.json({ ok: false, error: "Job is not running" });
    }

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
    const { ytdlp, runtimeArgs } = getBinaries();
    const cached = getCachedFormats(url);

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
        "--newline",
        "--concurrent-fragments", "6",
        "--buffer-size", "256K",
        "--progress-delta", "0.3",
        "--progress-template", "download:vidwerk|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s",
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

    if (cached) args.push("--load-info-json", "-");
    else args.push("--", url);
    const proc = spawn(ytdlp, args, {
        env,
        detached: process.platform !== "win32"
    });

    job.proc = proc;
    let stderr = "";
    let spawnError;
    proc.on("error", error => { spawnError = error; });
    proc.stdin.on("error", error => {
        if (error.code !== "EPIPE") spawnError = error;
    });
    proc.stdin.end(cached?.info);
    res.json({ ok: true, jobId });

    createInterface({ input: proc.stdout }).on("line", line => {
        const progress = parseProgress(line);
        if (!progress) return;
        job.progress = progress;
        push(jobId, { type: "progress", ...progress });
    });

    proc.stderr.on("data", d => {
        stderr = (stderr + d.toString()).slice(-8000);
    });

    proc.on("close", code => {
        if (job.status === "cancelled") {
            cleanupTempDir(job.tempDir);
            return;
        }

        let result;
        try {
            if (code !== 0) {
                formatCache.delete(url);
                throw new Error(spawnError?.message || stderr.trim() || "yt-dlp could not complete the download.");
            }
            const filePath = saveDownload(job.tempDir, downloadsDir, type);
            latestDownload = filePath;

            job.status = "done";
            result = { type: "done", filePath };
        } catch (error) {
            job.status = "error";
            result = { type: "error", message: error.message };
        }
        cleanupTempDir(job.tempDir);
        finishJob(jobId, result);
    });
});

app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    res.status(error.status || 500).json({ ok: false, error: error.message });
});

module.exports = app;
