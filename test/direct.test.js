const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Readable } = require("node:stream");
const { setTimeout: delay } = require("node:timers/promises");
const { mkdtemp, rm, readFile } = require("node:fs/promises");
const { randomBytes } = require("node:crypto");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { selectTracks, transfer } = require("../server/direct");

async function temp(t) {
    const dir = await mkdtemp(join(tmpdir(), "vidwerk-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
}
const base = { protocol: "https", url: "https://media.googlevideo.com/videoplayback", filesize: 10 };
const video = { ...base, format_id: "137", ext: "mp4", height: 1080, vcodec: "avc1", acodec: "none" };
const audio = { ...base, format_id: "140", ext: "m4a", acodec: "mp4a", vcodec: "none" };
const info = { extractor_key: "Youtube", formats: [video, audio] };
const choices = { video: [{ id: "137", height: 1080 }] };

test("1080p uses a video and audio pair and respects unsupported formats", () => {
    assert.deepEqual(selectTracks(info, choices, "mp4", "max-1080"), [video, audio]);
    assert.deepEqual(selectTracks(info, choices, "mp3", ""), [audio]);
    assert.equal(selectTracks(info, choices, "mp4", "max-720"), undefined);
    for (const override of [{ filesize: null }, { has_drm: true }, { protocol: "m3u8_native" },
        { url: "https://media.googlevideo.com.example.org/video" }]) {
        const changed = { ...info, formats: [{ ...video, ...override }, audio] };
        assert.equal(selectTracks(changed, choices, "mp4", "137"), undefined);
    }
});

test("out-of-order parts and a short read produce identical files and monotone progress", async t => {
    const dir = await temp(t);
    const tracks = [randomBytes(12 * 1024 * 1024 + 5), randomBytes(45000)].map(
        data => ({ data, filesize: data.length }));
    let active = 0, peak = 0, last = 0, retried = false;
    async function request(track, start, end) {
        peak = Math.max(++active, peak);
        await delay(start ? 5 : 25);
        active--;
        if (start === 100) retried = true;
        const short = track === tracks[0] && !start;
        const stream = Readable.from([track.data.subarray(start, short ? 100 : end + 1)]);
        stream.statusCode = 206;
        stream.headers = { "content-range": "bytes " + start + "-" + end + "/" + track.filesize };
        return stream;
    }
    const inputs = await transfer(tracks, dir, new AbortController().signal, p => {
        assert(p.percent >= last && p.percent <= 100);
        last = p.percent;
    }, request);
    assert.equal(peak, 4);
    assert.equal(last, 100);
    assert(retried);
    for (const [index, input] of inputs.entries()) assert((await readFile(input)).equals(tracks[index].data));
});

test("a server ignoring the range cannot publish a corrupt file", async t => {
    const dir = await temp(t);
    const request = async () => Object.assign(Readable.from([]), { statusCode: 200 });
    await assert.rejects(transfer([video], dir, new AbortController().signal, assert.fail, request), /range/);
});

test("cancel stops requests in progress", async t => {
    const dir = await temp(t);
    const controller = new AbortController();
    const request = async (track, start, end, signal) => {
        setImmediate(() => controller.abort());
        await delay(1000, null, { signal });
    };
    await assert.rejects(transfer([video], dir, controller.signal, assert.fail, request), { name: "AbortError" });
});
