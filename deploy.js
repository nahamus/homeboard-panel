// HomeBoard Control: install the TV app from the panel (loaded by deploy.html).
//
// What it does, all in this browser:
//   1. Reads the latest HomeBoard code from GitHub (main of the private repo) with the panel's
//      sign-in token: the same files package.ps1 packs (manifest, source, components, config,
//      images, fonts).
//   2. Adds config/config.local.json from the TV details saved in this browser (the TV's
//      read-only token, exact location, ZIP) and builds the sideload zip.
//   3. Sends it straight to the TV's developer installer (http://<tv>/plugin_install) as a
//      background request. The browser asks, the first time, to allow this site to reach devices on
//      your local network (Chrome/Edge "Local Network Access"), then for the developer password in
//      its own sign-in box: this page never sees it, and nothing stores it. The TV's reply can't be
//      read from here (it sends no CORS headers), so the TV restarting HomeBoard is the confirmation.
//   4. By hand, if that's blocked: download the zip and pick it again (so the browser sends a file
//      from disk: after its "form is not secure" warning it re-reads the upload, and a file that
//      only lived in the page arrives empty), then post it to the installer in a new tab.
//
// The TV details (IP, token, location) live only in this browser's localStorage, written by the
// panel's TV card (app.js). Nothing here is sent anywhere but GitHub (to read the code) and the
// TV itself; the TV address must be a private (home network) IPv4 address.
if (window.top !== window.self) { document.body.replaceChildren(); throw new Error("HomeBoard Control can't run in a frame"); }

const REPO = "nahamus/homeboard-data", BRANCH = "main", BOARD_PATH = "board.json";
const TOKEN_KEY = "homeboard.token", TV_KEY = "homeboard.tv";
const INCLUDE = ["manifest", "source/", "components/", "config/", "images/", "fonts/"];   // as package.ps1

const $ = (id) => document.getElementById(id);
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } } };

// Same checks as the panel's TV card (app.js): a private IPv4 address, a plausible token.
function privateIp(v) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(v || "").trim());
  if (!m) return "";
  const o = m.slice(1).map(Number);
  if (o.some((n) => n > 255)) return "";
  const ok = o[0] === 10 || (o[0] === 192 && o[1] === 168) || (o[0] === 172 && o[1] >= 16 && o[1] <= 31);
  return ok ? o.join(".") : "";
}
// A fine-grained token only (github_pat_): a classic one reaches every repo you can.
const goodToken = (t) => /^github_pat_[A-Za-z0-9_]{20,250}$/.test(String(t || ""));

// deploy.html's own policy allows http: (the TV's address isn't known in advance). Narrow it to this
// TV's address alone, before any request: a second policy only ever tightens the first.
{
  let saved = null; try { saved = JSON.parse(store.get(TV_KEY) || "null"); } catch {}
  const ip = saved && privateIp(saved.ip);
  const meta = document.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = ip ? `connect-src https://api.github.com http://${ip}; form-action http://${ip}` : "connect-src https://api.github.com; form-action 'none'";
  document.head.append(meta);
}

function step(text, cls = "") {
  const li = document.createElement("li");
  li.textContent = text;
  if (cls) li.className = cls;
  $("steps").append(li);
  return li;
}
function fail(text) { step(text, "err"); $("again").hidden = false; }

async function gh(path, token, accept = "application/vnd.github+json") {
  const r = await fetch(`https://api.github.com/repos/${REPO}/${path}`, {
    cache: "no-store", headers: { Authorization: "Bearer " + token, Accept: accept, "X-GitHub-Api-Version": "2022-11-28" } });
  if (!r.ok) { const e = new Error(`GitHub said ${r.status} for ${path.split("?")[0]}`); e.status = r.status; throw e; }
  return r;
}

