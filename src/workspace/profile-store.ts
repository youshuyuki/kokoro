import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  OwnerProfile,
  ProfileChangeLogEntry,
  QuietHoursConfig
} from "../domain/types.js";
import type { Clock } from "../ports/clock.js";
import type { ProfileUpdateCandidate } from "../ports/model-gateway.js";

const DEFAULT_QUIET_HOURS: QuietHoursConfig = {
  start: "23:00",
  end: "08:30"
};
const DEFAULT_DAILY_INTERRUPT_BUDGET = 2;
const DEFAULT_SUMMARY_STYLE = "结论先行，提炼核心要点并结合当前关注领域给出判断";
const EMPTY_PLACEHOLDER = "（暂无，可直接添加条目或通过 Directive 指令增删）";
const MIN_CAUTIOUS_CONFIDENCE = 0.85;
const MAX_AUTO_UPDATES_PER_CAPTURE = 2;
export const GENERIC_PROFILE_TOPICS = new Set([
  "capture",
  "note",
  "notes",
  "link",
  "links",
  "video",
  "article",
  "bookmark",
  "general",
  "other",
  "test",
  "podcast"
]);

interface ExtraMarkdownSection {
  headingLine: string;
  bodyLines: string[];
}

interface ParsedProfileDocument {
  profile: OwnerProfile;
  extraSections: ExtraMarkdownSection[];
}

export type ParsedProfileDirective =
  | { kind: "add_interest"; value: string }
  | { kind: "remove_interest"; value: string }
  | { kind: "add_project"; value: string }
  | { kind: "remove_project"; value: string }
  | { kind: "set_summary_style"; value: string }
  | { kind: "set_quiet_hours"; start: string; end: string }
  | { kind: "set_daily_budget"; budget: number };

