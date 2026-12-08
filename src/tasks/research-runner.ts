import { randomUUID } from "node:crypto";
import type { AttentionGate } from "../attention/attention-gate.js";
import type {
  CaptureRecord,
  ChannelInboundMessage,
  ChannelTarget,
  DigestEntryPayload,
  TaskRecord
} from "../domain/types.js";
import type { Clock } from "../ports/clock.js";
import type { ExternalToolsPort } from "../ports/external-tools.js";
import type {
  ModelGateway,
  PlanResearchStepResult,
  ResearchDigestContext,
  ResearchSourceRef,
  ResearchStepHistoryItem,
  ResearchTerminationReason,
  ResearchToolCall,
  ResearchToolObservation,
  SynthesizeResearchResult
} from "../ports/model-gateway.js";
import { toLocalTimeParts } from "../time/local-time.js";
import type { WorkspaceDatabase } from "../workspace/database.js";
import type { MarkdownArchive } from "../workspace/markdown-archive.js";
import { formatProfileContext, type ProfileStore } from "../workspace/profile-store.js";

export const DEFAULT_RESEARCH_MAX_STEPS = 22;
export const DEFAULT_RESEARCH_REPEAT_FAILURE_LIMIT = 3;

const RESEARCH_LEADING_COMMAND_REGEX =
  /^(?:research|调研|深挖|深度调研)\s*[:：]?\s+(.+)$/i;

const RESEARCH_DIRECTIVE_PATTERNS = [
  /^(?:请|麻烦|帮我|帮忙|能不能|可以)?\s*(?:去|上网|联网|深入|深度)?\s*(?:调研|深挖|深度调研|联网调研|联网核实|联网查|上网查|查证)\s*(?:一下|下)?[：:\s]*(.+)$/i,
  /^(?:请|麻烦|帮我|帮忙|能不能|可以)?\s*(?:核实|调查|查证)\s*(?:一下|下)[：:\s]*(.+)$/i,
  /^(?:帮我|请)?(?:去)?(?:查一下|查下|核实下|核实一下|调研下|调研一下|深挖下|深挖一下)\s*(.+)$/i
];

const PAST_TENSE_OR_HISTORY_EXCLUDE_REGEX =
  /(?:深入?研究了|调研了|深挖了|核实了|知识库|历史记录|历史收藏|归档|我上周|我之前|我以前)/;

export interface ParsedResearchDirective {
  query: string;
}

export function parseResearchDirective(
  rawText: string
): ParsedResearchDirective | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return undefined;
  }

  const stripped = trimmed.replace(/^[?？/]+\s*/, "").trim();
  if (!stripped || /#\d+/.test(stripped)) {
    return undefined;
  }
  if (PAST_TENSE_OR_HISTORY_EXCLUDE_REGEX.test(stripped)) {
    return undefined;
  }

  if (/^[?？/]/.test(trimmed)) {
    const cmdMatch = stripped.match(RESEARCH_LEADING_COMMAND_REGEX);
    if (cmdMatch && cmdMatch[1].trim().length > 0) {
      return { query: stripped };
    }
  }

  for (const pattern of RESEARCH_DIRECTIVE_PATTERNS) {
    const match = stripped.match(pattern);
    if (match && match[1].trim().length > 0) {
      return { query: stripped };
    }
  }

  return undefined;
}

function normalizeValueForKey(value: unknown): unknown {
  if (typeof value === "string") {
    return value.trim();
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeValueForKey(item));
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = normalizeValueForKey(record[key]);
    }
    return sorted;
  }
  return value;
}

export function canonicalizeToolCallKey(
  toolName: string,
  args: Record<string, unknown>
): string {
  const normalizedTool = toolName.trim().toLowerCase();
  const normalizedArgs = normalizeValueForKey(args);
  return `${normalizedTool}:${JSON.stringify(normalizedArgs)}`;
}

function buildResearchTitle(
  query: string,
  digestContext?: ResearchDigestContext
): string {
  if (digestContext?.title) {
    return `核实：${digestContext.title}`.slice(0, 64);
  }
  const cleaned = query
    .replace(/^[?？/]+\s*/, "")
    .replace(
      /^(?:请|麻烦|帮我|帮忙)?\s*(?:去|上网|联网|深入|深度)?\s*(?:调研|深挖|核实|查证)\s*(?:一下|下)?[：:\s]*/i,
      ""
    )
    .trim();
  const base = cleaned || query.trim();
  return base.length <= 48 ? base : `${base.slice(0, 45)}...`;
}

