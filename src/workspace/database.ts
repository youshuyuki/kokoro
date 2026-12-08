import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AttentionDecision,
  AttentionGateLogRecord,
  AttentionSourceType,
  CaptureDigestionStatus,
  CaptureExtractMetadata,
  CaptureLink,
  CaptureRecord,
  CaptureSourceItem,
  ChannelInboundMessage,
  ChannelTarget,
  DailyTokenSpendSummary,
  DigestDeferredNotification,
  DigestDeferredSnapshotItem,
  DigestEntryPayload,
  DigestSnapshot,
  DigestSnapshotItem,
  DigestSnapshotItemKind,
  ExtractionQuality,
  RelatedCaptureReference,
  TaskKind,
  TaskRecord,
  TaskStatus,
  TaskStepOutcomeStatus,
  TaskStepRecord,
  TokenSpendTotals
} from "../domain/types.js";
import type { TokenUsage } from "../ports/model-gateway.js";
import { localPartsToUtcMs, toLocalTimeParts } from "../time/local-time.js";

export interface CreateCaptureParams {
  id: string;
  channelId: string;
  conversationId: string;
  ownerId: string;
  originalLinks: CaptureLink[];
  rawAnnotations: string[];
  rawText: string;
  sourceItems: CaptureSourceItem[];
  extractMetadata?: CaptureExtractMetadata;
  markdownPath: string;
  createdAtMs: number;
}

export interface CompleteCaptureParams {
  captureId: string;
  extractionQuality: ExtractionQuality;
  extractionMethod?: string;
  extractedContent?: string;
  extractionError?: string;
  title: string;
  summary: string;
  keyPoints: string[];
  tags: string[];
  worthWatching?: string;
  relatedCaptures?: RelatedCaptureReference[];
  extractMetadata?: CaptureExtractMetadata;
  markdownPath: string;
  digestedAtMs: number;
}

export interface UpdateCaptureDigestionParams {
  captureId: string;
  extractionQuality: ExtractionQuality;
  extractionMethod?: string;
  title: string;
  summary: string;
  keyPoints: string[];
  tags: string[];
  worthWatching?: string;
  relatedCaptures?: RelatedCaptureReference[];
  extractMetadata?: CaptureExtractMetadata;
  markdownPath: string;
  updatedAtMs: number;
}

export interface AppendCaptureItemsParams {
  captureId: string;
  originalLinks: CaptureLink[];
  rawAnnotations: string[];
  rawText: string;
  sourceItems: CaptureSourceItem[];
  markdownPath: string;
  updatedAtMs: number;
}

export interface RecordDigestParams {
  digestId: string;
  channelId: string;
  conversationId: string;
  bookmarkBeforeSeq: number;
  bookmarkAfterSeq: number;
  deliveredVia: "forward" | "text_fallback" | "empty_notice";
  renderedText: string;
  createdAtMs: number;
  entries: Array<{
    index: number;
    captureId: string;
    digestSeq: number;
    snapshot: DigestEntryPayload;
  }>;
  deferredItems?: Array<{
    index: number;
    deferredNotification: DigestDeferredNotification;
  }>;
  deferredNotificationIds?: string[];
}

export interface CreateTaskParams {
  id: string;
  kind: TaskKind;
  status: TaskStatus;
  title?: string;
  payloadText: string;
  sourceMessageId?: string;
  triggerAtMs?: number;
  target: ChannelTarget;
  metadata?: Record<string, unknown>;
  createdAtMs: number;
}

export interface RecordTaskStepParams {
  taskId: string;
  stepIndex: number;
  stepType: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  outcomeStatus: TaskStepOutcomeStatus;
  outputSummary: string;
  tokenUsageTotal: number;
  createdAtMs: number;
}

export interface RecordAttentionGateDecisionParams {
  logId: string;
  sourceType: AttentionSourceType;
  taskId?: string;
  decision: AttentionDecision;
  reason: string;
  quietHoursActive: boolean;
  dailyCount: number;
  dailyBudget: number;
  createdAtMs: number;
  incrementDayKey?: string;
  deferredNotification?: {
    id: string;
    title?: string;
    summary: string;
    payloadText: string;
  };
}

interface TaskRow {
  id: string;
  kind: TaskKind;
  status: TaskStatus;
  title: string | null;
  payload_text: string;
  source_message_id: string | null;
  trigger_at_ms: number | null;
  target_json: string;
  metadata_json: string;
  result_text: string | null;
  created_at_ms: number;
  updated_at_ms: number;
  completed_at_ms: number | null;
}

interface AttentionGateLogRow {
  id: string;
  source_type: AttentionSourceType;
  task_id: string | null;
  decision: AttentionDecision;
  reason: string;
  quiet_hours_active: number;
  daily_count: number;
  daily_budget: number;
  delivered_to_digest: number;
  created_at_ms: number;
}

interface DeferredNotificationRow {
  id: string;
  log_id: string;
  source_type: AttentionSourceType;
  task_id: string | null;
  title: string | null;
  summary: string;
  payload_text: string;
  reason: string;
  created_at_ms: number;
}

interface CaptureRow {
  id: string;
  created_seq: number;
  channel_id: string;
  conversation_id: string;
  owner_id: string;
  digestion_status: CaptureDigestionStatus;
  extraction_quality: ExtractionQuality;
  extraction_method: string | null;
  extracted_content: string | null;
  extraction_error: string | null;
  title: string | null;
  summary: string | null;
  key_points_json: string;
  tags_json: string;
  worth_watching: string | null;
  related_captures_json: string;
  extract_metadata_json: string;
  original_links_json: string;
  raw_annotations_json: string;
  raw_text: string;
  source_items_json: string;
  markdown_path: string | null;
  digest_seq: number | null;
  created_at_ms: number;
  updated_at_ms: number;
  digested_at_ms: number | null;
}

interface TaskStepRow {
  id: number;
  task_id: string;
  step_index: number;
  action: string;
  tool_name: string | null;
  tool_args_json: string | null;
  outcome_status: TaskStepOutcomeStatus;
  output_summary: string;
  token_usage_total: number;
  created_at_ms: number;
}

export interface UsageRecord {
  id: number;
  operation: string;
  tier?: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  createdAtMs: number;
}

function resolveOperationTier(operation: string, explicitTier?: string): string {
  if (explicitTier && explicitTier.trim().length > 0) {
    return explicitTier.trim();
  }
  switch (operation) {
    case "classifyIntent":
    case "groupBurstMessages":
    case "evaluateAttention":
    case "parseReminder":
    case "extractProfileUpdates":
    case "evaluateRelatedCaptures":
      return "router";
    case "digestCapture":
    case "analyzeImage":
    case "replyDirective":
    case "planResearchStep":
    case "synthesizeResearch":
      return "main";
    case "transcribeAudio":
      return "asr";
    default:
      return "other";
  }
}

export class WorkspaceDatabase {
  private readonly db: DatabaseSync;
  private readonly sqlitePath: string;

