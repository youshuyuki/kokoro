import { describe, expect, test } from "vitest";
import {
  analyzeNapCatBootLogs,
  computeNapCatAuthHash,
  computePasswordMd5,
  extractLogsSinceLastBoot,
  findDockerDesktopCandidates,
  hasEstablishedPort3001,
  hasListeningPort3001,
  isLocalHostHeader,
  isValidSessionToken,
  readEnvValues,
  upsertEnvVars
} from "../../scripts/launcher-core.mjs";

describe("Kokoro Windows launcher helpers", () => {
  test("computes NapCat password MD5 and WebUI auth SHA-256 deterministically", () => {
    expect(computePasswordMd5("abc123")).toBe("e99a18c428cb38d5f260853678922e03");
    expect(() => computePasswordMd5("")).toThrow();
    expect(() => computePasswordMd5(null)).toThrow();

    expect(computeNapCatAuthHash("1efa4ac2ee53")).toBe(
      "99cceb6b40908ce01b8ce54e6083d3b8f7c5950ce32c5fa2e182052cd90fc0e1"
    );
    expect(() => computeNapCatAuthHash("")).toThrow();
  });

  test("readEnvValues strips BOM, skips comments, and unwraps matching quotes", () => {
    const raw =
      '\uFEFF# Header comment\r\nKOKORO_OWNER_IDS="2297472882"\r\nQQ_ACCOUNT=\'2659322267\'\r\nEMPTY=\r\n';
    expect(readEnvValues(raw)).toEqual({
      KOKORO_OWNER_IDS: "2297472882",
      QQ_ACCOUNT: "2659322267",
      EMPTY: ""
    });
  });

  test("upsertEnvVars strips BOM, preserves CRLF and comments, updates in place, and appends new keys", () => {
    const original =
      "\uFEFF# Owner config\r\nKOKORO_OWNER_IDS=2297472882\r\n\r\nNAPCAT_QUICK_PASSWORD=plain_old\r\n";
    const updated = upsertEnvVars(original, {
      NAPCAT_QUICK_PASSWORD: "",
      NAPCAT_QUICK_PASSWORD_MD5: "e99a18c428cb38d5f260853678922e03"
    });

    expect(updated.startsWith("\uFEFF")).toBe(false);
    expect(updated).toBe(
      "# Owner config\r\nKOKORO_OWNER_IDS=2297472882\r\n\r\nNAPCAT_QUICK_PASSWORD=\r\nNAPCAT_QUICK_PASSWORD_MD5=e99a18c428cb38d5f260853678922e03\r\n"
    );

    const lfUpdated = upsertEnvVars("# Comment\nNAPCAT_QUICK_PASSWORD_MD5=old\n", {
      NAPCAT_QUICK_PASSWORD_MD5: "new_hash"
    });
    expect(lfUpdated).toBe("# Comment\nNAPCAT_QUICK_PASSWORD_MD5=new_hash\n");
  });

  test("findDockerDesktopCandidates discovers parent directories and deduplicates Windows paths", () => {
    const candidates = findDockerDesktopCandidates({
      dockerBinaryPath: "D:\\Develop\\Docker\\resources\\bin\\docker.exe",
      env: {
        DOCKER_DESKTOP_EXE: "E:\\Custom\\Docker Desktop.exe",
        LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local"
      },
      platform: "win32"
    });

    expect(candidates[0]).toBe("E:\\Custom\\Docker Desktop.exe");
    expect(candidates).toContain("D:\\Develop\\Docker\\Docker Desktop.exe");
    expect(candidates).toContain("C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe");
    expect(candidates).toContain(
      "C:\\Users\\Alice\\AppData\\Local\\Programs\\Docker\\Docker\\Docker Desktop.exe"
    );
    expect(
      candidates.filter((p) => p.toLowerCase() === "d:\\develop\\docker\\docker desktop.exe")
    ).toHaveLength(1);

    expect(findDockerDesktopCandidates({ platform: "linux" })).toEqual([]);
  });

  test("detects listening (0A) and established (01) port 3001 sockets from /proc/net/tcp*", () => {
    const listeningOnlyTcp6 = [
      "  sl  local_address                         remote_address                        st tx_queue rx_queue",
      "   1: 00000000000000000000000000000000:0BB9 00000000000000000000000000000000:0000 0A 00000000:00000000"
    ].join("\n");
    const establishedTcp6 = [
      listeningOnlyTcp6,
      "   7: 0000000000000000FFFF0000020012AC:0BB9 0000000000000000FFFF0000030012AC:A376 01 00000000:00000000"
    ].join("\n");

    expect(hasListeningPort3001("", listeningOnlyTcp6)).toBe(true);
    expect(hasEstablishedPort3001("", listeningOnlyTcp6)).toBe(false);
    expect(hasEstablishedPort3001("", establishedTcp6)).toBe(true);
    expect(hasListeningPort3001("", "   0: 00000000000000000000000000000000:17D3 0000:0000 0A")).toBe(false);
  });

  test("enforces loopback Host headers and constant-time session token verification", () => {
    expect(isLocalHostHeader("127.0.0.1:3219")).toBe(true);
    expect(isLocalHostHeader("localhost:3219")).toBe(true);
    expect(isLocalHostHeader("localhost")).toBe(true);
    expect(isLocalHostHeader("evil.example.com:3219")).toBe(false);
    expect(isLocalHostHeader("127.0.0.1.evil.com")).toBe(false);
    expect(isLocalHostHeader(undefined)).toBe(false);

    expect(isValidSessionToken("secret-token-123", "secret-token-123")).toBe(true);
    expect(isValidSessionToken("secret-token-124", "secret-token-123")).toBe(false);
    expect(isValidSessionToken("short", "secret-token-123")).toBe(false);
    expect(isValidSessionToken("", "secret-token-123")).toBe(false);
  });

  test("analyzes only the latest NapCat boot logs for stalls vs captcha prompts", () => {
    const stalledLogs = [
      "[info] [NapCat] [WebUi] WebUi User Panel Url: http://127.0.0.1:6099/webui?token=old",
      "[info] 等待网络连接...",
      "[warn] 需要验证码",
      "[info] [NapCat] [WebUi] WebUi User Panel Url: http://[::]:6099/webui?token=abc",
      "617f9f0d9cd29d97eb435f0a676f48bb17be60799c778689f43377f17f6dd659"
    ].join("\n");

    expect(extractLogsSinceLastBoot(stalledLogs)).not.toContain("需要验证码");
    expect(analyzeNapCatBootLogs(stalledLogs)).toEqual({
      hasLoginConnectStarted: false,
      needsManualWebUi: false
    });

    const captchaBootLogs = [
      "[info] [NapCat] [WebUi] WebUi User Panel Url: http://[::]:6099/webui?token=abc",
      "[info] 等待网络连接...",
      "[info] 正在快速登录 2659322267",
      "[NapCat] [WebUi] 自动密码回退登录需要验证码，请在登录页面继续完成: 2659322267"
    ].join("\n");

    expect(analyzeNapCatBootLogs(captchaBootLogs)).toEqual({
      hasLoginConnectStarted: true,
      needsManualWebUi: true
    });
  });
});