function dedupeSources(sources: ResearchSourceRef[]): ResearchSourceRef[] {
  const seen = new Map<string, ResearchSourceRef>();
  for (const source of sources) {
    const url = source.url.trim();
    if (!url) {
      continue;
    }
    const existing = seen.get(url);
    if (!existing) {
      seen.set(url, source.title ? { title: source.title, url } : { url });
    } else if (!existing.title && source.title) {
      seen.set(url, { title: source.title, url });
    }
  }
  return [...seen.values()];
}

function collectSourcesFromObservations(
  observations: ResearchToolObservation[]
): ResearchSourceRef[] {
  const collected: ResearchSourceRef[] = [];
  for (const obs of observations) {
    if (obs.status !== "ok") {
      continue;
    }
    if (obs.toolName === "fetch_web_page" && typeof obs.args.url === "string") {
      try {
        const parsed = JSON.parse(obs.content) as { title?: string; url?: string };
        collected.push({
          title: parsed.title,
          url: parsed.url ?? obs.args.url
        });
      } catch {
        collected.push({ url: obs.args.url });
      }
      continue;
    }
    if (obs.toolName === "web_search") {
      try {
        const items = JSON.parse(obs.content) as Array<{
          title?: string;
          url?: string;
        }>;
        if (Array.isArray(items)) {
          for (const item of items) {
            if (typeof item.url === "string" && item.url.trim()) {
              collected.push({ title: item.title, url: item.url });
            }
          }
        }
      } catch {
        // Ignore unparseable content
      }
    }
  }
  return dedupeSources(collected);
}

function extractFindingsFromObservations(
  observations: ResearchToolObservation[]
): string[] {
  const findings: string[] = [];
  for (const obs of observations) {
    if (obs.status !== "ok") {
      continue;
    }
    if (obs.toolName === "fetch_web_page") {
      try {
        const page = JSON.parse(obs.content) as {
          title?: string;
          url?: string;
          textContent?: string;
        };
        const label = page.title ?? page.url ?? "网页抓取";
        const snippet = page.textContent?.replace(/\s+/g, " ").trim().slice(0, 180);
        if (snippet) {
          findings.push(`${label}：${snippet}`);
        }
      } catch {
        findings.push(obs.outputSummary);
      }
    } else if (obs.toolName === "web_search") {
      try {
        const items = JSON.parse(obs.content) as Array<{
          title?: string;
          snippet?: string;
          url?: string;
        }>;
        if (Array.isArray(items) && items.length > 0) {
          const top = items[0];
          const text = [top.title, top.snippet].filter(Boolean).join(" — ");
          if (text) {
            findings.push(`检索线索：${text.slice(0, 180)}`);
          }
        }
      } catch {
        findings.push(obs.outputSummary);
      }
    }
  }
  return findings;
}

function formatTerminationBadge(reason: ResearchTerminationReason): string {
  switch (reason) {
    case "completed":
      return "已完成";
    case "max_steps":
      return "部分完成（达到步数上限）";
    case "repeated_failure_breaker":
      return "部分完成（重复失败熔断）";
    case "daily_token_budget_exceeded":
      return "部分完成（触及每日 Token 上限）";
    case "tool_unavailable":
      return "部分完成（外部工具不可用）";
    case "error":
      return "部分完成（执行中断）";
  }
}