  constructor(sqlitePath: string) {
    this.sqlitePath = sqlitePath;
    if (sqlitePath !== ":memory:") {
      mkdirSync(path.dirname(sqlitePath), { recursive: true });
    }
    this.db = new DatabaseSync(sqlitePath);
    if (sqlitePath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
    }
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS inbound_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        conversation_type TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        timestamp_ms INTEGER NOT NULL,
        text TEXT NOT NULL,
        reply_to_message_id TEXT,
        segments_json TEXT NOT NULL,
        attachments_json TEXT NOT NULL,
        raw_metadata_json TEXT NOT NULL,
        capture_id TEXT,
        classification TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        UNIQUE(channel_id, message_id)
      );

      CREATE TABLE IF NOT EXISTS captures (
        id TEXT PRIMARY KEY,
        created_seq INTEGER NOT NULL UNIQUE,
        channel_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        digestion_status TEXT NOT NULL,
        extraction_quality TEXT NOT NULL,
        extraction_method TEXT,
        extracted_content TEXT,
        extraction_error TEXT,
        title TEXT,
        summary TEXT,
        key_points_json TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        worth_watching TEXT,
        related_captures_json TEXT NOT NULL DEFAULT '[]',
        extract_metadata_json TEXT NOT NULL DEFAULT '{}',
        original_links_json TEXT NOT NULL,
        raw_annotations_json TEXT NOT NULL,
        raw_text TEXT NOT NULL,
        source_items_json TEXT NOT NULL,
        markdown_path TEXT,
        digest_seq INTEGER,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        digested_at_ms INTEGER
      );

