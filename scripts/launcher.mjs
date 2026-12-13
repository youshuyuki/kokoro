import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  analyzeNapCatBootLogs,
  computeNapCatAuthHash,
  computePasswordMd5,
  findDockerDesktopCandidates,
  hasEstablishedPort3001,
  hasListeningPort3001,
  isLocalHostHeader,
  isValidSessionToken,
  readEnvValues,
  upsertEnvVars
} from "./launcher-core.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const ENV_PATH = path.join(REPO_ROOT, ".env");
const NAPCAT_WEBUI_JSON_PATH = path.join(REPO_ROOT, "data", "napcat", "config", "webui.json");
const STATE_FILE_PATH = path.join(REPO_ROOT, "data", "kokoro", "tmp", "launcher-state.json");

const DEFAULT_PORT = 3219;
const NAPCAT_WEBUI_PORT = 6099;
const MAX_LOGS = 60;
const DOCKER_BOOT_TIMEOUT_MS = 150_000;
const QR_WAIT_TIMEOUT_MS = 15 * 60_000;

function parseCliArgs(argv) {
  let openBrowser = false;
  let noOpen = false;
  let autoStart = false;
  let port = DEFAULT_PORT;
  let explicitPort = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--open") {
      openBrowser = true;
    } else if (arg === "--no-open") {
      noOpen = true;
    } else if (arg === "--auto-start") {
      autoStart = true;
    } else if (arg === "--port" && i + 1 < argv.length) {
      const parsed = Number.parseInt(argv[i + 1], 10);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        port = parsed;
        explicitPort = true;
      }
      i++;
    } else if (arg.startsWith("--port=")) {
      const parsed = Number.parseInt(arg.slice("--port=".length), 10);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        port = parsed;
        explicitPort = true;
      }
    }
  }

  return {
    shouldOpen: openBrowser && !noOpen,
    autoStart,
    port,
    explicitPort
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function execCommand(cmd, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd ?? REPO_ROOT,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    let timer;

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill();
          } catch {
            // ignore kill error
          }
          resolve({
            code: -1,
            stdout: Buffer.concat(stdoutChunks),
            stderr: Buffer.from(`Command timed out after ${options.timeoutMs}ms`),
            timedOut: true
          });
        }
      }, options.timeoutMs);
    }

    child.stdout?.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({
          code: -1,
          stdout: Buffer.alloc(0),
          stderr: Buffer.from(err.message)
        });
      }
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({
          code: typeof code === "number" ? code : 1,
          stdout: Buffer.concat(stdoutChunks),
          stderr: Buffer.concat(stderrChunks)
        });
      }
    });
  });
}

async function execText(cmd, args, options = {}) {
  const res = await execCommand(cmd, args, options);
  return {
    code: res.code,
    stdout: res.stdout.toString("utf8"),
    stderr: res.stderr.toString("utf8"),
    timedOut: Boolean(res.timedOut)
  };
}

async function fetchJsonWithTimeout(url, init = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, ok: res.ok, json, text };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`请求超时（超过 ${Math.ceil(timeoutMs / 1000)} 秒未响应）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function readLocalEnvSafe() {
  try {
    const raw = fs.readFileSync(ENV_PATH, "utf8");
    return { raw, values: readEnvValues(raw) };
  } catch {
    return { raw: "", values: {} };
  }
}

function getEnvSummary() {
  const { values } = readLocalEnvSafe();
  const qqAccount = (values.QQ_ACCOUNT || values.ONEBOT_SELF_ID || "").trim();
  const hasPasswordFallback = Boolean(
    values.NAPCAT_QUICK_PASSWORD_MD5?.trim() || values.NAPCAT_QUICK_PASSWORD?.trim()
  );
  const parsedWebPort = Number.parseInt(values.KOKORO_WEB_PORT || "3210", 10);
  const kokoroWebPort =
    Number.isInteger(parsedWebPort) && parsedWebPort > 0 && parsedWebPort <= 65535
      ? parsedWebPort
      : 3210;
  return { qqAccount, hasPasswordFallback, kokoroWebPort };
}

function openUrlInBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], {
        detached: true,
        stdio: "ignore",
        windowsHide: true
      }).unref();
      return;
    }
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    spawn(opener, [url], { detached: true, stdio: "ignore" }).unref();
  } catch {
    // non-fatal if no GUI opener
  }
}

function readStateFile() {
  try {
    const raw = fs.readFileSync(STATE_FILE_PATH, "utf8");
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      Number.isInteger(parsed.port) &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0
    ) {
      return parsed;
    }
  } catch {
    // ignore missing or corrupt state file
  }
  return null;
}

function writeStateFile(stateObj) {
  fs.mkdirSync(path.dirname(STATE_FILE_PATH), { recursive: true });
  fs.writeFileSync(STATE_FILE_PATH, JSON.stringify(stateObj, null, 2), "utf8");
}

function removeOwnStateFile() {
  try {
    const existing = readStateFile();
    if (existing && existing.pid === process.pid) {
      fs.unlinkSync(STATE_FILE_PATH);
    }
  } catch {
    // ignore cleanup errors
  }
}

async function tryAttachExistingInstance(cli) {
  if (cli.explicitPort) {
    return false;
  }
  const existing = readStateFile();
  if (!existing) {
    return false;
  }
  const baseUrl = `http://127.0.0.1:${existing.port}`;
  try {
    const ping = await fetchJsonWithTimeout(
      `${baseUrl}/api/ping`,
      { headers: { "X-Launcher-Token": existing.token } },
      1500
    );
    if (ping.status !== 200 || !ping.json?.ok) {
      return false;
    }
    if (cli.autoStart) {
      await fetchJsonWithTimeout(
        `${baseUrl}/api/start`,
        {
          method: "POST",
          headers: { "X-Launcher-Token": existing.token }
        },
        3000
      ).catch(() => {});
    }
    const targetUrl = `${baseUrl}/?token=${encodeURIComponent(existing.token)}`;
    console.log(`LAUNCHER_URL=${targetUrl}`);
    if (cli.shouldOpen) {
      openUrlInBrowser(targetUrl);
    }
    return true;
  } catch {
    return false;
  }
}

function readNapCatWebUiToken() {
  try {
    const raw = fs.readFileSync(NAPCAT_WEBUI_JSON_PATH, "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.token === "string" && parsed.token.trim().length > 0) {
      return parsed.token.trim();
    }
  } catch {
    // file may not exist yet on first boot
  }
  return "";
}

async function authenticateNapCatWebUi() {
  const webuiToken = readNapCatWebUiToken();
  if (!webuiToken) {
    return null;
  }
  const hash = computeNapCatAuthHash(webuiToken);
  const res = await fetchJsonWithTimeout(
    `http://127.0.0.1:${NAPCAT_WEBUI_PORT}/api/auth/login`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hash })
    },
    2500
  );
  const credential = res.json?.data?.Credential;
  if (res.status === 200 && res.json?.code === 0 && typeof credential === "string" && credential) {
    return { webuiToken, credential };
  }
  return null;
}

