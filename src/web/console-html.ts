export function renderWebConsoleHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Kokoro · 只读历史档案与运行观测台</title>
  <style>
    :root {
      --bg: #f6f4ef;
      --surface: #ffffff;
      --surface-muted: #f0ece3;
      --border: #ddd6c9;
      --ink: #1f2328;
      --ink-muted: #5d646d;
      --accent: #2c5e4f;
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
      max-width: 1120px;
      margin: 0 auto;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .brand h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }
    .brand p {
      margin: 2px 0 0;
      font-size: 12px;
      color: var(--ink-muted);
    }
    nav {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }
    nav a {
      text-decoration: none;
      color: var(--ink);
      background: var(--surface-muted);
      border: 1px solid var(--border);
      padding: 5px 10px;
      border-radius: 6px;
      font-size: 13px;
    }
    nav a:hover { border-color: var(--accent); color: var(--accent); }
    main {
      max-width: 1120px;
      margin: 20px auto 48px;
      padding: 0 20px;
      display: flex;
      flex-direction: column;
      gap: 24px;
    }
    section.panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 20px;
    }
    .panel-head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 14px;
      border-bottom: 1px solid var(--surface-muted);
      padding-bottom: 10px;
    }
    .panel-head h2 {
      margin: 0;
      font-size: 16px;
      font-weight: 600;
    }
    .panel-sub {
      font-size: 12px;
      color: var(--ink-muted);
      margin-top: 2px;
    }
    .controls {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    input[type="text"], input[type="date"], textarea {
      font-family: inherit;
      font-size: 13px;
      padding: 7px 10px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: #fff;
      color: var(--ink);
    }
    input[type="text"] { min-width: 240px; }
    button {
      font-family: inherit;
      font-size: 13px;
      padding: 7px 12px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--surface-muted);
      color: var(--ink);
      cursor: pointer;
    }
    button.primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #fff;
    }
    button:hover { opacity: 0.92; }
    .badge {
      display: inline-block;
      font-size: 11px;
      padding: 2px 7px;
      border-radius: 999px;
      font-weight: 500;
      border: 1px solid transparent;
    }
    .badge-ok { background: var(--accent-soft); color: var(--accent); }
    .badge-warn { background: var(--warn-soft); color: var(--warn); }
    .badge-danger { background: var(--danger-soft); color: var(--danger); }
    .badge-info { background: var(--info-soft); color: var(--info); }
    .badge-muted { background: var(--surface-muted); color: var(--ink-muted); }
    .timeline-list {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .timeline-item {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px;
      background: #fcfbf8;
    }
    .item-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
      font-size: 12px;
      color: var(--ink-muted);
      margin-bottom: 6px;
    }
    .item-title {
      margin: 0 0 6px;
      font-size: 15px;
      font-weight: 600;
    }
    .item-summary { margin: 0 0 8px; font-size: 14px; }
    .kv-block {
      font-size: 12px;
      color: var(--ink-muted);
      margin-top: 6px;
    }
    .kv-block strong { color: var(--ink); }
    .kv-block ul { margin: 4px 0 0 18px; padding: 0; }
    .annotation-quote {
      margin: 6px 0;
      padding: 6px 10px;
      border-left: 3px solid var(--accent);
      background: var(--surface);
      font-size: 13px;
    }
    .stat-row {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
      gap: 10px;
      margin-bottom: 14px;
    }
    .stat-card {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      background: #fcfbf8;
    }
    .stat-label { font-size: 12px; color: var(--ink-muted); }
    .stat-val { font-size: 18px; font-weight: 700; margin-top: 2px; }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.5px;
    }
    th, td {
      text-align: left;
      padding: 8px 10px;
      border-bottom: 1px solid var(--surface-muted);
      vertical-align: top;
    }
    th {
      color: var(--ink-muted);
      font-weight: 600;
      background: #faf8f3;
    }
    pre.code-box {
      font-family: var(--mono);
      font-size: 12px;
      background: #f5f2eb;
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
      margin: 8px 0 0;
    }
    .profile-grid {
      display: grid;
      grid-template-columns: 1fr 1.2fr;
      gap: 16px;
    }
    @media (max-width: 820px) {
      .profile-grid { grid-template-columns: 1fr; }
    }
    textarea#profile-editor {
      width: 100%;
      min-height: 320px;
      font-family: var(--mono);
      font-size: 12.5px;
      line-height: 1.5;
      resize: vertical;
    }
    .status-msg {
      font-size: 12.5px;
      margin-top: 8px;
    }
    .detail-box {
      margin-top: 12px;
      border: 1px solid var(--accent);
      border-radius: 8px;
      padding: 14px;
      background: #f9fbf9;
    }
    .muted { color: var(--ink-muted); font-size: 12.5px; }
  </style>