      CREATE TABLE IF NOT EXISTS capture_vectors (
        capture_id TEXT PRIMARY KEY,
        vector_json TEXT NOT NULL,
        norm REAL NOT NULL,
        doc_length INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS digests (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        bookmark_before_seq INTEGER NOT NULL,
        bookmark_after_seq INTEGER NOT NULL,
        delivered_via TEXT NOT NULL,
        rendered_text TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS digest_items (
        digest_id TEXT NOT NULL,
        item_index INTEGER NOT NULL,
        item_kind TEXT NOT NULL DEFAULT 'capture',
        capture_id TEXT NOT NULL,
        task_id TEXT,
        deferred_notification_id TEXT,
        digest_seq INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL,
        PRIMARY KEY (digest_id, item_index)
      );

      CREATE TABLE IF NOT EXISTS usage_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        operation TEXT NOT NULL,
        tier TEXT,
        model TEXT,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT,
        payload_text TEXT NOT NULL,
        source_message_id TEXT,
        trigger_at_ms INTEGER,
        target_json TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        result_text TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        completed_at_ms INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_kind_status_trigger
        ON tasks (kind, status, trigger_at_ms);

      CREATE TABLE IF NOT EXISTS task_steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        action TEXT NOT NULL,
        tool_name TEXT,
        tool_args_json TEXT,
        outcome_status TEXT NOT NULL,
        output_summary TEXT NOT NULL,
        token_usage_total INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_task_steps_task_step
        ON task_steps (task_id, step_index ASC, id ASC);

      CREATE TABLE IF NOT EXISTS attention_gate_logs (
        id TEXT PRIMARY KEY,
        source_type TEXT NOT NULL,
        task_id TEXT,
        decision TEXT NOT NULL,
        reason TEXT NOT NULL,
        quiet_hours_active INTEGER NOT NULL,
        daily_count INTEGER NOT NULL,
        daily_budget INTEGER NOT NULL,
        delivered_to_digest INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_attention_gate_logs_created
        ON attention_gate_logs (created_at_ms DESC);

      CREATE TABLE IF NOT EXISTS deferred_notifications (
        id TEXT PRIMARY KEY,
        log_id TEXT NOT NULL,
        source_type TEXT NOT NULL,
        task_id TEXT,
        title TEXT,
        summary TEXT NOT NULL,
        payload_text TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'deferred_to_digest',
        digest_id TEXT,
        created_at_ms INTEGER NOT NULL,
        delivered_at_ms INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_deferred_notifications_status
        ON deferred_notifications (status, created_at_ms ASC);

      CREATE TABLE IF NOT EXISTS daily_interrupt_counts (
        day_key TEXT PRIMARY KEY,
        count INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
    `);

    this.migrateCaptureColumns();
    this.migrateUsageColumns();
    this.migrateDigestItemColumns();
    this.ensureTrigramFtsTable();

    const maxSeqRow = this.db
      .prepare(
        "SELECT COALESCE(MAX(created_seq), 0) AS max_created, COALESCE(MAX(digest_seq), 0) AS max_digest FROM captures"
      )
      .get() as { max_created: number; max_digest: number };

    this.ensureMetaDefault("next_created_seq", String(maxSeqRow.max_created));
    this.ensureMetaDefault("next_digest_seq", String(maxSeqRow.max_digest));
    this.ensureMetaDefault("digest_bookmark_seq", "0");
    this.db
      .prepare("INSERT OR REPLACE INTO workspace_meta (key, value) VALUES (?, ?)")
      .run("schema_version", "4");
  }

  private migrateDigestItemColumns(): void {
    const columns = this.db
      .prepare("PRAGMA table_info(digest_items)")
      .all() as Array<{ name: string }>;
    const existing = new Set(columns.map((c) => c.name));
    if (!existing.has("item_kind")) {
      this.db.exec(
        "ALTER TABLE digest_items ADD COLUMN item_kind TEXT NOT NULL DEFAULT 'capture';"
      );
    }
    if (!existing.has("task_id")) {
      this.db.exec("ALTER TABLE digest_items ADD COLUMN task_id TEXT;");
    }
    if (!existing.has("deferred_notification_id")) {
      this.db.exec(
        "ALTER TABLE digest_items ADD COLUMN deferred_notification_id TEXT;"
      );
    }
  }

  private migrateUsageColumns(): void {
    const columns = this.db
      .prepare("PRAGMA table_info(usage_records)")
      .all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map((c) => c.name));
    if (!columnNames.has("tier")) {
      this.db.exec("ALTER TABLE usage_records ADD COLUMN tier TEXT;");
    }
  }

  private migrateCaptureColumns(): void {
    const columns = this.db
      .prepare("PRAGMA table_info(captures)")
      .all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map((c) => c.name));
    if (!columnNames.has("related_captures_json")) {
      this.db.exec(
        "ALTER TABLE captures ADD COLUMN related_captures_json TEXT NOT NULL DEFAULT '[]';"
      );
    }
    if (!columnNames.has("extraction_method")) {
      this.db.exec(
        "ALTER TABLE captures ADD COLUMN extraction_method TEXT;"
      );
    }
    if (!columnNames.has("extracted_content")) {
      this.db.exec(
        "ALTER TABLE captures ADD COLUMN extracted_content TEXT;"
      );
    }
    if (!columnNames.has("extraction_error")) {
      this.db.exec(
        "ALTER TABLE captures ADD COLUMN extraction_error TEXT;"
      );
    }
    if (!columnNames.has("extract_metadata_json")) {
      this.db.exec(
        "ALTER TABLE captures ADD COLUMN extract_metadata_json TEXT NOT NULL DEFAULT '{}';"
      );
    }
  }

  private ensureTrigramFtsTable(): void {
    const row = this.db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'captures_fts'"
      )
      .get() as { sql: string | null } | undefined;

    const existingSql = row?.sql?.toLowerCase() ?? "";
    const hasTrigram = existingSql.includes("trigram");
    const hasKeyPoints = existingSql.includes("key_points");
    const hasExtractedContent = existingSql.includes("extracted_content");

    if (hasTrigram && hasKeyPoints && hasExtractedContent) {
      return;
    }

    this.runInTransaction(() => {
      if (row) {
        this.db.exec("DROP TABLE IF EXISTS captures_fts;");
      }
      this.db.exec(`
        CREATE VIRTUAL TABLE captures_fts USING fts5(
          capture_id UNINDEXED,
          title,
          summary,
          key_points,
          extracted_content,
          raw_annotations,
          raw_text,
          tags,
          tokenize='trigram'
        );
      `);

      const existingCaptures = this.db
        .prepare(
          `SELECT id, title, summary, key_points_json, extracted_content, raw_annotations_json, raw_text, tags_json FROM captures`
        )
        .all() as Array<{
        id: string;
        title: string | null;
        summary: string | null;
        key_points_json: string;
        extracted_content: string | null;
        raw_annotations_json: string;
        raw_text: string;
        tags_json: string;
      }>;

      for (const item of existingCaptures) {
        const keyPoints = (JSON.parse(item.key_points_json) as string[]).join("\n");
        const rawAnnotations = (
          JSON.parse(item.raw_annotations_json) as string[]
        ).join("\n");
        const tags = (JSON.parse(item.tags_json) as string[]).join(" ");
        this.syncFts(
          item.id,
          item.title ?? "",
          item.summary ?? "",
          keyPoints,
          item.extracted_content ?? "",
          rawAnnotations,
          item.raw_text,
          tags
        );
      }
    });
  }

  private ensureMetaDefault(key: string, value: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO workspace_meta (key, value) VALUES (?, ?)")
      .run(key, value);
  }

  runInTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure if transaction was already closed.
      }
      throw error;
    }
  }

  private nextSequenceValue(key: string): number {
    const row = this.db
      .prepare("SELECT value FROM workspace_meta WHERE key = ?")
      .get(key) as { value: string } | undefined;
    const next = (row ? Number.parseInt(row.value, 10) : 0) + 1;
    this.db
      .prepare("INSERT OR REPLACE INTO workspace_meta (key, value) VALUES (?, ?)")
      .run(key, String(next));
    return next;
  }

  getDigestBookmarkSeq(): number {
    const row = this.db
      .prepare("SELECT value FROM workspace_meta WHERE key = ?")
      .get("digest_bookmark_seq") as { value: string } | undefined;
    return row ? Number.parseInt(row.value, 10) : 0;
  }

  hasInboundMessage(channelId: string, messageId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS found FROM inbound_messages WHERE channel_id = ? AND message_id = ?")
      .get(channelId, messageId) as { found: number } | undefined;
    return row !== undefined;
  }

  recordInboundMessage(
    message: ChannelInboundMessage,
    classification: "pending" | "capture" | "directive" | "digest_pull" | "soft_intent",
    createdAtMs: number,
    captureId?: string
  ): boolean {
    const result = this.db
      .prepare(`
        INSERT OR IGNORE INTO inbound_messages (
          channel_id, message_id, sender_id, conversation_type, conversation_id,
          timestamp_ms, text, reply_to_message_id, segments_json, attachments_json,
          raw_metadata_json, capture_id, classification, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        message.channelId,
        message.messageId,
        message.senderId,
        message.conversationType,
        message.conversationId,
        message.timestampMs,
        message.text,
        message.replyToMessageId ?? null,
        JSON.stringify(message.segments),
        JSON.stringify(message.attachments ?? []),
        JSON.stringify(message.rawMetadata ?? {}),
        captureId ?? null,
        classification,
        createdAtMs
      );
    return Number(result.changes) > 0;
  }

  linkMessagesToCapture(
    channelId: string,
    messageIds: string[],
    captureId: string
  ): void {
    const stmt = this.db.prepare(
      "UPDATE inbound_messages SET capture_id = ?, classification = 'capture' WHERE channel_id = ? AND message_id = ?"
    );
    for (const messageId of messageIds) {
      stmt.run(captureId, channelId, messageId);
    }
  }

  updateMessagesClassification(
    channelId: string,
    messageIds: string[],
    classification: "capture" | "directive" | "digest_pull"
  ): void {
    const stmt = this.db.prepare(
      "UPDATE inbound_messages SET classification = ? WHERE channel_id = ? AND message_id = ?"
    );
    for (const messageId of messageIds) {
      stmt.run(classification, channelId, messageId);
    }
  }

  findCaptureIdBySourceMessage(
    channelId: string,
    messageId: string
  ): string | undefined {
    const row = this.db
      .prepare(
        "SELECT capture_id FROM inbound_messages WHERE channel_id = ? AND message_id = ? AND capture_id IS NOT NULL"
      )
      .get(channelId, messageId) as { capture_id: string } | undefined;
    return row?.capture_id;
  }

  createCapture(params: CreateCaptureParams): CaptureRecord {
    return this.runInTransaction(() => {
      const createdSeq = this.nextSequenceValue("next_created_seq");
      this.db
        .prepare(`
          INSERT INTO captures (
            id, created_seq, channel_id, conversation_id, owner_id,
            digestion_status, extraction_quality, title, summary,
            key_points_json, tags_json, worth_watching, related_captures_json,
            extract_metadata_json, original_links_json, raw_annotations_json,
            raw_text, source_items_json, markdown_path, digest_seq,
            created_at_ms, updated_at_ms, digested_at_ms
          ) VALUES (?, ?, ?, ?, ?, 'digesting', 'full', NULL, NULL, '[]', '[]', NULL, '[]', ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)
        `)
        .run(
          params.id,
          createdSeq,
          params.channelId,
          params.conversationId,
          params.ownerId,
          JSON.stringify(params.extractMetadata ?? {}),
          JSON.stringify(params.originalLinks),
          JSON.stringify(params.rawAnnotations),
          params.rawText,
          JSON.stringify(params.sourceItems),
          params.markdownPath,
          params.createdAtMs,
          params.createdAtMs
        );

      this.linkMessagesToCapture(
        params.channelId,
        params.sourceItems.map((item) => item.messageId),
        params.id
      );

      this.syncFts(
        params.id,
        "",
        "",
        "",
        "",
        params.rawAnnotations.join("\n"),
        params.rawText,
        ""
      );

      return this.getCaptureById(params.id)!;
    });
  }

  appendCaptureItems(params: AppendCaptureItemsParams): CaptureRecord {
    return this.runInTransaction(() => {
      this.db
        .prepare(`
          UPDATE captures
          SET digestion_status = 'digesting',
              original_links_json = ?,
              raw_annotations_json = ?,
              raw_text = ?,
              source_items_json = ?,
              markdown_path = ?,
              updated_at_ms = ?
          WHERE id = ?
        `)
        .run(
          JSON.stringify(params.originalLinks),
          JSON.stringify(params.rawAnnotations),
          params.rawText,
          JSON.stringify(params.sourceItems),
          params.markdownPath,
          params.updatedAtMs,
          params.captureId
        );

      const updated = this.getCaptureById(params.captureId)!;
      this.linkMessagesToCapture(
        updated.channelId,
        params.sourceItems.map((item) => item.messageId),
        params.captureId
      );
      this.syncFts(
        updated.id,
        updated.title ?? "",
        updated.summary ?? "",
        updated.keyPoints.join("\n"),
        updated.extractedContent ?? "",
        updated.rawAnnotations.join("\n"),
        updated.rawText,
        updated.tags.join(" ")
      );
      return updated;
    });
  }

  completeCapture(params: CompleteCaptureParams): CaptureRecord {
    return this.runInTransaction(() => {
      const existing = this.getCaptureById(params.captureId);
      if (!existing) {
        throw new Error(`Capture not found: ${params.captureId}`);
      }
      const digestSeq = existing.digestSeq ?? this.nextSequenceValue("next_digest_seq");
      this.db
        .prepare(`
          UPDATE captures
          SET digestion_status = 'completed',
              extraction_quality = ?,
              extraction_method = ?,
              extracted_content = ?,
              extraction_error = ?,
              title = ?,
              summary = ?,
              key_points_json = ?,
              tags_json = ?,
              worth_watching = ?,
              related_captures_json = ?,
              extract_metadata_json = ?,
              markdown_path = ?,
              digest_seq = ?,
              updated_at_ms = ?,
              digested_at_ms = ?
          WHERE id = ?
        `)
        .run(
          params.extractionQuality,
          params.extractionMethod ?? null,
          params.extractedContent ?? null,
          params.extractionError ?? null,
          params.title,
          params.summary,
          JSON.stringify(params.keyPoints),
          JSON.stringify(params.tags),
          params.worthWatching ?? null,
          JSON.stringify(params.relatedCaptures ?? []),
          JSON.stringify(params.extractMetadata ?? {}),
          params.markdownPath,
          digestSeq,
          params.digestedAtMs,
          params.digestedAtMs,
          params.captureId
        );

      const updated = this.getCaptureById(params.captureId)!;
      this.syncFts(
        updated.id,
        updated.title ?? "",
        updated.summary ?? "",
        updated.keyPoints.join("\n"),
        updated.extractedContent ?? "",
        updated.rawAnnotations.join("\n"),
        updated.rawText,
        updated.tags.join(" ")
      );
      return updated;
    });
  }

  updateCaptureDigestion(params: UpdateCaptureDigestionParams): CaptureRecord {
    return this.runInTransaction(() => {
      const existing = this.getCaptureById(params.captureId);
      if (!existing) {
        throw new Error(`Capture not found: ${params.captureId}`);
      }
      const digestSeq = existing.digestSeq ?? this.nextSequenceValue("next_digest_seq");
      this.db
        .prepare(`
          UPDATE captures
          SET digestion_status = 'completed',
              extraction_quality = ?,
              extraction_method = COALESCE(?, extraction_method),
              title = ?,
              summary = ?,
              key_points_json = ?,
              tags_json = ?,
              worth_watching = ?,
              related_captures_json = ?,
              extract_metadata_json = ?,
              markdown_path = ?,
              digest_seq = ?,
              updated_at_ms = ?,
              digested_at_ms = COALESCE(digested_at_ms, ?)
          WHERE id = ?
        `)
        .run(
          params.extractionQuality,
          params.extractionMethod ?? null,
          params.title,
          params.summary,
          JSON.stringify(params.keyPoints),
          JSON.stringify(params.tags),
          params.worthWatching ?? null,
          JSON.stringify(params.relatedCaptures ?? existing.relatedCaptures),
          JSON.stringify(params.extractMetadata ?? existing.extractMetadata ?? {}),
          params.markdownPath,
          digestSeq,
          params.updatedAtMs,
          params.updatedAtMs,
          params.captureId
        );

      const updated = this.getCaptureById(params.captureId)!;
      this.syncFts(
        updated.id,
        updated.title ?? "",
        updated.summary ?? "",
        updated.keyPoints.join("\n"),
        updated.extractedContent ?? "",
        updated.rawAnnotations.join("\n"),
        updated.rawText,
        updated.tags.join(" ")
      );
      return updated;
    });
  }

  private syncFts(
    captureId: string,
    title: string,
    summary: string,
    keyPoints: string,
    extractedContent: string,
    rawAnnotations: string,
    rawText: string,
    tags: string
  ): void {
    this.db.prepare("DELETE FROM captures_fts WHERE capture_id = ?").run(captureId);
    this.db
      .prepare(
        "INSERT INTO captures_fts (capture_id, title, summary, key_points, extracted_content, raw_annotations, raw_text, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        captureId,
        title,
        summary,
        keyPoints,
        extractedContent,
        rawAnnotations,
        rawText,
        tags
      );
  }

  getCaptureById(captureId: string): CaptureRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM captures WHERE id = ?")
      .get(captureId) as CaptureRow | undefined;
    return row ? this.mapCaptureRow(row) : undefined;
  }

  listPendingDigestCaptures(afterDigestSeq: number): CaptureRecord[] {
    const rows = this.db
      .prepare(`
        SELECT * FROM captures
        WHERE digestion_status = 'completed'
          AND digest_seq IS NOT NULL
          AND digest_seq > ?
        ORDER BY created_at_ms ASC, created_seq ASC
      `)
      .all(afterDigestSeq) as unknown as CaptureRow[];
    return rows.map((row) => this.mapCaptureRow(row));
  }

  listInProgressCaptures(): CaptureRecord[] {
    const rows = this.db
      .prepare(`
        SELECT * FROM captures
        WHERE digestion_status IN ('pending', 'digesting')
        ORDER BY created_at_ms ASC, created_seq ASC
      `)
      .all() as unknown as CaptureRow[];
    return rows.map((row) => this.mapCaptureRow(row));
  }

  recordDigestDelivery(params: RecordDigestParams): void {
    this.runInTransaction(() => {
      this.db
        .prepare(`
          INSERT INTO digests (
            id, channel_id, conversation_id, bookmark_before_seq,
            bookmark_after_seq, delivered_via, rendered_text, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          params.digestId,
          params.channelId,
          params.conversationId,
          params.bookmarkBeforeSeq,
          params.bookmarkAfterSeq,
          params.deliveredVia,
          params.renderedText,
          params.createdAtMs
        );

      const itemStmt = this.db.prepare(`
        INSERT INTO digest_items (
          digest_id, item_index, item_kind, capture_id, task_id,
          deferred_notification_id, digest_seq, snapshot_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const entry of params.entries) {
        const snapshotPayload = {
          kind: "capture" as const,
          ...entry.snapshot
        };
        itemStmt.run(
          params.digestId,
          entry.index,
          "capture",
          entry.captureId,
          null,
          null,
          entry.digestSeq,
          JSON.stringify(snapshotPayload)
        );
      }

      const deferredIdsToMark = new Set<string>(
        params.deferredNotificationIds ?? []
      );
      for (const deferred of params.deferredItems ?? []) {
        const item = deferred.deferredNotification;
        deferredIdsToMark.add(item.id);
        const snapshotPayload: DigestDeferredSnapshotItem = {
          kind: "deferred_notification",
          index: deferred.index,
          deferredNotificationId: item.id,
          logId: item.logId,
          sourceType: item.sourceType,
          ...(item.taskId ? { taskId: item.taskId } : {}),
          ...(item.title ? { title: item.title } : {}),
          summary: item.summary,
          payloadText: item.payloadText,
          reason: item.reason,
          createdAtMs: item.createdAtMs
        };
        itemStmt.run(
          params.digestId,
          deferred.index,
          "deferred_notification",
          "",
          item.taskId ?? null,
          item.id,
          0,
          JSON.stringify(snapshotPayload)
        );
      }

      if (params.bookmarkAfterSeq > params.bookmarkBeforeSeq) {
        this.db
          .prepare("INSERT OR REPLACE INTO workspace_meta (key, value) VALUES (?, ?)")
          .run("digest_bookmark_seq", String(params.bookmarkAfterSeq));
      }
      this.db
        .prepare("INSERT OR REPLACE INTO workspace_meta (key, value) VALUES (?, ?)")
        .run("last_digest_id", params.digestId);

      if (deferredIdsToMark.size > 0) {
        const markDeferredStmt = this.db.prepare(
          `UPDATE deferred_notifications
           SET status = 'delivered', digest_id = ?, delivered_at_ms = ?
           WHERE id = ? AND status = 'deferred_to_digest'`
        );
        const selectLogStmt = this.db.prepare(
          "SELECT log_id FROM deferred_notifications WHERE id = ?"
        );
        const markLogStmt = this.db.prepare(
          "UPDATE attention_gate_logs SET delivered_to_digest = 1 WHERE id = ?"
        );
        for (const deferredId of deferredIdsToMark) {
          markDeferredStmt.run(params.digestId, params.createdAtMs, deferredId);
          const row = selectLogStmt.get(deferredId) as { log_id: string } | undefined;
          if (row) {
            markLogStmt.run(row.log_id);
          }
        }
      }
    });
  }

  getLatestDigestSnapshot(filter?: {
    channelId?: string;
    conversationId?: string;
  }): DigestSnapshot | undefined {
    const loadSnapshotItems = (
      digestId: string
    ): { entries: DigestEntryPayload[]; items: DigestSnapshotItem[] } => {
      const itemRows = this.db
        .prepare(
          `SELECT item_index, item_kind, task_id, deferred_notification_id, snapshot_json
           FROM digest_items
           WHERE digest_id = ?
           ORDER BY item_index ASC`
        )
        .all(digestId) as Array<{
        item_index: number;
        item_kind: DigestSnapshotItemKind | null;
        task_id: string | null;
        deferred_notification_id: string | null;
        snapshot_json: string;
      }>;

      const entries: DigestEntryPayload[] = [];
      const items: DigestSnapshotItem[] = [];

      for (const row of itemRows) {
        const parsed = JSON.parse(row.snapshot_json) as Record<string, unknown>;
        const kind =
          row.item_kind ??
          (parsed.kind === "deferred_notification" ? "deferred_notification" : "capture");

        if (kind === "deferred_notification") {
          const deferredItem = parsed as unknown as DigestDeferredSnapshotItem;
          const normalized: DigestDeferredSnapshotItem = {
            ...deferredItem,
            kind: "deferred_notification",
            index: deferredItem.index ?? row.item_index,
            deferredNotificationId:
              deferredItem.deferredNotificationId ??
              row.deferred_notification_id ??
              "",
            ...(deferredItem.taskId ?? row.task_id
              ? { taskId: deferredItem.taskId ?? row.task_id ?? undefined }
              : {})
          };
          items.push(normalized);
        } else {
          const entry = parsed as unknown as DigestEntryPayload;
          entries.push(entry);
          items.push({
            ...entry,
            kind: "capture"
          });
        }
      }

      return { entries, items };
    };

    const matchesFilter = (row: { channel_id: string; conversation_id: string }) =>
      (!filter?.channelId || row.channel_id === filter.channelId) &&
      (!filter?.conversationId || row.conversation_id === filter.conversationId);

    const lastDigestMeta = this.db
      .prepare("SELECT value FROM workspace_meta WHERE key = ?")
      .get("last_digest_id") as { value: string } | undefined;

    if (lastDigestMeta?.value) {
      const lastDigest = this.db
        .prepare(
          `SELECT id, channel_id, conversation_id, delivered_via, created_at_ms
           FROM digests
           WHERE id = ?`
        )
        .get(lastDigestMeta.value) as
        | {
            id: string;
            channel_id: string;
            conversation_id: string;
            delivered_via: string;
            created_at_ms: number;
          }
        | undefined;

      if (
        lastDigest &&
        lastDigest.delivered_via !== "empty_notice" &&
        matchesFilter(lastDigest)
      ) {
        const loaded = loadSnapshotItems(lastDigest.id);
        if (loaded.items.length > 0) {
          return {
            digestId: lastDigest.id,
            createdAtMs: lastDigest.created_at_ms,
            entries: loaded.entries,
            items: loaded.items
          };
        }
      }
    }

    const conditions = [
      "d.delivered_via != 'empty_notice'",
      "EXISTS (SELECT 1 FROM digest_items di WHERE di.digest_id = d.id)"
    ];
    const params: string[] = [];
    if (filter?.channelId) {
      conditions.push("d.channel_id = ?");
      params.push(filter.channelId);
    }
    if (filter?.conversationId) {
      conditions.push("d.conversation_id = ?");
      params.push(filter.conversationId);
    }

    const latestDigest = this.db
      .prepare(
        `SELECT d.id, d.created_at_ms
         FROM digests d
         WHERE ${conditions.join(" AND ")}
         ORDER BY d.created_at_ms DESC, d.rowid DESC
         LIMIT 1`
      )
      .get(...params) as { id: string; created_at_ms: number } | undefined;

    if (!latestDigest) {
      return undefined;
    }

    const loaded = loadSnapshotItems(latestDigest.id);
    if (loaded.items.length === 0) {
      return undefined;
    }

    return {
      digestId: latestDigest.id,
      createdAtMs: latestDigest.created_at_ms,
      entries: loaded.entries,
      items: loaded.items
    };
  }

  recordUsage(
    operation: string,
    usage: TokenUsage,
    createdAtMs: number,
    tier?: string
  ): void {
    const resolvedTier = resolveOperationTier(operation, tier);
    this.db
      .prepare(`
        INSERT INTO usage_records (
          operation, tier, model, input_tokens, output_tokens, total_tokens, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        operation,
        resolvedTier,
        usage.model ?? null,
        usage.inputTokens,
        usage.outputTokens,
        usage.totalTokens,
        createdAtMs
      );
  }

  listUsageRecords(): UsageRecord[] {
    const rows = this.db
      .prepare(`
        SELECT id, operation, tier, model, input_tokens, output_tokens, total_tokens, created_at_ms
        FROM usage_records
        ORDER BY id ASC
      `)
      .all() as Array<{
      id: number;
      operation: string;
      tier: string | null;
      model: string | null;
      input_tokens: number;
      output_tokens: number;
      total_tokens: number;
      created_at_ms: number;
    }>;

    return rows.map((row) => ({
      id: row.id,
      operation: row.operation,
      tier: resolveOperationTier(row.operation, row.tier ?? undefined),
      model: row.model ?? undefined,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      totalTokens: row.total_tokens,
      createdAtMs: row.created_at_ms
    }));
  }

  getDailyTokenSpend(
    dayKey?: string,
    timezoneOffsetMinutes?: number
  ): DailyTokenSpendSummary {
    const offset =
      timezoneOffsetMinutes !== undefined
        ? Math.trunc(timezoneOffsetMinutes)
        : -new Date().getTimezoneOffset();
    const resolvedDayKey =
      dayKey?.trim() || toLocalTimeParts(Date.now(), offset).dayKey;
    const match = resolvedDayKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) {
      throw new RangeError(`Invalid dayKey format (expected YYYY-MM-DD): ${resolvedDayKey}`);
    }
    const year = Number.parseInt(match[1], 10);
    const month = Number.parseInt(match[2], 10);
    const day = Number.parseInt(match[3], 10);
    const startMs = localPartsToUtcMs(
      { year, monthIndex: month - 1, day, hour: 0, minute: 0, second: 0 },
      offset
    );
    const endMs = startMs + 86_400_000;

    const rows = this.db
      .prepare(`
        SELECT operation, tier, input_tokens, output_tokens, total_tokens
        FROM usage_records
        WHERE created_at_ms >= ? AND created_at_ms < ?
        ORDER BY id ASC
      `)
      .all(startMs, endMs) as Array<{
      operation: string;
      tier: string | null;
      input_tokens: number;
      output_tokens: number;
      total_tokens: number;
    }>;

    const byOperation: Record<string, TokenSpendTotals> = {};
    const byTier: Record<string, TokenSpendTotals> = {};
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    let callCount = 0;

    const addBucket = (
      map: Record<string, TokenSpendTotals>,
      key: string,
      row: { input_tokens: number; output_tokens: number; total_tokens: number }
    ) => {
      const bucket = map[key] ?? {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        callCount: 0
      };
      bucket.inputTokens += row.input_tokens;
      bucket.outputTokens += row.output_tokens;
      bucket.totalTokens += row.total_tokens;
      bucket.callCount += 1;
      map[key] = bucket;
    };

    for (const row of rows) {
      inputTokens += row.input_tokens;
      outputTokens += row.output_tokens;
      totalTokens += row.total_tokens;
      callCount += 1;
      addBucket(byOperation, row.operation, row);
      addBucket(byTier, resolveOperationTier(row.operation, row.tier ?? undefined), row);
    }

    return {
      dayKey: resolvedDayKey,
      inputTokens,
      outputTokens,
      totalTokens,
      callCount,
      byOperation,
      byTier
    };
  }

  private mapCaptureRow(row: CaptureRow): CaptureRecord {
    return {
      id: row.id,
      createdSeq: row.created_seq,
      channelId: row.channel_id,
      conversationId: row.conversation_id,
      ownerId: row.owner_id,
      digestionStatus: row.digestion_status,
      extractionQuality: row.extraction_quality,
      extractionMethod: row.extraction_method ?? undefined,
      extractedContent: row.extracted_content ?? undefined,
      extractionError: row.extraction_error ?? undefined,
      title: row.title ?? undefined,
      summary: row.summary ?? undefined,
      keyPoints: JSON.parse(row.key_points_json) as string[],
      tags: JSON.parse(row.tags_json) as string[],
      worthWatching: row.worth_watching ?? undefined,
      relatedCaptures: JSON.parse(
        row.related_captures_json ?? "[]"
      ) as RelatedCaptureReference[],
      extractMetadata: (() => {
        const parsed = JSON.parse(row.extract_metadata_json ?? "{}") as CaptureExtractMetadata;
        return Object.keys(parsed).length > 0 ? parsed : undefined;
      })(),
      originalLinks: JSON.parse(row.original_links_json) as CaptureLink[],
      rawAnnotations: JSON.parse(row.raw_annotations_json) as string[],
      rawText: row.raw_text,
      sourceItems: JSON.parse(row.source_items_json) as CaptureSourceItem[],
      markdownPath: row.markdown_path ?? undefined,
      digestSeq: row.digest_seq ?? undefined,
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
      digestedAtMs: row.digested_at_ms ?? undefined
    };
  }

  upsertCaptureVector(
    captureId: string,
    vectorJson: string,
    norm: number,
    docLength: number,
    updatedAtMs: number
  ): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO capture_vectors (
          capture_id, vector_json, norm, doc_length, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?)
      `)
      .run(captureId, vectorJson, norm, docLength, updatedAtMs);
  }

  listCaptureVectors(): Array<{
    captureId: string;
    vectorJson: string;
    norm: number;
    docLength: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT v.capture_id, v.vector_json, v.norm, v.doc_length
         FROM capture_vectors v
         INNER JOIN captures c ON c.id = v.capture_id
         WHERE c.digestion_status = 'completed'`
      )
      .all() as Array<{
      capture_id: string;
      vector_json: string;
      norm: number;
      doc_length: number;
    }>;
    return rows.map((row) => ({
      captureId: row.capture_id,
      vectorJson: row.vector_json,
      norm: row.norm,
      docLength: row.doc_length
    }));
  }

  listAllCaptures(limit = 200): CaptureRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM captures
         ORDER BY created_at_ms DESC, created_seq DESC
         LIMIT ?`
      )
      .all(limit) as unknown as CaptureRow[];
    return rows.map((row) => this.mapCaptureRow(row));
  }

  getCapturePipelineCounts(): {
    total: number;
    pending: number;
    digesting: number;
    completed: number;
    limited: number;
  } {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN digestion_status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
           COALESCE(SUM(CASE WHEN digestion_status = 'digesting' THEN 1 ELSE 0 END), 0) AS digesting,
           COALESCE(SUM(CASE WHEN digestion_status = 'completed' THEN 1 ELSE 0 END), 0) AS completed,
           COALESCE(SUM(CASE WHEN extraction_quality = 'limited' THEN 1 ELSE 0 END), 0) AS limited
         FROM captures`
      )
      .get() as {
      total: number;
      pending: number;
      digesting: number;
      completed: number;
      limited: number;
    };
    return {
      total: Number(row.total ?? 0),
      pending: Number(row.pending ?? 0),
      digesting: Number(row.digesting ?? 0),
      completed: Number(row.completed ?? 0),
      limited: Number(row.limited ?? 0)
    };
  }

  listCompletedCaptures(limit = 500): CaptureRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM captures
         WHERE digestion_status = 'completed'
         ORDER BY created_at_ms DESC, created_seq DESC
         LIMIT ?`
      )
      .all(limit) as unknown as CaptureRow[];
    return rows.map((row) => this.mapCaptureRow(row));
  }

  getCompletedCapturesByIds(ids: string[]): CaptureRecord[] {
    if (ids.length === 0) {
      return [];
    }
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM captures
         WHERE digestion_status = 'completed' AND id IN (${placeholders})`
      )
      .all(...ids) as unknown as CaptureRow[];
    return rows.map((row) => this.mapCaptureRow(row));
  }

  searchCapturesFts(
    ftsMatchExpr: string,
    limit = 20
  ): Array<{ captureId: string; rank: number }> {
    const rows = this.db
      .prepare(
        `SELECT f.capture_id AS capture_id, bm25(captures_fts) AS rank
         FROM captures_fts f
         INNER JOIN captures c ON c.id = f.capture_id
         WHERE captures_fts MATCH ? AND c.digestion_status = 'completed'
         ORDER BY rank ASC
         LIMIT ?`
      )
      .all(ftsMatchExpr, limit) as Array<{ capture_id: string; rank: number }>;
    return rows.map((row) => ({ captureId: row.capture_id, rank: row.rank }));
  }

  searchCapturesLike(
    terms: string[],
    limit = 20
  ): Array<{ captureId: string; matchCount: number }> {
    if (terms.length === 0) {
      return [];
    }
    const escapeLike = (term: string) =>
      `%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    const conditions: string[] = [];
    const params: string[] = [];
    const hitExprs: string[] = [];

    for (const term of terms) {
      const pattern = escapeLike(term);
      const expr = `(
        COALESCE(title, '') LIKE ? ESCAPE '\\' OR
        COALESCE(summary, '') LIKE ? ESCAPE '\\' OR
        key_points_json LIKE ? ESCAPE '\\' OR
        COALESCE(extracted_content, '') LIKE ? ESCAPE '\\' OR
        raw_annotations_json LIKE ? ESCAPE '\\' OR
        raw_text LIKE ? ESCAPE '\\' OR
        tags_json LIKE ? ESCAPE '\\'
      )`;
      conditions.push(expr);
      hitExprs.push(`CASE WHEN ${expr} THEN 1 ELSE 0 END`);
      for (let i = 0; i < 7; i++) {
        params.push(pattern);
      }
    }

    const allParams: (string | number)[] = [...params, ...params, limit];
    const rows = this.db
      .prepare(
        `SELECT id AS capture_id, (${hitExprs.join(" + ")}) AS match_count
         FROM captures
         WHERE digestion_status = 'completed' AND (${conditions.join(" OR ")})
         ORDER BY match_count DESC, created_at_ms DESC
         LIMIT ?`
      )
      .all(...allParams) as Array<{ capture_id: string; match_count: number }>;

    return rows.map((row) => ({
      captureId: row.capture_id,
      matchCount: row.match_count
    }));
  }

  getLatestOwnerTarget(ownerIds: string[]): ChannelTarget | undefined {
    if (ownerIds.length === 0) {
      return undefined;
    }
    const placeholders = ownerIds.map(() => "?").join(", ");
    const row = this.db
      .prepare(
        `SELECT channel_id, conversation_type, conversation_id, sender_id
         FROM inbound_messages
         WHERE conversation_type = 'private' AND sender_id IN (${placeholders})
         ORDER BY timestamp_ms DESC, id DESC
         LIMIT 1`
      )
      .get(...ownerIds) as
      | {
          channel_id: string;
          conversation_type: string;
          conversation_id: string;
          sender_id: string;
        }
      | undefined;

    if (!row) {
      return undefined;
    }
    return {
      channelId: row.channel_id,
      conversationType: row.conversation_type,
      conversationId: row.conversation_id,
      recipientId: row.sender_id
    };
  }

  createTask(params: CreateTaskParams): TaskRecord {
    this.db
      .prepare(
        `INSERT INTO tasks (
          id, kind, status, title, payload_text, source_message_id,
          trigger_at_ms, target_json, metadata_json, result_text,
          created_at_ms, updated_at_ms, completed_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)`
      )
      .run(
        params.id,
        params.kind,
        params.status,
        params.title ?? null,
        params.payloadText,
        params.sourceMessageId ?? null,
        params.triggerAtMs ?? null,
        JSON.stringify(params.target),
        JSON.stringify(params.metadata ?? {}),
        params.createdAtMs,
        params.createdAtMs
      );
    return this.getTaskById(params.id)!;
  }

  getTaskById(taskId: string): TaskRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE id = ?")
      .get(taskId) as unknown as TaskRow | undefined;
    return row ? this.mapTaskRow(row) : undefined;
  }

  listTasks(filter?: {
    kind?: TaskKind;
    status?: TaskStatus;
    limit?: number;
  }): TaskRecord[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter?.kind) {
      conditions.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter?.status) {
      conditions.push("status = ?");
      params.push(filter.status);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = filter?.limit ?? 100;
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT * FROM tasks ${whereClause}
         ORDER BY created_at_ms DESC, id DESC
         LIMIT ?`
      )
      .all(...params) as unknown as TaskRow[];
    return rows.map((row) => this.mapTaskRow(row));
  }

  listScheduledReminders(): TaskRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE kind = 'explicit_reminder' AND status = 'scheduled'
         ORDER BY COALESCE(trigger_at_ms, 0) ASC, created_at_ms ASC`
      )
      .all() as unknown as TaskRow[];
    return rows.map((row) => this.mapTaskRow(row));
  }

