import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CaptureDigestionStatus,
  CaptureExtractMetadata,
  CaptureLink,
  CaptureRecord,
  CaptureSourceItem,
  ChannelInboundMessage,
  DigestEntryPayload,
  DigestSnapshot,
  ExtractionQuality,
  RelatedCaptureReference
} from "../domain/types.js";
import type { TokenUsage } from "../ports/model-gateway.js";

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
}

interface CaptureRow {
  id: string;
  created_seq: number;
  channel_id: string;
  conversation_id: string;
  owner_id: string;
  digestion_status: CaptureDigestionStatus;
  extraction_quality: ExtractionQuality;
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

export interface UsageRecord {
  id: number;
  operation: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  createdAtMs: number;
}

export class WorkspaceDatabase {
  private readonly db: DatabaseSync;

  constructor(sqlitePath: string) {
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
        capture_id TEXT NOT NULL,
        digest_seq INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL,
        PRIMARY KEY (digest_id, item_index)
      );

      CREATE TABLE IF NOT EXISTS usage_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        operation TEXT NOT NULL,
        model TEXT,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
    `);

    this.migrateCaptureColumns();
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
      .run("schema_version", "3");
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

    if (hasTrigram && hasKeyPoints) {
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
          raw_annotations,
          raw_text,
          tags,
          tokenize='trigram'
        );
      `);

      const existingCaptures = this.db
        .prepare(
          `SELECT id, title, summary, key_points_json, raw_annotations_json, raw_text, tags_json FROM captures`
        )
        .all() as Array<{
        id: string;
        title: string | null;
        summary: string | null;
        key_points_json: string;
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
    classification: "pending" | "capture" | "directive" | "digest_pull",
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
    rawAnnotations: string,
    rawText: string,
    tags: string
  ): void {
    this.db.prepare("DELETE FROM captures_fts WHERE capture_id = ?").run(captureId);
    this.db
      .prepare(
        "INSERT INTO captures_fts (capture_id, title, summary, key_points, raw_annotations, raw_text, tags) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(captureId, title, summary, keyPoints, rawAnnotations, rawText, tags);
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
          digest_id, item_index, capture_id, digest_seq, snapshot_json
        ) VALUES (?, ?, ?, ?, ?)
      `);
      for (const entry of params.entries) {
        itemStmt.run(
          params.digestId,
          entry.index,
          entry.captureId,
          entry.digestSeq,
          JSON.stringify(entry.snapshot)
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
    });
  }

  getLatestDigestSnapshot(filter?: {
    channelId?: string;
    conversationId?: string;
  }): DigestSnapshot | undefined {
    const loadEntries = (digestId: string): DigestEntryPayload[] => {
      const itemRows = this.db
        .prepare(
          `SELECT snapshot_json
           FROM digest_items
           WHERE digest_id = ?
           ORDER BY item_index ASC`
        )
        .all(digestId) as Array<{ snapshot_json: string }>;
      return itemRows.map((item) => JSON.parse(item.snapshot_json) as DigestEntryPayload);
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
        const entries = loadEntries(lastDigest.id);
        if (entries.length > 0) {
          return {
            digestId: lastDigest.id,
            createdAtMs: lastDigest.created_at_ms,
            entries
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

    const entries = loadEntries(latestDigest.id);
    if (entries.length === 0) {
      return undefined;
    }

    return {
      digestId: latestDigest.id,
      createdAtMs: latestDigest.created_at_ms,
      entries
    };
  }

  recordUsage(
    operation: string,
    usage: TokenUsage,
    createdAtMs: number
  ): void {
    this.db
      .prepare(`
        INSERT INTO usage_records (
          operation, model, input_tokens, output_tokens, total_tokens, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        operation,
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
        SELECT id, operation, model, input_tokens, output_tokens, total_tokens, created_at_ms
        FROM usage_records
        ORDER BY id ASC
      `)
      .all() as Array<{
      id: number;
      operation: string;
      model: string | null;
      input_tokens: number;
      output_tokens: number;
      total_tokens: number;
      created_at_ms: number;
    }>;

    return rows.map((row) => ({
      id: row.id,
      operation: row.operation,
      model: row.model ?? undefined,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      totalTokens: row.total_tokens,
      createdAtMs: row.created_at_ms
    }));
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
        raw_annotations_json LIKE ? ESCAPE '\\' OR
        raw_text LIKE ? ESCAPE '\\' OR
        tags_json LIKE ? ESCAPE '\\'
      )`;
      conditions.push(expr);
      hitExprs.push(`CASE WHEN ${expr} THEN 1 ELSE 0 END`);
      for (let i = 0; i < 6; i++) {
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

  close(): void {
    this.db.close();
  }
}
