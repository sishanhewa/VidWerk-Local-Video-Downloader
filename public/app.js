const byId = id => document.getElementById(id);
const form = byId("downloadForm");
const url = byId("url");
const quality = byId("quality");
const download = byId("downloadBtn");
const cancel = byId("cancelBtn");
const show = byId("showBtn");
const feedback = byId("feedback");
const progress = byId("progressBar");
const details = feedback.querySelector("details");
const isMac = navigator.platform.startsWith("Mac");

let lookup;
let timer;
let metadata;
let activeJob;
let lastFile;
let busy = false;

for (const icon of document.querySelectorAll("svg")) icon.setAttribute("aria-hidden", "true");
show.textContent = isMac ? "Show in Finder" : "Show in Folder";

async function post(endpoint, body = {}, signal) {
    const response = await fetch("/api/" + endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal
    });
    const data = await response.json();
    if (!data.ok) throw new Error(data.error || "VidWerk could not complete this request.");
    return data;
}

function status(message = "", state = "", diagnostic = "") {
    byId("retryBtn").hidden = true;
    feedback.hidden = !message;
    feedback.dataset.state = state;
    byId("progressText").textContent = message;
    progress.hidden = state !== "progress";
    details.hidden = !diagnostic;
    details.open = false;
    details.querySelector("pre").textContent = diagnostic;
}

function showError(error) {
    const diagnostic = error.message;
    const reason = diagnostic.split("\n").find(line => line.startsWith("ERROR:")) || diagnostic;
    let message = reason.replace(/^ERROR:\s*(?:\[[^\]]+\]\s*)?/, "");
    if (/HTTP Error 404/i.test(reason)) message = "Video not found. Check the link and try again.";
    else if (/unsupported url/i.test(reason)) message = "This link is unsupported. Try a direct video link.";
    else if (/sign in|login required/i.test(reason)) message = "This video requires sign-in. Try a public link.";
    else if (/timed out|resolve host|network is unreachable|failed to fetch/i.test(reason)) {
        message = "Couldn’t connect. Check your connection and try again.";
    } else if (/EACCES|EPERM|ENOSPC/i.test(reason)) {
        message = "Couldn’t save the file. Check available space or choose another folder.";
    } else if (message.length > 175) message = "Couldn’t process this link. Check the details and try again.";
    status(message, "error", message === diagnostic ? "" : diagnostic);
}

function setFolder(folder) {
    byId("folderName").textContent = folder.split(/[\\/]/).filter(Boolean).pop() || folder;
    byId("folderBtn").title = folder;
}

fetch("/api/settings").then(response => response.json()).then(settings => {
    byId("version").textContent = "Version " + settings.version;
    setFolder(settings.folder);
}).catch(showError);

byId("folderBtn").onclick = async () => {
    try {
        const data = await post("folder");
        setFolder(data.folder);
    } catch (error) {
        showError(error);
    }
};

function validLink() {
    const value = url.value.trim();
    return /^https?:\/\//i.test(value) && URL.canParse(value);
}

function updateChoices(preservePreset = false) {
    const video = form.elements.type.value === "mp4";
    const options = video ? metadata?.video : metadata?.audio;
    const previous = preservePreset ? quality.value : "";
    quality.replaceChildren(new Option("Best available", ""));
    if (video && validLink()) {
        for (const height of [2160, 1440, 1080, 720, 480, 360]) {
            const value = "max-" + height;
            if (!options?.length || previous === value) {
                quality.add(new Option(`Up to ${height}p`, value));
            }
        }
    }
    for (const format of options || []) {
        const option = new Option(format.label, format.id);
        option.dataset.hasAudio = String(Boolean(format.hasAudio));
        quality.add(option);
    }
    if (previous) quality.value = previous;
    quality.disabled = quality.length === 1;
}