async function callNapCatWebUiApi(endpoint, credential, timeoutMs = 5000) {
  return fetchJsonWithTimeout(
    `http://127.0.0.1:${NAPCAT_WEBUI_PORT}${endpoint}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${credential}`
      },
      body: "{}"
    },
    timeoutMs
  );
}

async function checkDockerReady() {
  const res = await execText("docker", ["info"], { timeoutMs: 6000 });
  return res.code === 0;
}

async function findWhereDocker() {
  const cmd = process.platform === "win32" ? "where" : "which";
  const res = await execText(cmd, ["docker"], { timeoutMs: 3000 });
  if (res.code !== 0) {
    return undefined;
  }
  const lines = res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines[0];
}

async function checkContainersRunning() {
  const res = await execText(
    "docker",
    ["ps", "--format", "{{.Names}}\t{{.State}}"],
    { timeoutMs: 5000 }
  );
  if (res.code !== 0) {
    return { napcat: false, core: false };
  }
  const states = new Map();
  for (const line of res.stdout.split(/\r?\n/)) {
    const [name, st] = line.trim().split("\t");
    if (name) {
      states.set(name, (st || "").toLowerCase());
    }
  }
  return {
    napcat: states.get("kokoro-napcat") === "running",
    core: states.get("kokoro-core") === "running"
  };
}

async function readNapCatPort3001Sockets() {
  const res = await execText(
    "docker",
    [
      "exec",
      "kokoro-napcat",
      "bash",
      "-c",
      "cat /proc/net/tcp 2>/dev/null || true; echo __SPLIT__; cat /proc/net/tcp6 2>/dev/null || true"
    ],
    { timeoutMs: 4000 }
  );
  if (res.code !== 0) {
    return { listening: false, established: false };
  }
  const [tcpText = "", tcp6Text = ""] = res.stdout.split("__SPLIT__");
  return {
    listening: hasListeningPort3001(tcpText, tcp6Text),
    established: hasEstablishedPort3001(tcpText, tcp6Text)
  };
}

async function checkKokoroObservability(port) {
  try {
    const res = await fetchJsonWithTimeout(`http://127.0.0.1:${port}/api/observability`, {}, 2500);
    return res.status === 200;
  } catch {
    return false;
  }
}

async function readNapCatBootDiagnostics() {
  const res = await execText("docker", ["logs", "--tail", "80", "kokoro-napcat"], {
    timeoutMs: 3000
  });
  return analyzeNapCatBootLogs(`${res.stdout}\n${res.stderr}`);
}

