import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { NapCatChannel, type NapCatChannelOptions } from "../adapters/napcat/napcat-channel.js";
import {
  OpenAIModelGateway,
  type OpenAIModelGatewayConfig
} from "../adapters/openai/openai-model-gateway.js";
import type { YtdlpToolsOptions } from "../adapters/bilibili/ytdlp-tools.js";
import { createDefaultExternalTools } from "../adapters/web/http-web-fetcher.js";
import type { HttpWebSearcherOptions } from "../adapters/web/http-web-searcher.js";
import type { KokoroRuntime, WebConsoleOptions } from "../domain/types.js";
import { systemClock } from "../ports/clock.js";
import { createKokoroRuntime } from "../runtime/create-runtime.js";
import {
  DEFAULT_RESEARCH_MAX_STEPS,
  DEFAULT_RESEARCH_REPEAT_FAILURE_LIMIT
} from "../tasks/research-runner.js";

export interface KokoroLiveConfig {
  ownerIds: string[];
  dataDir: string;
  sqlitePath?: string;
  workspaceDir?: string;
  debounceMs: number;
  researchMaxSteps: number;
  researchRepeatFailureLimit: number;
  dailyTokenBudget?: number;
  softIntentDecayMs?: number;
  timezoneOffsetMinutes?: number;
  napcat: Pick<NapCatChannelOptions, "wsUrl" | "accessToken" | "selfId" | "channelId">;
  openai: Pick<OpenAIModelGatewayConfig, "router" | "main" | "asr">;
  ytdlp?: Pick<
    YtdlpToolsOptions,
    "ytdlpPath" | "ffmpegPath" | "cookiesFile" | "timeoutMs" | "tempDir"
  >;
  webSearch?: Pick<HttpWebSearcherOptions, "searchUrl" | "apiKey" | "timeoutMs">;
  web?: WebConsoleOptions;
}

function readOptionalEnv(
  env: NodeJS.ProcessEnv,
  key: string
): string | undefined {
  const value = env[key]?.trim();
  return value && value.length > 0 ? value : undefined;
}

