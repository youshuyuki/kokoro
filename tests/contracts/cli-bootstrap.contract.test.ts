import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { afterEach, describe, expect, test } from "vitest";
import {
  createLiveKokoroRuntime,
  loadDotEnvIfPresent,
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
      researchMaxSteps: 22,
      researchRepeatFailureLimit: 3,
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

    const minimalDefaults = loadKokoroLiveConfig({
      KOKORO_OWNER_IDS: "987654321",
      OPENAI_API_KEY: "shared-key"
    });
    expect(minimalDefaults).toEqual({
      ownerIds: ["987654321"],
      dataDir: path.join(process.cwd(), "data"),
      sqlitePath: undefined,
      workspaceDir: undefined,
      debounceMs: 45_000,
      researchMaxSteps: 22,
      researchRepeatFailureLimit: 3,
      napcat: {
        wsUrl: "ws://127.0.0.1:3001",
        accessToken: undefined,
        selfId: undefined,
        channelId: "qq-napcat"
      },
      openai: {
        router: {
          baseUrl: "https://api.openai.com/v1",
          apiKey: "shared-key",
          model: "gpt-4o-mini"
        },
        main: {
          baseUrl: "https://api.openai.com/v1",
          apiKey: "shared-key",
          model: "gpt-4o"
        }
      }
    });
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
      KOKORO_YTDLP_TIMEOUT_MS: "60000",
      KOKORO_YTDLP_TEMP_DIR: "/data/tmp"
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
      timeoutMs: 60_000,
      tempDir: "/data/tmp"
    });
  });

  test("parses and validates research guardrails, daily token budget, soft-intent decay, and timezone offset env vars", () => {
    const dataDirPlus = mkdtempSync(path.join(tmpdir(), "kokoro-cli-tz-plus-"));
    const dataDirMinus = mkdtempSync(path.join(tmpdir(), "kokoro-cli-tz-minus-"));
    cleanups.push(() => rmSync(dataDirPlus, { recursive: true, force: true }));
    cleanups.push(() => rmSync(dataDirMinus, { recursive: true, force: true }));

    const baseEnv = {
      KOKORO_OWNER_IDS: "987654321",
      OPENAI_API_KEY: "shared-key"
    };

    const configured = loadKokoroLiveConfig({
      ...baseEnv,
      KOKORO_DATA_DIR: dataDirPlus,
      KOKORO_RESEARCH_MAX_STEPS: "25",
      KOKORO_RESEARCH_REPEAT_FAILURE_LIMIT: "4",
      KOKORO_DAILY_TOKEN_BUDGET: "150000",
      KOKORO_SOFT_INTENT_DECAY_MS: "86400000",
      KOKORO_TIMEZONE_OFFSET_MINUTES: "480"
    });
    expect(configured.researchMaxSteps).toBe(25);
    expect(configured.researchRepeatFailureLimit).toBe(4);
    expect(configured.dailyTokenBudget).toBe(150_000);
    expect(configured.softIntentDecayMs).toBe(86_400_000);
    expect(configured.timezoneOffsetMinutes).toBe(480);

    const zeroAndNegativeTz = loadKokoroLiveConfig({
      ...baseEnv,
      KOKORO_DATA_DIR: dataDirMinus,
      KOKORO_TIMEZONE_OFFSET_MINUTES: "0"
    });
    expect(zeroAndNegativeTz.timezoneOffsetMinutes).toBe(0);

    const minusTz = loadKokoroLiveConfig({
      ...baseEnv,
      KOKORO_DATA_DIR: dataDirMinus,
      KOKORO_TIMEZONE_OFFSET_MINUTES: "-300"
    });
    expect(minusTz.timezoneOffsetMinutes).toBe(-300);

    // Verify timezone offset flows into createKokoroRuntime via getDailyTokenSpend() dayKey
    const runtimePlus14 = createLiveKokoroRuntime({
      ...baseEnv,
      KOKORO_DATA_DIR: dataDirPlus,
      KOKORO_TIMEZONE_OFFSET_MINUTES: "840"
    });
    cleanups.push(() => runtimePlus14.stop());
    const runtimeMinus12 = createLiveKokoroRuntime({
      ...baseEnv,
      KOKORO_DATA_DIR: dataDirMinus,
      KOKORO_TIMEZONE_OFFSET_MINUTES: "-720"
    });
    cleanups.push(() => runtimeMinus12.stop());
    expect(runtimePlus14.getDailyTokenSpend().dayKey).not.toBe(
      runtimeMinus12.getDailyTokenSpend().dayKey
    );

    const invalidCases: Array<[string, string]> = [
      ["KOKORO_DEBOUNCE_MS", "-1"],
      ["KOKORO_DEBOUNCE_MS", "not-a-number"],
      ["KOKORO_RESEARCH_MAX_STEPS", "0"],
      ["KOKORO_RESEARCH_MAX_STEPS", "-2"],
      ["KOKORO_RESEARCH_MAX_STEPS", "22.5"],
      ["KOKORO_RESEARCH_MAX_STEPS", "abc"],
      ["KOKORO_RESEARCH_REPEAT_FAILURE_LIMIT", "0"],
      ["KOKORO_RESEARCH_REPEAT_FAILURE_LIMIT", "-1"],
      ["KOKORO_RESEARCH_REPEAT_FAILURE_LIMIT", "3.1"],
      ["KOKORO_DAILY_TOKEN_BUDGET", "0"],
      ["KOKORO_DAILY_TOKEN_BUDGET", "-500"],
      ["KOKORO_DAILY_TOKEN_BUDGET", "10.5"],
      ["KOKORO_SOFT_INTENT_DECAY_MS", "0"],
      ["KOKORO_SOFT_INTENT_DECAY_MS", "-1000"],
      ["KOKORO_SOFT_INTENT_DECAY_MS", "fast"],
      ["KOKORO_TIMEZONE_OFFSET_MINUTES", "480.5"],
      ["KOKORO_TIMEZONE_OFFSET_MINUTES", "UTC+8"],
      ["KOKORO_WEB_ENABLED", "maybe"],
      ["KOKORO_YTDLP_TIMEOUT_MS", "0"],
      ["KOKORO_YTDLP_TIMEOUT_MS", "-5"]
    ];

    for (const [key, value] of invalidCases) {
      expect(() =>
        loadKokoroLiveConfig({
          ...baseEnv,
          KOKORO_DATA_DIR: dataDirPlus,
          [key]: value
        })
      ).toThrow(new RegExp(key));
    }

    expect(() =>
      loadKokoroLiveConfig({
        KOKORO_OWNER_IDS: "987654321",
        KOKORO_DATA_DIR: dataDirPlus
      })
    ).toThrow(/OPENAI_API_KEY|KOKORO_ROUTER_API_KEY/);
  });

  test("loadDotEnvIfPresent loads missing keys from .env without overriding existing env and createLiveKokoroRuntime writes only inside KOKORO_DATA_DIR", async () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), "kokoro-dotenv-"));
    const cwdDir = path.join(tempRoot, "cwd");
    const dataDir = path.join(tempRoot, "data-only");
    const envPath = path.join(tempRoot, ".env");
    const prevCwd = process.cwd();
    const prevValA = process.env.KOKORO_TEST_DOTENV_A;
    const prevValB = process.env.KOKORO_TEST_DOTENV_B;

    cleanups.push(() => {
      process.chdir(prevCwd);
      if (prevValA === undefined) {
        delete process.env.KOKORO_TEST_DOTENV_A;
      } else {
        process.env.KOKORO_TEST_DOTENV_A = prevValA;
      }
      if (prevValB === undefined) {
        delete process.env.KOKORO_TEST_DOTENV_B;
      } else {
        process.env.KOKORO_TEST_DOTENV_B = prevValB;
      }
      rmSync(tempRoot, { recursive: true, force: true });
    });

    expect(loadDotEnvIfPresent(envPath)).toBe(false);

    writeFileSync(
      envPath,
      [
        "KOKORO_TEST_DOTENV_A=from_dotenv",
        "KOKORO_TEST_DOTENV_B=loaded_from_file"
      ].join("\n"),
      "utf8"
    );
    process.env.KOKORO_TEST_DOTENV_A = "already_set";
    delete process.env.KOKORO_TEST_DOTENV_B;

    expect(loadDotEnvIfPresent(envPath)).toBe(true);
    expect(process.env.KOKORO_TEST_DOTENV_A).toBe("already_set");
    expect(process.env.KOKORO_TEST_DOTENV_B).toBe("loaded_from_file");

    mkdirSync(cwdDir, { recursive: true });
    process.chdir(cwdDir);

    const runtime = createLiveKokoroRuntime({
      KOKORO_OWNER_IDS: "987654321",
      KOKORO_DATA_DIR: dataDir,
      OPENAI_API_KEY: "shared-key"
    });
    cleanups.push(() => runtime.stop());

    expect(readdirSync(cwdDir)).toEqual([]);
    expect(readdirSync(dataDir)).toContain("kokoro.db");
  });

  test(".env.example parses cleanly into a valid KokoroLiveConfig", () => {
    const rawTemplate = readFileSync(
      path.resolve(process.cwd(), ".env.example"),
      "utf8"
    );
    const parsedEnv = parseEnv(rawTemplate) as NodeJS.ProcessEnv;
    const config = loadKokoroLiveConfig(parsedEnv);

    expect(config.ownerIds).toEqual(["123456789"]);
    expect(config.dataDir).toBe("./data/kokoro");
    expect(config.debounceMs).toBe(45_000);
    expect(config.timezoneOffsetMinutes).toBe(480);
    expect(config.researchMaxSteps).toBe(22);
    expect(config.researchRepeatFailureLimit).toBe(3);
    expect(config.dailyTokenBudget).toBe(200_000);
    expect(config.softIntentDecayMs).toBe(604_800_000);
    expect(config.openai.router.model).toBe("gpt-4o-mini");
    expect(config.openai.main.model).toBe("gpt-4o");
    expect(config.openai.asr?.model).toBe("whisper-1");
    expect(config.web).toEqual({
      enabled: true,
      host: "127.0.0.1",
      port: 3210
    });
  });
});