</head>
<body>
  <header>
    <div class="header-inner">
      <div class="brand">
        <h1>Kokoro 只读档案与运行观测台</h1>
        <p>日常消费保持在 QQ Digest 内完成；此页面仅用于单时间轴历史检索、消化链路排查、Attention Gate 审计与 Profile 编辑。</p>
      </div>
      <nav aria-label="控制台分区">
        <a href="#archive-section">时间轴档案</a>
        <a href="#pipeline-section">消化管线</a>
        <a href="#observability-section">门控与任务观测</a>
        <a href="#profile-section">Profile 画像</a>
      </nav>
    </div>
  </header>

  <main>
    <section id="archive-section" class="panel">
      <div class="panel-head">
        <div>
          <h2>1. 单时间轴历史档案与检索</h2>
          <div class="panel-sub">按时间流统一展示全部 Capture（含进行中与提取受限）及已完成的后台深度调研成果</div>
        </div>
        <form id="archive-search-form" class="controls">
          <input id="archive-query" type="text" placeholder="输入关键词或语义记忆线索检索（支持 FTS5 + 语义召回）" />
          <button type="submit" class="primary">检索档案</button>
          <button type="button" id="archive-reset-btn">显示全部</button>
        </form>
      </div>
      <div id="archive-status" class="muted">加载中...</div>
      <div id="archive-list" class="timeline-list"></div>
      <div id="capture-detail-container"></div>
    </section>

    <section id="pipeline-section" class="panel">
      <div class="panel-head">
        <div>
          <h2>2. 消化管线状态观测</h2>
          <div class="panel-sub">观测各条 Capture 的提取方式（字幕 / ASR / 视觉抽帧 / 网页 / 降级）与处理进度</div>
        </div>
        <button type="button" id="pipeline-refresh-btn">刷新管线</button>
      </div>
      <div id="pipeline-counts" class="stat-row"></div>
      <div id="pipeline-table-wrap"></div>
    </section>

    <section id="observability-section" class="panel">
      <div class="panel-head">
        <div>
          <h2>3. Attention Gate、Task 轨迹与每日 Token 消耗</h2>
          <div class="panel-sub">审计主动打扰放行/拦截理由、后台 Task 执行步骤与衰减状态、分档模型每日 Token 统计</div>
        </div>
        <div class="controls">
          <input id="obs-day-input" type="date" aria-label="统计日期" />
          <button type="button" id="obs-refresh-btn" class="primary">加载观测数据</button>
        </div>
      </div>

      <div id="token-spend-summary" class="stat-row"></div>
      <div id="token-tier-wrap"></div>

      <h3 style="font-size:14px;margin:16px 0 8px;">Attention Gate 决策审计日志</h3>
      <div id="attention-logs-wrap"></div>

      <h3 style="font-size:14px;margin:16px 0 8px;">后台 Task 与软意图自动衰减追踪（只读观测）</h3>
      <div id="tasks-wrap"></div>
      <div id="task-steps-container"></div>
    </section>

    <section id="profile-section" class="panel">
      <div class="panel-head">
        <div>
          <h2>4. 透明个人画像 (PROFILE.md) 查看与编辑</h2>
          <div class="panel-sub">Workspace 唯一事实来源；保存后无需重启立即生效于后续 Capture 消化与 Attention Gate 门控</div>
        </div>
        <button type="button" id="profile-reload-btn">重新读取</button>
      </div>
      <div class="profile-grid">
        <div>
          <div id="profile-parsed-view" class="muted">加载中...</div>
        </div>
        <div>
          <label for="profile-editor" class="muted" style="display:block;margin-bottom:6px;">
            直接编辑 Markdown 原文：
          </label>
          <textarea id="profile-editor" spellcheck="false"></textarea>
          <div class="controls" style="margin-top:8px;">
            <button type="button" id="profile-save-btn" class="primary">保存 PROFILE.md</button>
            <span id="profile-save-status" class="status-msg"></span>
          </div>
        </div>
      </div>
    </section>
  </main>

  <script>
    function escapeHtml(str) {
      return String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    function safeHref(url) {
      const s = String(url ?? "").trim();
      return /^https?:\\/\\//i.test(s) ? escapeHtml(s) : "#";
    }

    function formatTime(ms) {
      if (!ms) return "-";
      return new Date(ms).toLocaleString("zh-CN", { hour12: false });
    }

    async function loadArchive(query) {
      const q = (query || "").trim();
      const statusEl = document.getElementById("archive-status");
      const listEl = document.getElementById("archive-list");
      statusEl.textContent = "加载档案中...";
      const url = q
        ? "/api/archive?q=" + encodeURIComponent(q)
        : "/api/archive";
      const res = await fetch(url);
      const data = await res.json();
      if (!res.ok) {
        statusEl.textContent = "检索失败：" + (data.error || res.status);
        listEl.innerHTML = "";
        return;
      }

      statusEl.textContent = q
        ? "关键词「" + q + "」共命中 " + data.total + " 条历史记录"
        : "共 " + data.total + " 条时间轴记录（最新在前）";

      if (!data.items || data.items.length === 0) {
        listEl.innerHTML = '<div class="muted">暂无匹配的档案条目。</div>';
        return;
      }

      listEl.innerHTML = data.items.map(function (item) {
        const isCapture = item.entryKind === "capture";
        const kindBadge = isCapture
          ? '<span class="badge badge-info">Capture</span>'
          : '<span class="badge badge-ok">深度调研 Task</span>';
        const statusBadge = isCapture
          ? (item.digestionStatus === "completed"
              ? '<span class="badge badge-ok">已完成</span>'
              : '<span class="badge badge-warn">处理中 (' + escapeHtml(item.digestionStatus) + ')</span>')
          : (item.isPartial
              ? '<span class="badge badge-warn">部分结论</span>'
              : '<span class="badge badge-ok">已完成</span>');
        const qualityBadge = isCapture && item.extractionQuality === "limited"
          ? '<span class="badge badge-danger">提取受限</span>'
          : (isCapture && item.extractionMethod
              ? '<span class="badge badge-muted">' + escapeHtml(item.extractionMethod) + '</span>'
              : "");
        const scoreBadge = typeof item.score === "number"
          ? '<span class="badge badge-muted">相关度 ' + item.score.toFixed(2) + '</span>'
          : "";

        const linksHtml = (item.originalLinks || []).length > 0
          ? '<div class="kv-block"><strong>原链：</strong>' +
            item.originalLinks.map(function (l) {
              return '<a href="' + safeHref(l.url) + '" target="_blank" rel="noreferrer">' +
                escapeHtml(l.title || l.url) + '</a>';
            }).join(" · ") + "</div>"
          : "";

        const annotationsHtml = (item.rawAnnotations || []).length > 0
          ? item.rawAnnotations.map(function (a) {
              return '<div class="annotation-quote">Owner 批注：' + escapeHtml(a) + '</div>';
            }).join("")
          : "";

        const worthHtml = item.worthWatching
          ? '<div class="kv-block"><strong>值不值得看：</strong>' + escapeHtml(item.worthWatching) + '</div>'
          : "";

        const keyPointsHtml = (item.keyPoints || []).length > 0
          ? '<div class="kv-block"><strong>核心要点：</strong><ul>' +
            item.keyPoints.map(function (p) { return '<li>' + escapeHtml(p) + '</li>'; }).join("") +
            '</ul></div>'
          : "";

        const relatedHtml = (item.relatedCaptures || []).length > 0
          ? '<div class="kv-block"><strong>历史关联：</strong>' +
            item.relatedCaptures.map(function (r) {
              return escapeHtml((r.title || r.captureId) + "（" + r.reason + "）");
            }).join("；") + '</div>'
          : "";

        const errorHtml = item.extractionError
          ? '<div class="kv-block" style="color:var(--danger);"><strong>降级原因：</strong>' +
            escapeHtml(item.extractionError) + '</div>'
          : "";

        const inspectBtn = isCapture
          ? '<button type="button" data-inspect-capture="' + escapeHtml(item.id) + '">查看管线详情</button>'
          : "";

        return '<article class="timeline-item">' +
          '<div class="item-meta">' +
            kindBadge + statusBadge + qualityBadge + scoreBadge +
            '<span>' + escapeHtml(formatTime(item.timestampMs)) + '</span>' +
            '<span>ID: ' + escapeHtml(item.id) + '</span>' +
          '</div>' +
          '<h3 class="item-title">' + escapeHtml(item.title) + '</h3>' +
          (item.summary ? '<p class="item-summary">' + escapeHtml(item.summary) + '</p>' : "") +
          worthHtml +
          annotationsHtml +
          linksHtml +
          keyPointsHtml +
          relatedHtml +
          errorHtml +
          (inspectBtn ? '<div style="margin-top:8px;">' + inspectBtn + '</div>' : "") +
        '</article>';
      }).join("");
    }

    async function inspectCapture(captureId) {
      const container = document.getElementById("capture-detail-container");
      container.innerHTML = '<div class="detail-box muted">正在加载 Capture 管线详情...</div>';
      const res = await fetch("/api/captures/" + encodeURIComponent(captureId));
      const data = await res.json();
      if (!res.ok) {
        container.innerHTML = '<div class="detail-box" style="color:var(--danger);">加载失败：' +
          escapeHtml(data.error || res.status) + '</div>';
        return;
      }

      container.innerHTML =
        '<div class="detail-box">' +
          '<div class="controls" style="justify-content:space-between;">' +
            '<strong>Capture 管线详情：' + escapeHtml(data.title || data.id) + '</strong>' +
            '<button type="button" data-close-target="capture-detail-container">收起</button>' +
          '</div>' +
          '<div class="kv-block"><strong>ID：</strong>' + escapeHtml(data.id) +
            ' · <strong>状态：</strong>' + escapeHtml(data.digestionStatus) +
            ' · <strong>提取质量：</strong>' + escapeHtml(data.extractionQuality) +
            ' · <strong>提取方式：</strong>' + escapeHtml(data.extractionMethod || "plain_text") +
          '</div>' +
          (data.extractionError
            ? '<div class="kv-block" style="color:var(--danger);"><strong>提取错误：</strong>' + escapeHtml(data.extractionError) + '</div>'
            : "") +
          '<div class="kv-block"><strong>Markdown 路径：</strong>' + escapeHtml(data.markdownPath || "-") +
            ' · <strong>原始输入条数：</strong>' + escapeHtml((data.sourceItems || []).length) + '</div>' +
          (data.extractMetadata
            ? '<div class="kv-block"><strong>提取元数据：</strong><pre class="code-box">' +
                escapeHtml(JSON.stringify(data.extractMetadata, null, 2)) + '</pre></div>'
            : "") +
          (data.markdownContent
            ? '<div class="kv-block"><strong>Workspace Markdown 快照：</strong><pre class="code-box">' +
                escapeHtml(data.markdownContent) + '</pre></div>'
            : "") +
        '</div>';
    }

    async function loadObservability(dayKey) {
      const url = dayKey
        ? "/api/observability?day=" + encodeURIComponent(dayKey)
        : "/api/observability";
      const res = await fetch(url);
      const data = await res.json();
      if (!res.ok) {
        document.getElementById("token-spend-summary").innerHTML =
          '<div class="muted" style="color:var(--danger);">加载失败：' + escapeHtml(data.error || res.status) + '</div>';
        return;
      }

      const dayInput = document.getElementById("obs-day-input");
      if (!dayInput.value) {
        dayInput.value = data.dayKey;
      }

      // Section 2: Capture Pipeline counts + table
      const c = data.capturePipeline.counts;
      document.getElementById("pipeline-counts").innerHTML =
        '<div class="stat-card"><div class="stat-label">Capture 总计</div><div class="stat-val">' + c.total + '</div></div>' +
        '<div class="stat-card"><div class="stat-label">已完成</div><div class="stat-val">' + c.completed + '</div></div>' +
        '<div class="stat-card"><div class="stat-label">消化中</div><div class="stat-val">' + (c.digesting + c.pending) + '</div></div>' +
        '<div class="stat-card"><div class="stat-label">提取受限降级</div><div class="stat-val">' + c.limited + '</div></div>';

      const recentCaps = data.capturePipeline.recent || [];
      document.getElementById("pipeline-table-wrap").innerHTML = recentCaps.length === 0
        ? '<div class="muted">暂无 Capture 记录。</div>'
        : '<table><thead><tr><th>Capture</th><th>消化状态</th><th>提取方式</th><th>质量</th><th>操作</th></tr></thead><tbody>' +
          recentCaps.map(function (item) {
            return '<tr>' +
              '<td>' + escapeHtml(item.title) + '<div class="muted">' + escapeHtml(item.id) + '</div></td>' +
              '<td>' + escapeHtml(item.digestionStatus) + '</td>' +
              '<td>' + escapeHtml(item.extractionMethod || "plain_text") + '</td>' +
              '<td>' + escapeHtml(item.extractionQuality) + (item.extractionError ? ' · ' + escapeHtml(item.extractionError) : "") + '</td>' +
              '<td><button type="button" data-inspect-capture="' + escapeHtml(item.id) + '">详情</button></td>' +
            '</tr>';
          }).join("") +
          '</tbody></table>';

      // Section 3: Token spend
      const spend = data.tokenSpend;
      const byTier = spend.byTier || {};
      const tierNames = ["router", "main", "asr", "other"].filter(function (k) {
        return byTier[k] || k === "router" || k === "main" || k === "asr";
      });
      document.getElementById("token-spend-summary").innerHTML =
        '<div class="stat-card"><div class="stat-label">当日总 Token (' + escapeHtml(spend.dayKey) + ')</div><div class="stat-val">' + spend.totalTokens + '</div></div>' +
        tierNames.map(function (tier) {
          const t = byTier[tier] || { totalTokens: 0, callCount: 0 };
          return '<div class="stat-card"><div class="stat-label">档位：' + escapeHtml(tier) + ' (' + t.callCount + ' 次调用)</div><div class="stat-val">' + t.totalTokens + '</div></div>';
        }).join("");

      const opEntries = Object.entries(spend.byOperation || {});
      document.getElementById("token-tier-wrap").innerHTML = opEntries.length === 0
        ? '<div class="muted">当日暂无模型 Token 调用记录。</div>'
        : '<table><thead><tr><th>操作</th><th>调用次数</th><th>输入 Tokens</th><th>输出 Tokens</th><th>总 Tokens</th></tr></thead><tbody>' +
          opEntries.map(function (entry) {
            const op = entry[0];
            const stat = entry[1];
            return '<tr><td>' + escapeHtml(op) + '</td><td>' + stat.callCount + '</td><td>' +
              stat.inputTokens + '</td><td>' + stat.outputTokens + '</td><td>' + stat.totalTokens + '</td></tr>';
          }).join("") +
          '</tbody></table>';

      // AttentionGate logs
      const logs = data.attentionGateLogs || [];
      document.getElementById("attention-logs-wrap").innerHTML = logs.length === 0
        ? '<div class="muted">暂无 Attention Gate 决策日志。</div>'
        : '<table><thead><tr><th>时间</th><th>来源类型</th><th>决策</th><th>原因</th><th>免打扰</th><th>每日配额</th><th>转入 Digest</th></tr></thead><tbody>' +
          logs.map(function (log) {
            const decBadge = log.decision === "allowed"
              ? '<span class="badge badge-ok">allowed</span>'
              : '<span class="badge badge-warn">suppressed</span>';
            return '<tr>' +
              '<td>' + escapeHtml(formatTime(log.createdAtMs)) + '</td>' +
              '<td>' + escapeHtml(log.sourceType) + '</td>' +
              '<td>' + decBadge + '</td>' +
              '<td>' + escapeHtml(log.reason) + '</td>' +
              '<td>' + (log.quietHoursActive ? "是" : "否") + '</td>' +
              '<td>' + log.dailyCount + ' / ' + log.dailyBudget + '</td>' +
              '<td>' + (log.deliveredToDigest ? "已汇入" : (log.decision === "suppressed" ? "待汇入" : "-")) + '</td>' +
            '</tr>';
          }).join("") +
          '</tbody></table>';

      // Tasks (read-only trace view)
      const tasks = data.tasks || [];
      document.getElementById("tasks-wrap").innerHTML = tasks.length === 0
        ? '<div class="muted">暂无后台 Task 记录。</div>'
        : '<table><thead><tr><th>类型</th><th>标题 / 内容</th><th>状态</th><th>衰减 / 触发时间</th><th>执行步数</th><th>轨迹</th></tr></thead><tbody>' +
          tasks.map(function (task) {
            const decayText = task.decayState
              ? (task.decayState === "decayed" ? "已衰减归档" : "活跃中") + " · " + formatTime(task.triggerAtMs)
              : (task.triggerAtMs ? formatTime(task.triggerAtMs) : "-");
            return '<tr>' +
              '<td>' + escapeHtml(task.kind) + '</td>' +
              '<td>' + escapeHtml(task.title || task.payloadText) + '<div class="muted">' + escapeHtml(task.id) + '</div></td>' +
              '<td>' + escapeHtml(task.status) + '</td>' +
              '<td>' + escapeHtml(decayText) + '</td>' +
              '<td>' + (task.steps || []).length + '</td>' +
              '<td><button type="button" data-inspect-task="' + escapeHtml(task.id) + '">查看步骤轨迹</button></td>' +
            '</tr>';
          }).join("") +
          '</tbody></table>';
    }

    async function inspectTaskSteps(taskId) {
      const container = document.getElementById("task-steps-container");
      container.innerHTML = '<div class="detail-box muted">加载 Task 执行轨迹...</div>';
      const res = await fetch("/api/tasks/" + encodeURIComponent(taskId) + "/steps");
      const task = await res.json();
      if (!res.ok) {
        container.innerHTML = '<div class="detail-box" style="color:var(--danger);">加载失败：' +
          escapeHtml(task.error || res.status) + '</div>';
        return;
      }
      const steps = task.steps || [];
      container.innerHTML =
        '<div class="detail-box">' +
          '<div class="controls" style="justify-content:space-between;">' +
            '<strong>Task 轨迹：' + escapeHtml(task.title || task.id) + ' (' + escapeHtml(task.status) + ')</strong>' +
            '<button type="button" data-close-target="task-steps-container">收起</button>' +
          '</div>' +
          (steps.length === 0
            ? '<div class="muted" style="margin-top:8px;">该 Task 暂无多步工具执行记录。</div>'
            : '<table style="margin-top:8px;"><thead><tr><th>Step</th><th>步骤类型</th><th>工具</th><th>结果</th><th>Tokens</th><th>输出摘要</th></tr></thead><tbody>' +
                steps.map(function (s) {
                  return '<tr><td>#' + s.stepIndex + '</td><td>' + escapeHtml(s.stepType) + '</td><td>' +
                    escapeHtml(s.toolName || "-") + '</td><td>' + escapeHtml(s.outcomeStatus) + '</td><td>' +
                    s.tokenUsageTotal + '</td><td>' + escapeHtml(s.outputSummary) + '</td></tr>';
                }).join("") +
              '</tbody></table>') +
        '</div>';
    }

    function renderParsedProfile(data) {
      const p = data.profile;
      const changes = (p.changeLog || []).map(function (entry) {
        return '<li>' + escapeHtml((entry.timestamp ? "[" + entry.timestamp + "] " : "") + entry.reason + "：" + entry.summary) + '</li>';
      }).join("");
      document.getElementById("profile-parsed-view").innerHTML =
        '<div class="kv-block"><strong>文件路径：</strong>' + escapeHtml(data.filePath) + '</div>' +
        '<div class="kv-block"><strong>关注领域：</strong>' + escapeHtml((p.interests || []).join("、") || "暂无") + '</div>' +
        '<div class="kv-block"><strong>在研项目：</strong>' + escapeHtml((p.activeProjects || []).join("、") || "暂无") + '</div>' +
        '<div class="kv-block"><strong>总结风格：</strong>' + escapeHtml((p.summaryStylePreferences || []).join("；") || "默认") + '</div>' +
        '<div class="kv-block"><strong>免打扰时段：</strong>' + escapeHtml(p.quietHours.start + " - " + p.quietHours.end) + '</div>' +
        '<div class="kv-block"><strong>每日自主打扰上限：</strong>' + escapeHtml(p.dailyInterruptBudget) + ' 次/日</div>' +
        '<div class="kv-block"><strong>变更记录：</strong>' + (changes ? '<ul>' + changes + '</ul>' : '暂无') + '</div>';
    }

    async function loadProfile() {
      const res = await fetch("/api/profile");
      const data = await res.json();
      if (!res.ok) {
        document.getElementById("profile-parsed-view").textContent = "加载失败：" + (data.error || res.status);
        return;
      }
      renderParsedProfile(data);
      document.getElementById("profile-editor").value = data.markdown || "";
    }

    async function saveProfile() {
      const statusEl = document.getElementById("profile-save-status");
      const markdown = document.getElementById("profile-editor").value;
      statusEl.style.color = "var(--ink-muted)";
      statusEl.textContent = "保存中...";
      const res = await fetch("/api/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ markdown: markdown })
      });
      const data = await res.json();
      if (!res.ok) {
        statusEl.style.color = "var(--danger)";
        statusEl.textContent = "保存失败：" + (data.error || res.status);
        return;
      }
      renderParsedProfile(data);
      statusEl.style.color = "var(--accent)";
      statusEl.textContent = "已写入 PROFILE.md，后续消化与 Attention Gate 立即生效。";
    }

    document.getElementById("archive-search-form").addEventListener("submit", function (e) {
      e.preventDefault();
      void loadArchive(document.getElementById("archive-query").value);
    });
    document.getElementById("archive-reset-btn").addEventListener("click", function () {
      document.getElementById("archive-query").value = "";
      void loadArchive("");
    });
    document.getElementById("pipeline-refresh-btn").addEventListener("click", function () {
      void loadObservability(document.getElementById("obs-day-input").value);
    });
    document.getElementById("obs-refresh-btn").addEventListener("click", function () {
      void loadObservability(document.getElementById("obs-day-input").value);
    });
    document.getElementById("profile-reload-btn").addEventListener("click", function () {
      void loadProfile();
    });
    document.getElementById("profile-save-btn").addEventListener("click", function () {
      void saveProfile();
    });
    document.addEventListener("click", function (e) {
      const target = e.target;
      if (!(target instanceof HTMLElement)) {
        return;
      }
      const captureId = target.getAttribute("data-inspect-capture");
      if (captureId) {
        void inspectCapture(captureId);
        return;
      }
      const taskId = target.getAttribute("data-inspect-task");
      if (taskId) {
        void inspectTaskSteps(taskId);
        return;
      }
      const closeTarget = target.getAttribute("data-close-target");
      if (closeTarget) {
        const el = document.getElementById(closeTarget);
        if (el) el.innerHTML = "";
      }
    });

    void loadArchive("");
    void loadObservability("");
    void loadProfile();
  </script>
</body>
</html>`;
}