function cleanDirectiveValue(raw: string): string {
  return raw
    .trim()
    .replace(/^[“"'「『《【\s]+/, "")
    .replace(/[”"'」』》】。.!！?？\s]+$/, "")
    .trim();
}

export function parseProfileEditDirective(
  rawText: string
): ParsedProfileDirective | undefined {
  const stripped = rawText.trim().replace(/^[?？/]+\s*/, "").trim();
  if (!stripped) {
    return undefined;
  }

  // 1. Remove interest
  const removeInterestPatterns = [
    /^(?:忘掉|忘记|删除|移除|去掉|取消)我对\s*(.+?)\s*的?关注[。.!！]*$/,
    /^从关注领域(?:中)?(?:移除|删除|去掉)[：:\s]*(.+)$/,
    /^不再关注[：:\s]*(.+)$/,
    /^(?:忘掉|忘记|删除|移除|去掉|取消)(?:我的?|我)?关注(?:领域|方向|主题)?的?[：:\s]*(.+)$/
  ];
  for (const pattern of removeInterestPatterns) {
    const m = stripped.match(pattern);
    if (m) {
      const value = cleanDirectiveValue(m[1]);
      if (value) {
        return { kind: "remove_interest", value };
      }
    }
  }

  // 2. Add interest
  const addInterestPatterns = [
    /^把\s*(.+?)\s*(?:加入|添加到?|放到?)(?:我的?)?关注领域[。.!！]*$/,
    /^(?:我的?)?关注领域(?:增加|新增|加上|添加|补充)了?[：:\s]*(.+)$/,
    /^(?:新增|添加|记住我?)(?:一个)?关注(?:领域)?[：:\s]*(.+)$/
  ];
  for (const pattern of addInterestPatterns) {
    const m = stripped.match(pattern);
    if (m) {
      const value = cleanDirectiveValue(m[1]);
      if (value) {
        return { kind: "add_interest", value };
      }
    }
  }

  // 3. Remove active project
  const removeProjectPatterns = [
    /^把\s*(.+?)\s*从在研项目(?:中)?(?:移除|删除|去掉)[。.!！]*$/,
    /^(?:忘掉|忘记|删除|移除|去掉|取消|结束|完成)(?:我的?)?在研项目[：:\s]*(.+)$/
  ];
  for (const pattern of removeProjectPatterns) {
    const m = stripped.match(pattern);
    if (m) {
      const value = cleanDirectiveValue(m[1]);
      if (value) {
        return { kind: "remove_project", value };
      }
    }
  }

  // 4. Add active project
  const addProjectPatterns = [
    /^把\s*(.+?)\s*(?:加入|添加到?)(?:我的?)?在研项目[。.!！]*$/,
    /^(?:我的?)?在研项目(?:增加|新增|加上|添加|补充)了?[：:\s]*(.+)$/,
    /^(?:新增|添加)在研项目[：:\s]*(.+)$/
  ];
  for (const pattern of addProjectPatterns) {
    const m = stripped.match(pattern);
    if (m) {
      const value = cleanDirectiveValue(m[1]);
      if (value) {
        return { kind: "add_project", value };
      }
    }
  }

  // 5. Update summary style
  const summaryStylePatterns = [
    /^(?:把)?(?:我的?)?总结风格(?:偏好)?(?:改|修改|调整|设置|换)(?:成|为)[：:\s]*(.+)$/,
    /^以后总结风格(?:用|改成|改为)[：:\s]*(.+)$/
  ];
  for (const pattern of summaryStylePatterns) {
    const m = stripped.match(pattern);
    if (m) {
      const value = cleanDirectiveValue(m[1]);
      if (value) {
        return { kind: "set_summary_style", value };
      }
    }
  }

  // 6. Update quiet hours
  const quietHoursMatch = stripped.match(
    /^(?:把)?(?:我的?)?免打扰时段(?:改|修改|调整|设置|换)(?:成|为)[：:\s]*(\d{1,2}:\d{2})\s*[-–~至到]\s*(\d{1,2}:\d{2})[。.!！]*$/
  );
  if (quietHoursMatch) {
    const start = padTime(quietHoursMatch[1]);
    const end = padTime(quietHoursMatch[2]);
    if (isValidHhMm(start) && isValidHhMm(end)) {
      return { kind: "set_quiet_hours", start, end };
    }
  }

  // 7. Update daily interrupt budget
  const budgetMatch = stripped.match(
    /^(?:把)?(?:我的?)?每日(?:自主)?打扰上限(?:改|修改|调整|设置|换)(?:成|为)[：:\s]*(\d+)(?:\s*次(?:\/日)?)?[。.!！]*$/
  );
  if (budgetMatch) {
    const budget = Number.parseInt(budgetMatch[1], 10);
    if (Number.isFinite(budget) && budget >= 0) {
      return { kind: "set_daily_budget", budget };
    }
  }

  return undefined;
}

function isValidHhMm(hhmm: string): boolean {
  const [hStr, mStr] = hhmm.split(":");
  const h = Number.parseInt(hStr, 10);
  const m = Number.parseInt(mStr, 10);
  return h >= 0 && h <= 23 && m >= 0 && m <= 59;
}

type SectionKey =
  | "interests"
  | "activeProjects"
  | "summaryStylePreferences"
  | "quietHours"
  | "dailyInterruptBudget"
  | "changeLog";

function identifySection(heading: string): SectionKey | undefined {
  const normalized = heading.trim().toLowerCase();
  if (normalized.includes("关注领域") || normalized.includes("interests")) {
    return "interests";
  }
  if (
    normalized.includes("在研项目") ||
    normalized.includes("active projects") ||
    normalized === "projects"
  ) {
    return "activeProjects";
  }
  if (
    normalized.includes("总结风格") ||
    normalized.includes("summary style")
  ) {
    return "summaryStylePreferences";
  }
  if (normalized.includes("免打扰") || normalized.includes("quiet hours")) {
    return "quietHours";
  }
  if (
    normalized.includes("每日自主打扰") ||
    normalized.includes("每日打扰") ||
    normalized.includes("interrupt budget")
  ) {
    return "dailyInterruptBudget";
  }
  if (
    normalized.includes("变更记录") ||
    normalized.includes("change log") ||
    normalized.includes("changelog")
  ) {
    return "changeLog";
  }
  return undefined;
}

function stripListPrefix(line: string): string {
  return line
    .trim()
    .replace(/^(?:[-*+•]|\d+[.)、])\s+/, "")
    .trim();
}

function isPlaceholderLine(line: string): boolean {
  const cleaned = stripListPrefix(line);
  if (!cleaned) {
    return true;
  }
  if (cleaned.startsWith("<!--") || cleaned.startsWith(">")) {
    return true;
  }
  if (cleaned === EMPTY_PLACEHOLDER) {
    return true;
  }
  return (
    /^[（(]\s*(?:暂无|无|none|empty)(?:[，,。.：:\s][^）)]*)?[）)]$/i.test(cleaned) ||
    /^(?:暂无|无|none|empty)(?:[，,。.：:\s]|$)/i.test(cleaned)
  );
}

function parseListItems(lines: string[]): string[] {
  const items: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || isPlaceholderLine(trimmed)) {
      continue;
    }
    const value = stripListPrefix(trimmed);
    if (value) {
      items.push(value);
    }
  }
  return items;
}

