const https = require("node:https");
const fs = require("node:fs/promises");
const path = require("node:path");

const MiB = 1024 * 1024;

// Use the same ranked choices as the menu. Leave live, segmented, unknown-size
// and protected formats to the standard downloader.
function selectTracks(info, choices, type, format) {
    if (info.extractor_key !== "Youtube" || info.is_live || info.is_upcoming) return;
    const formats = info.formats;
    const byId = id => formats.find(f => f.format_id === id);
    const audio = formats.findLast(f => f.vcodec === "none" && f.ext === "m4a" && f.acodec !== "none");
    let tracks;
    if (type === "mp3") {
        tracks = [format ? byId(format) : formats.findLast(f => f.vcodec === "none" && f.acodec !== "none")];
    } else {
        const limit = /^max-(\d+)$/.exec(format);
        const id = !format || limit ? choices.video.find(v => v.height <= Number(limit?.[1] || Infinity))?.id : format;
        const video = byId(id);
        if (!video || video.ext !== "mp4" || (limit && video.height > Number(limit[1]))) return;
        tracks = video.acodec === "none" ? [video, audio] : [video];
    }
    if (tracks.every(f => f && !f.has_drm && f.protocol === "https" &&
        Number.isSafeInteger(f.filesize) && f.filesize > 0 &&
        /^https:\/\/[\w.-]+\.googlevideo\.com\//i.test(f.url))) return tracks;
}

function getRange(track, start, end, signal) {
    return new Promise((resolve, reject) => {
        const headers = { ...track.http_headers, "Accept-Encoding": "identity", Range: "bytes=" + start + "-" + end };
        const request = https.get(track.url, { headers, signal }, resolve);
        request.on("error", reject);
        request.setTimeout(10000, () => request.destroy(new Error("Media connection timed out.")));
    });
}

// All connections share one queue, including separate audio and video files.
// Always validate the response before writing any bytes at its requested offset.
async function transfer(tracks, dir, signal, report, request = getRange) {
    const total = tracks.reduce((sum, f) => sum + f.filesize, 0);
    const files = [];
    const inputs = [];
    const stop = new AbortController();
    const group = AbortSignal.any([signal, stop.signal]);
    let bytes = 0, last = 0, sample = Date.now(), previous = 0, speed = 0;
    function progress(n) {
        bytes += n;
        const now = Date.now();
        if (now - last < 250 && bytes !== total) return;
        last = now;
        if (now - sample >= 700) {
            speed = (bytes - previous) * 1000 / (now - sample);
            sample = now;
            previous = bytes;
        }
        const remaining = speed ? Math.ceil((total - bytes) / speed) : 0;
        report({
            percent: bytes * 100 / total,
            bytes,
            speed: speed ? (speed / MiB).toFixed(2) + " MiB/s" : "",
            eta: remaining ? Math.floor(remaining / 60) + ":" + String(remaining % 60).padStart(2, "0") : ""
        });
    }

    async function worker() {
        while (true) {
            group.throwIfAborted();
            const file = files.find(f => f.next < f.track.filesize);
            if (!file) return;
            const { track, handle, next: start } = file;
            const end = Math.min(start + 2 * MiB, track.filesize) - 1;
            file.next = end + 1;
            let offset = start;
            for (let attempt = 0; offset <= end; attempt++) {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 10000);
                const partSignal = AbortSignal.any([group, controller.signal]);
                let response;
                try {
                    response = await request(track, offset, end, partSignal);
                    clearTimeout(timer);
                    const expected = "bytes " + offset + "-" + end + "/" + track.filesize;
                    if (response.statusCode !== 206 || response.headers["content-range"] !== expected) {
                        throw new Error("Server did not confirm the requested range.");
                    }
                    for await (const chunk of response) {
                        group.throwIfAborted();
                        if (offset + chunk.length > end + 1) throw new Error("Oversized response.");
                        const { bytesWritten } = await handle.write(chunk, 0, chunk.length, offset);
                        if (bytesWritten !== chunk.length) throw new Error("Incomplete disk write.");
                        offset += bytesWritten;
                        progress(bytesWritten);
                    }
                    if (offset <= end) throw new Error("Incomplete range.");
                } catch (error) {
                    if (attempt || group.aborted || (response && response.statusCode !== 206) ||
                        error.code === "ENOSPC" || offset > end) throw error;
                } finally {
                    clearTimeout(timer);
                    response?.destroy();
                }
            }
        }
    }

    try {
        for (const [index, track] of tracks.entries()) {
            const input = path.join(dir, index + ".part");
            files.push({ track, next: 0, handle: await fs.open(input, "wx") });
            inputs.push(input);
        }
        const workers = Array.from({ length: 4 }, worker);
        try {
            await Promise.all(workers);
        } finally {
            stop.abort();
            await Promise.allSettled(workers);
        }
        if (bytes !== total) throw new Error("Incomplete transfer.");
        return inputs;
    } finally {
        await Promise.all(files.map(f => f.handle.close()));
    }
}

module.exports = { selectTracks, transfer };