// ---------- zip writer (deflate where the browser has CompressionStream, else stored) ----------
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(bytes) { let c = 0xFFFFFFFF; for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
async function deflateRaw(bytes) {
  if (typeof CompressionStream === "undefined") return null;
  const out = new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw")));
  return new Uint8Array(await out.arrayBuffer());
}
async function buildZip(files) {   // files: [{ name, bytes }]
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const enc = new TextEncoder(), parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.bytes);
    // Images and fonts are already compressed: store them; deflate text only when it helps
    const packed = /\.(png|jpe?g|webp|gif)$/i.test(f.name) ? null : await deflateRaw(f.bytes);
    const useDeflate = packed && packed.length < f.bytes.length;
    const data = useDeflate ? packed : f.bytes, method = useDeflate ? 8 : 0;
    const head = new DataView(new ArrayBuffer(30));
    [[0, 0x04034b50, 4], [4, 20, 2], [6, 0x0800, 2], [8, method, 2], [10, dosTime, 2], [12, dosDate, 2],
     [14, crc, 4], [18, data.length, 4], [22, f.bytes.length, 4], [26, name.length, 2], [28, 0, 2]]
      .forEach(([o, v, n]) => (n === 4 ? head.setUint32(o, v, true) : head.setUint16(o, v, true)));
    parts.push(new Uint8Array(head.buffer), name, data);
    const cd = new DataView(new ArrayBuffer(46));
    [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [8, 0x0800, 2], [10, method, 2], [12, dosTime, 2], [14, dosDate, 2],
     [16, crc, 4], [20, data.length, 4], [24, f.bytes.length, 4], [28, name.length, 2], [30, 0, 2], [32, 0, 2],
     [34, 0, 2], [36, 0, 2], [38, 0, 4], [42, offset, 4]]
      .forEach(([o, v, n]) => (n === 4 ? cd.setUint32(o, v, true) : cd.setUint16(o, v, true)));
    central.push(new Uint8Array(cd.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const cdSize = central.reduce((s, p) => s + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  [[0, 0x06054b50, 4], [4, 0, 2], [6, 0, 2], [8, files.length, 2], [10, files.length, 2], [12, cdSize, 4], [16, offset, 4], [20, 0, 2]]
    .forEach(([o, v, n]) => (n === 4 ? end.setUint32(o, v, true) : end.setUint16(o, v, true)));
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: "application/zip" });
}

// The TV's private config, the same shape as config/config.local.json
function localConfig(tv) {
  const cfg = { board: { token: tv.token } };
  const loc = {};
  if (tv.latitude !== "" && Number.isFinite(+tv.latitude)) loc.latitude = +tv.latitude;
  if (tv.longitude !== "" && Number.isFinite(+tv.longitude)) loc.longitude = +tv.longitude;
  if (/^\d{5}$/.test(tv.zip || "")) loc.zip = tv.zip;
  if (Object.keys(loc).length) cfg.location = loc;
  return JSON.stringify(cfg, null, 2) + "\n";
}

let zipBlob = null, zipUrl = "", zipHash = "";
const sha256 = async (blob) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()))].map((b) => b.toString(16).padStart(2, "0")).join("");