function readHttpBody(req, maxBytes = 16_384) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function formatTimeStamp() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function renderLauncherHtml(sessionToken) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Kokoro 一键启动面板</title>
  <style>
    :root {
      --bg: #f6f4ef;
      --surface: #ffffff;
      --surface-muted: #f0ece3;
      --border: #ddd6c9;
      --ink: #1f2328;
      --ink-muted: #5d646d;
      --accent: #2c5e4f;
      --accent-hover: #224a3e;
      --accent-soft: #e5efe9;
      --warn: #9a5b13;
      --warn-soft: #fdf2e3;
      --danger: #9e2a2b;
      --danger-soft: #fae8e8;
      --info: #1d4e89;
      --info-soft: #e8f0fb;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: var(--sans);
      background: var(--bg);
      color: var(--ink);
      line-height: 1.55;
    }
    header {
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      padding: 16px 24px;
      position: sticky;
      top: 0;
      z-index: 20;
    }
    .header-inner {
      max-width: 920px;
      margin: 0 auto;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .brand h1 {
      margin: 0;
      font-size: 19px;
      font-weight: 700;
    }
    .brand p {
      margin: 2px 0 0;
      font-size: 12px;
      color: var(--ink-muted);
    }
    main {
      max-width: 920px;
      margin: 22px auto 48px;
      padding: 0 20px;
      display: grid;
      gap: 16px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 18px 20px;
    }
    .card h2 {
      margin: 0 0 12px;
      font-size: 16px;
      font-weight: 600;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      background: var(--surface-muted);
      color: var(--ink-muted);
      border: 1px solid var(--border);
    }
    .pill.ready, .pill.done {
      background: var(--accent-soft);
      color: var(--accent);
      border-color: #bdd7c8;
    }
    .pill.active, .pill.starting, .pill.stopping {
      background: var(--info-soft);
      color: var(--info);
      border-color: #c2d6f0;
    }
    .pill.waiting_qr {
      background: var(--warn-soft);
      color: var(--warn);
      border-color: #ecd1a8;
    }
    .pill.error {
      background: var(--danger-soft);
      color: var(--danger);
      border-color: #e9bcbc;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
    }
    button, .btn-link {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface-muted);
      color: var(--ink);
      font-family: inherit;
      font-size: 14px;
      font-weight: 600;
      padding: 9px 16px;
      border-radius: 8px;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: background 0.15s ease, border-color 0.15s ease;
    }
    button:hover:not(:disabled), .btn-link:hover {
      border-color: var(--accent);
    }
    button:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    button.primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #ffffff;
    }
    button.primary:hover:not(:disabled) {
      background: var(--accent-hover);
      border-color: var(--accent-hover);
    }
    button.danger {
      color: var(--danger);
      background: var(--danger-soft);
      border-color: #e6c2c2;
    }
    .steps {
      display: grid;
      gap: 10px;
    }
    .step-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 12px;
      border-radius: 8px;
      background: var(--surface-muted);
      border: 1px solid var(--border);
    }
    .step-left {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .step-title {
      font-weight: 600;
      font-size: 14px;
    }
    .step-detail {
      font-size: 13px;
      color: var(--ink-muted);
    }
    .qr-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 20px;
      align-items: center;
    }
    .qr-box {
      width: 220px;
      height: 220px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: #ffffff;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      flex-shrink: 0;
    }
    .qr-box img {
      width: 100%;
      height: 100%;
      object-fit: contain;
      display: block;
    }
    .qr-info {
      flex: 1;
      min-width: 240px;
      display: grid;
      gap: 10px;
    }
    .notice {
      padding: 10px 12px;
      border-radius: 8px;
      font-size: 13px;
      background: var(--warn-soft);
      color: var(--warn);
      border: 1px solid #ecd1a8;
    }
    .notice.danger {
      background: var(--danger-soft);
      color: var(--danger);
      border-color: #e9bcbc;
    }
    .notice.ok {
      background: var(--accent-soft);
      color: var(--accent);
      border-color: #bdd7c8;
    }
    details summary {
      cursor: pointer;
      font-weight: 600;
      font-size: 15px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      list-style: none;
    }
    details summary::-webkit-details-marker { display: none; }
    .details-body {
      margin-top: 14px;
      display: grid;
      gap: 12px;
    }
    .field-row {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
    }
    input[type="password"] {
      flex: 1;
      min-width: 220px;
      padding: 9px 12px;
      border: 1px solid var(--border);
      border-radius: 8px;
      font-size: 14px;
      font-family: var(--mono);
      background: #ffffff;
      color: var(--ink);
    }
    .hint {
      margin: 0;
      font-size: 12.5px;
      color: var(--ink-muted);
    }
    pre.logs {
      margin: 0;
      padding: 12px;
      background: #1b1e23;
      color: #e6edf3;
      border-radius: 8px;
      font-family: var(--mono);
      font-size: 12px;
      max-height: 240px;
      overflow-y: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <header>
    <div class="header-inner">
      <div class="brand">
        <h1>Kokoro 一键启动面板</h1>
        <p id="subTitle">正在检查本地运行状态...</p>
      </div>
      <span id="overallPill" class="pill">检查中</span>
    </div>
  </header>

  <main>
    <section class="card">
      <div class="actions">
        <button id="btnStart" class="primary">一键启动 Kokoro</button>
        <button id="btnStop" class="danger">停止 Kokoro</button>
        <a id="btnWebConsole" class="btn-link" href="http://127.0.0.1:3210" target="_blank" rel="noopener">打开 Web 控制台</a>
        <button id="btnShutdownPanel">关闭启动面板</button>
      </div>
      <p id="panelHint" class="hint" style="margin-top:10px;"></p>
    </section>

    <section class="card">
      <h2>启动步骤</h2>
      <div id="stepsList" class="steps"></div>
    </section>

    <section id="qrCard" class="card hidden">
      <h2>QQ 扫码登录</h2>
      <div class="qr-grid">
        <div class="qr-box">
          <img id="qrImg" alt="QQ 登录二维码" />
          <span id="qrPlaceholder" class="hint">正在获取二维码...</span>
        </div>
        <div class="qr-info">
          <div id="qrStatusNotice" class="notice">请使用手机 QQ 扫描左侧二维码并确认登录。</div>
          <div id="qrErrorBox" class="notice danger hidden"></div>
          <div id="captchaBox" class="notice danger hidden">
            密码回退登录需要滑块验证码或新设备验证，请点击下方「打开 NapCat 完整登录页」或直接扫码完成验证。
          </div>
          <div class="actions">
            <button id="btnRefreshQr">刷新二维码</button>
            <a id="btnNapcatWebUi" class="btn-link hidden" href="#" target="_blank" rel="noopener">打开 NapCat 完整登录页</a>
          </div>
        </div>
      </div>
    </section>

    <section class="card">
      <details id="passwordDetails">
        <summary>
          <span>记住密码（MD5 自动回退登录）</span>
          <span id="passwordPill" class="pill">未配置</span>
        </summary>
        <div class="details-body">
          <p class="hint">
            当你关机多天后 QQ 快速登录票据过期时，NapCat 会尝试使用这里保存的 32 位 MD5 密码自动回退登录，减少重新扫码次数。
            密码仅在本地计算为 MD5 写入未入库的 <code>.env</code>（<code>NAPCAT_QUICK_PASSWORD_MD5</code>），不会明文保存或回传界面。
            若腾讯触发风控滑块或新设备校验，仍需扫码一次完成验证。
          </p>
          <div class="field-row">
            <input id="passwordInput" type="password" autocomplete="new-password" placeholder="输入 QQ 密码（本地即时转 MD5，不存明文）" />
            <button id="btnSavePassword" class="primary">保存为 MD5 并应用</button>
            <button id="btnClearPassword">清除已存密码</button>
          </div>
          <div id="passwordFeedback" class="hint"></div>
        </div>
      </details>
    </section>

    <section class="card">
      <details id="logsDetails">
        <summary>
          <span>启动日志</span>
          <span id="logCount" class="pill">0 条</span>
        </summary>
        <div class="details-body">
          <pre id="logsPre" class="logs"></pre>
        </div>
      </details>
    </section>
  </main>

  <script>
    const LAUNCHER_TOKEN = ${JSON.stringify(sessionToken)};

    const STATE_LABELS = {
      idle: "待启动",
      starting: "启动中",
      waiting_qr: "等待扫码",
      ready: "已就绪",
      stopping: "正在停止",
      stopped: "已停止",
      error: "启动异常"
    };

    const STEP_BADGES = {
      pending: "等待",
      active: "进行中",
      waiting_qr: "待扫码",
      done: "已完成",
      error: "异常"
    };

    let currentQrVersion = "";
    let qrRetryTimer = null;
    let pollTimer = null;
    let panelClosed = false;

    const qrImgEl = document.getElementById("qrImg");
    const qrPlaceholderEl = document.getElementById("qrPlaceholder");
    qrImgEl.addEventListener("load", () => {
      qrImgEl.classList.remove("hidden");
      qrPlaceholderEl.classList.add("hidden");
    });
    qrImgEl.addEventListener("error", () => {
      if (!currentQrVersion || qrImgEl.dataset.retriedFor === currentQrVersion) {
        qrImgEl.classList.add("hidden");
        qrPlaceholderEl.textContent = "正在生成二维码图片...";
        qrPlaceholderEl.classList.remove("hidden");
        return;
      }
      qrImgEl.dataset.retriedFor = currentQrVersion;
      if (qrRetryTimer) clearTimeout(qrRetryTimer);
      qrRetryTimer = setTimeout(() => {
        if (!panelClosed && currentQrVersion) {
          qrImgEl.src = "/api/qr.png?token=" + encodeURIComponent(LAUNCHER_TOKEN) + "&v=" + encodeURIComponent(currentQrVersion) + "&r=" + Date.now();
        }
      }, 900);
    });

    async function apiFetch(path, options = {}) {
      const headers = new Headers(options.headers || {});
      headers.set("X-Launcher-Token", LAUNCHER_TOKEN);
      if (options.body && !headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
      }
      const res = await fetch(path, { ...options, headers });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || ("请求失败: HTTP " + res.status));
      }
      return data;
    }

    function renderSteps(steps) {
      const container = document.getElementById("stepsList");
      container.innerHTML = "";
      for (const step of steps) {
        const row = document.createElement("div");
        row.className = "step-row";

        const left = document.createElement("div");
        left.className = "step-left";
        const title = document.createElement("div");
        title.className = "step-title";
        title.textContent = step.label;
        const detail = document.createElement("div");
        detail.className = "step-detail";
        detail.textContent = step.detail || "等待执行";
        left.appendChild(title);
        left.appendChild(detail);

        const badge = document.createElement("span");
        badge.className = "pill " + step.status;
        badge.textContent = STEP_BADGES[step.status] || step.status;

        row.appendChild(left);
        row.appendChild(badge);
        container.appendChild(row);
      }
    }

    function applyStatus(status) {
      const overallPill = document.getElementById("overallPill");
      overallPill.className = "pill " + status.state;
      overallPill.textContent = STATE_LABELS[status.state] || status.state;

      const subTitle = document.getElementById("subTitle");
      const qqLabel = status.qqAccount ? ("QQ: " + status.qqAccount) : "QQ 账号未指定";
      const webPort = status.kokoroWebPort || 3210;
      subTitle.textContent = qqLabel + " · Web 控制台端口 " + webPort;

      const btnStart = document.getElementById("btnStart");
      const btnStop = document.getElementById("btnStop");
      btnStart.disabled = status.state === "starting" || status.state === "stopping";
      btnStop.disabled = status.state === "stopping";

      const btnWebConsole = document.getElementById("btnWebConsole");
      btnWebConsole.href = "http://127.0.0.1:" + webPort;

      const panelHint = document.getElementById("panelHint");
      if (status.state === "ready") {
        panelHint.textContent = "Kokoro 与 QQ 均已就绪，现在可以直接使用；关闭本启动面板不会停止后台运行的机器人。";
      } else if (status.state === "waiting_qr") {
        panelHint.textContent = "请扫描下方二维码；扫码确认后会自动完成端口连接，无需手动操作容器。";
      } else {
        panelHint.textContent = "一键完成 Docker 拉起、容器启动、QQ 登录检测与核心端口握手。";
      }

      renderSteps(status.steps || []);

      const qrStep = (status.steps || []).find((s) => s.id === "qq_login");
      const showQr = status.state === "waiting_qr" || (qrStep && qrStep.status === "waiting_qr");
      const qrCard = document.getElementById("qrCard");
      if (showQr) {
        qrCard.classList.remove("hidden");
        const qrImg = document.getElementById("qrImg");
        const qrPlaceholder = document.getElementById("qrPlaceholder");
        if (status.qrVersion) {
          if (currentQrVersion !== status.qrVersion) {
            currentQrVersion = status.qrVersion;
            delete qrImg.dataset.retriedFor;
            qrPlaceholder.textContent = "正在加载二维码图片...";
            qrImg.classList.add("hidden");
            qrPlaceholder.classList.remove("hidden");
            qrImg.src = "/api/qr.png?token=" + encodeURIComponent(LAUNCHER_TOKEN) + "&v=" + encodeURIComponent(status.qrVersion);
          } else if (qrImg.complete && qrImg.naturalWidth > 0) {
            qrImg.classList.remove("hidden");
            qrPlaceholder.classList.add("hidden");
          }
        } else {
          currentQrVersion = "";
          qrPlaceholder.textContent = "暂未返回二维码，若处于验证码/新设备验证请打开 NapCat 登录页...";
          qrImg.classList.add("hidden");
          qrPlaceholder.classList.remove("hidden");
        }

        const qrNotice = document.getElementById("qrStatusNotice");
        if (status.loginPhase === "qrcode_scanned") {
          qrNotice.className = "notice ok";
          qrNotice.textContent = "二维码已扫描，请在手机 QQ 上点击确认登录...";
        } else if (status.loginPhase === "initializing") {
          qrNotice.className = "notice ok";
          qrNotice.textContent = "授权成功，正在初始化 NapCat 与 OneBot 服务...";
        } else {
          qrNotice.className = "notice";
          qrNotice.textContent = "请用手机 QQ 扫描左侧二维码完成登录（扫码后会自动进入下一步）。";
        }

        const errBox = document.getElementById("qrErrorBox");
        if (status.loginError) {
          errBox.textContent = "NapCat 提示：" + status.loginError;
          errBox.classList.remove("hidden");
        } else {
          errBox.classList.add("hidden");
        }

        const captchaBox = document.getElementById("captchaBox");
        captchaBox.classList.toggle("hidden", !status.needsManualWebUi);

        const webUiLink = document.getElementById("btnNapcatWebUi");
        if (status.napcatWebUiUrl) {
          webUiLink.href = status.napcatWebUiUrl;
          webUiLink.classList.remove("hidden");
        } else {
          webUiLink.classList.add("hidden");
        }
      } else {
        qrCard.classList.add("hidden");
        currentQrVersion = "";
      }

      const pwdPill = document.getElementById("passwordPill");
      pwdPill.className = "pill " + (status.hasPasswordFallback ? "done" : "");
      pwdPill.textContent = status.hasPasswordFallback ? "已配置 MD5" : "未配置";

      const logs = status.logs || [];
      document.getElementById("logCount").textContent = logs.length + " 条";
      const logsPre = document.getElementById("logsPre");
      logsPre.textContent = logs.join("\\n");
      logsPre.scrollTop = logsPre.scrollHeight;
    }

    async function pollStatus() {
      if (panelClosed) return;
      let nextDelay = 4000;
      try {
        const status = await apiFetch("/api/status");
        applyStatus(status);
        if (status.state === "starting" || status.state === "waiting_qr" || status.state === "stopping") {
          nextDelay = 1500;
        }
      } catch (err) {
        document.getElementById("panelHint").textContent = "连接启动面板状态失败：" + err.message;
      }
      if (!panelClosed) {
        pollTimer = setTimeout(pollStatus, nextDelay);
      }
    }

    document.getElementById("btnStart").addEventListener("click", async () => {
      try {
        await apiFetch("/api/start", { method: "POST" });
        if (pollTimer) clearTimeout(pollTimer);
        await pollStatus();
      } catch (err) {
        alert("触发启动失败: " + err.message);
      }
    });

    document.getElementById("btnStop").addEventListener("click", async () => {
      try {
        await apiFetch("/api/stop", { method: "POST" });
        if (pollTimer) clearTimeout(pollTimer);
        await pollStatus();
      } catch (err) {
        alert("停止失败: " + err.message);
      }
    });

    document.getElementById("btnRefreshQr").addEventListener("click", async () => {
      const btn = document.getElementById("btnRefreshQr");
      btn.disabled = true;
      btn.textContent = "正在刷新...";
      try {
        currentQrVersion = "";
        const res = await apiFetch("/api/refresh-qr", { method: "POST" });
        if (res.restarted) {
          document.getElementById("qrStatusNotice").className = "notice ok";
          document.getElementById("qrStatusNotice").textContent =
            res.message || "已自动重启 NapCat 登录服务，正在重新获取状态...";
        }
        if (pollTimer) clearTimeout(pollTimer);
        await pollStatus();
      } catch (err) {
        alert("刷新二维码失败: " + err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = "刷新二维码";
      }
    });

    document.getElementById("btnSavePassword").addEventListener("click", async () => {
      const input = document.getElementById("passwordInput");
      const feedback = document.getElementById("passwordFeedback");
      const password = input.value;
      if (!password) {
        feedback.textContent = "请输入密码后再保存。";
        return;
      }
      try {
        feedback.textContent = "正在计算 MD5 并更新配置...";
        const res = await apiFetch("/api/password", {
          method: "POST",
          body: JSON.stringify({ password, applyNow: true })
        });
        input.value = "";
        feedback.textContent = res.applied
          ? "已保存为 MD5 并正在重启 NapCat 应用新配置。"
          : "已保存为 MD5，下次启动 NapCat 时自动生效。";
        if (pollTimer) clearTimeout(pollTimer);
        await pollStatus();
      } catch (err) {
        feedback.textContent = "保存失败: " + err.message;
      }
    });

    document.getElementById("btnClearPassword").addEventListener("click", async () => {
      const feedback = document.getElementById("passwordFeedback");
      try {
        await apiFetch("/api/password", {
          method: "POST",
          body: JSON.stringify({ clear: true, applyNow: false })
        });
        document.getElementById("passwordInput").value = "";
        feedback.textContent = "已清除本地保存的回退密码 MD5。";
        if (pollTimer) clearTimeout(pollTimer);
        await pollStatus();
      } catch (err) {
        feedback.textContent = "清除失败: " + err.message;
      }
    });

    document.getElementById("btnShutdownPanel").addEventListener("click", async () => {
      panelClosed = true;
      if (pollTimer) clearTimeout(pollTimer);
      try {
        await apiFetch("/api/shutdown-panel", { method: "POST" });
      } catch {
        // expected once server closes
      }
      document.getElementById("overallPill").className = "pill";
      document.getElementById("overallPill").textContent = "面板已关闭";
      document.getElementById("panelHint").textContent =
        "启动面板已安全退出（Docker 与 Kokoro 仍在后台正常运行，可直接关闭此标签页）。";
    });

    pollStatus();
  </script>
</body>
</html>`;
}

function createInitialSteps() {
  return [
    { id: "docker", label: "Docker 引擎", status: "pending", detail: "等待检查" },
    { id: "compose", label: "服务容器", status: "pending", detail: "等待启动" },
    { id: "qq_login", label: "QQ 登录状态", status: "pending", detail: "等待检查" },
    { id: "core_ready", label: "Kokoro 核心连接", status: "pending", detail: "等待连接" }
  ];
}

function createLauncherApp(sessionToken) {
  let state = "idle";
  let steps = createInitialSteps();
  const logs = [];
  let qrUrl = "";
  let qrVersion = "";
  let loginPhase = "";
  let loginError = "";
  let napcatWebUiUrl = "";
  let needsManualWebUi = false;
  let activeEpoch = 0;
  let pipelinePromise = null;
  let shuttingDown = false;

  function addLog(message) {
    logs.push(`[${formatTimeStamp()}] ${message}`);
    if (logs.length > MAX_LOGS) {
      logs.splice(0, logs.length - MAX_LOGS);
    }
  }

  function setStep(id, status, detail) {
    const step = steps.find((item) => item.id === id);
    if (step) {
      step.status = status;
      step.detail = detail;
    }
  }

  function clearQrState() {
    qrUrl = "";
    qrVersion = "";
    loginPhase = "";
    loginError = "";
    needsManualWebUi = false;
  }

  function buildStatus() {
    const envSummary = getEnvSummary();
    return {
      state,
      steps: steps.map((s) => ({ ...s })),
      logs: [...logs],
      qrUrl,
      qrVersion,
      loginPhase,
      loginError,
      napcatWebUiUrl,
      needsManualWebUi,
      ...envSummary
    };
  }

  async function probeCurrentStatus() {
    if (pipelinePromise || state === "starting" || state === "waiting_qr" || state === "stopping") {
      return;
    }
    const dockerOk = await checkDockerReady();
    if (pipelinePromise) return;
    if (!dockerOk) {
      state = "stopped";
      steps = createInitialSteps();
      setStep("docker", "pending", "Docker 未运行，点击一键启动后将自动拉起");
      return;
    }
    setStep("docker", "done", "Docker 引擎运行中");
    const containers = await checkContainersRunning();
    if (pipelinePromise) return;
    if (!containers.napcat || !containers.core) {
      state = "stopped";
      setStep("compose", "pending", "容器尚未全部启动");
      return;
    }
    setStep("compose", "done", "kokoro-napcat 与 kokoro-core 运行中");

    try {
      const auth = await authenticateNapCatWebUi();
      if (auth) {
        napcatWebUiUrl = `http://127.0.0.1:${NAPCAT_WEBUI_PORT}/webui?token=${auth.webuiToken}`;
        const statusRes = await callNapCatWebUiApi("/api/QQLogin/CheckLoginStatus", auth.credential);
        const d = statusRes.json?.data || {};
        if (d.isLogin === true) {
          setStep("qq_login", "done", "QQ 账号已在线");
          clearQrState();
          const socks = await readNapCatPort3001Sockets();
          const envSummary = getEnvSummary();
          const obsOk = await checkKokoroObservability(envSummary.kokoroWebPort);
          if (socks.listening && socks.established && obsOk) {
            setStep("core_ready", "done", "OneBot 3001 已建立连接，Web 控制台就绪");
            state = "ready";
            return;
          }
        } else {
          const diag = await readNapCatBootDiagnostics();
          if (d.qrcodeurl || d.loginError || diag.needsManualWebUi) {
            loginPhase = d.loginPhase || "";
            loginError = d.loginError || "";
            qrUrl = d.qrcodeurl || "";
            qrVersion = qrUrl ? crypto.createHash("sha256").update(qrUrl).digest("hex").slice(0, 12) : "";
            needsManualWebUi = diag.needsManualWebUi;
            setStep("qq_login", "waiting_qr", "QQ 等待登录确认，请点击一键启动或直接扫码");
            state = "waiting_qr";
            return;
          }
          setStep(
            "qq_login",
            "pending",
            diag.hasLoginConnectStarted
              ? "QQ 尚未上线，请点击「一键启动 Kokoro」继续检测"
              : "NapCat 登录核心初始化停滞，请点击「一键启动 Kokoro」自动重启恢复"
          );
          state = "idle";
          return;
        }
      }
    } catch {
      // non-fatal probe failure
    }
    state = "idle";
  }

  async function ensureDockerStarted(epoch) {
    setStep("docker", "active", "正在检查 Docker 引擎...");
    if (await checkDockerReady()) {
      addLog("Docker 引擎已处于运行状态。");
      setStep("docker", "done", "Docker 引擎已就绪");
      return true;
    }
    if (epoch !== activeEpoch || shuttingDown) return false;

    if (process.platform !== "win32") {
      setStep("docker", "error", "Docker 引擎未运行，请先启动 Docker 服务。");
      addLog("Docker 引擎未运行（非 Windows 平台需手动启动 Docker）。");
      return false;
    }

    const dockerBinaryPath = await findWhereDocker();
    const candidates = findDockerDesktopCandidates({
      dockerBinaryPath,
      env: process.env,
      platform: process.platform
    });
    const exePath = candidates.find((candidate) => fs.existsSync(candidate));
    if (!exePath) {
      setStep(
        "docker",
        "error",
        "未找到 Docker Desktop.exe，请手动打开 Docker Desktop 后重试（可设 DOCKER_DESKTOP_EXE）。"
      );
      addLog("未找到 Docker Desktop 可执行文件。");
      return false;
    }

    addLog(`正在启动 Docker Desktop (${exePath})...`);
    setStep("docker", "active", "正在启动 Docker Desktop，等待引擎就绪...");
    try {
      spawn(exePath, [], {
        detached: true,
        stdio: "ignore",
        windowsHide: false
      }).unref();
    } catch (err) {
      setStep("docker", "error", `启动 Docker Desktop 失败: ${err.message}`);
      addLog(`启动 Docker Desktop 失败: ${err.message}`);
      return false;
    }

    const deadline = Date.now() + DOCKER_BOOT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (epoch !== activeEpoch || shuttingDown) return false;
      await sleep(2000);
      if (epoch !== activeEpoch || shuttingDown) return false;
      if (await checkDockerReady()) {
        addLog("Docker Desktop 引擎已就绪。");
        setStep("docker", "done", "Docker 引擎已就绪");
        return true;
      }
    }

    setStep("docker", "error", "等待 Docker Desktop 启动超时（150 秒）。");
    addLog("等待 Docker Desktop 就绪超时。");
    return false;
  }

  async function ensureComposeUp(epoch) {
    setStep("compose", "active", "正在启动 kokoro-napcat 与 kokoro-core...");
    addLog("执行 docker compose up -d ...");
    const upRes = await execText("docker", ["compose", "up", "-d"], { timeoutMs: 120_000 });
    if (epoch !== activeEpoch || shuttingDown) return false;
    if (upRes.code !== 0) {
      const detail = (upRes.stderr || upRes.stdout || "docker compose up -d 失败").trim().slice(0, 240);
      setStep("compose", "error", detail);
      addLog(`Compose 启动失败: ${detail}`);
      return false;
    }

    const running = await checkContainersRunning();
    if (!running.napcat || !running.core) {
      setStep("compose", "error", "容器未全部进入 running 状态，请检查 docker ps。");
      addLog("警告：未能确认 kokoro-napcat 和 kokoro-core 同时处于 running 状态。");
      return false;
    }

    addLog("容器 kokoro-napcat 与 kokoro-core 已启动。");
    setStep("compose", "done", "kokoro-napcat 与 kokoro-core 已运行");
    return true;
  }

  async function ensureQqLoggedIn(epoch) {
    setStep("qq_login", "active", "正在连接 NapCat WebUI 检查登录状态...");
    addLog("等待 NapCat WebUI 就绪...");

    let auth = null;
    const authDeadline = Date.now() + 25_000;
    while (Date.now() < authDeadline) {
      if (epoch !== activeEpoch || shuttingDown) return false;
      try {
        auth = await authenticateNapCatWebUi();
        if (auth) break;
      } catch {
        // retry until WebUI starts listening
      }
      await sleep(1000);
    }

    if (epoch !== activeEpoch || shuttingDown) return false;
    if (!auth) {
      setStep("qq_login", "error", "无法连接 NapCat WebUI（127.0.0.1:6099）进行登录状态检测。");
      addLog("连接 NapCat WebUI 鉴权失败（超时 25 秒）。");
      return false;
    }

    napcatWebUiUrl = `http://127.0.0.1:${NAPCAT_WEBUI_PORT}/webui?token=${auth.webuiToken}`;
    let phaseStartAt = Date.now();
    const waitDeadline = phaseStartAt + QR_WAIT_TIMEOUT_MS;
    let announcedQrWait = false;
    let autoRestartAttempts = 0;
    let fallbackQrRequested = false;

    while (Date.now() < waitDeadline) {
      if (epoch !== activeEpoch || shuttingDown) return false;
      let statusRes;
      try {
        statusRes = await callNapCatWebUiApi("/api/QQLogin/CheckLoginStatus", auth.credential);
        if (statusRes.status === 401 || statusRes.status === 403 || statusRes.json?.code !== 0) {
          const refreshedAuth = await authenticateNapCatWebUi();
          if (refreshedAuth) {
            auth = refreshedAuth;
            napcatWebUiUrl = `http://127.0.0.1:${NAPCAT_WEBUI_PORT}/webui?token=${auth.webuiToken}`;
            statusRes = await callNapCatWebUiApi("/api/QQLogin/CheckLoginStatus", auth.credential);
          }
        }
      } catch {
        statusRes = null;
      }

      if (epoch !== activeEpoch || shuttingDown) return false;

      const d = statusRes?.json?.data || {};
      if (d.isLogin === true && d.coreReady === true) {
        clearQrState();
        setStep("qq_login", "done", "QQ 账号已在线");
        addLog("QQ 已确认在线，准备检查 OneBot 3001 端口与核心连接。");
        return true;
      }

      const nextQrUrl = typeof d.qrcodeurl === "string" ? d.qrcodeurl : "";
      const nextPhase = typeof d.loginPhase === "string" ? d.loginPhase : "";
      const nextError = typeof d.loginError === "string" ? d.loginError : "";
      const elapsedMs = Date.now() - phaseStartAt;
      const diag = await readNapCatBootDiagnostics();
      if (epoch !== activeEpoch || shuttingDown) return false;

      if (nextQrUrl || nextError || diag.needsManualWebUi) {
        if (!announcedQrWait) {
          announcedQrWait = true;
          addLog("等待 QQ 登录确认（请扫描面板二维码或在手机端确认）。");
        }
        state = "waiting_qr";
        qrUrl = nextQrUrl;
        qrVersion = nextQrUrl
          ? crypto.createHash("sha256").update(nextQrUrl).digest("hex").slice(0, 12)
          : "";
        loginPhase = nextPhase;
        loginError = nextError;
        needsManualWebUi = diag.needsManualWebUi;

        if ((diag.needsManualWebUi || nextError) && !nextQrUrl && !fallbackQrRequested) {
          fallbackQrRequested = true;
          addLog("密码回退需要额外验证，正在请求备用登录二维码...");
          await callNapCatWebUiApi("/api/QQLogin/RefreshQRcode", auth.credential, 15_000).catch(
            () => null
          );
          if (epoch !== activeEpoch || shuttingDown) return false;
          continue;
        }

        let detail = "请使用手机 QQ 扫描面板二维码完成登录";
        if (nextPhase === "qrcode_scanned") {
          detail = "二维码已扫描，请在手机 QQ 上点击确认...";
        } else if (nextPhase === "initializing") {
          detail = "登录授权成功，正在初始化 QQ 协议端...";
        } else if (diag.needsManualWebUi) {
          detail = nextQrUrl
            ? "密码回退需要验证码或新设备验证，可直接扫下方二维码或打开 NapCat 登录页"
            : "密码回退需要验证码或新设备验证，请打开 NapCat 登录页完成";
        } else if (nextError) {
          detail = `登录提示：${nextError}`;
        }
        setStep("qq_login", "waiting_qr", detail);
      } else if (elapsedMs >= 9000 && !d.qrLoginAccepted && !diag.hasLoginConnectStarted) {
        if (autoRestartAttempts < 2) {
          autoRestartAttempts++;
          state = "starting";
          setStep(
            "qq_login",
            "active",
            `检测到 NapCat 登录核心停滞（第 ${autoRestartAttempts} 次），正在自动重启登录服务...`
          );
          addLog(
            `检测到 NapCat 登录核心停滞（未触发连接回调），正在自动重启 NapCat 登录服务（第 ${autoRestartAttempts}/2 次）...`
          );
          await callNapCatWebUiApi("/api/QQLogin/RestartNapCat", auth.credential, 8000).catch(
            () => null
          );
          await sleep(2500);
          if (epoch !== activeEpoch || shuttingDown) return false;
          const reAuthDeadline = Date.now() + 20_000;
          auth = null;
          while (Date.now() < reAuthDeadline) {
            if (epoch !== activeEpoch || shuttingDown) return false;
            try {
              auth = await authenticateNapCatWebUi();
              if (auth) break;
            } catch {
              // wait until restarted worker WebUI binds
            }
            await sleep(1000);
          }
          if (!auth) {
            setStep("qq_login", "error", "自动重启 NapCat 后未能重新连接 WebUI。");
            addLog("自动重启 NapCat 后连接 WebUI 失败。");
            return false;
          }
          napcatWebUiUrl = `http://127.0.0.1:${NAPCAT_WEBUI_PORT}/webui?token=${auth.webuiToken}`;
          phaseStartAt = Date.now();
          fallbackQrRequested = false;
          continue;
        }
        setStep(
          "qq_login",
          "error",
          "NapCat 多次自动重启后仍未连接 QQ 登录服务（未生成二维码），请点击「停止 Kokoro」后重试。"
        );
        addLog("NapCat 多次自动重启仍未进入登录流程，已停止等待。");
        return false;
      } else {
        state = "starting";
        setStep("qq_login", "active", "正在尝试自动快速登录 / MD5 密码回退登录...");
      }

      await sleep(1500);
    }

    setStep("qq_login", "error", "等待 QQ 登录确认超时（15 分钟），请重试。");
    addLog("等待 QQ 登录确认超时。");
    return false;
  }

  async function ensureCoreConnected(epoch) {
    state = "starting";
    setStep("core_ready", "active", "正在等待 NapCat 3001 端口开启...");
    addLog("检查 NapCat WebSocket 3001 端口监听状态...");

    let listening = false;
    const listenDeadline = Date.now() + 15_000;
    while (Date.now() < listenDeadline) {
      if (epoch !== activeEpoch || shuttingDown) return false;
      const socks = await readNapCatPort3001Sockets();
      if (socks.listening) {
        listening = true;
        break;
      }
      await sleep(800);
    }

    if (!listening) {
      setStep("core_ready", "error", "NapCat 3001 端口未在预期时间内开启，请检查 onebot11 配置。");
      addLog("NapCat 3001 端口未开启。");
      return false;
    }

    let established = false;
    const quickEstablishDeadline = Date.now() + 3500;
    while (Date.now() < quickEstablishDeadline) {
      if (epoch !== activeEpoch || shuttingDown) return false;
      const socks = await readNapCatPort3001Sockets();
      if (socks.established) {
        established = true;
        break;
      }
      await sleep(700);
    }

    if (!established) {
      addLog("3001 端口已监听，正在触发 kokoro-core 立即重连...");
      setStep("core_ready", "active", "正在重启 kokoro-core 以立即建立 WebSocket 连接...");
      await execText("docker", ["compose", "restart", "kokoro"], { timeoutMs: 30_000 });
      if (epoch !== activeEpoch || shuttingDown) return false;
    }

    const envSummary = getEnvSummary();
    const readyDeadline = Date.now() + 20_000;
    while (Date.now() < readyDeadline) {
      if (epoch !== activeEpoch || shuttingDown) return false;
      const [socks, obsOk] = await Promise.all([
        readNapCatPort3001Sockets(),
        checkKokoroObservability(envSummary.kokoroWebPort)
      ]);
      if (socks.listening && socks.established && obsOk) {
        setStep("core_ready", "done", "OneBot 3001 已建立连接，Web 控制台就绪");
        addLog("Kokoro 核心已连接 OneBot 3001 且 Web 控制台就绪！");
        return true;
      }
      await sleep(1000);
    }

    setStep("core_ready", "error", "kokoro-core 未能在 20 秒内完成 3001 连接或控制台就绪检查。");
    addLog("等待 kokoro-core 就绪超时。");
    return false;
  }

  function startKokoro({ forceRestartPipeline = false } = {}) {
    if (pipelinePromise) {
      if (!forceRestartPipeline) {
        return { started: false, alreadyRunning: true, status: buildStatus() };
      }
    }

    const epoch = ++activeEpoch;
    state = "starting";
    steps = createInitialSteps();
    clearQrState();
    addLog("开始执行 Kokoro 一键启动流程...");

    const run = (async () => {
      try {
        if (!(await ensureDockerStarted(epoch))) {
          if (epoch === activeEpoch) state = "error";
          return;
        }
        if (!(await ensureComposeUp(epoch))) {
          if (epoch === activeEpoch) state = "error";
          return;
        }
        if (!(await ensureQqLoggedIn(epoch))) {
          if (epoch === activeEpoch) state = "error";
          return;
        }
        if (!(await ensureCoreConnected(epoch))) {
          if (epoch === activeEpoch) state = "error";
          return;
        }
        if (epoch === activeEpoch) {
          state = "ready";
        }
      } catch (err) {
        if (epoch === activeEpoch) {
          state = "error";
          addLog(`启动流程出现未预期异常: ${err instanceof Error ? err.message : String(err)}`);
        }
      } finally {
        if (pipelinePromise === run) {
          pipelinePromise = null;
        }
      }
    })();

    pipelinePromise = run;
    return { started: true, alreadyRunning: false, status: buildStatus() };
  }

  async function stopKokoro() {
    ++activeEpoch;
    state = "stopping";
    clearQrState();
    addLog("正在停止 Kokoro 与 NapCat 容器...");
    const res = await execText("docker", ["compose", "stop"], { timeoutMs: 60_000 });
    steps = createInitialSteps();
    if (res.code !== 0) {
      const detail = (res.stderr || res.stdout || "docker compose stop 失败").trim().slice(0, 200);
      state = "error";
      addLog(`停止容器失败: ${detail}`);
      return { ok: false, error: detail, status: buildStatus() };
    }
    state = "stopped";
    addLog("已安全停止 kokoro-core 与 kokoro-napcat。");
    return { ok: true, status: buildStatus() };
  }

  async function refreshQr() {
    const auth = await authenticateNapCatWebUi();
    if (!auth) {
      throw new Error("无法连接 NapCat WebUI（请确认 kokoro-napcat 正在运行）");
    }
    try {
      const res = await callNapCatWebUiApi("/api/QQLogin/RefreshQRcode", auth.credential, 15_000);
      if (res.status === 200 && res.json?.code === 0) {
        const nextUrl = res.json?.data?.qrcodeurl;
        if (typeof nextUrl === "string" && nextUrl) {
          qrUrl = nextUrl;
          qrVersion = crypto.createHash("sha256").update(nextUrl).digest("hex").slice(0, 12);
        }
        addLog("已向 NapCat 请求刷新登录二维码。");
        return { ok: true, qrVersion };
      }
      const msg = res.json?.message || `刷新二维码失败 (HTTP ${res.status})`;
      throw new Error(msg);
    } catch (err) {
      const [statusRes, diag] = await Promise.all([
        callNapCatWebUiApi("/api/QQLogin/CheckLoginStatus", auth.credential, 5000).catch(
          () => null
        ),
        readNapCatBootDiagnostics()
      ]);
      const d = statusRes?.json?.data || {};
      if (d.isLogin === true) {
        return { ok: true, alreadyLoggedIn: true };
      }
      if (!diag.hasLoginConnectStarted || d.loginPhase === "offline") {
        addLog("NapCat 登录核心处于停滞状态，刷新二维码时已自动触发 NapCat 登录服务重启...");
        await callNapCatWebUiApi("/api/QQLogin/RestartNapCat", auth.credential, 8000).catch(
          () => null
        );
        startKokoro({ forceRestartPipeline: true });
        return {
          ok: true,
          restarted: true,
          message: "检测到 NapCat 登录核心未响应，已自动重启登录服务以重新生成二维码。"
        };
      }
      throw err;
    }
  }

  async function updatePassword({ password, clear, applyNow }) {
    const { raw } = readLocalEnvSafe();
    let nextRaw;
    if (clear) {
      nextRaw = upsertEnvVars(raw, {
        NAPCAT_QUICK_PASSWORD_MD5: "",
        NAPCAT_QUICK_PASSWORD: ""
      });
      fs.writeFileSync(ENV_PATH, nextRaw, "utf8");
      addLog("已清除本地 .env 中的 QQ 回退密码 MD5。");
    } else {
      const md5 = computePasswordMd5(password);
      nextRaw = upsertEnvVars(raw, {
        NAPCAT_QUICK_PASSWORD_MD5: md5,
        NAPCAT_QUICK_PASSWORD: ""
      });
      fs.writeFileSync(ENV_PATH, nextRaw, "utf8");
      addLog("已将 QQ 回退密码转换为 32 位 MD5 并写入本地 .env。");
    }

    let applied = false;
    if (applyNow && (await checkDockerReady())) {
      addLog("正在优雅停止并更新 kokoro-napcat 容器环境变量（保持固定 MAC 与数据卷）...");
      await execText("docker", ["compose", "stop", "-t", "10", "napcat"], { timeoutMs: 30_000 });
      const upRes = await execText(
        "docker",
        ["compose", "up", "-d", "--no-deps", "napcat"],
        { timeoutMs: 60_000 }
      );
      if (upRes.code !== 0) {
        throw new Error((upRes.stderr || upRes.stdout || "应用新配置失败").trim().slice(0, 200));
      }
      applied = true;
      startKokoro({ forceRestartPipeline: true });
    }

    return {
      ok: true,
      hasPasswordFallback: !clear,
      applied,
      status: buildStatus()
    };
  }

  function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    });
    res.end(body);
  }

  async function handleRequest(req, res, server, onShutdownRequested) {
    if (!isLocalHostHeader(req.headers.host)) {
      sendJson(res, 403, { ok: false, error: "Forbidden host" });
      return;
    }

    const parsedUrl = new URL(req.url || "/", `http://${req.headers.host}`);
    const pathname = parsedUrl.pathname;
    const headerToken =
      typeof req.headers["x-launcher-token"] === "string"
        ? req.headers["x-launcher-token"]
        : "";
    const queryToken = parsedUrl.searchParams.get("token") || "";

    if (req.method === "GET" && pathname === "/") {
      if (!isValidSessionToken(queryToken || headerToken, sessionToken)) {
        res.writeHead(401, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store"
        });
        res.end("Unauthorized: invalid or missing launcher token.");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store"
      });
      res.end(renderLauncherHtml(sessionToken));
      return;
    }

    if (req.method === "GET" && pathname === "/api/qr.png") {
      if (!isValidSessionToken(queryToken || headerToken, sessionToken)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }
      const pngRes = await execCommand(
        "docker",
        ["exec", "kokoro-napcat", "cat", "/app/napcat/cache/qrcode.png"],
        { timeoutMs: 4000 }
      );
      if (pngRes.code !== 0 || pngRes.stdout.length === 0) {
        sendJson(res, 404, { ok: false, error: "QR code image not available yet" });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Cache-Control": "no-store"
      });
      res.end(pngRes.stdout);
      return;
    }

    // All JSON / mutation API routes strictly require X-Launcher-Token header
    if (!isValidSessionToken(headerToken, sessionToken)) {
      sendJson(res, 401, { ok: false, error: "Unauthorized" });
      return;
    }

    if (req.method === "GET" && pathname === "/api/ping") {
      sendJson(res, 200, { ok: true, pid: process.pid });
      return;
    }

    if (req.method === "GET" && pathname === "/api/status") {
      if (!pipelinePromise && state !== "starting" && state !== "waiting_qr" && state !== "stopping") {
        await probeCurrentStatus();
      }
      sendJson(res, 200, buildStatus());
      return;
    }

    if (req.method === "POST" && pathname === "/api/start") {
      const result = startKokoro();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === "POST" && pathname === "/api/stop") {
      const result = await stopKokoro();
      sendJson(res, result.ok ? 200 : 500, result);
      return;
    }

    if (req.method === "POST" && pathname === "/api/refresh-qr") {
      try {
        const result = await refreshQr();
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 502, {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/password") {
      try {
        const rawBody = await readHttpBody(req);
        const body = JSON.parse(rawBody || "{}");
        const result = await updatePassword({
          password: body.password,
          clear: Boolean(body.clear),
          applyNow: Boolean(body.applyNow)
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/shutdown-panel") {
      shuttingDown = true;
      ++activeEpoch;
      removeOwnStateFile();
      sendJson(res, 200, { ok: true });
      onShutdownRequested();
      return;
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  }

  return {
    startKokoro,
    probeCurrentStatus,
    handleRequest
  };
}

function listenServer(server, preferredPort) {
  return new Promise((resolve, reject) => {
    const tryListen = (portToTry, allowFallback) => {
      const onError = (err) => {
        server.off("listening", onListening);
        if (allowFallback && err && err.code === "EADDRINUSE") {
          tryListen(0, false);
          return;
        }
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        const addr = server.address();
        resolve(typeof addr === "object" && addr ? addr.port : portToTry);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(portToTry, "127.0.0.1");
    };
    tryListen(preferredPort, true);
  });
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (await tryAttachExistingInstance(cli)) {
    setTimeout(() => process.exit(0), 150);
    return;
  }

  const sessionToken = crypto.randomBytes(24).toString("hex");
  const app = createLauncherApp(sessionToken);

  let server;
  const shutdown = () => {
    removeOwnStateFile();
    if (server) {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 300).unref();
    } else {
      process.exit(0);
    }
  };

  server = http.createServer((req, res) => {
    app.handleRequest(req, res, server, shutdown).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
    });
  });

  const actualPort = await listenServer(server, cli.port);
  writeStateFile({
    port: actualPort,
    token: sessionToken,
    pid: process.pid,
    startedAt: new Date().toISOString()
  });

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.once("exit", removeOwnStateFile);

  const launcherUrl = `http://127.0.0.1:${actualPort}/?token=${encodeURIComponent(sessionToken)}`;
  console.log(`LAUNCHER_URL=${launcherUrl}`);

  if (cli.autoStart) {
    app.startKokoro();
  } else {
    void app.probeCurrentStatus();
  }

  if (cli.shouldOpen) {
    openUrlInBrowser(launcherUrl);
  }
}

main().catch((err) => {
  console.error("[kokoro-launcher] Fatal error:", err);
  process.exit(1);
});