function parseQuietHours(lines: string[]): QuietHoursConfig {
  for (const rawLine of lines) {
    const cleaned = stripListPrefix(rawLine);
    const match = cleaned.match(
      /(\d{1,2}:\d{2})\s*[-–~至到]\s*(\d{1,2}:\d{2})/
    );
    if (match) {
      return {
        start: padTime(match[1]),
        end: padTime(match[2])
      };
    }
  }
  return { ...DEFAULT_QUIET_HOURS };
}

function padTime(hhmm: string): string {
  const [h, m] = hhmm.split(":");
  return `${h.padStart(2, "0")}:${m.padStart(2, "0")}`;
}

function parseDailyInterruptBudget(lines: string[]): number {
  for (const rawLine of lines) {
    const cleaned = stripListPrefix(rawLine);
    if (!cleaned || isPlaceholderLine(cleaned)) {
      continue;
    }
    const match = cleaned.match(/(\d+)/);
    if (match) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return parsed;
      }
    }
  }
  return DEFAULT_DAILY_INTERRUPT_BUDGET;
}

function parseChangeLog(lines: string[]): ProfileChangeLogEntry[] {
  const entries: ProfileChangeLogEntry[] = [];
  for (const rawLine of lines) {
    const cleaned = stripListPrefix(rawLine);
    if (!cleaned || isPlaceholderLine(cleaned)) {
      continue;
    }
    const bracketMatch = cleaned.match(
      /^\[([^\]]+)\]\s*([^：:]+?)[：:]\s*(.+)$/
    );
    if (bracketMatch) {
      entries.push({
        timestamp: bracketMatch[1].trim(),
        reason: bracketMatch[2].trim(),
        summary: bracketMatch[3].trim()
      });
      continue;
    }
    entries.push({
      timestamp: "",
      reason: "变更",
      summary: cleaned
    });
  }
  return entries;
}