async function prepare() {
  $("steps").replaceChildren(); $("ready").hidden = true; $("again").hidden = true;
  const token = store.get(TOKEN_KEY);
  let tv = null; try { tv = JSON.parse(store.get(TV_KEY) || "null"); } catch {}
  if (!token) return fail("Sign in to the control panel first.");
  const ip = tv && privateIp(tv.ip);
  if (!ip) return fail("Add your TV in the control panel first (Account › TV).");
  if (!goodToken(tv.token)) return fail("The TV needs a fine-grained read-only token (github_pat_…): set it with Edit under Account › TV in the panel.");
  $("tvName").textContent = ip;

  try {
    const commit = await (await gh(`commits/${BRANCH}`, token)).json();
    const when = new Date(commit.commit.committer.date).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    step(`Latest version: ${commit.commit.message.split("\n")[0]} (${commit.sha.slice(0, 7)}, ${when})`, "ok");

    // The last commit that changed TV code. The panel's own saves only touch board.json, so a code
    // change you don't recognise here (say, pushed with a stolen panel token) stands out before it
    // reaches the TV.
    const last = (await Promise.all(INCLUDE.map((p) => gh(`commits?sha=${commit.sha}&per_page=1&path=${encodeURIComponent(p.replace(/\/$/, ""))}`, token)
      .then((r) => r.json()).then((a) => a[0]).catch(() => null)))).filter(Boolean)
      .sort((a, b) => new Date(b.commit.committer.date) - new Date(a.commit.committer.date))[0];
    if (last) {
      const at = new Date(last.commit.committer.date).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
      step(`Code last changed: ${last.commit.message.split("\n")[0]} (${last.sha.slice(0, 7)}, ${at}). Don't install if you don't recognise it.`, "ok");
    }

    // The TV token has to be able to read board.json, or the TV shows no events (as package.ps1 checks)
    try { await gh(`contents/${BOARD_PATH}`, tv.token); }
    catch (e) { return fail(`The TV token can't read board.json (${e.status || "network error"}). Check it under Account › TV: Contents read-only on ${REPO}, not expired.`); }
    // ...and can't write (a fine-grained token's permissions can be edited after it's made). Nothing is
    // created: a branch at a commit that doesn't exist gets 422 if the token may write, 403 if not.
    const probe = await fetch(`https://api.github.com/repos/${REPO}/git/refs`, { method: "POST", cache: "no-store",
      headers: { Authorization: "Bearer " + tv.token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json" },
      body: JSON.stringify({ ref: "refs/heads/homeboard-write-probe", sha: "0".repeat(40) }) }).catch(() => null);
    if (!probe || probe.status !== 403) return fail(probe && probe.status === 422
      ? "The TV token can write to the repo. Give the TV a read-only token (Contents: Read-only) under Account › TV before installing."
      : "Couldn't confirm the TV token is read-only. Check your connection and try again.");
    step("TV token can read board.json and can't write", "ok");

    const tree = await (await gh(`git/trees/${commit.commit.tree.sha}?recursive=1`, token)).json();
    if (tree.truncated) return fail("GitHub returned a partial file list; use package.ps1 this time.");
    const blobs = tree.tree.filter((t) => t.type === "blob" && INCLUDE.some((p) => (p.endsWith("/") ? t.path.startsWith(p) : t.path === p))
      && t.path !== "config/config.local.json");
    if (!blobs.some((b) => b.path === "manifest")) return fail("No manifest in the repo's main branch.");

    const line = step(`Downloading 0 of ${blobs.length} files…`);
    const files = new Array(blobs.length);
    let next = 0, done = 0;
    async function worker() {
      while (next < blobs.length) {
        const i = next++;
        const r = await gh(`git/blobs/${blobs[i].sha}`, token, "application/vnd.github.raw+json");
        files[i] = { name: blobs[i].path, bytes: new Uint8Array(await r.arrayBuffer()) };
        line.textContent = `Downloading ${++done} of ${blobs.length} files…`;
      }
    }
    await Promise.all(Array.from({ length: 8 }, worker));
    line.textContent = `Downloaded ${blobs.length} files`; line.className = "ok";

    files.push({ name: "config/config.local.json", bytes: new TextEncoder().encode(localConfig(tv)) });
    zipBlob = await buildZip(files);
    zipHash = await sha256(zipBlob);
    $("pick").value = ""; $("install").disabled = true; $("pickMsg").textContent = "";
    if (zipUrl) URL.revokeObjectURL(zipUrl);
    zipUrl = URL.createObjectURL(zipBlob);
    step(`Built the app (${(zipBlob.size / 1024 / 1024).toFixed(1)} MB) with this TV's token and location`, "ok");
    $("download").href = zipUrl;
    $("tvLink").href = `http://${ip}/`; $("tvLink").textContent = `http://${ip}/`;
    $("ready").hidden = false;
    sendDirect();
  } catch (e) {
    fail(e.status === 401 ? "Your panel sign-in has expired: sign in again in the control panel." : `Couldn't get the code: ${e.message}`);
  }
}

// One click: send the zip straight to the TV in the background. The reply is opaque (no CORS on the
// TV), so a cancelled sign-in also "succeeds" here; the TV restarting HomeBoard is the confirmation.
async function sendDirect() {
  let tv = null; try { tv = JSON.parse(store.get(TV_KEY) || "null"); } catch {}
  const ip = tv && privateIp(tv.ip);
  if (!ip || !zipBlob) return;
  $("sendAgain").hidden = true;
  const line = step("Sending to the TV… If the browser asks, allow access to devices on your local network, then sign in as rokudev with your developer password.");
  const fd = new FormData();
  fd.append("mysubmit", "Install");
  fd.append("archive", zipBlob, "HomeBoard.zip");
  try {
    await fetch(`http://${ip}/plugin_install`, { method: "POST", body: fd, mode: "no-cors", credentials: "include",
      cache: "no-store", referrerPolicy: "no-referrer", targetAddressSpace: "local" });
    line.textContent = "Sent to the TV. A new version restarts HomeBoard on the TV within a few seconds; if it's the same as what's installed, the TV keeps it and nothing changes.";
    line.className = "ok";
  } catch {
    line.textContent = "Couldn't reach the TV from this page: local network access was blocked, or this browser doesn't allow it. Try again, or install by hand below.";
    line.className = "err";
    $("manual").open = true;
  }
  $("sendAgain").hidden = false;
}

// The picked file must be the zip built above (not an older download such as "HomeBoard (1).zip").
async function checkPick() {
  const f = $("pick").files[0], msg = $("pickMsg");
  $("install").disabled = true; msg.textContent = ""; msg.className = "pick-msg";
  if (!f) return;
  if (f.size !== zipBlob.size || (await sha256(f)) !== zipHash) {
    msg.textContent = "That isn't the zip just built. Pick the newest download (it may be named HomeBoard (1).zip).";
    msg.className = "pick-msg err"; return;
  }
  msg.textContent = "That's the one."; msg.className = "pick-msg ok";
  $("install").disabled = false; $("install").focus();
}

// Post the picked zip to the TV's developer installer in a new tab, as the Roku's own upload page would.
function install() {
  let tv = null; try { tv = JSON.parse(store.get(TV_KEY) || "null"); } catch {}
  const ip = tv && privateIp(tv.ip);
  if (!ip || !$("pick").files[0] || $("install").disabled) return;
  $("sendForm").action = `http://${ip}/plugin_install`;
  $("sendForm").submit();
  step("Sent to the TV in a new tab: choose Send anyway there, sign in as rokudev, and look for Install Success.", "ok");
  step("Then delete HomeBoard.zip from your Downloads: it holds the TV's token and exact location.", "warn");
}

$("sendAgain").addEventListener("click", sendDirect);
// Drop the built zip (it holds the TV token) as soon as the page goes away
window.addEventListener("pagehide", () => { if (zipUrl) URL.revokeObjectURL(zipUrl); zipUrl = ""; zipBlob = null; });
$("pick").addEventListener("change", checkPick);
$("install").addEventListener("click", install);
$("again").addEventListener("click", prepare);
prepare();
