const { app, BrowserWindow, dialog, shell } = require("electron");
app.setName("VidWerk");
const path = require("path");
const api = require("./server/api");

let serverUrl;
let mainWindow = null;

function startServer() {
    return new Promise((resolve, reject) => {
        const server = api.listen(0, "127.0.0.1", () => {
            serverUrl = `http://127.0.0.1:${server.address().port}`;
            resolve();
        });
        server.once("error", reject);
    });
}

function openExternal(url) {
    if (/^(https?:\/\/|mailto:)/i.test(url)) shell.openExternal(url).catch(console.error);
}

async function createMainWindow() {
    mainWindow = new BrowserWindow({
        width: 770,
        height: 680,
        minWidth: 460,
        minHeight: 550,
        titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
        show: false,
        title: "VidWerk",
        autoHideMenuBar: true,
        icon: path.join(__dirname, "assets", "icon.png"),
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true
        }
    });

    // ✅ Open any external links in the user's default browser
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        const isLocal = new URL(url).origin === serverUrl;
        if (!isLocal) {
            openExternal(url);
            return { action: "deny" };
        }
        return { action: "allow" };
    });

    // ✅ Prevent navigation away from app; open external URLs in default browser
    mainWindow.webContents.on("will-navigate", (event, url) => {
        const isLocal = new URL(url).origin === serverUrl;
        if (!isLocal) {
            event.preventDefault();
            openExternal(url);
        }
    });

    mainWindow.once("ready-to-show", () => mainWindow?.show());

    // If user closes window → quit everything
    mainWindow.on("closed", () => {
        mainWindow = null;
        app.quit();
    });

    await mainWindow.loadURL(serverUrl);
}

function reportStartupError(error) {
    // Reloading a window can supersede its first navigation.
    if (error.code === "ERR_ABORTED" && mainWindow) return;
    dialog.showErrorBox("VidWerk could not start", error.message);
    app.quit();
}

// ✅ Single instance (clicking app icon focuses same window)
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
    app.quit();
} else {
    app.on("second-instance", () => {
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
        }
    });

    app.whenReady().then(startServer).then(createMainWindow).catch(reportStartupError);

    app.on("activate", () => {
        if (!serverUrl) return;
        if (!mainWindow) createMainWindow().catch(reportStartupError);
        else {
            mainWindow.show();
            mainWindow.focus();
        }
    });

    app.on("window-all-closed", () => {
        if (process.platform !== "darwin") app.quit();
    });
}
