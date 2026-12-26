<p align="center">
  <img src="assets/icon.png" alt="" width="112">
</p>

<h1 align="center">VidWerk 3</h1>

<p align="center">Save videos as MP4 or extract audio as MP3 on macOS and Windows.</p>

<p align="center">
  <a href="https://github.com/sishanhewa/VidWerk-Local-Video-Downloader/releases">Releases</a> ·
  <a href="#run-version-3-from-source">Run from source</a> ·
  <a href="#troubleshooting">Troubleshooting</a> ·
  <a href="LICENSE">MIT license</a>
</p>

<p align="center">
  <img src="assets/screenshots/vidwerk-3.png" width="48%" alt="VidWerk 3 in light mode with MP4 selected and Downloads as the destination">
  <img src="assets/screenshots/vidwerk-3-dark.png" width="48%" alt="VidWerk 3 in dark mode with video, audio and quality controls">
</p>

## Get VidWerk

**Version 3.0.1 is available from source on `main`.** The latest published installer at the time of this update is [v2.1.5](https://github.com/sishanhewa/VidWerk-Local-Video-Downloader/releases/tag/v2.1.5). Check the [Releases page](https://github.com/sishanhewa/VidWerk-Local-Video-Downloader/releases) for newer builds.

- **Mac** — Choose the `arm64.dmg` file for Apple silicon or the `x64.dmg` file for Intel. Open the disk image and drag VidWerk to Applications.
- **Windows** — Open the VidWerk setup executable and choose an installation folder.

## Download a video or audio track

1. Copy a video link and click **Paste**. Press **⌘L** on Mac or **Ctrl+L** on Windows to focus the link field.
2. Choose **Video MP4** or **Audio MP3**. Keep **Best available** or choose a resolution limit before the format check finishes. Once the link loads, you can select a specific stream.
3. Click the folder beside **Save to** to change the destination for this session. VidWerk starts in Downloads.
4. Click **Download**. Watch the transfer speed and time remaining, or click **Cancel** to stop. Use **Show in Finder** or **Show in Folder** to locate the finished file.

Open **Supported sites** to search the list of extractors. Availability depends on the site and the individual video.

## What changed in version 3

- A single window groups the format, quality and destination controls. The interface follows your system’s light or dark appearance.
- A link preview shows the title and duration. You can start downloading while VidWerk checks for more quality options.
- Clicking **Download** keeps the current lookup running. Recent results stay in memory for three minutes.
- For compatible YouTube files, VidWerk requests up to four parts in parallel and checks their byte ranges before combining the tracks. If the server declines range requests, VidWerk retries with the standard downloader. Segmented streams can use up to six parallel requests.
- The progress display distinguishes stream lookup, connection, transfer and conversion. A stalled lookup stops after 40 seconds. Download speed depends on the connection and the media server.
- The Apple silicon build includes native FFmpeg and FFprobe. The downloader and its JavaScript runtime ship with the app.
- Each launch uses an available loopback port. A download reports success after VidWerk saves a nonempty file in the selected folder.

## Run version 3 from source

Use Git, Node.js 22 with npm, curl and tar on macOS or 64-bit Windows. The first run needs an internet connection to fetch the platform tools.

```sh
git clone https://github.com/sishanhewa/VidWerk-Local-Video-Downloader.git
cd VidWerk-Local-Video-Downloader
npm ci
npm run dev
```

The development and packaging commands run [prepare-tools.js](prepare-tools.js). It verifies downloaded archives against pinned SHA-256 checksums and stages the executables in `.cache/tools/`. Packaged apps include the tools for their target platform.

### Build an installer

Run the command for your target on the corresponding operating system. Electron Builder writes the installer to `dist/`.

| Target | Command |
| --- | --- |
| macOS · Apple silicon | `npm run dist:mac:arm` |
| macOS · Intel | `npm run dist:mac:intel` |
| Windows · x64 | `npm run dist:win` |

## Troubleshooting

**The format check is taking a while.** Choose a resolution limit and click **Download** immediately. If the check times out, click **Check again**. Some videos require sign-in or restrict access.

**The download is slow.** Compare the available sizes in **Quality**. A lower resolution often reduces the transfer substantially. Server limits and your network also affect speed. Sizes may be estimates and a separate audio track can increase the final file size.

**The download failed.** Expand **Show details** when available. For a save error, check free space and select a writable folder. If a development build reports a missing tool, run `npm run dev` again to prepare the dependencies.

## Credits

Developed by **Sishan Hewapathirana** · [GitHub](https://github.com/sishanhewa) · [Instagram](https://instagram.com/sishan.a) · [Email](mailto:sishanhewapathirana@gmail.com)

Built with [Electron](https://www.electronjs.org/), [yt-dlp](https://github.com/yt-dlp/yt-dlp), [Node.js](https://nodejs.org/) and [FFmpeg](https://ffmpeg.org/). VidWerk’s source uses the [MIT license](LICENSE). Bundled tools retain their respective licenses.

[Report an issue](https://github.com/sishanhewa/VidWerk-Local-Video-Downloader/issues) or open a pull request to contribute.