function buildLocalSynthesisReport(params: {
  query: string;
  title: string;
  terminationReason: ResearchTerminationReason;
  isPartial: boolean;
  failureReason?: string;
  observations: ResearchToolObservation[];
  draftFinish?: PlanResearchStepResult;
}): SynthesizeResearchResult {
  const collectedFindings = extractFindingsFromObservations(params.observations);
  const draftFindings = params.draftFinish?.keyFindings ?? [];
  const keyFindings =
    draftFindings.length > 0
      ? [...new Set([...draftFindings, ...collectedFindings])]
      : collectedFindings;

  const sources = dedupeSources([
    ...(params.draftFinish?.sources ?? []),
    ...collectSourcesFromObservations(params.observations)
  ]);

  const gaps = [...(params.draftFinish?.gaps ?? [])];
  if (params.isPartial && params.failureReason) {
    gaps.push(params.failureReason);
  }
  for (const obs of params.observations) {
    if (obs.status === "error" && obs.errorMessage) {
      const target =
        typeof obs.args.url === "string"
          ? obs.args.url
          : typeof obs.args.query === "string"
            ? obs.args.query
            : obs.toolName;
      gaps.push(`未能成功获取 ${target}（${obs.errorMessage}）`);
    }
  }
  const dedupedGaps = [...new Set(gaps)];

  let summary = params.draftFinish?.summary?.trim() ?? "";
  if (!summary) {
    if (keyFindings.length > 0) {
      summary = `${formatTerminationBadge(params.terminationReason)}：已收集 ${keyFindings.length} 条有效线索（${keyFindings[0]}）${dedupedGaps.length > 0 ? `；未尽之处：${dedupedGaps[0]}` : ""}。`;
    } else {
      summary = `${formatTerminationBadge(params.terminationReason)}：暂未收集到完整外部证据${dedupedGaps.length > 0 ? `；未尽之处：${dedupedGaps.join("；")}` : ""}。`;
    }
  } else if (params.isPartial && !summary.includes("未尽之处") && dedupedGaps.length > 0) {
    summary = `${summary}\n未尽之处：${dedupedGaps.join("；")}`;
  }

  return {
    title: params.title,
    summary,
    keyFindings,
    gaps: dedupedGaps,
    sources,
    highSignal: params.draftFinish?.highSignal ?? false,
    requiresOwnerDecision: params.draftFinish?.requiresOwnerDecision ?? false,
    decisionPrompt: params.draftFinish?.decisionPrompt
  };
}

function formatTaskResultText(report: SynthesizeResearchResult, isPartial: boolean): string {
  const lines: string[] = [
    `${report.title}${isPartial ? " [部分结果]" : ""}`,
    `结论：${report.summary}`
  ];
  if (report.keyFindings.length > 0) {
    lines.push(`关键发现：\n${report.keyFindings.map((f) => `- ${f}`).join("\n")}`);
  }
  if (isPartial || report.gaps.length > 0) {
    const gapItems =
      report.gaps.length > 0 ? report.gaps : ["部分环节未完成充分验证"];
    lines.push(`未尽之处：\n${gapItems.map((g) => `- ${g}`).join("\n")}`);
  }
  if (report.sources.length > 0) {
    lines.push(
      `来源：\n${report.sources.map((s) => (s.title ? `- ${s.title} (${s.url})` : `- ${s.url}`)).join("\n")}`
    );
  }
  return lines.join("\n");
}

export class ResearchRunner {
  private readonly db: WorkspaceDatabase;
  private readonly archive: MarkdownArchive;
  private readonly profileStore: ProfileStore;
  private readonly attentionGate: AttentionGate;
  private readonly channel: {
    sendText(target: ChannelTarget, text: string): Promise<void>;
  };
  private readonly modelGateway: ModelGateway;
  private readonly externalTools: ExternalToolsPort;
  private readonly clock: Clock;
  private readonly timezoneOffsetMinutes: number;
  private readonly maxSteps: number;
  private readonly repeatFailureLimit: number;
  private readonly dailyTokenBudget?: number;
  private readonly trackTask: (promise: Promise<void>) => Promise<void>;
  private readonly isStopped: () => boolean;

  constructor(deps: {
    db: WorkspaceDatabase;
    archive: MarkdownArchive;
    profileStore: ProfileStore;
    attentionGate: AttentionGate;
    channel: { sendText(target: ChannelTarget, text: string): Promise<void> };
    modelGateway: ModelGateway;
    externalTools: ExternalToolsPort;
    clock: Clock;
    timezoneOffsetMinutes: number;
    maxSteps?: number;
    repeatFailureLimit?: number;
    dailyTokenBudget?: number;
    trackTask: (promise: Promise<void>) => Promise<void>;
    isStopped?: () => boolean;
  }) {
    this.db = deps.db;
    this.archive = deps.archive;
    this.profileStore = deps.profileStore;
    this.attentionGate = deps.attentionGate;
    this.channel = deps.channel;
    this.modelGateway = deps.modelGateway;
    this.externalTools = deps.externalTools;
    this.clock = deps.clock;
    this.timezoneOffsetMinutes = deps.timezoneOffsetMinutes;
    this.maxSteps = deps.maxSteps ?? DEFAULT_RESEARCH_MAX_STEPS;
    this.repeatFailureLimit =
      deps.repeatFailureLimit ?? DEFAULT_RESEARCH_REPEAT_FAILURE_LIMIT;
    this.dailyTokenBudget = deps.dailyTokenBudget;
    this.trackTask = deps.trackTask;
    this.isStopped = deps.isStopped ?? (() => false);
  }

