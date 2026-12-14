import http from "node:http";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, mkdir, writeFile, readdir, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD = path.join(ROOT, "bharath-rea-dashboard.html");
const CAPTURES = path.join(ROOT, "captures");
const REA_ENTRY =
  process.env.REA_ENTRY || "D:\\node\\node_modules\\rea-agents\\scripts\\rea.mjs";
const REQUEST_TIMEOUT_MS = 180000;
const MAX_TOTAL_BODY = 300 * 1024 * 1024;
const MAX_SINGLE_BODY = 25 * 1024 * 1024;

function findChrome() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  return "chrome.exe";
}

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  cors(res);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function normalizeUrl(raw) {
  const value = String(raw || "").trim();
  if (!value) throw new Error("A URL is required.");
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) ? value : "https://" + value;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error("That does not look like a valid URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs can be analyzed.");
  }
  return parsed.toString();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(filePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = await readFile(filePath, "utf8");
      if (text.trim()) return text;
    } catch {
      /* not ready yet */
    }
    await sleep(100);
  }
  throw new Error("Chrome did not expose its debugging port in time.");
}

async function cdpVersion(port) {
  const deadline = Date.now() + 20000;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return await res.json();
      lastError = new Error(`CDP /json/version returned ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await sleep(150);
  }
  throw lastError || new Error("Could not reach the browser debugging endpoint.");
}

async function newTarget(port, url) {
  const res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {
    method: "PUT",
  });
  if (!res.ok) throw new Error(`Could not open a browser tab (${res.status}).`);
  return await res.json();
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.closed = false;
    this.ws.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message || "CDP command failed"));
        else resolve(message.result || {});
      } else if (message.method) {
        const list = this.handlers.get(message.method);
        if (list) for (const fn of list) fn(message.params || {});
      }
    };
    this.ws.onclose = () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error("Browser connection closed."));
      this.pending.clear();
    };
  }

  open() {
    return new Promise((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(new Error("Could not attach to the browser tab."));
    });
  }

  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error("Browser connection closed."));
      const id = ++this.nextId;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

function collectNetwork(cdp) {
  const requests = new Map();
  cdp.on("Network.requestWillBeSent", (p) => {
    requests.set(p.requestId, {
      requestId: p.requestId,
      method: p.request?.method || "",
      url: p.request?.url || "",
      resourceType: p.type || "",
      status: null,
      mimeType: "",
      failed: false,
      errorText: null,
      requestHeaders: p.request?.headers || {},
    });
  });
  cdp.on("Network.responseReceived", (p) => {
    const row = requests.get(p.requestId);
    if (!row) return;
    row.status = p.response?.status ?? null;
    row.mimeType = p.response?.mimeType || "";
    row.resourceType = p.type || row.resourceType;
    row.responseHeaders = p.response?.headers || {};
    row.encodedDataLength = p.response?.encodedDataLength ?? null;
  });
  cdp.on("Network.loadingFailed", (p) => {
    const row = requests.get(p.requestId);
    if (!row) return;
    row.failed = true;
    row.errorText = p.errorText || "failed";
  });
  return requests;
}

const TEXT_MIME = /(?:javascript|ecmascript|json|xml|html|css|text\/|sourcemap|x-javascript)/i;
const SCRIPT_EXT = /\.(?:js|mjs|cjs)(?:$|\?)/i;
const STYLE_EXT = /\.css(?:$|\?)/i;
const MAP_EXT = /\.map(?:$|\?)/i;

function classify(row) {
  const url = row.url || "";
  const mime = (row.mimeType || "").toLowerCase();
  if (SCRIPT_EXT.test(url) || /javascript|ecmascript/.test(mime)) return "script";
  if (STYLE_EXT.test(url) || /text\/css/.test(mime)) return "style";
  if (MAP_EXT.test(url) || /sourcemap|json/.test(mime) && /\.map/.test(url)) return "sourcemap";
  if (/json/.test(mime)) return "json";
  if (/html/.test(mime) || row.resourceType === "Document") return "html";
  if (/font|woff|ttf|otf/.test(mime) || /\.(woff2?|ttf|otf|eot)(?:$|\?)/i.test(url)) return "font";
  if (/image|svg/.test(mime) || /\.(png|jpe?g|gif|svg|webp|avif|ico)(?:$|\?)/i.test(url)) return "image";
  if (/video|audio/.test(mime) || /\.(mp4|webm|mp3|wav)(?:$|\?)/i.test(url)) return "media";
  return "other";
}

function safeName(url, idx, kind) {
  const extByKind = {
    script: ".js",
    style: ".css",
    json: ".json",
    html: ".html",
    sourcemap: ".map",
    font: "",
    image: "",
    media: "",
    other: "",
  };
  let base = "asset";
  try {
    const p = new URL(url);
    const last = p.pathname.split("/").filter(Boolean).pop();
    if (last) base = last;
  } catch {
    /* ignore */
  }
  base = base.replace(/[^\w.\-]+/g, "_").slice(0, 90) || "asset";
  if (!/\.[a-z0-9]{1,8}$/i.test(base)) base += extByKind[kind] || "";
  return `${String(idx).padStart(3, "0")}_${base}`;
}

function dirByKind(kind) {
  switch (kind) {
    case "script": return "scripts";
    case "style": return "styles";
    case "json": return "json";
    case "html": return "html";
    case "sourcemap": return "maps";
    case "font": return "fonts";
    case "image": return "images";
    case "media": return "media";
    default: return "other";
  }
}

async function captureSources(cdp, networkMap) {
  const results = [];
  let totalBytes = 0;
  for (const row of networkMap.values()) {
    if (!row.url || row.url.startsWith("data:") || row.url.startsWith("blob:")) continue;
    let body = null;
    let base64Encoded = false;
    try {
      const got = await cdp.send("Network.getResponseBody", { requestId: row.requestId });
      body = got.body;
      base64Encoded = Boolean(got.base64Encoded);
    } catch {
      body = null;
    }
    let bytes = 0;
    if (body != null) {
      bytes = base64Encoded ? Math.floor((body.length * 3) / 4) : Buffer.byteLength(body, "utf8");
      if (bytes > MAX_SINGLE_BODY) {
        body = null;
        bytes = 0;
      } else if (totalBytes + bytes > MAX_TOTAL_BODY) {
        body = null;
        bytes = 0;
      } else {
        totalBytes += bytes;
      }
    }
    results.push({ ...row, body, base64Encoded, capturedBytes: bytes });
  }
  return results;
}

function extractSourceMapUrl(text) {
  if (!text) return null;
  const m = /\/\/[#@]\s*sourceMappingURL=([^\s'"]+)/.exec(text) || /\/\*[#@]\s*sourceMappingURL=([^\s'"*]+)\s*\*\//.exec(text);
  return m ? m[1] : null;
}

async function recoverSourceMaps(captured, outDir, stats) {
  const mapByUrl = new Map();
  for (const row of captured) {
    if (row.body && !row.base64Encoded) mapByUrl.set(row.url, row.body);
  }
  const recovered = [];
  let idx = 0;
  for (const row of captured) {
    if (classify(row) !== "script" || !row.body || row.base64Encoded) continue;
    const mapRef = extractSourceMapUrl(row.body);
    if (!mapRef) continue;
    let mapUrl;
    try {
      mapUrl = new URL(mapRef, row.url).toString();
    } catch {
      continue;
    }
    let mapText = mapByUrl.get(mapUrl);
    if (!mapText) {
      try {
        const r = await fetch(mapUrl, { redirect: "follow" });
        if (r.ok) mapText = await r.text();
      } catch {
        /* ignore */
      }
    }
    if (!mapText) continue;
    let parsed;
    try {
      parsed = JSON.parse(mapText);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed.sources) || !Array.isArray(parsed.sourcesContent)) continue;
    const baseDir = path.join(outDir, "recovered", String(idx).padStart(2, "0"));
    await mkdir(baseDir, { recursive: true });
    const written = [];
    for (let i = 0; i < parsed.sources.length; i += 1) {
      const content = parsed.sourcesContent[i];
      if (typeof content !== "string") continue;
      const rel = "recovered/" + String(idx).padStart(2, "0") + "/" + safeName(parsed.sources[i] || "source.js", i, "script");
      await writeFile(path.join(outDir, rel), content, "utf8");
      written.push({ source: parsed.sources[i], file: rel, bytes: Buffer.byteLength(content, "utf8") });
    }
    if (written.length) {
      recovered.push({ mapUrl, script: row.url, count: written.length, files: written });
      stats.sourceMapsRecovered += 1;
    }
    idx += 1;
  }
  return recovered;
}

const ASSET_EXT = /\.(?:css|js|mjs|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot|map|mp4|webm|mp3|wav|pdf)$/i;

function buildBundleFallback(network, pageOrigin, bundleJson) {
  const sameOriginPaths = new Set();
  const endpoints = [];
  for (const row of network) {
    let parsed;
    try {
      parsed = new URL(row.url);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    const sameOrigin = !pageOrigin || parsed.origin === pageOrigin;
    const isApiType = row.resourceType === "XHR" || row.resourceType === "Fetch";
    if (isApiType) {
      endpoints.push({
        method: row.method,
        url: row.url,
        path: parsed.pathname,
        status: row.status,
        basis: "observed-network",
      });
    }
    if (sameOrigin && (isApiType || !ASSET_EXT.test(parsed.pathname))) {
      sameOriginPaths.add(parsed.pathname);
    }
  }
  const routes = [...sameOriginPaths]
    .filter((p) => p && p !== "/")
    .map((p) => ({ path: p, basis: "observed-network" }));
  if (routes.length === 0 && bundleJson?.routes?.length) return null;
  return { routes, endpoints, derived_from_network: true };
}

async function analyzeWithRea(endpoint, targetId) {
  const baseArgs = ["analyze-web-bundle", endpoint, targetId, "--json"];
  const richArgs = baseArgs.concat([
    "--observation-ms", "500",
    "--total-analysis-timeout-ms", "60000",
    "--analysis-timeout-ms", "30000",
  ]);

  const run = (args) =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        [REA_ENTRY, ...args],
        { timeout: 90000, maxBuffer: 128 * 1024 * 1024, windowsHide: true },
        (error, stdout) => {
          const text = String(stdout || "").trim();
          if (!text) {
            resolve({ ok: false, error: error?.message || "REA returned no output." });
            return;
          }
          try {
            const parsed = JSON.parse(text);
            if (parsed.code) resolve({ ok: false, code: parsed.code, error: parsed.message || parsed.code });
            else resolve({ ok: true, evidence: parsed });
          } catch {
            resolve({ ok: false, error: "REA output was not valid JSON." });
          }
        },
      );
    });

  let result = await run(richArgs);
  if (!result.ok && result.code === "invalid_request") result = await run(baseArgs);
  if (!result.ok) return { ok: false, error: result.error, code: result.code || null };

  const nr = result.evidence.normalized_result || {};
  return {
    ok: true,
    routes: nr.route_inventory?.routes ?? nr.observations?.routes ?? [],
    endpoints: nr.observations?.endpoints ?? [],
    sources: nr.route_inventory?.sources ?? [],
    capture: nr.capture ?? null,
    completeness: nr.completeness ?? nr.route_inventory?.coverage ?? null,
    limitations: nr.limitations ?? [],
    observations: nr.observations ?? null,
    evidence_id: result.evidence.evidence_id ?? null,
  };
}

async function inspectTarget(targetUrl, observeMs) {
  const chromePath = findChrome();
  const profile = await mkdtemp(path.join(os.tmpdir(), "bharath-rea-chrome-"));
  const portFile = path.join(profile, "DevToolsActivePort");
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-component-update",
    "--disable-background-networking",
    "--disable-sync",
    "--mute-audio",
    "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,OptimizationHints",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "about:blank",
  ];
  const child = spawn(chromePath, args, { stdio: "ignore", windowsHide: true });
  let cdp = null;

  try {
    const portText = await waitForFile(portFile, 25000);
    const port = Number(portText.split(/\r?\n/)[0]);
    if (!Number.isFinite(port) || port <= 0) throw new Error("Chrome reported an invalid debugging port.");
    const endpoint = `http://127.0.0.1:${port}`;
    await cdpVersion(port);

    const target = await newTarget(port, "about:blank");
    if (!target.webSocketDebuggerUrl) throw new Error("Chrome did not expose a debuggable page target.");

    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    const networkMap = collectNetwork(cdp);
    await cdp.send("Page.enable");
    await cdp.send("DOM.enable");
    await cdp.send("Network.enable", {
      maxTotalBufferSize: 200 * 1024 * 1024,
      maxResourceBufferSize: 30 * 1024 * 1024,
    });
    await cdp.send("Runtime.enable");

    const failures = [];
    cdp.on("Network.loadingFailed", (p) => {
      if (p.type === "Document") failures.push(p.errorText || "document load failed");
    });

    const loaded = new Promise((resolve) => {
      cdp.on("Page.loadEventFired", () => resolve("load"));
      cdp.on("Page.frameStoppedLoading", () => resolve("load"));
      setTimeout(() => resolve("timeout"), 30000);
    });

    const nav = await cdp.send("Page.navigate", { url: targetUrl });
    if (nav.errorText) throw new Error(`The page failed to load: ${nav.errorText}`);
    await loaded;
    await sleep(Math.max(800, Math.min(Number(observeMs) || 2000, 10000)));

    const evalResult = await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        const meta = [...document.querySelectorAll('meta')].map(m => ({name:m.getAttribute('name'),property:m.getAttribute('property'),httpEquiv:m.getAttribute('http-equiv'),charset:m.getAttribute('charset'),content:(m.getAttribute('content')||'').slice(0,500)})).filter(m => m.name||m.property||m.httpEquiv||m.charset||m.content);
        const links = [...document.querySelectorAll('link[rel]')].map(l => ({rel:l.getAttribute('rel'),href:l.href,as:l.getAttribute('as'),type:l.getAttribute('type')}));
        const forms = [...document.querySelectorAll('form')].map(f => ({action:f.action||'',method:(f.method||'get').toUpperCase(),id:f.id,name:f.name,fields:[...f.querySelectorAll('input,select,textarea,button')].map(i=>({tag:i.tagName.toLowerCase(),name:i.name||'',type:i.type||i.tagName.toLowerCase(),id:i.id||'',placeholder:i.placeholder||'',required:!!i.required}))}));
        const images = [...document.querySelectorAll('img')].map(i => ({src:i.currentSrc||i.src,alt:i.alt||'',width:i.naturalWidth,height:i.naturalHeight}));
        const anchors = [...document.querySelectorAll('a[href]')].map(a => ({href:a.href,text:(a.textContent||'').trim().slice(0,100)})).slice(0,500);
        const inlineScripts = [...document.querySelectorAll('script:not([src])')].map(s => s.textContent||'');
        const inlineStyles = [...document.querySelectorAll('style')].map(s => s.textContent||'');
        return JSON.stringify({
          href: location.href, title: document.title, ready: document.readyState, origin: location.origin,
          html: document.documentElement.outerHTML,
          meta, links, forms, images, anchors,
          inlineScripts: inlineScripts.map(t=>({bytes: t.length, preview: t.slice(0,400)})),
          inlineStyles: inlineStyles.map(t=>({bytes: t.length, preview: t.slice(0,400)})),
          inlineScriptTexts: inlineScripts, inlineStyleTexts: inlineStyles,
        });
      })()`,
      returnByValue: true,
    });
    let pageInfo = {};
    try {
      pageInfo = JSON.parse(evalResult.result?.value || "{}");
    } catch {
      pageInfo = {};
    }

    if (!pageInfo.href || pageInfo.href.startsWith("chrome-error:")) {
      const reason = failures[0] ? ` (${failures[0]})` : "";
      throw new Error(
        `Chrome could not load ${targetUrl}${reason}. The site may block automated browsers, require HTTPS, or be offline.`,
      );
    }

    const sessionId = crypto.randomBytes(6).toString("hex");
    const host = (() => { try { return new URL(pageInfo.href).hostname.replace(/[^\w.-]+/g, "_"); } catch { return "site"; } })();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const outDir = path.join(CAPTURES, `${host}_${stamp}_${sessionId}`);
    await mkdir(outDir, { recursive: true });

    const captured = await captureSources(cdp, networkMap);
    const stats = { requests: captured.length, scripts: 0, styles: 0, images: 0, fonts: 0, json: 0, html: 0, sourceMapsRecovered: 0, totalBytes: 0 };
    const manifest = [];

    await mkdir(path.join(outDir, "rendered"), { recursive: true });
    const renderedHtml = pageInfo.html || "";
    await writeFile(path.join(outDir, "rendered", "page.html"), renderedHtml, "utf8");
    await writeFile(
      path.join(outDir, "inline.js"),
      (pageInfo.inlineScriptTexts || []).map((t, i) => `\n/* ==== inline script ${i + 1} ==== */\n${t}`).join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(outDir, "inline.css"),
      (pageInfo.inlineStyleTexts || []).map((t, i) => `\n/* ==== inline style ${i + 1} ==== */\n${t}`).join("\n"),
      "utf8",
    );

    manifest.push({
      id: "html",
      url: pageInfo.href || targetUrl,
      kind: "html",
      mimeType: "text/html",
      status: 200,
      bytes: Buffer.byteLength(renderedHtml, "utf8"),
      file: "rendered/page.html",
      captured: true,
      base64Encoded: false,
      rendered: true,
      preview: renderedHtml.slice(0, 300),
    });

    await mkdir(path.join(outDir, "inline"), { recursive: true });
    const inlineScriptRows = [];
    for (let i = 0; i < (pageInfo.inlineScriptTexts || []).length; i += 1) {
      const text = pageInfo.inlineScriptTexts[i] || "";
      const rel = `inline/script-${i + 1}.js`;
      const buf = Buffer.from(text, "utf8");
      await writeFile(path.join(outDir, rel.replace(/\//g, path.sep)), buf);
      const row = {
        id: `js${i + 1}`,
        url: `inline://script-${i + 1}`,
        kind: "script",
        mimeType: "text/javascript",
        status: 200,
        bytes: buf.length,
        file: rel,
        captured: true,
        base64Encoded: false,
        inline: true,
        preview: text.slice(0, 300),
      };
      manifest.push(row);
      inlineScriptRows.push({ url: row.url, id: row.id, bytes: row.bytes });
      stats.totalBytes += buf.length;
      stats.scripts += 1;
    }
    const inlineStyleRows = [];
    for (let i = 0; i < (pageInfo.inlineStyleTexts || []).length; i += 1) {
      const text = pageInfo.inlineStyleTexts[i] || "";
      const rel = `inline/style-${i + 1}.css`;
      const buf = Buffer.from(text, "utf8");
      await writeFile(path.join(outDir, rel.replace(/\//g, path.sep)), buf);
      const row = {
        id: `css${i + 1}`,
        url: `inline://style-${i + 1}`,
        kind: "style",
        mimeType: "text/css",
        status: 200,
        bytes: buf.length,
        file: rel,
        captured: true,
        base64Encoded: false,
        inline: true,
        preview: text.slice(0, 300),
      };
      manifest.push(row);
      inlineStyleRows.push({ url: row.url, id: row.id, bytes: row.bytes });
      stats.totalBytes += buf.length;
      stats.styles += 1;
    }

    let idx = 0;
    for (const row of captured) {
      const kind = classify(row);
      if (row.body == null) {
        manifest.push({ id: `r${idx}`, url: row.url, kind, mimeType: row.mimeType, status: row.status, bytes: 0, file: null, captured: false });
        idx += 1;
        continue;
      }
      const buffer = row.base64Encoded ? Buffer.from(row.body, "base64") : Buffer.from(row.body, "utf8");
      const rel = path.join(dirByKind(kind), safeName(row.url, idx, kind));
      const abs = path.join(outDir, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, buffer);
      manifest.push({
        id: `r${idx}`,
        url: row.url,
        kind,
        mimeType: row.mimeType,
        status: row.status,
        bytes: buffer.length,
        file: rel.replace(/\\/g, "/"),
        captured: true,
        base64Encoded: row.base64Encoded,
        preview: !row.base64Encoded ? buffer.toString("utf8", 0, Math.min(buffer.length, 300)) : null,
      });
      stats.totalBytes += buffer.length;
      if (kind === "script") stats.scripts += 1;
      else if (kind === "style") stats.styles += 1;
      else if (kind === "image") stats.images += 1;
      else if (kind === "font") stats.fonts += 1;
      else if (kind === "json") stats.json += 1;
      else if (kind === "html") stats.html += 1;
      idx += 1;
    }

    const recovered = await recoverSourceMaps(captured, outDir, stats);

    const network = captured.map((r) => ({
      method: r.method,
      url: r.url,
      resourceType: r.resourceType,
      status: r.status,
      mimeType: r.mimeType,
      failed: r.failed,
      errorText: r.errorText,
      kind: classify(r),
      bytes: r.capturedBytes || 0,
    }));

    const scriptUrls = [...new Set(
      captured.filter((r) => classify(r) === "script").map((r) => r.url)
    )];
    const styleUrls = [...new Set(
      captured.filter((r) => classify(r) === "style").map((r) => r.url)
    )];

    const bundleInfo = await analyzeWithRea(endpoint, target.id);
    let bundle;
    if (bundleInfo.ok) {
      const fallback = bundleInfo.routes.length ? null : buildBundleFallback(network, pageInfo.origin, bundleInfo);
      bundle = {
        routes: fallback ? fallback.routes : bundleInfo.routes,
        endpoints: fallback ? fallback.endpoints : bundleInfo.endpoints,
        sources: bundleInfo.sources,
        capture: bundleInfo.capture,
        completeness: bundleInfo.completeness,
        limitations: bundleInfo.limitations,
        evidence_id: bundleInfo.evidence_id,
        derived_from_network: Boolean(fallback),
      };
    } else {
      const fallback = buildBundleFallback(network, pageInfo.origin, null);
      bundle = {
        routes: fallback.routes,
        endpoints: fallback.endpoints,
        sources: [],
        capture: null,
        completeness: null,
        limitations: ["Live JavaScript bundle analysis was unavailable; routes and endpoints are derived from observed network traffic."],
        error: bundleInfo.error,
        derived_from_network: true,
      };
    }

    const pageInfoClean = {
      url: pageInfo.href || targetUrl,
      title: pageInfo.title || "",
      origin: pageInfo.origin || "",
      readyState: pageInfo.ready || "",
      htmlLength: (pageInfo.html || "").length,
      network,
      scripts: scriptUrls.map((url) => {
        const hit = manifest.find((m) => m.url === url);
        return { url, id: hit?.id || null, bytes: hit?.bytes || 0 };
      }).concat(inlineScriptRows),
      styles: styleUrls.map((url) => {
        const hit = manifest.find((m) => m.url === url);
        return { url, id: hit?.id || null, bytes: hit?.bytes || 0 };
      }).concat(inlineStyleRows),
      meta: pageInfo.meta || [],
      links: pageInfo.links || [],
      forms: pageInfo.forms || [],
      images: pageInfo.images || [],
      anchors: pageInfo.anchors || [],
      inlineScripts: pageInfo.inlineScripts || [],
      inlineStyles: pageInfo.inlineStyles || [],
    };

    const result = {
      url: pageInfo.href || targetUrl,
      title: pageInfo.title || pageInfo.href || targetUrl,
      inspectedAt: new Date().toISOString(),
      page: pageInfoClean,
      bundle,
      session: { id: sessionId, dir: outDir, manifest: path.join(outDir, "manifest.json") },
      sources: manifest,
      recovered,
      stats,
      meta: {
        endpoint,
        target_id: target.id,
        observe_ms: Number(observeMs) || 2000,
        browser: chromePath,
        documentary_note:
          "Captured from one controlled browser replay: rendered HTML, delivered JS/CSS/asset source, inline code, forms, meta and recovered source-map originals. This is everything the site ships to a browser; server-side code and unreferenced endpoints are not obtainable from a URL.",
      },
    };

    await writeFile(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
    await writeFile(path.join(outDir, "network.json"), JSON.stringify(network, null, 2), "utf8");
    await writeFile(path.join(outDir, "page-info.json"), JSON.stringify({ ...pageInfoClean, html: undefined, inlineScriptTexts: undefined, inlineStyleTexts: undefined }, null, 2), "utf8");
    await writeFile(path.join(outDir, "report.json"), JSON.stringify(result, null, 2), "utf8");
    await writeFile(path.join(outDir, "README.txt"),
      [
        `Capture of ${result.url}`,
        `Taken: ${result.inspectedAt}`,
        "",
        "rendered/page.html  - the page HTML after JavaScript ran",
        "inline.js           - all inline <script> contents",
        "inline.css          - all inline <style> contents",
        "scripts/            - every delivered JavaScript file",
        "styles/             - every delivered CSS file",
        "images/ fonts/ media/ json/ html/",
        "maps/               - source maps as delivered",
        "recovered/          - original sources rebuilt from source maps",
        "network.json        - every request/response with status",
        "manifest.json       - index of every captured file",
        "page-info.json      - meta tags, forms, links, images, anchors",
        "report.json         - the full analysis result",
      ].join("\n"),
      "utf8",
    );

    return result;
  } finally {
    if (cdp) cdp.close();
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    await new Promise((resolve) => {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("exit", resolve);
      killer.on("error", resolve);
      setTimeout(resolve, 4000);
    });
    await sleep(250);
    try {
      await rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch {
      /* profile cleanup is best effort */
    }
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 65536) {
        reject(new Error("Request body is too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function handleAnalyze(req, res) {
  let payload;
  try {
    payload = JSON.parse((await readBody(req)) || "{}");
  } catch (err) {
    sendJson(res, 400, { error: err.message || "Invalid JSON request body." });
    return;
  }

  if (payload.authorized !== true) {
    sendJson(res, 403, {
      error: "You must confirm you own this site or have explicit permission to analyze it.",
    });
    return;
  }

  let targetUrl;
  try {
    targetUrl = normalizeUrl(payload.url);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return;
  }

  const observeMs = Math.max(500, Math.min(Number(payload.observeMs) || 2000, 10000));

  try {
    const result = await inspectTarget(targetUrl, observeMs);
    sendJson(res, 200, result);
  } catch (err) {
    sendJson(res, 502, {
      error: err.message || "Analysis failed.",
      hint: "Check that the site is reachable in a normal browser and that it allows automated visits.",
    });
  }
}

async function findSessionDir(sid) {
  try {
    const entries = await readdir(CAPTURES);
    const hit = entries.find((name) => name.endsWith(`_${sid}`));
    return hit ? path.join(CAPTURES, hit) : null;
  } catch {
    return null;
  }
}

async function handleSource(res, sid, rid) {
  const dir = await findSessionDir(sid);
  if (!dir) return sendJson(res, 404, { error: "Unknown capture session." });
  let manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"));
  } catch {
    return sendJson(res, 404, { error: "Capture manifest is missing." });
  }
  const row = manifest.find((m) => m.id === rid);
  if (!row) return sendJson(res, 404, { error: "Unknown source id." });
  if (!row.file) return sendJson(res, 404, { error: "That resource body was not captured." });
  const abs = path.join(dir, row.file);
  const buf = await readFile(abs);
  const isText = !row.base64Encoded && (TEXT_MIME.test(row.mimeType || "") || /^(json|html|sourcemap)$/.test(row.kind));
  if (isText) {
    return sendJson(res, 200, { id: row.id, url: row.url, kind: row.kind, mimeType: row.mimeType, bytes: buf.length, text: buf.toString("utf8") });
  }
  cors(res);
  res.writeHead(200, {
    "Content-Type": row.mimeType || "application/octet-stream",
    "Content-Disposition": `attachment; filename="${path.basename(row.file).replace(/"/g, "")}"`,
    "Content-Length": buf.length,
  });
  res.end(buf);
}

async function handleRaw(res, sid, rid) {
  const dir = await findSessionDir(sid);
  if (!dir) return sendJson(res, 404, { error: "Unknown capture session." });
  let manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"));
  } catch {
    return sendJson(res, 404, { error: "Capture manifest is missing." });
  }
  const row = manifest.find((m) => m.id === rid);
  if (!row || !row.file) return sendJson(res, 404, { error: "Unknown or uncaptured source id." });
  try {
    const buf = await readFile(path.join(dir, row.file));
    cors(res);
    res.writeHead(200, {
      "Content-Type": row.mimeType || "application/octet-stream",
      "Content-Disposition": `attachment; filename="${path.basename(row.file).replace(/"/g, "")}"`,
      "Content-Length": buf.length,
    });
    res.end(buf);
  } catch {
    sendJson(res, 500, { error: "Could not read that file." });
  }
}

async function handleCaptures(res) {
  const list = [];
  try {
    const entries = await readdir(CAPTURES);
    for (const name of entries) {
      const dir = path.join(CAPTURES, name);
      try {
        const info = await stat(dir);
        if (!info.isDirectory()) continue;
        let report = null;
        try {
          report = JSON.parse(await readFile(path.join(dir, "report.json"), "utf8"));
        } catch {
          /* ignore */
        }
        list.push({
          name,
          dir,
          when: info.mtime.toISOString(),
          url: report?.url || null,
          title: report?.title || null,
          stats: report?.stats || null,
        });
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* no captures yet */
  }
  list.sort((a, b) => (a.when < b.when ? 1 : -1));
  sendJson(res, 200, { captures: list });
}

async function serveStatic(req, res, deny) {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }
  if ((req.method === "GET" || req.method === "HEAD") && (url.pathname === "/" || url.pathname === "/bharath-rea-dashboard.html")) {
    try {
      const html = await readFile(DASHBOARD);
      cors(res);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : html);
    } catch {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Dashboard file bharath-rea-dashboard.html was not found next to this server.");
    }
    return;
  }
  if (deny) {
    sendJson(res, 405, {
      error: `Method ${req.method} is not allowed on ${url.pathname}.`,
      allowed: ["GET /", "POST /api/analyze", "GET /api/session/:id/source/:rid", "GET /api/captures"],
    });
    return;
  }
  cors(res);
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
}

function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "OPTIONS") {
      cors(res);
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname === "/api/health") {
      sendJson(res, 200, { ok: true, rea: existsSync(REA_ENTRY), chrome: findChrome(), captures: existsSync(CAPTURES) });
      return;
    }
    if (url.pathname === "/api/captures") {
      await handleCaptures(res);
      return;
    }
    if (url.pathname === "/api/analyze") {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "Use POST for /api/analyze.", allowed: ["POST"] });
        return;
      }
      await handleAnalyze(req, res);
      return;
    }
    const srcMatch = /^\/api\/session\/([0-9a-f]+)\/source\/([a-z]+\d*)$/.exec(url.pathname);
    if (srcMatch) {
      await handleSource(res, srcMatch[1], srcMatch[2]);
      return;
    }
    const rawMatch = /^\/api\/session\/([0-9a-f]+)\/raw\/([a-z]+\d*)$/.exec(url.pathname);
    if (rawMatch) {
      await handleRaw(res, rawMatch[1], rawMatch[2]);
      return;
    }
    await serveStatic(req, res, true);
  });
}

async function listen(server, startPort) {
  for (let port = startPort; port < startPort + 20; port += 1) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, "127.0.0.1");
      });
      return port;
    } catch (err) {
      if (err.code !== "EADDRINUSE") throw err;
    }
  }
  throw new Error("No free port found.");
}

if (!existsSync(DASHBOARD)) {
  console.error("Missing bharath-rea-dashboard.html next to serve-dashboard.mjs.");
  process.exit(1);
}

await mkdir(CAPTURES, { recursive: true });

const server = createServer();
const port = await listen(server, Number(process.env.PORT) || 4173);
server.setTimeout(REQUEST_TIMEOUT_MS);
console.log(`Bharath REA dashboard: http://127.0.0.1:${port}`);
console.log(`Captures: ${CAPTURES}`);
console.log(`REA CLI: ${REA_ENTRY}`);
console.log(`Browser: ${findChrome()}`);

