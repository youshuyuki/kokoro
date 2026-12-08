import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { KokoroRuntime } from "../../src/domain/types.js";
import { createKokoroRuntime } from "../../src/runtime/create-runtime.js";
import {
  createDeferred,
  FakeChannelPort,
  FakeExternalToolsPort,
  FakeModelGateway,
  flushMicrotasks,
  VirtualClock
} from "../helpers/fakes.js";

function listFilesRecursive(dirPath: string): string[] {
  try {
    return readdirSync(dirPath, { recursive: true })
      .map((entry) => path.join(dirPath, String(entry)))
      .filter((fullPath) => fullPath.endsWith(".md"));
  } catch {
    return [];
  }
}

describe("Kokoro background deep research and auto-decaying soft intents behavior", () => {
  const tempDirs: string[] = [];
  const activeRuntimes: KokoroRuntime[] = [];

  function createTempDataDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "kokoro-research-test-"));
    tempDirs.push(dir);
    return dir;
  }

  function registerRuntime(runtime: KokoroRuntime): KokoroRuntime {
    activeRuntimes.push(runtime);
    return runtime;
  }

  afterEach(async () => {
    for (const runtime of activeRuntimes.splice(0)) {
      await runtime.stop();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("launches non-blocking multi-step research via freeform Directive and #N follow-up, persists task_steps & Markdown, and routes outcomes through AttentionGate", async () => {
    const dataDir = createTempDataDir();
    // 2026-12-08 10:00:00 UTC+8 (outside quiet hours)
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 2, 0, 0));
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    const firstSearchGate = createDeferred<
      Array<{ title: string; url: string; snippet: string }>
    >();

    externalTools.onWebSearch = async (query) => {
      if (query.includes("Bun 1.2")) {
        return firstSearchGate.promise;
      }
      return [
        {
          title: "FastWAL GitHub Issue Audit",
          url: "https://example.com/fastwal-audit",
          snippet: "Benchmark confirms single-writer throughput with crash recovery caveat."
        }
      ];
    };

    externalTools.onFetchWebPage = async (url) => {
      if (url === "https://example.com/bun-stability") {
        return {
          url,
          title: "Bun 1.2 Production Stability Report",
          textContent: "HTTP server memory leaks fixed in 1.2.3; SQLite driver stable under WAL.",
          extractionStatus: "full"
        };
      }
      if (url === "https://example.com/fastwal-audit") {
        return {
          url,
          title: "FastWAL Issue #42",
          textContent: "Users reported fsync bypass flag enabled by default unless strictMode=true.",
          extractionStatus: "full"
        };
      }
      return {
        url,
        title: "Concurrent Capture Note",
        textContent: "Independent article captured while research was running.",
        extractionStatus: "full"
      };
    };

    modelGateway.onPlanResearchStep = async (input) => {
      if (input.query.includes("Bun 1.2")) {
        if (input.stepIndex === 0) {
          return {
            action: "tool_calls",
            toolCalls: [
              {
                id: "call_bun_search",
                toolName: "web_search",
                args: { query: "Bun 1.2 stability production issues" }
              }
            ]
          };
        }
        if (input.stepIndex === 1) {
          return {
            action: "tool_calls",
            toolCalls: [
              {
                id: "call_bun_fetch",
                toolName: "fetch_web_page",
                args: { url: "https://example.com/bun-stability" }
              }
            ]
          };
        }
        return {
          action: "finish",
          summary: "Bun 1.2.3 修复了长连接内存泄漏，日常服务稳定性较好。",
          keyFindings: [
            "HTTP 内存泄漏已在 1.2.3 修复",
            "内置 SQLite 驱动在 WAL 模式下表现稳定"
          ],
          sources: [
            {
              title: "Bun 1.2 Production Stability Report",
              url: "https://example.com/bun-stability"
            }
          ],
          highSignal: false
        };
      }

      // #N follow-up research on FastWAL
      if (input.stepIndex === 0) {
        return {
          action: "tool_calls",
          toolCalls: [
            {
              id: "call_fw_search",
              toolName: "web_search",
              args: { query: "FastWAL fsync crash recovery issues" }
            }
          ]
        };
      }
      if (input.stepIndex === 1) {
        return {
          action: "tool_calls",
          toolCalls: [
            {
              id: "call_fw_fetch",
              toolName: "fetch_web_page",
              args: { url: "https://example.com/fastwal-audit" }
            }
          ]
        };
      }
      return {
        action: "finish",
        summary: "核实发现 FastWAL 默认关闭 fsync 存在掉电丢数风险，需开启 strictMode=true。",
        keyFindings: ["默认 fsync bypass 会导致异常断电丢数", "生产环境必须配置 strictMode=true"],
        sources: [{ title: "FastWAL Issue #42", url: "https://example.com/fastwal-audit" }],
        highSignal: true
      };
    };

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );

    await runtime.start();

    // 1. Trigger freeform deep research Directive
    await channel.emitInbound({
      messageId: "res-free-1",
      text: "帮我调研下 Bun 1.2 的稳定性"
    });
    await flushMicrotasks();

    // Immediate synchronous ack without waiting for async search tool
    expect(channel.sentTexts).toHaveLength(1);
    expect(channel.sentTexts[0].text).toContain("调研");
    expect(runtime.listTasks({ kind: "deep_research", status: "running" })).toHaveLength(1);

    // 2. While research is blocked on webSearch, concurrent Capture & synchronous Directive remain unblocked!
    await channel.emitInbound({
      messageId: "conc-dir-1",
      text: "? 当前有啥待处理"
    });
    await flushMicrotasks();
    expect(channel.sentTexts).toHaveLength(2);

    await channel.emitInbound({
      messageId: "conc-cap-1",
      text: "https://example.com/concurrent-note 并发收集测试笔记"
    });
    await clock.advanceByAsync(30_000);
    await flushMicrotasks();
    expect(listFilesRecursive(path.join(dataDir, "captures"))).toHaveLength(1);
    expect(channel.sentTexts).toHaveLength(2);

    // 3. Unblock webSearch and allow multi-step research to complete
    firstSearchGate.resolve([
      {
        title: "Bun 1.2 Production Stability Report",
        url: "https://example.com/bun-stability",
        snippet: "1.2.3 fixed HTTP server leaks."
      }
    ]);
    await runtime.whenIdle();

    // Low-signal research result must stay quiet (no extra sendText!)
    expect(channel.sentTexts).toHaveLength(2);

    const completedTasks = runtime.listTasks({ kind: "deep_research", status: "completed" });
    expect(completedTasks).toHaveLength(1);
    const bunTask = completedTasks[0];
    expect(bunTask.resultText).toContain("Bun 1.2.3 修复了长连接内存泄漏");

    const bunSteps = runtime.listTaskSteps(bunTask.id);
    expect(bunSteps.length).toBeGreaterThanOrEqual(3);
    expect(bunSteps.some((s) => s.toolName === "web_search" && s.outcomeStatus === "ok")).toBe(true);
    expect(bunSteps.some((s) => s.toolName === "fetch_web_page" && s.outcomeStatus === "ok")).toBe(true);

    const taskMarkdownFiles = listFilesRecursive(path.join(dataDir, "tasks"));
    expect(taskMarkdownFiles).toHaveLength(1);
    const bunMd = readFileSync(taskMarkdownFiles[0], "utf8");
    expect(bunMd).toContain("Bun 1.2.3 修复了长连接内存泄漏");
    expect(bunMd).toContain("https://example.com/bun-stability");

    const logsAfterBun = runtime.listAttentionGateLogs();
    expect(logsAfterBun[0]).toMatchObject({
      sourceType: "research_result",
      taskId: bunTask.id,
      decision: "suppressed"
    });

    const spendAfterBun = runtime.getDailyTokenSpend();
    expect(spendAfterBun.totalTokens).toBeGreaterThan(0);
    expect(spendAfterBun.byOperation.planResearchStep?.callCount).toBeGreaterThanOrEqual(3);
    expect(spendAfterBun.byTier.main?.totalTokens).toBeGreaterThan(0);

    // 4. Add a Capture for #N follow-up test, then pull Digest (includes concurrent Capture + deferred Bun research!)
    await channel.emitInbound({
      messageId: "cap-fastwal",
      text: "https://example.com/fastwal FastWAL 号称零锁零开销持久化"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();

    await channel.emitInbound({
      messageId: "pull-1",
      text: "看看"
    });
    await runtime.whenIdle();

    expect(channel.sentForwardDigests).toHaveLength(1);
    const digestPayload = channel.sentForwardDigests[0].payload;
    expect(digestPayload.entries).toHaveLength(2);
    expect(digestPayload.deferredNotifications).toHaveLength(1);
    expect(digestPayload.renderedText).toContain("Bun 1.2");

    // 5. Trigger #2 follow-up research Directive ("核实下 #2 说的项目") -> high-signal triggers AttentionGate notification!
    await channel.emitInbound({
      messageId: "res-hash-2",
      text: "核实下 #2 说的项目"
    });
    await runtime.whenIdle();

    // 1 ack + 1 high-signal AttentionGate push = 2 new sentTexts (total 4)
    expect(channel.sentTexts).toHaveLength(4);
    expect(channel.sentTexts[2].text).toContain("调研");
    expect(channel.sentTexts[3].text).toContain("FastWAL");
    expect(channel.sentTexts[3].text).toContain("strictMode=true");

    const allResearchTasks = runtime.listTasks({ kind: "deep_research", status: "completed" });
    expect(allResearchTasks).toHaveLength(2);
    expect(listFilesRecursive(path.join(dataDir, "tasks"))).toHaveLength(2);

    const fastwalPlanInput = modelGateway.planResearchStepCalls.find((c) =>
      c.digestContext?.originalLinks.includes("https://example.com/fastwal")
    );
    expect(fastwalPlanInput?.digestContext?.index).toBe(2);

    await runtime.stop();
  });

  test("supports >= 20 steps by default and gracefully synthesizes partial findings with gaps upon hitting explicit researchMaxSteps", async () => {
    // Part A: Default researchMaxSteps allows 21-step deep research to complete without premature cutoff
    const defaultDataDir = createTempDataDir();
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 2, 0, 0));
    const channel1 = new FakeChannelPort(clock);
    const model1 = new FakeModelGateway();
    const tools1 = new FakeExternalToolsPort();

    tools1.onWebSearch = async (query) => [
      {
        title: `Doc ${query}`,
        url: `https://example.com/${encodeURIComponent(query)}`,
        snippet: `Evidence for ${query}`
      }
    ];

    model1.onPlanResearchStep = async (input) => {
      if (input.stepIndex < 20) {
        return {
          action: "tool_calls",
          toolCalls: [
            {
              id: `call_default_${input.stepIndex}`,
              toolName: "web_search",
              args: { query: `clue-${input.stepIndex}` }
            }
          ]
        };
      }
      return {
        action: "finish",
        summary: "经过 21 步深度核查，完整链路验证通过。",
        keyFindings: ["20 次外部检索均已交叉印证"],
        highSignal: false
      };
    };

    const runtime1 = registerRuntime(
      createKokoroRuntime(
        { channel: channel1, modelGateway: model1, externalTools: tools1, clock },
        { ownerIds: ["owner-1"], dataDir: defaultDataDir, timezoneOffsetMinutes: 480 }
      )
    );

    await runtime1.start();
    await channel1.emitInbound({
      messageId: "res-long-default",
      text: "深挖一下分布式一致性协议在弱网下的表现"
    });
    await runtime1.whenIdle();

    expect(model1.planResearchStepCalls).toHaveLength(21);
    const longTask = runtime1.listTasks({ kind: "deep_research", status: "completed" })[0];
    expect(longTask.metadata.terminationReason).toBe("completed");
    expect(longTask.metadata.isPartial).toBe(false);
    expect(longTask.resultText).toContain("经过 21 步深度核查");
    await runtime1.stop();

    // Part B: Explicit researchMaxSteps: 3 stops cleanly at cap and runs synthesizeResearch with partial findings + gaps
    const cappedDataDir = createTempDataDir();
    const channel2 = new FakeChannelPort(clock);
    const model2 = new FakeModelGateway();
    const tools2 = new FakeExternalToolsPort();

    tools2.onWebSearch = async (query) => [
      {
        title: `Search Result ${query}`,
        url: `https://example.com/search/${encodeURIComponent(query)}`,
        snippet: `Found clue for ${query}`
      }
    ];
    tools2.onFetchWebPage = async (url) => ({
      url,
      title: "Deep Benchmark Page",
      textContent: "P99 latency stays below 12ms under 10k RPS.",
      extractionStatus: "full"
    });

    model2.onPlanResearchStep = async (input) => {
      if (input.stepIndex === 0) {
        return {
          action: "tool_calls",
          toolCalls: [
            { id: "c0", toolName: "web_search", args: { query: "benchmark part 1" } }
          ]
        };
      }
      if (input.stepIndex === 1) {
        return {
          action: "tool_calls",
          toolCalls: [
            { id: "c1", toolName: "fetch_web_page", args: { url: "https://example.com/bench" } }
          ]
        };
      }
      return {
        action: "tool_calls",
        toolCalls: [
          { id: `c${input.stepIndex}`, toolName: "web_search", args: { query: `step-${input.stepIndex}` } }
        ]
      };
    };

    model2.onSynthesizeResearch = async (input) => ({
      title: "有限步数阶段性调研报告",
      summary: `已完成 ${input.stepsExecuted}/${input.maxSteps} 步：基准测试 P99 < 12ms。`,
      keyFindings: ["10k RPS 下 P99 延迟低于 12ms"],
      gaps: ["尚未验证异常断网后的恢复表现"],
      sources: [{ title: "Deep Benchmark Page", url: "https://example.com/bench" }],
      highSignal: false
    });

    const runtime2 = registerRuntime(
      createKokoroRuntime(
        { channel: channel2, modelGateway: model2, externalTools: tools2, clock },
        {
          ownerIds: ["owner-1"],
          dataDir: cappedDataDir,
          timezoneOffsetMinutes: 480,
          researchMaxSteps: 3
        }
      )
    );

    await runtime2.start();
    await channel2.emitInbound({
      messageId: "res-capped",
      text: "帮我调研下新引擎的压测稳定性"
    });
    await runtime2.whenIdle();

    expect(model2.planResearchStepCalls).toHaveLength(3);
    expect(model2.synthesizeResearchCalls).toHaveLength(1);
    expect(model2.synthesizeResearchCalls[0]).toMatchObject({
      terminationReason: "max_steps",
      isPartial: true,
      stepsExecuted: 3,
      maxSteps: 3
    });

    const cappedTask = runtime2.listTasks({ kind: "deep_research", status: "completed" })[0];
    expect(cappedTask.metadata.terminationReason).toBe("max_steps");
    expect(cappedTask.metadata.isPartial).toBe(true);
    expect(cappedTask.resultText).toContain("P99 延迟低于 12ms");
    expect(cappedTask.resultText).toContain("未尽之处");
    expect(cappedTask.resultText).toContain("尚未验证异常断网后的恢复表现");

    const cappedSteps = runtime2.listTaskSteps(cappedTask.id);
    expect(cappedSteps.some((s) => s.stepType === "guardrail_stop" && s.outcomeStatus === "aborted")).toBe(true);
    expect(cappedSteps.some((s) => s.stepType === "synthesize" && s.outcomeStatus === "ok")).toBe(true);

    // Only immediate ack was sent; partial low-signal result waits quietly for Digest
    expect(channel2.sentTexts).toHaveLength(1);
    await channel2.emitInbound({ messageId: "pull-capped", text: "看看" });
    await runtime2.whenIdle();
    expect(channel2.sentForwardDigests).toHaveLength(1);
    expect(channel2.sentForwardDigests[0].payload.renderedText).toContain("有限步数阶段性调研报告");

    await runtime2.stop();
  });

  test("aborts via repeated_failure_breaker after 3 consecutive failures with identical normalized tool args and preserves prior findings", async () => {
    const dataDir = createTempDataDir();
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 2, 0, 0));
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    externalTools.onWebSearch = async () => [
      {
        title: "Overview Doc",
        url: "https://example.com/overview",
        snippet: "Initial release supports WAL checkpoints."
      }
    ];

    let fetchAttempts = 0;
    externalTools.onFetchWebPage = async (url) => {
      fetchAttempts += 1;
      if (fetchAttempts === 2) {
        return {
          url,
          extractionStatus: "limited",
          errorReason: "403 Forbidden"
        };
      }
      throw new Error("403 Forbidden");
    };

    modelGateway.onPlanResearchStep = async (input) => {
      if (input.stepIndex === 0) {
        return {
          action: "tool_calls",
          toolCalls: [
            { id: "c0", toolName: "web_search", args: { query: "target library overview" } }
          ]
        };
      }
      if (input.stepIndex === 1) {
        return {
          action: "tool_calls",
          toolCalls: [
            {
              id: "c1",
              toolName: "fetch_web_page",
              args: { url: "https://blocked.example.com/detail", mode: "raw" }
            }
          ]
        };
      }
      if (input.stepIndex === 2) {
        // Different key order and leading/trailing whitespace -> identical after normalization
        return {
          action: "tool_calls",
          toolCalls: [
            {
              id: "c2",
              toolName: "fetch_web_page",
              args: { mode: "raw", url: "  https://blocked.example.com/detail  " }
            }
          ]
        };
      }
      if (input.stepIndex === 3) {
        return {
          action: "tool_calls",
          toolCalls: [
            {
              id: "c3",
              toolName: "fetch_web_page",
              args: { url: "https://blocked.example.com/detail", mode: "raw" }
            }
          ]
        };
      }
      return {
        action: "tool_calls",
        toolCalls: [
          {
            id: "c4-should-never-run",
            toolName: "fetch_web_page",
            args: { url: "https://blocked.example.com/detail", mode: "raw" }
          }
        ]
      };
    };

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          timezoneOffsetMinutes: 480,
          researchMaxSteps: 22
        }
      )
    );

    await runtime.start();
    await channel.emitInbound({
      messageId: "res-breaker-1",
      text: "帮我调研下 blocked library 的内部细节"
    });
    await runtime.whenIdle();

    expect(modelGateway.planResearchStepCalls).toHaveLength(4);
    expect(externalTools.fetchedUrls).toHaveLength(3);

    const task = runtime.listTasks({ kind: "deep_research", status: "completed" })[0];
    expect(task.metadata.terminationReason).toBe("repeated_failure_breaker");
    expect(task.metadata.isPartial).toBe(true);
    expect(task.resultText).toContain("Initial release supports WAL checkpoints");
    expect(task.resultText).toContain("未尽之处");
    expect(task.resultText).toContain("403 Forbidden");

    const steps = runtime.listTaskSteps(task.id);
    expect(steps.filter((s) => s.outcomeStatus === "error")).toHaveLength(3);
    expect(steps.some((s) => s.stepType === "guardrail_stop" && s.outcomeStatus === "aborted")).toBe(true);

    const mdFile = listFilesRecursive(path.join(dataDir, "tasks"))[0];
    const mdContent = readFileSync(mdFile, "utf8");
    expect(mdContent).toContain("repeated_failure_breaker");
    expect(mdContent).toContain("Initial release supports WAL checkpoints");
    expect(mdContent).toContain("## 未尽之处");

    await runtime.stop();
  });

  test("halts LLM steps at dailyTokenBudget, falls back to deterministic local partial synthesis, and resets budget on local midnight", async () => {
    const dataDir = createTempDataDir();
    // 2026-12-08 23:40:00 UTC+8 (2026-12-08T15:40:00Z)
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 15, 40, 0));
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    externalTools.onWebSearch = async () => [
      {
        title: "Token Budget Clue",
        url: "https://example.com/budget-clue",
        snippet: "Streaming parser cuts memory by 40%."
      }
    ];
    externalTools.onFetchWebPage = async (url) => ({
      url,
      title: "Streaming Parser Benchmarks",
      textContent: "Zero-copy chunk decoder passed 24h soak test.",
      extractionStatus: "full"
    });

    modelGateway.onPlanResearchStep = async (input) => {
      if (input.stepIndex === 0) {
        return {
          action: "tool_calls",
          toolCalls: [{ id: "b0", toolName: "web_search", args: { query: "streaming parser" } }]
        };
      }
      if (input.stepIndex === 1) {
        return {
          action: "tool_calls",
          toolCalls: [
            { id: "b1", toolName: "fetch_web_page", args: { url: "https://example.com/budget-clue" } }
          ]
        };
      }
      if (input.query.includes("次日预算验证")) {
        return {
          action: "finish",
          summary: "跨零点后新一日预算充足，调研顺利完成。",
          keyFindings: ["新一日 Token 计数从 0 起算"],
          highSignal: false
        };
      }
      throw new Error("planResearchStep should not be called after dailyTokenBudget is reached");
    };

    modelGateway.onSynthesizeResearch = async () => {
      throw new Error("synthesizeResearch must NOT be called when dailyTokenBudget is exhausted");
    };

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480,
          dailyTokenBudget: 250
        }
      )
    );

    await runtime.start();

    // Spend 80 tokens on a Capture first (digestCapture = 80 tokens; leading/quiet avoids classifyIntent)
    await channel.emitInbound({
      messageId: "cap-budget-seed",
      text: "先记着别回：https://example.com/seed 基准素材"
    });
    await clock.advanceByAsync(30_000);
    await runtime.whenIdle();
    expect(runtime.getDailyTokenSpend("2026-12-08").totalTokens).toBe(80);

    // Step 0 (+85 = 165 < 250) + Step 1 (+85 = 250 >= 250) -> Step 2 blocked before LLM call!
    await channel.emitInbound({
      messageId: "res-budget-1",
      text: "帮我调研下流式解析器的稳定性"
    });
    await runtime.whenIdle();

    expect(modelGateway.planResearchStepCalls).toHaveLength(2);
    expect(modelGateway.synthesizeResearchCalls).toHaveLength(0);

    const day1Spend = runtime.getDailyTokenSpend("2026-12-08");
    expect(day1Spend.totalTokens).toBe(250);
    expect(day1Spend.byOperation.digestCapture?.totalTokens).toBe(80);
    expect(day1Spend.byOperation.planResearchStep?.totalTokens).toBe(170);
    expect(day1Spend.byTier.main?.totalTokens).toBe(250);

    const budgetTask = runtime.listTasks({ kind: "deep_research", status: "completed" })[0];
    expect(budgetTask.metadata.terminationReason).toBe("daily_token_budget_exceeded");
    expect(budgetTask.metadata.isPartial).toBe(true);
    expect(budgetTask.resultText).toContain("Zero-copy chunk decoder passed 24h soak test");
    expect(budgetTask.resultText).toContain("未尽之处");
    expect(budgetTask.resultText).toContain("Token");

    const steps = runtime.listTaskSteps(budgetTask.id);
    expect(steps.some((s) => s.stepType === "guardrail_stop" && s.outcomeStatus === "aborted")).toBe(true);

    // Advance 30 minutes across local midnight -> 2026-12-09 00:10:30 UTC+8
    await clock.advanceByAsync(30 * 60 * 1000);
    expect(runtime.getDailyTokenSpend().dayKey).toBe("2026-12-09");
    expect(runtime.getDailyTokenSpend().totalTokens).toBe(0);

    // New research on 2026-12-09 succeeds under fresh daily budget!
    await channel.emitInbound({
      messageId: "res-budget-day2",
      text: "帮我调研下 次日预算验证"
    });
    await runtime.whenIdle();

    const day2Tasks = runtime.listTasks({ kind: "deep_research", status: "completed" });
    expect(day2Tasks).toHaveLength(2);
    expect(day2Tasks[0].metadata.terminationReason).toBe("completed");
    expect(day2Tasks[0].resultText).toContain("跨零点后新一日预算充足");

    await runtime.stop();
  });

  test("records soft intents silently and decays them automatically to 'decayed' after softIntentDecayMs across timer and restart recovery with zero notifications", async () => {
    const dataDir = createTempDataDir();
    const sqlitePath = path.join(dataDir, "kokoro.db");
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 2, 0, 0));
    const channel1 = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;

    // Part A: Default 7-day softIntentDecayMs + restart recovery before and after expiry
    const runtime1 = registerRuntime(
      createKokoroRuntime(
        { channel: channel1, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          sqlitePath,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );

    await runtime1.start();

    await channel1.emitInbound({
      messageId: "si-1",
      text: "回头有空看看 WebGPU 计算着色器"
    });
    await channel1.emitInbound({
      messageId: "si-2",
      text: "有空研究一下 eBPF 在网络观测中的应用"
    });
    await channel1.emitInbound({
      messageId: "si-3",
      text: "以后找机会了解 NixOS 的声明式配置"
    });

    // Link + soft phrasing must remain a Capture, NOT soft_intent
    await channel1.emitInbound({
      messageId: "cap-with-soft-phrase",
      text: "https://example.com/zig 回头有空看看"
    });
    await clock.advanceByAsync(30_000);
    await runtime1.whenIdle();

    // 100% silent on arrival: zero replies, zero forward digests, zero AttentionGate logs
    expect(channel1.sentTexts).toHaveLength(0);
    expect(channel1.sentForwardDigests).toHaveLength(0);
    expect(runtime1.listAttentionGateLogs()).toHaveLength(0);

    const scheduledSoftIntents = runtime1.listTasks({
      kind: "soft_intent",
      status: "scheduled"
    });
    expect(scheduledSoftIntents).toHaveLength(3);
    for (const task of scheduledSoftIntents) {
      expect(task.triggerAtMs).toBe(
        Date.UTC(2026, 11, 8, 2, 0, 0) + sevenDaysMs
      );
    }

    // Restart after 3 days -> still scheduled (4 days remaining)
    await runtime1.stop();
    await clock.advanceByAsync(3 * 24 * 60 * 60 * 1000);

    const channel2 = new FakeChannelPort(clock);
    const runtime2 = registerRuntime(
      createKokoroRuntime(
        { channel: channel2, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir,
          sqlitePath,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480
        }
      )
    );
    await runtime2.start();
    await runtime2.whenIdle();

    expect(channel2.sentTexts).toHaveLength(0);
    expect(runtime2.listTasks({ kind: "soft_intent", status: "scheduled" })).toHaveLength(3);
    expect(runtime2.listTasks({ kind: "soft_intent", status: "decayed" })).toHaveLength(0);

    // Advance remaining 4 days -> timer fires and quietly decays all 3 soft intents
    await clock.advanceByAsync(4 * 24 * 60 * 60 * 1000);
    await runtime2.whenIdle();

    expect(channel2.sentTexts).toHaveLength(0);
    expect(channel2.sentForwardDigests).toHaveLength(0);
    expect(runtime2.listAttentionGateLogs()).toHaveLength(0);
    expect(runtime2.listTasks({ kind: "soft_intent", status: "scheduled" })).toHaveLength(0);
    expect(runtime2.listTasks({ kind: "soft_intent", status: "decayed" })).toHaveLength(3);
    await runtime2.stop();

    // Part B: Custom softIntentDecayMs (2 hours) + offline expiry sweep on start()
    const customDataDir = createTempDataDir();
    const customSqlitePath = path.join(customDataDir, "kokoro.db");
    const channel3 = new FakeChannelPort(clock);
    const runtime3 = registerRuntime(
      createKokoroRuntime(
        { channel: channel3, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir: customDataDir,
          sqlitePath: customSqlitePath,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480,
          softIntentDecayMs: 2 * 60 * 60 * 1000
        }
      )
    );

    await runtime3.start();
    await channel3.emitInbound({
      messageId: "si-custom-1",
      text: "回头有空看看 DuckDB 扩展机制"
    });
    await runtime3.whenIdle();
    expect(runtime3.listTasks({ kind: "soft_intent", status: "scheduled" })).toHaveLength(1);
    await runtime3.stop();

    // Advance 3 hours while process is offline -> start() sweep decays it silently
    await clock.advanceByAsync(3 * 60 * 60 * 1000);

    const channel4 = new FakeChannelPort(clock);
    const runtime4 = registerRuntime(
      createKokoroRuntime(
        { channel: channel4, modelGateway, externalTools, clock },
        {
          ownerIds: ["owner-1"],
          dataDir: customDataDir,
          sqlitePath: customSqlitePath,
          debounceMs: 30_000,
          timezoneOffsetMinutes: 480,
          softIntentDecayMs: 2 * 60 * 60 * 1000
        }
      )
    );
    await runtime4.start();
    await runtime4.whenIdle();

    expect(channel4.sentTexts).toHaveLength(0);
    expect(runtime4.listAttentionGateLogs()).toHaveLength(0);
    expect(runtime4.listTasks({ kind: "soft_intent", status: "decayed" })).toHaveLength(1);
    expect(runtime4.listTasks({ kind: "soft_intent", status: "decayed" })[0].payloadText).toContain(
      "DuckDB"
    );

    // Pulling Digest does NOT surface decayed soft intents as nagging pushes
    await channel4.emitInbound({ messageId: "pull-after-decay", text: "看看" });
    await runtime4.whenIdle();
    expect(channel4.sentForwardDigests).toHaveLength(0);
    expect(channel4.sentTexts).toHaveLength(1);
    expect(channel4.sentTexts[0].text).toContain("没有");

    await runtime4.stop();
  });

  test("resets consecutive failure counter on interleaved success and enforces 2/day budget on requiresOwnerDecision research pushes", async () => {
    const dataDir = createTempDataDir();
    // 2026-12-08 14:00:00 UTC+8 (outside quiet hours)
    const clock = new VirtualClock(Date.UTC(2026, 11, 8, 6, 0, 0));
    const channel = new FakeChannelPort(clock);
    const modelGateway = new FakeModelGateway();
    const externalTools = new FakeExternalToolsPort();

    externalTools.onFetchWebPage = async (url) => {
      if (url === "https://flaky.example.com") {
        throw new Error("503 Service Unavailable");
      }
      return {
        url,
        title: "Fallback Mirror",
        textContent: "Mirror recovered full documentation.",
        extractionStatus: "full"
      };
    };
    externalTools.onWebSearch = async () => [
      { title: "Mirror Doc", url: "https://mirror.example.com", snippet: "Recovered mirror." }
    ];

    modelGateway.onPlanResearchStep = async (input) => {
      if (input.query.includes("受阻决策")) {
        return {
          action: "finish",
          summary: "目标仓库需要个人 Token 权限才能继续读取私有 Issue。",
          keyFindings: ["公开文档不足，关键 Issue 位于私有仓库"],
          requiresOwnerDecision: true
        };
      }
      if (input.stepIndex === 0 || input.stepIndex === 1) {
        return {
          action: "tool_calls",
          toolCalls: [{ id: `f-${input.stepIndex}`, toolName: "fetch_web_page", args: { url: "https://flaky.example.com" } }]
        };
      }
      if (input.stepIndex === 2) {
        // Interleaved success resets consecutive failure streak!
        return {
          action: "tool_calls",
          toolCalls: [{ id: "ok-2", toolName: "web_search", args: { query: "mirror doc" } }]
        };
      }
      if (input.stepIndex === 3) {
        return {
          action: "tool_calls",
          toolCalls: [{ id: "f-3", toolName: "fetch_web_page", args: { url: "https://flaky.example.com" } }]
        };
      }
      return {
        action: "finish",
        summary: "已通过镜像站完成调研。",
        keyFindings: ["间歇性 503 未误触发熔断"],
        highSignal: true
      };
    };

    const runtime = registerRuntime(
      createKokoroRuntime(
        { channel, modelGateway, externalTools, clock },
        { ownerIds: ["owner-1"], dataDir, timezoneOffsetMinutes: 480 }
      )
    );

    await runtime.start();

    // 1. Interleaved success resets consecutive failure streak -> completes (1/2 daily push budget)
    await channel.emitInbound({
      messageId: "res-reset-streak",
      text: "帮我调研下 flaky 镜像稳定性"
    });
    await runtime.whenIdle();
    // 1 ack + 1 highSignal push
    expect(channel.sentTexts).toHaveLength(2);
    expect(channel.sentTexts[1].text).toContain("已通过镜像站完成调研");

    // 2. Research requiring Owner decision -> task_blocked allowed (2/2 daily push budget)
    await channel.emitInbound({
      messageId: "res-blocked-1",
      text: "深挖一下 受阻决策 项目A"
    });
    await runtime.whenIdle();
    // +1 ack + 1 task_blocked push = 4
    expect(channel.sentTexts).toHaveLength(4);
    expect(channel.sentTexts[3].text).toContain("需要个人 Token 权限");

    // 3. 3rd requiresOwnerDecision research on same day -> suppressed by 2/day budget and deferred to Digest!
    await channel.emitInbound({
      messageId: "res-blocked-2",
      text: "深挖一下 受阻决策 项目B"
    });
    await runtime.whenIdle();
    // +1 ack only (total 5), NO autonomous push!
    expect(channel.sentTexts).toHaveLength(5);

    const logs = runtime.listAttentionGateLogs();
    expect(logs[0]).toMatchObject({
      sourceType: "task_blocked",
      decision: "suppressed",
      dailyCount: 2,
      dailyBudget: 2
    });

    await channel.emitInbound({ messageId: "pull-blocked", text: "看看" });
    await runtime.whenIdle();
    expect(channel.sentForwardDigests).toHaveLength(1);
    expect(channel.sentForwardDigests[0].payload.renderedText).toContain("受阻决策");

    await runtime.stop();
  });
});