function parseOwnerIds(raw: string | undefined): string[] {
  const ids = (raw ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  if (ids.length === 0) {
    throw new Error(
      "Missing required environment variable KOKORO_OWNER_IDS (comma-separated QQ IDs)."
    );
  }
  return ids;
}

function parseDebounceMs(raw: string | undefined): number {
  if (!raw) {
    return 45_000;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new RangeError(`Invalid KOKORO_DEBOUNCE_MS: ${raw}`);
  }
  return parsed;
}

function parseOptionalPositiveIntEnv(
  raw: string | undefined,
  envName: string
): number | undefined {
  if (!raw) {
    return undefined;
  }
  if (!/^[+-]?\d+$/.test(raw)) {
    throw new RangeError(`Invalid ${envName}: ${raw}`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new RangeError(`Invalid ${envName}: ${raw}`);
  }
  return parsed;
}

function parseOptionalFiniteIntEnv(
  raw: string | undefined,
  envName: string
): number | undefined {
  if (!raw) {
    return undefined;
  }
  if (!/^[+-]?\d+$/.test(raw)) {
    throw new RangeError(`Invalid ${envName}: ${raw}`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed)) {
    throw new RangeError(`Invalid ${envName}: ${raw}`);
  }
  return parsed === 0 ? 0 : parsed;
}

function resolveRequiredApiKey(
  env: NodeJS.ProcessEnv,
  tierKey: string,
  sharedKey: string
): string {
  const key = readOptionalEnv(env, tierKey) ?? readOptionalEnv(env, sharedKey);
  if (!key) {
    throw new Error(
      `Missing required API key environment variable ${tierKey} (or ${sharedKey}).`
    );
  }
  return key;
}

function parseWebBoolean(raw: string | undefined): boolean | undefined {
  if (!raw) {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  throw new RangeError(`Invalid KOKORO_WEB_ENABLED: ${raw}`);
}

function parseWebPort(raw: string | undefined): number | undefined {
  if (!raw) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new RangeError(`Invalid KOKORO_WEB_PORT: ${raw}`);
  }
  const port = Number.parseInt(raw, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(`Invalid KOKORO_WEB_PORT: ${raw}`);
  }
  return port;
}

function parseWebConfig(env: NodeJS.ProcessEnv): WebConsoleOptions | undefined {
  const rawEnabled = readOptionalEnv(env, "KOKORO_WEB_ENABLED");
  const rawHost = readOptionalEnv(env, "KOKORO_WEB_HOST");
  const rawPort = readOptionalEnv(env, "KOKORO_WEB_PORT");

  if (!rawEnabled && !rawHost && !rawPort) {
    return undefined;
  }

  const parsedEnabled = parseWebBoolean(rawEnabled);
  const port = parseWebPort(rawPort) ?? 3210;
  const host = rawHost ?? "127.0.0.1";
  const enabled = parsedEnabled ?? rawPort !== undefined;

  return {
    enabled,
    host,
    port
  };
}

export function loadKokoroLiveConfig(
  env: NodeJS.ProcessEnv = process.env
): KokoroLiveConfig {
  const ownerIds = parseOwnerIds(readOptionalEnv(env, "KOKORO_OWNER_IDS"));
  const dataDir =
    readOptionalEnv(env, "KOKORO_DATA_DIR") ?? path.join(process.cwd(), "data");
  const sqlitePath = readOptionalEnv(env, "KOKORO_SQLITE_PATH");
  const workspaceDir = readOptionalEnv(env, "KOKORO_WORKSPACE_DIR");
  const debounceMs = parseDebounceMs(readOptionalEnv(env, "KOKORO_DEBOUNCE_MS"));
  const researchMaxSteps =
    parseOptionalPositiveIntEnv(
      readOptionalEnv(env, "KOKORO_RESEARCH_MAX_STEPS"),
      "KOKORO_RESEARCH_MAX_STEPS"
    ) ?? DEFAULT_RESEARCH_MAX_STEPS;
  const researchRepeatFailureLimit =
    parseOptionalPositiveIntEnv(
      readOptionalEnv(env, "KOKORO_RESEARCH_REPEAT_FAILURE_LIMIT"),
      "KOKORO_RESEARCH_REPEAT_FAILURE_LIMIT"
    ) ?? DEFAULT_RESEARCH_REPEAT_FAILURE_LIMIT;
  const dailyTokenBudget = parseOptionalPositiveIntEnv(
    readOptionalEnv(env, "KOKORO_DAILY_TOKEN_BUDGET"),
    "KOKORO_DAILY_TOKEN_BUDGET"
  );
  const softIntentDecayMs = parseOptionalPositiveIntEnv(
    readOptionalEnv(env, "KOKORO_SOFT_INTENT_DECAY_MS"),
    "KOKORO_SOFT_INTENT_DECAY_MS"
  );
  const timezoneOffsetMinutes = parseOptionalFiniteIntEnv(
    readOptionalEnv(env, "KOKORO_TIMEZONE_OFFSET_MINUTES"),
    "KOKORO_TIMEZONE_OFFSET_MINUTES"
  );
  const web = parseWebConfig(env);

  const sharedBaseUrl =
    readOptionalEnv(env, "OPENAI_BASE_URL") ?? "https://api.openai.com/v1";

  const asrBaseUrl = readOptionalEnv(env, "KOKORO_ASR_BASE_URL");
  const asrApiKey = readOptionalEnv(env, "KOKORO_ASR_API_KEY");
  const asrModel = readOptionalEnv(env, "KOKORO_ASR_MODEL");
  const asrConfig =
    asrBaseUrl || asrApiKey || asrModel
      ? {
          baseUrl: asrBaseUrl ?? sharedBaseUrl,
          apiKey:
            asrApiKey ??
            readOptionalEnv(env, "KOKORO_MAIN_API_KEY") ??
            resolveRequiredApiKey(env, "KOKORO_ASR_API_KEY", "OPENAI_API_KEY"),
          model: asrModel ?? "whisper-1"
        }
      : undefined;

  const ytdlpPath = readOptionalEnv(env, "KOKORO_YTDLP_PATH");
  const ffmpegPath = readOptionalEnv(env, "KOKORO_FFMPEG_PATH");
  const cookiesFile = readOptionalEnv(env, "KOKORO_BILIBILI_COOKIES_FILE");
  const ytdlpTempDir = readOptionalEnv(env, "KOKORO_YTDLP_TEMP_DIR");
  const rawYtdlpTimeout = readOptionalEnv(env, "KOKORO_YTDLP_TIMEOUT_MS");
  const ytdlpTimeoutMs = rawYtdlpTimeout ? Number(rawYtdlpTimeout) : undefined;
  if (
    ytdlpTimeoutMs !== undefined &&
    (!Number.isFinite(ytdlpTimeoutMs) || ytdlpTimeoutMs <= 0)
  ) {
    throw new RangeError(`Invalid KOKORO_YTDLP_TIMEOUT_MS: ${rawYtdlpTimeout}`);
  }
  const ytdlpConfig =
    ytdlpPath || ffmpegPath || cookiesFile || ytdlpTempDir || ytdlpTimeoutMs !== undefined
      ? {
          ...(ytdlpPath ? { ytdlpPath } : {}),
          ...(ffmpegPath ? { ffmpegPath } : {}),
          ...(cookiesFile ? { cookiesFile } : {}),
          ...(ytdlpTempDir ? { tempDir: ytdlpTempDir } : {}),
          ...(ytdlpTimeoutMs !== undefined ? { timeoutMs: ytdlpTimeoutMs } : {})
        }
      : undefined;

  const webSearchUrl = readOptionalEnv(env, "KOKORO_WEB_SEARCH_URL");
  const webSearchApiKey = readOptionalEnv(env, "KOKORO_WEB_SEARCH_API_KEY");
  const rawWebSearchTimeout = readOptionalEnv(env, "KOKORO_WEB_SEARCH_TIMEOUT_MS");
  const webSearchTimeoutMs = rawWebSearchTimeout
    ? parseOptionalPositiveIntEnv(rawWebSearchTimeout, "KOKORO_WEB_SEARCH_TIMEOUT_MS")
    : undefined;
  const webSearchConfig =
    webSearchUrl || webSearchApiKey || webSearchTimeoutMs !== undefined
      ? {
          ...(webSearchUrl ? { searchUrl: webSearchUrl } : {}),
          ...(webSearchApiKey ? { apiKey: webSearchApiKey } : {}),
          ...(webSearchTimeoutMs !== undefined ? { timeoutMs: webSearchTimeoutMs } : {})
        }
      : undefined;

  return {
    ownerIds,
    dataDir,
    sqlitePath,
    workspaceDir,
    debounceMs,
    researchMaxSteps,
    researchRepeatFailureLimit,
    ...(dailyTokenBudget !== undefined ? { dailyTokenBudget } : {}),
    ...(softIntentDecayMs !== undefined ? { softIntentDecayMs } : {}),
    ...(timezoneOffsetMinutes !== undefined ? { timezoneOffsetMinutes } : {}),
    napcat: {
      wsUrl: readOptionalEnv(env, "ONEBOT_WS_URL") ?? "ws://127.0.0.1:3001",
      accessToken: readOptionalEnv(env, "ONEBOT_ACCESS_TOKEN"),
      selfId: readOptionalEnv(env, "ONEBOT_SELF_ID"),
      channelId: readOptionalEnv(env, "ONEBOT_CHANNEL_ID") ?? "qq-napcat"
    },
    openai: {
      router: {
        baseUrl: readOptionalEnv(env, "KOKORO_ROUTER_BASE_URL") ?? sharedBaseUrl,
        apiKey: resolveRequiredApiKey(env, "KOKORO_ROUTER_API_KEY", "OPENAI_API_KEY"),
        model: readOptionalEnv(env, "KOKORO_ROUTER_MODEL") ?? "gpt-4o-mini"
      },
      main: {
        baseUrl: readOptionalEnv(env, "KOKORO_MAIN_BASE_URL") ?? sharedBaseUrl,
        apiKey: resolveRequiredApiKey(env, "KOKORO_MAIN_API_KEY", "OPENAI_API_KEY"),
        model: readOptionalEnv(env, "KOKORO_MAIN_MODEL") ?? "gpt-4o"
      },
      ...(asrConfig ? { asr: asrConfig } : {})
    },
    ...(ytdlpConfig ? { ytdlp: ytdlpConfig } : {}),
    ...(webSearchConfig ? { webSearch: webSearchConfig } : {}),
    ...(web ? { web } : {})
  };
}

export function createLiveKokoroRuntimeFromConfig(
  config: KokoroLiveConfig
): KokoroRuntime {
  const channel = new NapCatChannel({
    ...config.napcat,
    retryOnInitialConnect: true
  });
  const modelGateway = new OpenAIModelGateway(config.openai);

  return createKokoroRuntime(
    {
      channel,
      modelGateway,
      externalTools: createDefaultExternalTools({
        ytdlp: {
          ...(config.ytdlp ?? {}),
          tempDir: config.ytdlp?.tempDir ?? path.join(config.dataDir, "tmp")
        },
        ...(config.webSearch ? { webSearch: config.webSearch } : {})
      }),
      clock: systemClock
    },
    {
      ownerIds: config.ownerIds,
      ...(config.napcat.channelId
        ? { defaultChannelId: config.napcat.channelId }
        : {}),
      dataDir: config.dataDir,
      sqlitePath: config.sqlitePath,
      workspaceDir: config.workspaceDir,
      debounceMs: config.debounceMs,
      researchMaxSteps: config.researchMaxSteps,
      researchRepeatFailureLimit: config.researchRepeatFailureLimit,
      ...(config.dailyTokenBudget !== undefined
        ? { dailyTokenBudget: config.dailyTokenBudget }
        : {}),
      ...(config.softIntentDecayMs !== undefined
        ? { softIntentDecayMs: config.softIntentDecayMs }
        : {}),
      ...(config.timezoneOffsetMinutes !== undefined
        ? { timezoneOffsetMinutes: config.timezoneOffsetMinutes }
        : {}),
      ...(config.web ? { web: config.web } : {})
    }
  );
}

export function createLiveKokoroRuntime(
  env: NodeJS.ProcessEnv = process.env
): KokoroRuntime {
  const config = loadKokoroLiveConfig(env);
  return createLiveKokoroRuntimeFromConfig(config);
}

export function formatStartupBanner(): string {
  return [
    "Kokoro core runtime is ready.",
    "Channel and cloud model adapters are wired via createKokoroRuntime(ports, options)."
  ].join(" ");
}

export function loadDotEnvIfPresent(
  envFilePath: string = path.resolve(process.cwd(), ".env")
): boolean {
  if (!existsSync(envFilePath)) {
    return false;
  }
  if (typeof process.loadEnvFile === "function") {
    process.loadEnvFile(envFilePath);
  }
  return true;
}

export async function runCli(
  env: NodeJS.ProcessEnv = process.env
): Promise<KokoroRuntime> {
  if (env === process.env) {
    loadDotEnvIfPresent();
  }
  const config = loadKokoroLiveConfig(env);
  const runtime = createLiveKokoroRuntimeFromConfig(config);
  await runtime.start();
  const webAddress = runtime.getWebAddress();
  const webSuffix = webAddress ? ` Web console at ${webAddress.url}.` : "";
  console.log(
    `${formatStartupBanner()} NapCat WebSocket target (${config.napcat.wsUrl}) for owners [${config.ownerIds.join(", ")}].${webSuffix}`
  );

  const shutdown = async () => {
    await runtime.stop();
  };
  process.once("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown().finally(() => process.exit(0));
  });

  return runtime;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runCli().catch((err) => {
    console.error("[kokoro] Failed to start live runtime:", err);
    process.exitCode = 1;
  });
}