function duration(seconds) {
    if (!seconds) return "";
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    const remainder = String(Math.floor(seconds % 60)).padStart(2, "0");
    return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${remainder}` : `${minutes}:${remainder}`;
}

async function lookupFormats() {
    const request = new AbortController();
    lookup = request;
    status("Checking available formats…", "lookup");
    const hint = setTimeout(() => {
        if (!busy && lookup === request) status("Still checking formats. You can start the download now.", "lookup");
    }, 4500);
    try {
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(42000)]);
        const data = await post("formats", { url: url.value.trim() }, signal);
        if (request.signal.aborted || busy) return;
        metadata = data;
        byId("mediaTitle").textContent = data.title;
        byId("mediaTitle").title = data.title;
        byId("duration").textContent = duration(data.duration);
        byId("media").hidden = !data.title;
        status();
    } catch (error) {
        if (request.signal.aborted || busy) return;
        if (error.name === "TimeoutError") {
            status("Format check timed out. Choose a preset or try again.", "error");
        } else {
            showError(error);
        }
        byId("retryBtn").hidden = false;
    } finally {
        clearTimeout(hint);
        if (lookup === request) {
            lookup = undefined;
            updateChoices(true);
        }
    }
}

function stopLookup() {
    clearTimeout(timer);
    lookup?.abort();
    lookup = undefined;
}

function linkChanged() {
    stopLookup();
    metadata = undefined;
    show.hidden = true;
    byId("media").hidden = true;
    byId("clearBtn").hidden = !url.value;
    status();
    updateChoices();
    if (validLink()) timer = setTimeout(lookupFormats, 450);
}

url.addEventListener("input", linkChanged);
byId("retryBtn").onclick = lookupFormats;
form.elements.type.forEach(radio => radio.addEventListener("change", () => updateChoices()));
byId("clearBtn").onclick = () => {
    url.value = "";
    linkChanged();
    url.focus();
};
byId("pasteBtn").onclick = async () => {
    try {
        const text = (await navigator.clipboard.readText()).trim();
        if (!text) return status("Copy a video link first.");
        url.value = text;
        linkChanged();
        if (!validLink()) status("Paste a complete HTTP or HTTPS link.", "error");
    } catch {
        url.focus();
        status(`Press ${isMac ? "⌘V" : "Ctrl+V"} to paste the link.`);
    }
};

function setBusy(value) {
    busy = value;
    for (const element of [download, url, byId("pasteBtn"), byId("clearBtn"), byId("options")]) {
        element.disabled = value;
    }
    download.querySelector("span").textContent = value ? "Downloading…" : "Download";
    cancel.hidden = true;
    cancel.disabled = false;
}

function followJob(jobId) {
    activeJob = jobId;
    cancel.hidden = false;
    const events = new EventSource("/api/progress/" + jobId);
    let waiting, started;
    const clock = setInterval(() => {
        if (waiting && !cancel.disabled) {
            const elapsed = Math.floor((Date.now() - started) / 1000);
            status(waiting + "  ·  " + elapsed + "s", "progress");
        }
    }, 1000);
    function finish() {
        clearInterval(clock);
        events.close();
        activeJob = undefined;
        setBusy(false);
    }
    events.onmessage = event => {
        const data = JSON.parse(event.data);
        if (data.type === "progress") {
            waiting = data.message;
            started = Date.now();
            if (data.percent > 0) progress.value = data.percent;
            else progress.removeAttribute("value");
            const bytes = data.bytes < 1048576 ? Math.ceil(data.bytes / 1024) + " KiB"
                : (data.bytes / 1048576).toFixed(1) + " MiB";
            const amount = data.percent >= 0.1 ? data.percent.toFixed(1) + "%" : data.bytes ? bytes : "Connecting…";
            const info = [data.message || amount, data.speed];
            if (data.eta) info.push(data.eta + " left");
            status(info.filter(Boolean).join("  ·  "), "progress");
            return;
        }
        finish();
        if (data.type === "done") {
            lastFile = data.filePath;
            show.hidden = false;
            status("Saved to " + byId("folderName").textContent, "success");
        } else if (data.type === "cancelled") {
            status("Download cancelled.");
        } else {
            showError(new Error(data.message || "Download failed. Try again."));
        }
    };
    events.onerror = () => {
        if (events.readyState === EventSource.CONNECTING) {
            waiting = undefined;
            status("Reconnecting to download…", "progress");
            return;
        }
        finish();
        status("Lost the download status. Check the destination folder.", "error");
    };
}

form.onsubmit = async event => {
    event.preventDefault();
    if (busy) return;
    if (!validLink()) {
        url.focus();
        return status("Enter a complete HTTP or HTTPS video link.", "error");
    }
    clearTimeout(timer);
    const request = {
        url: url.value.trim(),
        type: form.elements.type.value,
        format: quality.value,
        hasAudio: quality.selectedOptions[0]?.dataset.hasAudio === "true"
    };
    setBusy(true);
    show.hidden = true;
    progress.removeAttribute("value");
    status("Preparing download…", "progress");
    try {
        const data = await post("download", request);
        stopLookup();
        followJob(data.jobId);
    } catch (error) {
        setBusy(false);
        showError(error);
    }
};

cancel.onclick = async () => {
    const id = activeJob;
    cancel.disabled = true;
    status("Cancelling…");
    try {
        await post("cancel/" + id);
    } catch (error) {
        if (activeJob === id) {
            cancel.disabled = false;
            showError(error);
        }
    }
};
show.onclick = () => post("reveal", { filePath: lastFile }).catch(showError);

let sites;
const search = byId("siteSearch");
function renderSites() {
    const query = search.value.trim().toLowerCase();
    const matches = sites.filter(site => site.toLowerCase().includes(query));
    byId("sitesList").replaceChildren(...(matches.length ? matches : ["No matching sites"]).map(site => {
        const li = document.createElement("li");
        li.textContent = site;
        return li;
    }));
    byId("sitesList").scrollTop = 0;
}
byId("sitesBtn").onclick = async () => {
    search.value = "";
    byId("sites").showModal();
    if (!sites) {
        try {
            const response = await fetch("sites.md");
            if (!response.ok) throw new Error();
            const lines = (await response.text()).split("\n");
            sites = lines.filter(line => !line.includes("Currently broken"))
                .map(line => line.match(/\*\*([^*]+)\*\*/)?.[1]).filter(Boolean);
        } catch {
            byId("sitesList").textContent = "Couldn’t load the list. Close and try again.";
            return;
        }
    }
    renderSites();
};
search.oninput = () => { if (sites) renderSites(); };
byId("aboutBtn").onclick = () => byId("about").showModal();
document.addEventListener("keydown", event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "l" && !busy && !document.querySelector("dialog[open]")) {
        event.preventDefault();
        url.focus();
        url.select();
    }
});