  async startResearch(params: {
    sourceMessage: ChannelInboundMessage;
    target: ChannelTarget;
    query: string;
    digestEntry?: DigestEntryPayload;
    capture?: CaptureRecord;
    digestContext?: ResearchDigestContext;
    sourceTaskId?: string;
  }): Promise<TaskRecord> {
    const nowMs = this.clock.now().getTime();
    const taskId = `task_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

    const digestContext: ResearchDigestContext | undefined =
      params.digestContext ??
      (params.digestEntry
        ? {
            index: params.digestEntry.index,
            captureId: params.digestEntry.captureId,
            title: params.capture?.title ?? params.digestEntry.title,
            summary: params.capture?.summary ?? params.digestEntry.summary,
            originalLinks: params.capture
              ? params.capture.originalLinks.map((l) => l.url)
              : params.digestEntry.originalLinks,
            rawAnnotations:
              params.capture?.rawAnnotations ?? params.digestEntry.rawAnnotations,
            keyPoints: params.capture?.keyPoints ?? params.digestEntry.keyPoints
          }
        : undefined);

    const linkedCaptureId = params.capture?.id ?? params.digestEntry?.captureId;
    const title = buildResearchTitle(params.query, digestContext);
    const task = this.db.createTask({
      id: taskId,
      kind: "deep_research",
      status: "running",
      title,
      payloadText: params.query,
      sourceMessageId: params.sourceMessage.messageId,
      target: params.target,
      metadata: {
        ...(digestContext
          ? {
              digestEntryIndex: digestContext.index,
              ...(linkedCaptureId ? { captureId: linkedCaptureId } : {}),
              seedLinks: digestContext.originalLinks
            }
          : {}),
        ...(params.sourceTaskId ? { sourceTaskId: params.sourceTaskId } : {}),
        maxSteps: this.maxSteps,
        repeatFailureLimit: this.repeatFailureLimit,
        ...(this.dailyTokenBudget !== undefined
          ? { dailyTokenBudget: this.dailyTokenBudget }
          : {})
      },
      createdAtMs: nowMs
    });

    await this.channel.sendText(
      params.target,
      `已启动后台深度调研（${task.id}）：「${title}」，完成后结果将归档到 Workspace（如有高价值发现或需你拍板再通知你，否则静默汇入下一次 Digest）。`
    );

    this.trackTask(this.executeResearch(task, digestContext));
    return task;
  }

  private async executeToolCall(tc: ResearchToolCall): Promise<{
    status: "ok" | "error";
    outputSummary: string;
    content: string;
    errorMessage?: string;
  }> {
    if (tc.toolName === "web_search") {
      const query =
        typeof tc.args.query === "string" ? tc.args.query.trim() : "";
      if (!query) {
        return {
          status: "error",
          outputSummary: "web_search 缺少 query 参数",
          content: JSON.stringify({ error: "missing query parameter" }),
          errorMessage: "missing query parameter"
        };
      }
      if (!this.externalTools.webSearch) {
        return {
          status: "error",
          outputSummary: "web_search 工具未接入",
          content: JSON.stringify({ error: "web_search tool is unavailable" }),
          errorMessage: "web_search tool is unavailable"
        };
      }
      try {
        const items = await this.externalTools.webSearch(query);
        const titles = items
          .slice(0, 3)
          .map((item) => item.title || item.url)
          .filter(Boolean);
        return {
          status: "ok",
          outputSummary:
            items.length > 0
              ? `检索「${query}」返回 ${items.length} 条结果：${titles.join("；")}`
              : `检索「${query}」返回 0 条结果`,
          content: JSON.stringify(items)
        };
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        return {
          status: "error",
          outputSummary: `检索「${query}」失败：${errorMessage}`,
          content: JSON.stringify({ error: errorMessage }),
          errorMessage
        };
      }
    }

    if (tc.toolName === "fetch_web_page") {
      const url = typeof tc.args.url === "string" ? tc.args.url.trim() : "";
      if (!url) {
        return {
          status: "error",
          outputSummary: "fetch_web_page 缺少 url 参数",
          content: JSON.stringify({ error: "missing url parameter" }),
          errorMessage: "missing url parameter"
        };
      }
      if (!this.externalTools.fetchWebPage) {
        return {
          status: "error",
          outputSummary: "fetch_web_page 工具未接入",
          content: JSON.stringify({ error: "fetch_web_page tool is unavailable" }),
          errorMessage: "fetch_web_page tool is unavailable"
        };
      }
      try {
        const page = await this.externalTools.fetchWebPage(url);
        if (!page) {
          return {
            status: "error",
            outputSummary: `抓取 ${url} 未返回内容`,
            content: JSON.stringify({ error: "empty page response" }),
            errorMessage: "empty page response"
          };
        }
        if (
          page.extractionStatus === "limited" &&
          (!page.textContent || page.textContent.trim().length === 0)
        ) {
          const reason = page.errorReason ?? "page extraction limited";
          return {
            status: "error",
            outputSummary: `抓取 ${url} 受限：${reason}`,
            content: JSON.stringify({ error: reason }),
            errorMessage: reason
          };
        }
        return {
          status: "ok",
          outputSummary: `抓取 ${page.title ?? url} 成功（${page.textContent?.length ?? 0} 字）`,
          content: JSON.stringify(page)
        };
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        return {
          status: "error",
          outputSummary: `抓取 ${url} 失败：${errorMessage}`,
          content: JSON.stringify({ error: errorMessage }),
          errorMessage
        };
      }
    }

    return {
      status: "error",
      outputSummary: `未知工具：${tc.toolName}`,
      content: JSON.stringify({ error: `Unknown tool: ${tc.toolName}` }),
      errorMessage: `Unknown tool: ${tc.toolName}`
    };
  }

  private isDailyTokenBudgetReached(): {
    exceeded: boolean;
    totalTokens: number;
    dayKey: string;
  } {
    const nowMs = this.clock.now().getTime();
    const dayKey = toLocalTimeParts(nowMs, this.timezoneOffsetMinutes).dayKey;
    const spend = this.db.getDailyTokenSpend(dayKey, this.timezoneOffsetMinutes);
    return {
      exceeded:
        this.dailyTokenBudget !== undefined &&
        spend.totalTokens >= this.dailyTokenBudget,
      totalTokens: spend.totalTokens,
      dayKey
    };
  }

  private async executeResearch(
    task: TaskRecord,
    digestContext?: ResearchDigestContext
  ): Promise<void> {
    const profileContext = formatProfileContext(this.profileStore.load());
    const loopResult = await this.runPlannerLoop(task, profileContext, digestContext);
    const isPartial = loopResult.terminationReason !== "completed";

    const report = await this.synthesizeReport({
      task,
      profileContext,
      digestContext,
      isPartial,
      loopResult
    });

    await this.persistAndSubmitOutcome({
      task,
      report,
      isPartial,
      loopResult
    });
  }

  private async runPlannerLoop(
    task: TaskRecord,
    profileContext: string,
    digestContext?: ResearchDigestContext
  ): Promise<{
    observations: ResearchToolObservation[];
    terminationReason: ResearchTerminationReason;
    failureReason?: string;
    draftFinish?: PlanResearchStepResult;
    stepsExecuted: number;
    nextTraceStepIndex: number;
  }> {
    const observations: ResearchToolObservation[] = [];
    const history: ResearchStepHistoryItem[] = [];
    let nextTraceStepIndex = 1;
    let stepsExecuted = 0;
    let lastFailureKey: string | undefined;
    let consecutiveFailureCount = 0;
    let terminationReason: ResearchTerminationReason = "completed";
    let failureReason: string | undefined;
    let draftFinish: PlanResearchStepResult | undefined;

    try {
      for (let turn = 0; ; turn++) {
        if (this.isStopped()) {
          terminationReason = "error";
          failureReason = "运行时停止，已保留截至当前的阶段性发现";
          break;
        }

        if (turn >= this.maxSteps) {
          terminationReason = "max_steps";
          failureReason = `达到最大调研步数上限 (${this.maxSteps} 步)`;
          this.db.recordTaskStep({
            taskId: task.id,
            stepIndex: nextTraceStepIndex++,
            stepType: "guardrail_stop",
            outcomeStatus: "aborted",
            outputSummary: failureReason,
            tokenUsageTotal: 0,
            createdAtMs: this.clock.now().getTime()
          });
          break;
        }

        const budgetStatus = this.isDailyTokenBudgetReached();
        if (budgetStatus.exceeded) {
          terminationReason = "daily_token_budget_exceeded";
          failureReason = `已触及每日 Token 上限 (${budgetStatus.totalTokens}/${this.dailyTokenBudget})`;
          this.db.recordTaskStep({
            taskId: task.id,
            stepIndex: nextTraceStepIndex++,
            stepType: "guardrail_stop",
            outcomeStatus: "aborted",
            outputSummary: failureReason,
            tokenUsageTotal: 0,
            createdAtMs: this.clock.now().getTime()
          });
          break;
        }

        if (!this.modelGateway.planResearchStep) {
          const fallbackTc: ResearchToolCall = {
            id: `call_fallback_${turn}`,
            toolName: "web_search",
            args: { query: task.payloadText }
          };
          const toolOutcome = await this.executeToolCall(fallbackTc);
          this.db.recordTaskStep({
            taskId: task.id,
            stepIndex: nextTraceStepIndex++,
            stepType: "tool_call",
            toolName: fallbackTc.toolName,
            toolArgs: fallbackTc.args,
            outcomeStatus: toolOutcome.status,
            outputSummary: toolOutcome.outputSummary,
            tokenUsageTotal: 0,
            createdAtMs: this.clock.now().getTime()
          });
          observations.push({
            stepIndex: turn,
            toolCallId: fallbackTc.id,
            toolName: fallbackTc.toolName,
            args: fallbackTc.args,
            status: toolOutcome.status,
            outputSummary: toolOutcome.outputSummary,
            content: toolOutcome.content,
            errorMessage: toolOutcome.errorMessage
          });
          stepsExecuted = 1;
          terminationReason =
            toolOutcome.status === "ok" ? "completed" : "tool_unavailable";
          if (toolOutcome.status !== "ok") {
            failureReason = toolOutcome.errorMessage;
          }
          break;
        }

        const planRes = await this.modelGateway.planResearchStep({
          taskId: task.id,
          query: task.payloadText,
          stepIndex: turn,
          maxSteps: this.maxSteps,
          digestContext,
          profileContext,
          observations: [...observations],
          history: [...history]
        });

        const afterPlanMs = this.clock.now().getTime();
        this.db.recordUsage("planResearchStep", planRes.usage, afterPlanMs);
        const stepTokens = planRes.usage.totalTokens;
        stepsExecuted += 1;

        const toolCalls = planRes.data.toolCalls ?? [];
        if (planRes.data.action === "finish" || toolCalls.length === 0) {
          draftFinish = planRes.data;
          terminationReason = "completed";
          this.db.recordTaskStep({
            taskId: task.id,
            stepIndex: nextTraceStepIndex++,
            stepType: "plan_finish",
            outcomeStatus: "ok",
            outputSummary: (planRes.data.summary ?? "调研完成").slice(0, 240),
            tokenUsageTotal: stepTokens,
            createdAtMs: afterPlanMs
          });
          break;
        }

        const stepResults: ResearchStepHistoryItem["results"] = [];
        let breakerTripped = false;

        for (let i = 0; i < toolCalls.length; i++) {
          const tc = toolCalls[i];
          const toolOutcome = await this.executeToolCall(tc);
          const stepNowMs = this.clock.now().getTime();

          this.db.recordTaskStep({
            taskId: task.id,
            stepIndex: nextTraceStepIndex++,
            stepType: "tool_call",
            toolName: tc.toolName,
            toolArgs: tc.args,
            outcomeStatus: toolOutcome.status,
            outputSummary: toolOutcome.outputSummary,
            tokenUsageTotal: i === 0 ? stepTokens : 0,
            createdAtMs: stepNowMs
          });

          observations.push({
            stepIndex: turn,
            toolCallId: tc.id,
            toolName: tc.toolName,
            args: tc.args,
            status: toolOutcome.status,
            outputSummary: toolOutcome.outputSummary,
            content: toolOutcome.content,
            errorMessage: toolOutcome.errorMessage
          });

          stepResults.push({
            toolCallId: tc.id,
            toolName: tc.toolName,
            status: toolOutcome.status,
            content: toolOutcome.content
          });

          if (toolOutcome.status === "error") {
            const failureKey = canonicalizeToolCallKey(tc.toolName, tc.args);
            consecutiveFailureCount =
              failureKey === lastFailureKey ? consecutiveFailureCount + 1 : 1;
            lastFailureKey = failureKey;
            if (consecutiveFailureCount >= this.repeatFailureLimit) {
              terminationReason = "repeated_failure_breaker";
              failureReason = `连续 ${consecutiveFailureCount} 次调用 ${tc.toolName} 失败（${toolOutcome.errorMessage ?? "执行错误"}），触发重复失败熔断`;
              this.db.recordTaskStep({
                taskId: task.id,
                stepIndex: nextTraceStepIndex++,
                stepType: "guardrail_stop",
                toolName: tc.toolName,
                toolArgs: tc.args,
                outcomeStatus: "aborted",
                outputSummary: failureReason,
                tokenUsageTotal: 0,
                createdAtMs: this.clock.now().getTime()
              });
              breakerTripped = true;
              break;
            }
          } else {
            lastFailureKey = undefined;
            consecutiveFailureCount = 0;
          }
        }

        history.push({
          stepIndex: turn,
          assistantContent: planRes.data.thought,
          toolCalls,
          results: stepResults
        });

        if (breakerTripped) {
          break;
        }
      }
    } catch (err) {
      terminationReason = "error";
      failureReason = err instanceof Error ? err.message : String(err);
      this.db.recordTaskStep({
        taskId: task.id,
        stepIndex: nextTraceStepIndex++,
        stepType: "error",
        outcomeStatus: "error",
        outputSummary: failureReason,
        tokenUsageTotal: 0,
        createdAtMs: this.clock.now().getTime()
      });
    }

    return {
      observations,
      terminationReason,
      failureReason,
      draftFinish,
      stepsExecuted,
      nextTraceStepIndex
    };
  }

  private async synthesizeReport(params: {
    task: TaskRecord;
    profileContext: string;
    digestContext?: ResearchDigestContext;
    isPartial: boolean;
    loopResult: {
      observations: ResearchToolObservation[];
      terminationReason: ResearchTerminationReason;
      failureReason?: string;
      draftFinish?: PlanResearchStepResult;
      stepsExecuted: number;
      nextTraceStepIndex: number;
    };
  }): Promise<SynthesizeResearchResult> {
    const { task, profileContext, digestContext, isPartial, loopResult } = params;
    const defaultTitle =
      task.title ?? buildResearchTitle(task.payloadText, digestContext);

    const canCallSynthesize =
      !this.isStopped() &&
      loopResult.terminationReason !== "daily_token_budget_exceeded" &&
      this.modelGateway.synthesizeResearch !== undefined &&
      !this.isDailyTokenBudgetReached().exceeded;

    if (canCallSynthesize && this.modelGateway.synthesizeResearch) {
      try {
        const synthRes = await this.modelGateway.synthesizeResearch({
          taskId: task.id,
          query: task.payloadText,
          terminationReason: loopResult.terminationReason,
          isPartial,
          stepsExecuted: loopResult.stepsExecuted,
          maxSteps: this.maxSteps,
          failureReason: loopResult.failureReason,
          digestContext,
          profileContext,
          observations: [...loopResult.observations],
          draftSummary: loopResult.draftFinish?.summary,
          draftKeyFindings: loopResult.draftFinish?.keyFindings,
          draftGaps: loopResult.draftFinish?.gaps
        });
        const synthNowMs = this.clock.now().getTime();
        this.db.recordUsage("synthesizeResearch", synthRes.usage, synthNowMs);
        this.db.recordTaskStep({
          taskId: task.id,
          stepIndex: loopResult.nextTraceStepIndex,
          stepType: "synthesize",
          outcomeStatus: "ok",
          outputSummary: synthRes.data.summary.slice(0, 240),
          tokenUsageTotal: synthRes.usage.totalTokens,
          createdAtMs: synthNowMs
        });

        const mergedGaps = [...synthRes.data.gaps];
        if (
          isPartial &&
          loopResult.failureReason &&
          !mergedGaps.some((g) => g.includes(loopResult.failureReason!))
        ) {
          mergedGaps.push(loopResult.failureReason);
        }
        const mergedSources = dedupeSources([
          ...synthRes.data.sources,
          ...collectSourcesFromObservations(loopResult.observations)
        ]);
        const summary =
          isPartial &&
          !synthRes.data.summary.includes("未尽之处") &&
          mergedGaps.length > 0
            ? `${synthRes.data.summary}\n未尽之处：${mergedGaps.join("；")}`
            : synthRes.data.summary;

        return {
          title: synthRes.data.title || defaultTitle,
          summary,
          keyFindings:
            synthRes.data.keyFindings.length > 0
              ? synthRes.data.keyFindings
              : extractFindingsFromObservations(loopResult.observations),
          gaps: mergedGaps,
          sources: mergedSources,
          highSignal:
            synthRes.data.highSignal ?? loopResult.draftFinish?.highSignal ?? false,
          requiresOwnerDecision:
            synthRes.data.requiresOwnerDecision ??
            loopResult.draftFinish?.requiresOwnerDecision ??
            false,
          decisionPrompt:
            synthRes.data.decisionPrompt ?? loopResult.draftFinish?.decisionPrompt
        };
      } catch {
        // Fall back to deterministic local synthesis below
      }
    }

    return buildLocalSynthesisReport({
      query: task.payloadText,
      title: defaultTitle,
      terminationReason: loopResult.terminationReason,
      isPartial,
      failureReason: loopResult.failureReason,
      observations: loopResult.observations,
      draftFinish: loopResult.draftFinish
    });
  }

  private async persistAndSubmitOutcome(params: {
    task: TaskRecord;
    report: SynthesizeResearchResult;
    isPartial: boolean;
    loopResult: {
      terminationReason: ResearchTerminationReason;
      failureReason?: string;
      stepsExecuted: number;
    };
  }): Promise<void> {
    const { task, report, isPartial, loopResult } = params;
    const completedAtMs = this.clock.now().getTime();
    const resultText = formatTaskResultText(report, isPartial);
    const completedTask: TaskRecord = {
      ...task,
      status: "completed",
      title: report.title,
      resultText,
      updatedAtMs: completedAtMs,
      completedAtMs
    };
    const steps = this.db.listTaskSteps(task.id);
    const markdownPath = this.archive.writeResearchReport({
      task: completedTask,
      title: report.title,
      query: task.payloadText,
      summary: report.summary,
      keyFindings: report.keyFindings,
      gaps: report.gaps,
      sources: report.sources,
      terminationReason: loopResult.terminationReason,
      isPartial,
      stepsExecuted: loopResult.stepsExecuted,
      steps,
      completedAtMs
    });

    const sourceType = report.requiresOwnerDecision
      ? "task_blocked"
      : "research_result";
    const summaryForDigest =
      isPartial && !report.summary.includes("未尽之处")
        ? `${report.summary}（未尽之处：${report.gaps.join("；") || loopResult.failureReason || loopResult.terminationReason}）`
        : report.summary;

    const gateDecision = await this.attentionGate.submit({
      sourceType,
      taskId: task.id,
      target: task.target,
      title: report.title,
      summary: summaryForDigest,
      messageText: resultText,
      highSignal: report.highSignal,
      requiresOwnerDecision: report.requiresOwnerDecision
    });

    this.db.updateTaskOutcome({
      taskId: task.id,
      status: "completed",
      resultText,
      metadata: {
        ...task.metadata,
        terminationReason: loopResult.terminationReason,
        isPartial,
        stepsExecuted: loopResult.stepsExecuted,
        markdownPath,
        sources: report.sources,
        keyFindings: report.keyFindings,
        gaps: report.gaps,
        attentionDecision: gateDecision.log.decision,
        attentionReason: gateDecision.log.reason
      },
      updatedAtMs: this.clock.now().getTime(),
      completedAtMs
    });
  }
}
