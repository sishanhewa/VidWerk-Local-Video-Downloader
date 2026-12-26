// Stage one platform's dependencies outside the ASAR. Both dev and installer builds use this path.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { gunzipSync } = require("node:zlib");
const { Arch } = require("electron-builder");

const cache = path.join(__dirname, ".cache");
const nodeVersion = "v22.24.0";
const nodeChecksums = {
    "darwin-arm64": "f9ae3f7a1f6b2824904a30a5c9bb0b9cd9ef0d8fbc1f1c9545adaa5bc8f071b8",
    "darwin-x64": "69056ebc84cffca68420333923a49f5add99040b42d3245d72d55f21b0f09322",
    "win-x64": "4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366"
};

function verifiedAsset(url, expected) {
    const target = path.join(cache, path.basename(url));
    const valid = () => fs.existsSync(target) &&
        createHash("sha256").update(fs.readFileSync(target)).digest("hex") === expected;
    if (!valid()) {
        console.log("Fetching", url);
        execFileSync("curl", ["-fsSL", "--retry", "3", "--connect-timeout", "20", "--max-time", "300", url, "-o", target]);
        if (!valid()) throw new Error(`Checksum mismatch for ${url}`);
    }
    return target;
}

function prepare(platform, arch) {
    const win = platform === "win32";
    const target = `${win ? "win" : platform}-${arch}`;
    if (!nodeChecksums[target]) throw new Error(`Unsupported VidWerk target: ${target}`);
    const dest = path.join(cache, "tools", target);
    fs.mkdirSync(dest, { recursive: true });
    const ext = win ? ".exe" : "";
    const downloader = win ? "yt-dlp.exe" : "yt-dlp_macos.zip";
    const source = verifiedAsset(
        `https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.12/${downloader}`,
        win ? "4ecf269cf8d492df9a1e5c8b52658a2b531bb18cb7739045229707fa3d8c76b6"
            : "29148ce37b511c90c7df1972b0c42746b20eef22dfc307224a1364ca3b5e1991"
    );
    if (win) {
        fs.copyFileSync(source, path.join(dest, "yt-dlp.exe"));
    } else {
        // The one-file macOS executable unpacks Python on every lookup and download.
        execFileSync("tar", ["-xf", source, "-C", dest]);
        fs.renameSync(path.join(dest, "yt-dlp_macos"), path.join(dest, "yt-dlp"));
    }

    const folder = `node-${nodeVersion}-${target}`;
    const archive = verifiedAsset(
        `https://nodejs.org/dist/${nodeVersion}/${folder}.${win ? "zip" : "tar.xz"}`,
        nodeChecksums[target]
    );
    const nodeFile = win ? "node.exe" : "bin/node";
    execFileSync("tar", ["-xf", archive, "-C", cache, `${folder}/${nodeFile}`, `${folder}/LICENSE`]);
    fs.copyFileSync(path.join(cache, folder, nodeFile), path.join(dest, "node" + ext));
    fs.copyFileSync(path.join(cache, folder, "LICENSE"), path.join(dest, "node.LICENSE"));

    if (target === "darwin-arm64") {
        const release = "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/";
        const ffmpeg = verifiedAsset(release + "ffmpeg-darwin-arm64.gz",
            "8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa");
        fs.writeFileSync(path.join(dest, "ffmpeg"), gunzipSync(fs.readFileSync(ffmpeg)));
        const ffprobe = verifiedAsset(release + "ffprobe-darwin-arm64.gz",
            "d986a8ec7b030899fe66a8a288ed809a3543338705a3ce178cfb85869c5d80be");
        fs.writeFileSync(path.join(dest, "ffprobe"), gunzipSync(fs.readFileSync(ffprobe)), { mode: 0o755 });
        const license = verifiedAsset(release + "darwin-arm64.LICENSE",
            "cb48bf09a11f5fb576cddb0431c8f5ed0a60157a9ec942adffc13907cbe083f2");
        const readme = verifiedAsset(release + "darwin-arm64.README",
            "05ba4b92c96605434b1aaae3eedf5a2c280c9607bf78ffca9a5b536d9af2dc6a");
        fs.copyFileSync(license, path.join(dest, "ffmpeg.LICENSE"));
        fs.copyFileSync(readme, path.join(dest, "ffmpeg.README"));
    } else {
        const ffmpeg = win ? "win/ffmpeg.exe" : "mac/ffmpeg_macos";
        fs.copyFileSync(path.join(__dirname, "bin", ffmpeg), path.join(dest, "ffmpeg" + ext));
    }
    if (!win) {
        for (const name of ["yt-dlp", "ffmpeg", "node"]) fs.chmodSync(path.join(dest, name), 0o755);
    }
}

if (require.main === module) prepare(process.platform, process.arch);
module.exports = async context => prepare(context.electronPlatformName, Arch[context.arch]);