  markTaskCompletedIfScheduled(
    taskId: string,
    completedAtMs: number,
    resultText?: string
  ): boolean {
    const result = this.db
      .prepare(
        `UPDATE tasks
         SET status = 'completed',
             result_text = COALESCE(?, result_text),
             updated_at_ms = ?,
             completed_at_ms = ?
         WHERE id = ? AND status = 'scheduled'`
      )
      .run(resultText ?? null, completedAtMs, completedAtMs, taskId);
    return Number(result.changes) > 0;
  }

  updateTaskOutcome(params: {
    taskId: string;
    status: TaskStatus;
    resultText?: string;
    metadata?: Record<string, unknown>;
    updatedAtMs: number;
    completedAtMs?: number;
  }): TaskRecord | undefined {
    this.db
      .prepare(
        `UPDATE tasks
         SET status = ?,
             result_text = COALESCE(?, result_text),
             metadata_json = COALESCE(?, metadata_json),
             updated_at_ms = ?,
             completed_at_ms = COALESCE(?, completed_at_ms)
         WHERE id = ?`
      )
      .run(
        params.status,
        params.resultText ?? null,
        params.metadata ? JSON.stringify(params.metadata) : null,
        params.updatedAtMs,
        params.completedAtMs ?? null,
        params.taskId
      );
    return this.getTaskById(params.taskId);
  }

