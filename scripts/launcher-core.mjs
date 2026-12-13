import crypto from "node:crypto";
import path from "node:path";

const UTF8_BOM = "\uFEFF";
const LOCAL_HOST_HEADER_REGEX = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;

/**
 * Compute 32-char lowercase hex MD5 of a QQ password for NapCat fallback login.
 */
export function computePasswordMd5(password) {
  if (typeof password !== "string" || password.length === 0) {
    throw new Error("Password must be a non-empty string.");
  }
  return crypto.createHash("md5").update(password, "utf8").digest("hex");
}

/**
 * Compute NapCat WebUI auth hash: SHA-256 of "<webuiToken>.napcat".
 */
export function computeNapCatAuthHash(webuiToken) {
  if (typeof webuiToken !== "string" || webuiToken.length === 0) {
    throw new Error("WebUI token must be a non-empty string.");
  }
  return crypto.createHash("sha256").update(`${webuiToken}.napcat`, "utf8").digest("hex");
}

function stripBom(rawContent) {
  const text = typeof rawContent === "string" ? rawContent : "";
  return text.startsWith(UTF8_BOM) ? text.slice(1) : text;
}

function unwrapQuotes(rawValue) {
  if (
    rawValue.length >= 2 &&
    ((rawValue.startsWith('"') && rawValue.endsWith('"')) ||
      (rawValue.startsWith("'") && rawValue.endsWith("'")))
  ) {
    return rawValue.slice(1, -1);
  }
  return rawValue;
}

/**
 * Parse KEY=VALUE lines from an .env string, stripping any leading UTF-8 BOM.
 */
export function readEnvValues(rawContent) {
  const clean = stripBom(rawContent);
  const result = {};
  for (const line of clean.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    if (!key) {
      continue;
    }
    const value = unwrapQuotes(line.slice(eqIndex + 1).trim());
    result[key] = value;
  }
  return result;
}

/**
 * Update existing KEY=VALUE lines in place and append missing keys while
 * stripping any leading UTF-8 BOM and preserving comments and line endings.
 */
export function upsertEnvVars(rawContent, updates) {
  const clean = stripBom(rawContent);
  const eol = /\r\n/.test(clean) ? "\r\n" : "\n";
  const entries = Object.entries(updates ?? {});
  const remaining = new Map(
    entries.map(([key, value]) => [key, String(value ?? "").replace(/[\r\n]/g, "")])
  );

  const lines = clean.length === 0 ? [] : clean.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      return line;
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      return line;
    }
    const key = line.slice(0, eqIndex).trim();
    if (!remaining.has(key)) {
      return line;
    }
    const nextValue = remaining.get(key);
    remaining.delete(key);
    return `${key}=${nextValue}`;
  });

  for (const [key, value] of remaining.entries()) {
    nextLines.push(`${key}=${value}`);
  }

  return `${nextLines.join(eol)}${eol}`;
}

/**
 * Resolve deduplicated candidate Windows paths for Docker Desktop.exe.
 */
export function findDockerDesktopCandidates({
  dockerBinaryPath,
  env = process.env,
  platform = process.platform
} = {}) {
  if (platform !== "win32") {
    return [];
  }

  const candidates = [];
  const seen = new Set();
  const addCandidate = (rawPath) => {
    if (typeof rawPath !== "string") {
      return;
    }
    const trimmed = rawPath.trim();
    if (!trimmed) {
      return;
    }
    const normalized = path.win32.normalize(trimmed);
    const dedupeKey = normalized.toLowerCase();
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      candidates.push(normalized);
    }
  };

  if (typeof env?.DOCKER_DESKTOP_EXE === "string" && env.DOCKER_DESKTOP_EXE.trim()) {
    addCandidate(env.DOCKER_DESKTOP_EXE);
  }

  if (typeof dockerBinaryPath === "string" && dockerBinaryPath.trim()) {
    let dir = path.win32.dirname(path.win32.normalize(dockerBinaryPath.trim()));
    for (let depth = 0; depth < 4; depth++) {
      addCandidate(path.win32.join(dir, "Docker Desktop.exe"));
      const parent = path.win32.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }

  addCandidate("C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe");
  addCandidate("D:\\Program Files\\Docker\\Docker\\Docker Desktop.exe");
  addCandidate("D:\\Develop\\Docker\\Docker Desktop.exe");

  if (typeof env?.LOCALAPPDATA === "string" && env.LOCALAPPDATA.trim()) {
    addCandidate(
      path.win32.join(env.LOCALAPPDATA.trim(), "Programs", "Docker", "Docker", "Docker Desktop.exe")
    );
  }

  return candidates;
}

function hasPort3001WithState(procNetTexts, targetState) {
  const expectedState = targetState.toUpperCase();
  for (const rawText of procNetTexts) {
    if (typeof rawText !== "string" || !rawText) {
      continue;
    }
    for (const line of rawText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("sl")) {
        continue;
      }
      const cols = trimmed.split(/\s+/);
      if (cols.length < 4) {
        continue;
      }
      const localAddr = cols[1].toUpperCase();
      const state = cols[3].toUpperCase();
      if (localAddr.endsWith(":0BB9") && state === expectedState) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Return true if /proc/net/tcp or /proc/net/tcp6 shows local port 3001 (0BB9) listening (0A).
 */
export function hasListeningPort3001(tcpText = "", tcp6Text = "") {
  return hasPort3001WithState([tcpText, tcp6Text], "0A");
}

/**
 * Return true if /proc/net/tcp or /proc/net/tcp6 shows an ESTABLISHED (01) socket on port 3001 (0BB9).
 */
export function hasEstablishedPort3001(tcpText = "", tcp6Text = "") {
  return hasPort3001WithState([tcpText, tcp6Text], "01");
}

/**
 * Allow only loopback Host headers to prevent DNS rebinding against local endpoints.
 */
export function isLocalHostHeader(hostHeader) {
  return typeof hostHeader === "string" && LOCAL_HOST_HEADER_REGEX.test(hostHeader.trim());
}

/**
 * Constant-time token validation for launcher HTTP endpoints.
 */
export function isValidSessionToken(providedToken, expectedToken) {
  if (
    typeof providedToken !== "string" ||
    typeof expectedToken !== "string" ||
    providedToken.length === 0 ||
    expectedToken.length === 0
  ) {
    return false;
  }
  const a = Buffer.from(providedToken, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Return only the log slice from the latest NapCat worker boot (after last WebUi banner).
 */
export function extractLogsSinceLastBoot(logsText = "") {
  if (typeof logsText !== "string" || !logsText) {
    return "";
  }
  const marker = "WebUi User Panel Url";
  const lastIdx = logsText.lastIndexOf(marker);
  return lastIdx === -1 ? logsText : logsText.slice(lastIdx);
}

/**
 * Analyze NapCat logs from the current boot to distinguish a pre-login stall
 * from normal login progress or captcha/new-device verification prompts.
 */
export function analyzeNapCatBootLogs(logsText = "") {
  const sinceBoot = extractLogsSinceLastBoot(logsText);
  return {
    hasLoginConnectStarted: /(?:等待网络连接|网络已连接|正在快速登录|正在密码登录|二维码已保存)/.test(
      sinceBoot
    ),
    needsManualWebUi: /(?:需要验证码|需要新设备验证|异常设备需要验证)/.test(sinceBoot)
  };
}