export function formatProfileMarkdown(
  profile: OwnerProfile,
  extraSections: ExtraMarkdownSection[] = []
): string {
  const lines: string[] = [
    "# Owner Profile",
    "",
    "> 本文件是 Kokoro 长期个人画像的唯一事实来源，可直接编辑，保存后无需重启立即生效。",
    "",
    "## 关注领域 (Interests)"
  ];

  if (profile.interests.length > 0) {
    for (const item of profile.interests) {
      lines.push(`- ${item}`);
    }
  } else {
    lines.push(EMPTY_PLACEHOLDER);
  }
  lines.push("");

  lines.push("## 在研项目 (Active Projects)");
  if (profile.activeProjects.length > 0) {
    for (const item of profile.activeProjects) {
      lines.push(`- ${item}`);
    }
  } else {
    lines.push(EMPTY_PLACEHOLDER);
  }
  lines.push("");

  lines.push("## 总结风格偏好 (Summary Style Preferences)");
  if (profile.summaryStylePreferences.length > 0) {
    for (const item of profile.summaryStylePreferences) {
      lines.push(`- ${item}`);
    }
  } else {
    lines.push(EMPTY_PLACEHOLDER);
  }
  lines.push("");

  lines.push(
    "## 免打扰时段 (Quiet Hours)",
    `- ${profile.quietHours.start}-${profile.quietHours.end}`,
    ""
  );

  lines.push(
    "## 每日自主打扰上限 (Daily Autonomous Interrupt Budget)",
    `- ${profile.dailyInterruptBudget} 次/日`,
    ""
  );

  lines.push("## 变更记录 (Change Log)");
  if (profile.changeLog.length > 0) {
    for (const entry of profile.changeLog) {
      const tsPrefix = entry.timestamp ? `[${entry.timestamp}] ` : "";
      lines.push(`- ${tsPrefix}${entry.reason}：${entry.summary}`);
    }
  } else {
    lines.push(EMPTY_PLACEHOLDER);
  }
  lines.push("");

  for (const extra of extraSections) {
    lines.push(extra.headingLine, ...extra.bodyLines);
    if (extra.bodyLines.length === 0 || extra.bodyLines[extra.bodyLines.length - 1] !== "") {
      lines.push("");
    }
  }

  return lines.join("\n");
}

function parseProfileDocument(markdown: string): ParsedProfileDocument {
  const sectionLines: Record<SectionKey, string[]> = {
    interests: [],
    activeProjects: [],
    summaryStylePreferences: [],
    quietHours: [],
    dailyInterruptBudget: [],
    changeLog: []
  };
  const extraSections: ExtraMarkdownSection[] = [];

  let currentSection: SectionKey | undefined;
  let currentExtra: ExtraMarkdownSection | undefined;

  for (const line of markdown.split(/\r?\n/)) {
    const headingMatch = line.match(/^##\s+(.+)$/);
    if (headingMatch) {
      currentSection = identifySection(headingMatch[1]);
      if (currentSection) {
        currentExtra = undefined;
      } else {
        currentExtra = { headingLine: line, bodyLines: [] };
        extraSections.push(currentExtra);
      }
      continue;
    }
    if (currentSection) {
      sectionLines[currentSection].push(line);
    } else if (currentExtra) {
      currentExtra.bodyLines.push(line);
    }
  }

  return {
    profile: {
      interests: parseListItems(sectionLines.interests),
      activeProjects: parseListItems(sectionLines.activeProjects),
      summaryStylePreferences: parseListItems(
        sectionLines.summaryStylePreferences
      ),
      quietHours: parseQuietHours(sectionLines.quietHours),
      dailyInterruptBudget: parseDailyInterruptBudget(
        sectionLines.dailyInterruptBudget
      ),
      changeLog: parseChangeLog(sectionLines.changeLog)
    },
    extraSections
  };
}

export class ProfileValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileValidationError";
  }
}

