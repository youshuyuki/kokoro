import { execFile } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  BilibiliAudioResult,
  BilibiliSubtitlesResult,
  BilibiliVideoProbeResult,
  ExternalToolsPort,
  ExtractedKeyframe,
  ExtractVideoKeyframesResult,
  VideoMetadata
} from "../../ports/external-tools.js";
import {
  formatTimestampLabel,
  parseSubtitleContent,
  parseYtdlpBilibiliJson,
  rankSubtitleTracks
} from "./ytdlp-parser.js";

export interface CommandInvocation {
  command: string;
  args: string[];
  timeoutMs?: number;
}

export type CommandRunner = (
  command: string,
  args: string[],
  options?: { timeoutMs?: number }
) => Promise<{ stdout: string; stderr: string }>;

export interface YtdlpToolsOptions {
  ytdlpPath?: string;
  ffmpegPath?: string;
  cookiesFile?: string;
  tempDir?: string;
  timeoutMs?: number;
  maxComments?: number;
  maxKeyframes?: number;
  fetch?: typeof globalThis.fetch;
  execCommand?: CommandRunner;
}

const DEFAULT_YTDLP_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_COMMENTS = 20;
const DEFAULT_MAX_KEYFRAMES = 6;
const AUDIO_EXTENSIONS = new Set([".mp3", ".m4a", ".wav", ".opus", ".flac", ".ogg", ".webm"]);
const MIME_BY_EXT: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".opus": "audio/opus",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".webm": "audio/webm"
};

