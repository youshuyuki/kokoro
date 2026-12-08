import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  createLiveKokoroRuntime,
  loadKokoroLiveConfig
} from "../../src/cli/main.js";
import type { KokoroRuntime } from "../../src/domain/types.js";

describe("CLI live bootstrap configuration", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  test("parses NapCat and tiered OpenAI env config and builds a live runtime without binding sockets", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "kokoro-cli-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));

    const env = {
      KOKORO_OWNER_IDS: "987654321, 11223344",
      KOKORO_DATA_DIR: dataDir,
      KOKORO_DEBOUNCE_MS: "60000",
      ONEBOT_WS_URL: "ws://127.0.0.1:3999",
      ONEBOT_ACCESS_TOKEN: "ws-secret",
      ONEBOT_SELF_ID: "123456789",
      KOKORO_ROUTER_BASE_URL: "https://router.example.com/v1",
      KOKORO_ROUTER_API_KEY: "router-key",
      KOKORO_ROUTER_MODEL: "gpt-4o-mini",
      KOKORO_MAIN_BASE_URL: "https://main.example.com",
      KOKORO_MAIN_API_KEY: "main-key",
      KOKORO_MAIN_MODEL: "gpt-4o"
    };

    const config = loadKokoroLiveConfig(env);
    expect(config).toEqual({
      ownerIds: ["987654321", "11223344"],
      dataDir,
      sqlitePath: undefined,
      workspaceDir: undefined,
      debounceMs: 60_000,
      napcat: {
        wsUrl: "ws://127.0.0.1:3999",
        accessToken: "ws-secret",
        selfId: "123456789",
        channelId: "qq-napcat"
      },
      openai: {
        router: {
          baseUrl: "https://router.example.com/v1",
          apiKey: "router-key",
          model: "gpt-4o-mini"
        },
        main: {
          baseUrl: "https://main.example.com",
          apiKey: "main-key",
          model: "gpt-4o"
        }
      }
    });

    const runtime: KokoroRuntime = createLiveKokoroRuntime(env);
    cleanups.push(() => runtime.stop());
    expect(typeof runtime.start).toBe("function");
    expect(typeof runtime.stop).toBe("function");
    expect(typeof runtime.whenIdle).toBe("function");

    expect(() =>
      loadKokoroLiveConfig({
        ONEBOT_WS_URL: "ws://127.0.0.1:3001"
      })
    ).toThrow(/KOKORO_OWNER_IDS/);
  });

  test("parses optional KOKORO_WEB_ENABLED, KOKORO_WEB_HOST, and KOKORO_WEB_PORT env configuration", () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "kokoro-cli-web-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));

    const baseEnv = {
      KOKORO_OWNER_IDS: "987654321",
      KOKORO_DATA_DIR: dataDir,
      OPENAI_API_KEY: "test-key"
    };

    const enabledByPort = loadKokoroLiveConfig({
      ...baseEnv,
      KOKORO_WEB_PORT: "0"
    });
    expect(enabledByPort.web).toEqual({
      enabled: true,
      host: "127.0.0.1",
      port: 0
    });

    const explicitConfig = loadKokoroLiveConfig({
      ...baseEnv,
      KOKORO_WEB_ENABLED: "true",
      KOKORO_WEB_HOST: "127.0.0.1",
      KOKORO_WEB_PORT: "3210"
    });
    expect(explicitConfig.web).toEqual({
      enabled: true,
      host: "127.0.0.1",
      port: 3210
    });

    const disabledConfig = loadKokoroLiveConfig({
      ...baseEnv,
      KOKORO_WEB_ENABLED: "false",
      KOKORO_WEB_PORT: "3210"
    });
    expect(disabledConfig.web).toEqual({
      enabled: false,
      host: "127.0.0.1",
      port: 3210
    });

    expect(() =>
      loadKokoroLiveConfig({
        ...baseEnv,
        KOKORO_WEB_PORT: "invalid"
      })
    ).toThrow(/KOKORO_WEB_PORT/);
  });

  test("parses optional ASR endpoint and yt-dlp / Bilibili cookies env configuration", () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "kokoro-cli-asr-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));

    const config = loadKokoroLiveConfig({
      KOKORO_OWNER_IDS: "987654321",
      KOKORO_DATA_DIR: dataDir,
      OPENAI_API_KEY: "shared-key",
      KOKORO_ASR_BASE_URL: "https://asr.example.com/v1",
      KOKORO_ASR_API_KEY: "asr-key",
      KOKORO_ASR_MODEL: "whisper-large-v3",
      KOKORO_YTDLP_PATH: "/opt/bin/yt-dlp",
      KOKORO_FFMPEG_PATH: "/opt/bin/ffmpeg",
      KOKORO_BILIBILI_COOKIES_FILE: "/data/cookies.txt",
      KOKORO_YTDLP_TIMEOUT_MS: "60000"
    });

    expect(config.openai.asr).toEqual({
      baseUrl: "https://asr.example.com/v1",
      apiKey: "asr-key",
      model: "whisper-large-v3"
    });
    expect(config.ytdlp).toEqual({
      ytdlpPath: "/opt/bin/yt-dlp",
      ffmpegPath: "/opt/bin/ffmpeg",
      cookiesFile: "/data/cookies.txt",
      timeoutMs: 60_000
    });
  });
});