export function validateProfileMarkdown(markdown: string): OwnerProfile {
  if (typeof markdown !== "string" || markdown.trim().length === 0) {
    throw new ProfileValidationError("PROFILE.md 内容不能为空");
  }
  if (markdown.includes("\0")) {
    throw new ProfileValidationError("PROFILE.md 不能包含空字符");
  }
  if (Buffer.byteLength(markdown, "utf8") > 256 * 1024) {
    throw new ProfileValidationError("PROFILE.md 内容超过 256KB 限制");
  }

  const sectionLines: Record<SectionKey, string[]> = {
    interests: [],
    activeProjects: [],
    summaryStylePreferences: [],
    quietHours: [],
    dailyInterruptBudget: [],
    changeLog: []
  };
  let recognizedCount = 0;
  let currentSection: SectionKey | undefined;

  for (const line of markdown.split(/\r?\n/)) {
    const headingMatch = line.match(/^##\s+(.+)$/);
    if (headingMatch) {
      currentSection = identifySection(headingMatch[1]);
      if (currentSection) {
        recognizedCount += 1;
      }
      continue;
    }
    if (currentSection) {
      sectionLines[currentSection].push(line);
    }
  }

  if (recognizedCount === 0) {
    throw new ProfileValidationError(
      "PROFILE.md 至少需要包含一个有效画像分节（如 ## 关注领域、## 免打扰时段 等）"
    );
  }

  const nonEmptyQuietLines = sectionLines.quietHours
    .map((line) => stripListPrefix(line))
    .filter((line) => line.length > 0 && !isPlaceholderLine(line));
  if (nonEmptyQuietLines.length > 0) {
    let validQuietFound = false;
    for (const cleaned of nonEmptyQuietLines) {
      const match = cleaned.match(/^(\d{1,2}:\d{2})\s*[-–~至到]\s*(\d{1,2}:\d{2})$/);
      if (match) {
        const start = padTime(match[1]);
        const end = padTime(match[2]);
        if (isValidHhMm(start) && isValidHhMm(end)) {
          validQuietFound = true;
          break;
        }
      }
    }
    if (!validQuietFound) {
      throw new ProfileValidationError(
        "免打扰时段格式无效，应为 HH:MM-HH:MM（例如 23:00-08:30）"
      );
    }
  }

  const nonEmptyBudgetLines = sectionLines.dailyInterruptBudget
    .map((line) => stripListPrefix(line))
    .filter((line) => line.length > 0 && !isPlaceholderLine(line));
  if (nonEmptyBudgetLines.length > 0) {
    let validBudgetFound = false;
    for (const cleaned of nonEmptyBudgetLines) {
      const match = cleaned.match(
        /^(\d+)(?:\s*(?:次(?:\/[日天])?|times?(?:\/day)?))?$/i
      );
      if (match) {
        const parsed = Number.parseInt(match[1], 10);
        if (Number.isFinite(parsed) && parsed >= 0) {
          validBudgetFound = true;
          break;
        }
      }
    }
    if (!validBudgetFound) {
      throw new ProfileValidationError(
        "每日自主打扰上限格式无效，应为非负整数（例如 2 次/日）"
      );
    }
  }

  return parseProfileDocument(markdown).profile;
}

export function parseProfileMarkdown(markdown: string): OwnerProfile {
  return parseProfileDocument(markdown).profile;
}

export function formatProfileContext(profile: OwnerProfile): string {
  return [
    `关注领域：${profile.interests.length > 0 ? profile.interests.join("、") : "暂无"}`,
    `在研项目：${profile.activeProjects.length > 0 ? profile.activeProjects.join("、") : "暂无"}`,
    `总结风格偏好：${profile.summaryStylePreferences.length > 0 ? profile.summaryStylePreferences.join("；") : "默认简洁"}`,
    `免打扰时段：${profile.quietHours.start}-${profile.quietHours.end}`,
    `每日自主打扰上限：${profile.dailyInterruptBudget} 次/日`
  ].join("\n");
}

export class ProfileStore {
  readonly filePath: string;
  private readonly clock: Clock;

  constructor(workspaceDir: string, clock: Clock) {
    this.filePath = path.join(workspaceDir, "PROFILE.md");
    this.clock = clock;
  }

  ensureInitialized(): OwnerProfile {
    if (existsSync(this.filePath)) {
      return this.load();
    }
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const defaultProfile: OwnerProfile = {
      interests: [],
      activeProjects: [],
      summaryStylePreferences: [DEFAULT_SUMMARY_STYLE],
      quietHours: { ...DEFAULT_QUIET_HOURS },
      dailyInterruptBudget: DEFAULT_DAILY_INTERRUPT_BUDGET,
      changeLog: [
        {
          timestamp: this.clock.now().toISOString(),
          reason: "系统初始化",
          summary: "创建默认个人画像 PROFILE.md"
        }
      ]
    };
    writeFileSync(this.filePath, formatProfileMarkdown(defaultProfile), "utf8");
    return defaultProfile;
  }

  load(): OwnerProfile {
    return this.loadDocument().profile;
  }

  readRawMarkdown(): string {
    if (!existsSync(this.filePath)) {
      this.ensureInitialized();
    }
    return readFileSync(this.filePath, "utf8");
  }

  readMarkdownAndProfile(): {
    filePath: string;
    markdown: string;
    profile: OwnerProfile;
  } {
    const markdown = this.readRawMarkdown();
    return {
      filePath: this.filePath,
      markdown,
      profile: parseProfileMarkdown(markdown)
    };
  }

  writeRawMarkdown(markdown: string): {
    filePath: string;
    markdown: string;
    profile: OwnerProfile;
  } {
    const profile = validateProfileMarkdown(markdown);
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, markdown, "utf8");
    return {
      filePath: this.filePath,
      markdown,
      profile
    };
  }

  private loadDocument(): ParsedProfileDocument {
    if (!existsSync(this.filePath)) {
      return { profile: this.ensureInitialized(), extraSections: [] };
    }
    const content = readFileSync(this.filePath, "utf8");
    return parseProfileDocument(content);
  }

  private save(
    profile: OwnerProfile,
    extraSections: ExtraMarkdownSection[] = []
  ): void {
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    writeFileSync(
      this.filePath,
      formatProfileMarkdown(profile, extraSections),
      "utf8"
    );
  }

  applyDirectiveEdit(rawText: string): {
    matched: boolean;
    applied: boolean;
    replyText?: string;
  } {
    const parsed = parseProfileEditDirective(rawText);
    if (!parsed) {
      return { matched: false, applied: false };
    }

    const { profile, extraSections } = this.loadDocument();
    const timestamp = this.clock.now().toISOString();
    const reason = `Owner Directive 指令（${rawText.trim().replace(/^[?？/]+\s*/, "")}）`;

    switch (parsed.kind) {
      case "add_interest": {
        const exists = profile.interests.some(
          (item) => item.trim().toLowerCase() === parsed.value.toLowerCase()
        );
        if (exists) {
          return {
            matched: true,
            applied: false,
            replyText: `「${parsed.value}」已在你的关注领域中，PROFILE.md 无需重复修改。`
          };
        }
        profile.interests.push(parsed.value);
        profile.changeLog.push({
          timestamp,
          reason,
          summary: `关注领域新增「${parsed.value}」`
        });
        this.save(profile, extraSections);
        return {
          matched: true,
          applied: true,
          replyText: `已更新 PROFILE.md：将「${parsed.value}」加入关注领域，并已写入变更记录。`
        };
      }

      case "remove_interest": {
        const targetLower = parsed.value.toLowerCase();
        const remaining = profile.interests.filter(
          (item) => item.trim().toLowerCase() !== targetLower
        );
        if (remaining.length === profile.interests.length) {
          return {
            matched: true,
            applied: false,
            replyText: `当前关注领域中未找到「${parsed.value}」，PROFILE.md 保持不变。`
          };
        }
        profile.interests = remaining;
        profile.changeLog.push({
          timestamp,
          reason,
          summary: `从关注领域移除「${parsed.value}」`
        });
        this.save(profile, extraSections);
        return {
          matched: true,
          applied: true,
          replyText: `已更新 PROFILE.md：已从关注领域移除「${parsed.value}」，并已写入变更记录。`
        };
      }

      case "add_project": {
        const exists = profile.activeProjects.some(
          (item) => item.trim().toLowerCase() === parsed.value.toLowerCase()
        );
        if (exists) {
          return {
            matched: true,
            applied: false,
            replyText: `「${parsed.value}」已在你的在研项目中，PROFILE.md 无需重复修改。`
          };
        }
        profile.activeProjects.push(parsed.value);
        profile.changeLog.push({
          timestamp,
          reason,
          summary: `在研项目新增「${parsed.value}」`
        });
        this.save(profile, extraSections);
        return {
          matched: true,
          applied: true,
          replyText: `已更新 PROFILE.md：将在研项目「${parsed.value}」写入个人画像，并已记录变更。`
        };
      }

      case "remove_project": {
        const targetLower = parsed.value.toLowerCase();
        const remaining = profile.activeProjects.filter(
          (item) => item.trim().toLowerCase() !== targetLower
        );
        if (remaining.length === profile.activeProjects.length) {
          return {
            matched: true,
            applied: false,
            replyText: `当前在研项目中未找到「${parsed.value}」，PROFILE.md 保持不变。`
          };
        }
        profile.activeProjects = remaining;
        profile.changeLog.push({
          timestamp,
          reason,
          summary: `从在研项目移除「${parsed.value}」`
        });
        this.save(profile, extraSections);
        return {
          matched: true,
          applied: true,
          replyText: `已更新 PROFILE.md：已从在研项目移除「${parsed.value}」，并已写入变更记录。`
        };
      }

      case "set_summary_style": {
        profile.summaryStylePreferences = [parsed.value];
        profile.changeLog.push({
          timestamp,
          reason,
          summary: `总结风格偏好调整为「${parsed.value}」`
        });
        this.save(profile, extraSections);
        return {
          matched: true,
          applied: true,
          replyText: `已更新 PROFILE.md：总结风格偏好已改为「${parsed.value}」，后续消化立即生效。`
        };
      }

      case "set_quiet_hours": {
        profile.quietHours = { start: parsed.start, end: parsed.end };
        profile.changeLog.push({
          timestamp,
          reason,
          summary: `免打扰时段调整为 ${parsed.start}-${parsed.end}`
        });
        this.save(profile, extraSections);
        return {
          matched: true,
          applied: true,
          replyText: `已更新 PROFILE.md：免打扰时段已修改为 ${parsed.start}-${parsed.end}。`
        };
      }

      case "set_daily_budget": {
        profile.dailyInterruptBudget = parsed.budget;
        profile.changeLog.push({
          timestamp,
          reason,
          summary: `每日自主打扰上限调整为 ${parsed.budget} 次/日`
        });
        this.save(profile, extraSections);
        return {
          matched: true,
          applied: true,
          replyText: `已更新 PROFILE.md：每日自主打扰上限已修改为 ${parsed.budget} 次/日。`
        };
      }
    }
  }

  applyCautiousUpdates(candidates: ProfileUpdateCandidate[]): {
    applied: ProfileUpdateCandidate[];
  } {
    if (candidates.length === 0) {
      return { applied: [] };
    }

    const { profile, extraSections } = this.loadDocument();
    const applied: ProfileUpdateCandidate[] = [];
    const timestamp = this.clock.now().toISOString();

    for (const candidate of candidates) {
      if (applied.length >= MAX_AUTO_UPDATES_PER_CAPTURE) {
        break;
      }
      if (
        candidate.action !== "add" ||
        !Number.isFinite(candidate.confidence) ||
        candidate.confidence < MIN_CAUTIOUS_CONFIDENCE
      ) {
        continue;
      }
      const value = cleanDirectiveValue(candidate.value);
      if (
        value.length < 2 ||
        value.length > 60 ||
        GENERIC_PROFILE_TOPICS.has(value.toLowerCase())
      ) {
        continue;
      }

      const targetList = profile[candidate.field];
      const alreadyExists = targetList.some(
        (existing) => existing.trim().toLowerCase() === value.toLowerCase()
      );
      if (alreadyExists) {
        continue;
      }

      targetList.push(value);
      const sectionLabel =
        candidate.field === "interests"
          ? "关注领域"
          : candidate.field === "activeProjects"
            ? "在研项目"
            : "总结风格偏好";
      profile.changeLog.push({
        timestamp,
        reason: `自动审慎增量更新：${candidate.reason.trim() || "检测到稳定偏好信号"}`,
        summary: `增量补充${sectionLabel}「${value}」`
      });
      applied.push({ ...candidate, value });
    }

    if (applied.length > 0) {
      this.save(profile, extraSections);
    }

    return { applied };
  }
}