function defaultExecCommand(
  command: string,
  args: string[],
  options?: { timeoutMs?: number }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        timeout: options?.timeoutMs ?? DEFAULT_YTDLP_TIMEOUT_MS,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        if (error) {
          const stderrText = stderr?.trim();
          const detail = stderrText ? `${error.message}: ${stderrText}` : error.message;
          reject(new Error(detail));
          return;
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

function safeRmDir(dirPath: string): void {
  try {
    rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors on temp directories
  }
}

function buildCookiesArgs(cookiesFile?: string): string[] {
  if (!cookiesFile || cookiesFile.trim().length === 0) {
    return [];
  }
  return ["--cookies", cookiesFile.trim()];
}

function buildFfmpegLocationArgs(ffmpegPath?: string): string[] {
  if (!ffmpegPath || ffmpegPath === "ffmpeg") {
    return [];
  }
  return ["--ffmpeg-location", ffmpegPath];
}

function computeSampleTimestamps(durationSeconds: number, count: number): number[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || count <= 0) {
    return [];
  }
  const timestamps: number[] = [];
  for (let i = 1; i <= count; i++) {
    const raw = (i / (count + 1)) * durationSeconds;
    const clamped = Math.max(0, Math.min(Math.floor(durationSeconds), Math.floor(raw)));
    if (!timestamps.includes(clamped)) {
      timestamps.push(clamped);
    }
  }
  return timestamps;
}

export class YtdlpBilibiliTools implements ExternalToolsPort {
  private readonly ytdlpPath: string;
  private readonly ffmpegPath: string;
  private readonly cookiesFile?: string;
  private readonly tempDir?: string;
  private readonly timeoutMs: number;
  private readonly maxComments: number;
  private readonly maxKeyframes: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly execCommand: CommandRunner;

  constructor(options?: YtdlpToolsOptions) {
    this.ytdlpPath = options?.ytdlpPath?.trim() || "yt-dlp";
    this.ffmpegPath = options?.ffmpegPath?.trim() || "ffmpeg";
    this.cookiesFile = options?.cookiesFile?.trim() || undefined;
    this.tempDir = options?.tempDir?.trim() || undefined;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_YTDLP_TIMEOUT_MS;
    this.maxComments = options?.maxComments ?? DEFAULT_MAX_COMMENTS;
    this.maxKeyframes = options?.maxKeyframes ?? DEFAULT_MAX_KEYFRAMES;
    this.fetchImpl = options?.fetch ?? globalThis.fetch;
    this.execCommand = options?.execCommand ?? defaultExecCommand;
  }

  private createJobTempDir(prefix: string): string {
    const baseDir = this.tempDir ?? tmpdir();
    if (this.tempDir) {
      mkdirSync(baseDir, { recursive: true });
    }
    return mkdtempSync(path.join(baseDir, prefix));
  }

  private buildCacheArgs(): string[] {
    return this.tempDir ? ["--no-cache-dir"] : [];
  }

  async probeBilibiliVideo(url: string): Promise<BilibiliVideoProbeResult> {
    const args = [
      "--dump-single-json",
      "--skip-download",
      "--no-playlist",
      "--write-subs",
      "--write-auto-subs",
      "--sub-langs",
      "all,-danmaku",
      "--write-comments",
      "--extractor-args",
      "bilibili:prefer_multi_flv",
      ...this.buildCacheArgs(),
      ...buildCookiesArgs(this.cookiesFile),
      url
    ];

    try {
      const { stdout } = await this.execCommand(this.ytdlpPath, args, {
        timeoutMs: this.timeoutMs
      });
      return parseYtdlpBilibiliJson(stdout, url, { maxComments: this.maxComments });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        url,
        extractionStatus: "limited",
        errorReason: reason || "yt-dlp 元数据探测失败"
      };
    }
  }

  async probeVideoMetadata(url: string): Promise<VideoMetadata> {
    const probe = await this.probeBilibiliVideo(url);
    return {
      url: probe.url,
      ...(probe.title ? { title: probe.title } : {}),
      ...(probe.durationSeconds !== undefined
        ? { durationSeconds: probe.durationSeconds }
        : {}),
      ...(probe.subtitlesAvailable !== undefined
        ? { subtitlesAvailable: probe.subtitlesAvailable }
        : {}),
      extractionStatus: probe.extractionStatus
    };
  }

  async fetchBilibiliSubtitles(
    url: string,
    options?: { probe?: BilibiliVideoProbeResult }
  ): Promise<BilibiliSubtitlesResult> {
    const probe = options?.probe ?? (await this.probeBilibiliVideo(url));
    if (probe.extractionStatus === "limited") {
      return {
        url,
        topComments: probe.topComments,
        extractionStatus: "limited",
        errorReason: probe.errorReason ?? "视频元数据不可用"
      };
    }

    if (probe.inlineSubtitlesText && probe.inlineSubtitlesText.trim().length > 0) {
      return {
        url,
        ...(probe.subtitleLanguage ? { language: probe.subtitleLanguage } : {}),
        text: probe.inlineSubtitlesText,
        ...(probe.subtitleCues ? { cues: probe.subtitleCues } : {}),
        ...(probe.topComments ? { topComments: probe.topComments } : {}),
        extractionStatus: "full"
      };
    }

    const tracks = rankSubtitleTracks(probe.subtitleTracks ?? []);
    if (tracks.length === 0) {
      return {
        url,
        ...(probe.topComments ? { topComments: probe.topComments } : {}),
        text: "",
        cues: [],
        extractionStatus: "full"
      };
    }

    let lastError: string | undefined;
    for (const track of tracks) {
      if (track.data) {
        const parsed = parseSubtitleContent(track.data, track.ext);
        if (parsed.text.trim().length > 0) {
          return {
            url,
            language: track.lang,
            ext: track.ext,
            text: parsed.text,
            cues: parsed.cues,
            ...(probe.topComments ? { topComments: probe.topComments } : {}),
            extractionStatus: "full"
          };
        }
      }

      if (!track.url) {
        continue;
      }

      try {
        const response = await this.fetchImpl(track.url, {
          method: "GET",
          signal: AbortSignal.timeout(this.timeoutMs)
        });
        if (!response.ok) {
          lastError = `字幕下载失败: HTTP ${response.status}`;
          continue;
        }
        const body = await response.text();
        const parsed = parseSubtitleContent(body, track.ext);
        if (parsed.text.trim().length > 0) {
          return {
            url,
            language: track.lang,
            ext: track.ext,
            text: parsed.text,
            cues: parsed.cues,
            ...(probe.topComments ? { topComments: probe.topComments } : {}),
            extractionStatus: "full"
          };
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }

    return {
      url,
      ...(probe.topComments ? { topComments: probe.topComments } : {}),
      extractionStatus: "limited",
      errorReason: lastError ?? "未能解析出有效字幕内容"
    };
  }

  async extractBilibiliAudio(url: string): Promise<BilibiliAudioResult> {
    const tempDir = this.createJobTempDir("kokoro-bili-audio-");
    const outputTemplate = path.join(tempDir, "%(id)s.%(ext)s");
    const args = [
      "-f",
      "bestaudio",
      "-x",
      "--audio-format",
      "mp3",
      "--audio-quality",
      "0",
      "--no-playlist",
      ...this.buildCacheArgs(),
      ...buildFfmpegLocationArgs(this.ffmpegPath),
      ...buildCookiesArgs(this.cookiesFile),
      "-o",
      outputTemplate,
      url
    ];

    try {
      await this.execCommand(this.ytdlpPath, args, { timeoutMs: this.timeoutMs });
      const entries = readdirSync(tempDir);
      const audioName =
        entries.find((name) => AUDIO_EXTENSIONS.has(path.extname(name).toLowerCase())) ??
        entries[0];
      if (!audioName) {
        safeRmDir(tempDir);
        return {
          url,
          extractionStatus: "limited",
          errorReason: "yt-dlp 未产出音频文件"
        };
      }
      const filePath = path.join(tempDir, audioName);
      const ext = path.extname(audioName).toLowerCase();
      return {
        url,
        filePath,
        fileName: audioName,
        mimeType: MIME_BY_EXT[ext] ?? "audio/mpeg",
        cleanup: () => safeRmDir(tempDir),
        extractionStatus: "full"
      };
    } catch (error) {
      safeRmDir(tempDir);
      const reason = error instanceof Error ? error.message : String(error);
      return {
        url,
        extractionStatus: "limited",
        errorReason: reason || "B站音轨提取失败"
      };
    }
  }

  async extractBilibiliKeyframes(
    url: string,
    options?: {
      maxFrames?: number;
      instruction?: string;
      durationSeconds?: number;
    }
  ): Promise<ExtractVideoKeyframesResult> {
    const tempDir = this.createJobTempDir("kokoro-bili-frames-");
    const maxFrames = Math.max(1, options?.maxFrames ?? this.maxKeyframes);

    try {
      const videoTemplate = path.join(tempDir, "video.%(ext)s");
      const downloadArgs = [
        "-f",
        "bv*[height<=720][ext=mp4]/b[height<=720][ext=mp4]/bv*+ba/b",
        "--no-playlist",
        ...this.buildCacheArgs(),
        ...buildFfmpegLocationArgs(this.ffmpegPath),
        ...buildCookiesArgs(this.cookiesFile),
        "-o",
        videoTemplate,
        url
      ];
      await this.execCommand(this.ytdlpPath, downloadArgs, {
        timeoutMs: this.timeoutMs
      });

      const videoName = readdirSync(tempDir).find((name) => !name.endsWith(".jpg"));
      if (!videoName) {
        return {
          url,
          frames: [],
          extractionStatus: "limited",
          errorReason: "未能下载用于抽帧的视频文件"
        };
      }
      const videoPath = path.join(tempDir, videoName);
      const frames: ExtractedKeyframe[] = [];

      const timestamps =
        options?.durationSeconds && options.durationSeconds > 0
          ? computeSampleTimestamps(options.durationSeconds, maxFrames)
          : [];

      if (timestamps.length > 0) {
        for (let i = 0; i < timestamps.length; i++) {
          const ts = timestamps[i];
          const framePath = path.join(tempDir, `frame_${String(i + 1).padStart(3, "0")}.jpg`);
          await this.execCommand(
            this.ffmpegPath,
            [
              "-ss",
              `${formatTimestampLabel(ts)}.000`,
              "-i",
              videoPath,
              "-frames:v",
              "1",
              "-q:v",
              "2",
              framePath
            ],
            { timeoutMs: this.timeoutMs }
          );
          const bytes = readFileSync(framePath);
          frames.push({
            timestampSeconds: ts,
            mimeType: "image/jpeg",
            dataUrl: `data:image/jpeg;base64,${bytes.toString("base64")}`
          });
        }
      }

      if (frames.length === 0) {
        const scenePattern = path.join(tempDir, "scene_%04d.jpg");
        await this.execCommand(
          this.ffmpegPath,
          [
            "-i",
            videoPath,
            "-vf",
            "select='gt(scene,0.4)'",
            "-fps_mode",
            "vfr",
            "-frames:v",
            String(maxFrames),
            scenePattern
          ],
          { timeoutMs: this.timeoutMs }
        );
        let sceneFiles = readdirSync(tempDir)
          .filter((name) => /^scene_\d+\.jpg$/i.test(name))
          .sort();

        if (sceneFiles.length === 0) {
          const intervalPattern = path.join(tempDir, "interval_%04d.jpg");
          await this.execCommand(
            this.ffmpegPath,
            [
              "-i",
              videoPath,
              "-vf",
              "fps=1/5",
              "-frames:v",
              String(maxFrames),
              intervalPattern
            ],
            { timeoutMs: this.timeoutMs }
          );
          sceneFiles = readdirSync(tempDir)
            .filter((name) => /^interval_\d+\.jpg$/i.test(name))
            .sort();
        }

        for (const file of sceneFiles.slice(0, maxFrames)) {
          const bytes = readFileSync(path.join(tempDir, file));
          frames.push({
            mimeType: "image/jpeg",
            dataUrl: `data:image/jpeg;base64,${bytes.toString("base64")}`
          });
        }
      }

      if (frames.length === 0) {
        return {
          url,
          frames: [],
          extractionStatus: "limited",
          errorReason: "ffmpeg 未抽取到有效关键帧"
        };
      }

      return {
        url,
        frames,
        extractionStatus: "full"
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        url,
        frames: [],
        extractionStatus: "limited",
        errorReason: reason || "B站视频关键帧抽取失败"
      };
    } finally {
      safeRmDir(tempDir);
    }
  }
}

export function createYtdlpExternalTools(options?: YtdlpToolsOptions): ExternalToolsPort {
  const ytdlp = new YtdlpBilibiliTools(options);
  return {
    probeBilibiliVideo: (url) => ytdlp.probeBilibiliVideo(url),
    probeVideoMetadata: (url) => ytdlp.probeVideoMetadata(url),
    fetchBilibiliSubtitles: (url, opts) => ytdlp.fetchBilibiliSubtitles(url, opts),
    extractBilibiliAudio: (url) => ytdlp.extractBilibiliAudio(url),
    extractBilibiliKeyframes: (url, opts) => ytdlp.extractBilibiliKeyframes(url, opts)
  };
}