  listScheduledSoftIntents(): TaskRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE kind = 'soft_intent' AND status = 'scheduled'
         ORDER BY COALESCE(trigger_at_ms, 0) ASC, created_at_ms ASC`
      )
      .all() as unknown as TaskRow[];
    return rows.map((row) => this.mapTaskRow(row));
  }

  markSoftIntentDecayedIfDue(taskId: string, nowMs: number): boolean {
    const result = this.db
      .prepare(
        `UPDATE tasks
         SET status = 'decayed',
             result_text = COALESCE(result_text, '已过衰减期自动静默归档'),
             updated_at_ms = ?,
             completed_at_ms = ?
         WHERE id = ?
           AND kind = 'soft_intent'
           AND status = 'scheduled'
           AND (trigger_at_ms IS NULL OR trigger_at_ms <= ?)`
      )
      .run(nowMs, nowMs, taskId, nowMs);
    return Number(result.changes) > 0;
  }

  refreshSoftIntentTrigger(
    taskId: string,
    triggerAtMs: number,
    updatedAtMs: number
  ): TaskRecord | undefined {
    this.db
      .prepare(
        `UPDATE tasks
         SET trigger_at_ms = ?,
             updated_at_ms = ?
         WHERE id = ? AND kind = 'soft_intent' AND status = 'scheduled'`
      )
      .run(triggerAtMs, updatedAtMs, taskId);
    return this.getTaskById(taskId);
  }

  recordTaskStep(params: RecordTaskStepParams): TaskStepRecord {
    const result = this.db
      .prepare(
        `INSERT INTO task_steps (
          task_id, step_index, action, tool_name, tool_args_json,
          outcome_status, output_summary, token_usage_total, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        params.taskId,
        params.stepIndex,
        params.stepType,
        params.toolName ?? null,
        params.toolArgs ? JSON.stringify(params.toolArgs) : null,
        params.outcomeStatus,
        params.outputSummary,
        params.tokenUsageTotal,
        params.createdAtMs
      );
    const id = Number(result.lastInsertRowid);
    const row = this.db
      .prepare("SELECT * FROM task_steps WHERE id = ?")
      .get(id) as unknown as TaskStepRow;
    return this.mapTaskStepRow(row);
  }

  listTaskSteps(taskId: string): TaskStepRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM task_steps
         WHERE task_id = ?
         ORDER BY step_index ASC, id ASC`
      )
      .all(taskId) as unknown as TaskStepRow[];
    return rows.map((row) => this.mapTaskStepRow(row));
  }

  private mapTaskStepRow(row: TaskStepRow): TaskStepRecord {
    return {
      id: row.id,
      taskId: row.task_id,
      stepIndex: row.step_index,
      stepType: row.action,
      toolName: row.tool_name ?? undefined,
      toolArgs: row.tool_args_json
        ? (JSON.parse(row.tool_args_json) as Record<string, unknown>)
        : undefined,
      outcomeStatus: row.outcome_status,
      outputSummary: row.output_summary,
      tokenUsageTotal: row.token_usage_total,
      createdAtMs: row.created_at_ms
    };
  }

  getDailyInterruptCount(dayKey: string): number {
    const row = this.db
      .prepare("SELECT count FROM daily_interrupt_counts WHERE day_key = ?")
      .get(dayKey) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  recordAttentionGateDecision(
    params: RecordAttentionGateDecisionParams
  ): AttentionGateLogRecord {
    return this.runInTransaction(() => {
      if (params.incrementDayKey) {
        this.db
          .prepare(
            `INSERT INTO daily_interrupt_counts (day_key, count, updated_at_ms)
             VALUES (?, 1, ?)
             ON CONFLICT(day_key) DO UPDATE SET
               count = count + 1,
               updated_at_ms = excluded.updated_at_ms`
          )
          .run(params.incrementDayKey, params.createdAtMs);
      }

      this.db
        .prepare(
          `INSERT INTO attention_gate_logs (
            id, source_type, task_id, decision, reason,
            quiet_hours_active, daily_count, daily_budget,
            delivered_to_digest, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
        )
        .run(
          params.logId,
          params.sourceType,
          params.taskId ?? null,
          params.decision,
          params.reason,
          params.quietHoursActive ? 1 : 0,
          params.dailyCount,
          params.dailyBudget,
          params.createdAtMs
        );

      if (params.deferredNotification) {
        this.db
          .prepare(
            `INSERT INTO deferred_notifications (
              id, log_id, source_type, task_id, title, summary, payload_text,
              reason, status, digest_id, created_at_ms, delivered_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'deferred_to_digest', NULL, ?, NULL)`
          )
          .run(
            params.deferredNotification.id,
            params.logId,
            params.sourceType,
            params.taskId ?? null,
            params.deferredNotification.title ?? null,
            params.deferredNotification.summary,
            params.deferredNotification.payloadText,
            params.reason,
            params.createdAtMs
          );
      }

      const row = this.db
        .prepare("SELECT * FROM attention_gate_logs WHERE id = ?")
        .get(params.logId) as unknown as AttentionGateLogRow;
      return this.mapAttentionGateLogRow(row);
    });
  }

  listAttentionGateLogs(limit = 100): AttentionGateLogRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM attention_gate_logs
         ORDER BY created_at_ms DESC, rowid DESC
         LIMIT ?`
      )
      .all(limit) as unknown as AttentionGateLogRow[];
    return rows.map((row) => this.mapAttentionGateLogRow(row));
  }

  listPendingDeferredNotifications(): DigestDeferredNotification[] {
    const rows = this.db
      .prepare(
        `SELECT id, log_id, source_type, task_id, title, summary, payload_text, reason, created_at_ms
         FROM deferred_notifications
         WHERE status = 'deferred_to_digest'
         ORDER BY created_at_ms ASC, rowid ASC`
      )
      .all() as unknown as DeferredNotificationRow[];
    return rows.map((row) => ({
      id: row.id,
      logId: row.log_id,
      sourceType: row.source_type,
      taskId: row.task_id ?? undefined,
      title: row.title ?? undefined,
      summary: row.summary,
      payloadText: row.payload_text,
      reason: row.reason,
      createdAtMs: row.created_at_ms
    }));
  }

  private mapTaskRow(row: TaskRow): TaskRecord {
    return {
      id: row.id,
      kind: row.kind,
      status: row.status,
      title: row.title ?? undefined,
      payloadText: row.payload_text,
      sourceMessageId: row.source_message_id ?? undefined,
      triggerAtMs: row.trigger_at_ms ?? undefined,
      target: JSON.parse(row.target_json) as ChannelTarget,
      metadata: JSON.parse(row.metadata_json ?? "{}") as Record<string, unknown>,
      resultText: row.result_text ?? undefined,
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
      completedAtMs: row.completed_at_ms ?? undefined
    };
  }

  private mapAttentionGateLogRow(
    row: AttentionGateLogRow
  ): AttentionGateLogRecord {
    return {
      id: row.id,
      sourceType: row.source_type,
      taskId: row.task_id ?? undefined,
      decision: row.decision,
      reason: row.reason,
      quietHoursActive: row.quiet_hours_active === 1,
      dailyCount: row.daily_count,
      dailyBudget: row.daily_budget,
      deliveredToDigest: row.delivered_to_digest === 1,
      createdAtMs: row.created_at_ms
    };
  }

  close(): void {
    if (this.sqlitePath !== ":memory:") {
      try {
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } catch {
        // Ignore checkpoint error if DB is already closing or read-only
      }
    }
    this.db.close();
  }
}
