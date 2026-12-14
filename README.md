# SynkSrch — Silo Federated Search

**SynkSrch** is a lightweight userscript that brings **[Silo](https://siloserver.org/)** cross-server search to **Silo Web**. When you search for a movie or show on your own Silo server, SynkSrch searches your friends' Silo servers in parallel and injects a native **Other Silo Servers** poster row right into your search results—**with zero API keys or server-side plugins required**.

<img width="3072" height="1917" alt="image" src="https://github.com/user-attachments/assets/dbed118b-06cd-471a-a420-ffac05b049a1" />

---

## Features

* **Zero API Keys Required:** Passively reuses your existing signed-in Silo Web browser sessions—friends don't need to generate or share API keys
* **Native Catalog Integration:** Renders an **Other Silo Servers** section between *Best matches* and *Not in your library*, automatically matching Silo's poster dimensions, corner radius, and typography
* **Playable Copies Only:** Filters out unowned "Request to add" items so you only see titles actually available to stream on remote servers
* **Rich Hover Info Cards:** Hover over any remote poster to view its synopsis, genres, IMDb rating, content rating, runtime, and video/audio codec specs (e.g., `1080P · H264 · EAC3 5.1`)
* **One-Click Deep Linking:** Clicking any remote poster opens that title directly on the friend's Silo server in a new tab
* **In-Page Server Manager:** Add, rename, or remove friend servers anytime via the **`⚙ Servers`** button

---

## Browser & Extension Setup

SynkSrch runs inside a standard browser userscript manager. Follow the instructions for your browser below:

### Chrome / Edge / Brave / Opera / Vivaldi (Chromium)
1. Install **[Tampermonkey](https://www.tampermonkey.net/)** (or **[Violentmonkey](https://violentmonkey.github.io/)**) from the Chrome Web Store
2. **Important (Chrome Manifest V3):** Open `chrome://extensions` (or `edge://extensions`), toggle **Developer mode** ON in the top-right corner, click **Details** on Tampermonkey, and ensure **Allow User Scripts** is enabled
3. Click the Tampermonkey extension icon → **Create a new script...**

### Firefox / LibreWolf / Zen Browser
1. Install **[Tampermonkey](https://addons.mozilla.org/firefox/addon/tampermonkey/)** or **[Violentmonkey](https://addons.mozilla.org/firefox/addon/violentmonkey/)** from Firefox Add-ons
2. Click the extension icon → **Create a new script...** (or **`+`** in Violentmonkey)

### Safari (macOS / iOS / iPadOS)
1. Install **[Userscripts](https://apps.apple.com/app/userscripts/id1463298887)** (free & open-source) or **Tampermonkey** from the App Store
2. Enable the extension in **Safari → Settings → Extensions** and grant it permission for **All Websites** (so it can communicate across your Silo server domains)
3. Create a new userscript inside the extension editor

---

## Installation & Configuration

### Step 1: Install the Script
1. Open `synksrch.user.js` from this repository and copy the entire contents
2. Paste it into your userscript manager's editor (replacing any default template code)

### Step 2: Enter Your Server URLs
At the very top of the script, edit the two configuration arrays:

```javascript
// 1. YOUR OWN SILO SERVER URL(S)
//    Add your local LAN IP/port and/or your Remote Access URL (reverse proxy).
const MY_LOCAL_SERVER_URLS = [
  '[http://192.168.1.100:8090](http://192.168.1.100:8090)',
  '[https://silo.yourdomain.com](https://silo.yourdomain.com)'
];

// 2. REMOTE / FRIEND SILO SERVERS
//    Add each friend's Silo server you have a login for.
const REMOTE_FRIEND_SERVERS = [
  { name: 'FriendSilo', url: '[https://friend-silo.example.com](https://friend-silo.example.com)' }
];
