import { constants, Database } from "bun:sqlite";
import { bindSQLiteDocumentStoreIdentity } from "./documentStoreIdentity";
import { findSqliteSidecar, withSQLiteInspectionFile } from "./sqliteInspection";
import { Buffer } from "node:buffer";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  SessionBuffer,
  SessionJournal,
  WorkingMemorySnapshot,
} from "../domain/records";
import type { MemoryScope } from "../domain/scope";
import {
  listLegacySessionScopes,
  planLegacySessionRecovery,
  planSessionDelete,
  planSessionDeleteByScope,
  planSessionSet,
  readSessionValue,
  sessionScopeKeys,
  type CompatibleSessionStateStore,
  type SessionStatePlan,
  type SessionStateSnapshot,
} from "./sessionScopeKeys";
import type {
  ConditionalDocumentWriteBatch,
  DocumentQueryPageInput,
  DocumentStore,
  DocumentTextSearchInput,
  ProjectionCapableDocumentStore,
  SessionStore,
  StorageDocument,
  StorageFilter,
  VectorRecord,
  VectorSearchResult,
  VectorStore,
} from "./contracts";
import {
  PROJECTION_BATCH_SEMANTICS,
  QUERY_SNAPSHOT_BATCH_SEMANTICS,
  assertDocumentQueryPageInput,
  assertDocumentTextSearchInput,
  assertStorageFilter,
  matchesFilter,
  matchesDocumentQuerySnapshot,
  shallowMergeDocument,
} from "./contracts";
import {
  buildDocumentSearchQuery,
  readDocumentSearchText,
  tokenizeDocumentSearch,
} from "./textSearch";
import {
  DEFAULT_SQLITE_VECTOR_SEARCH_FUNCTION,
  applySQLiteCustomLibrary,
  loadSQLiteVectorExtension,
  resolveSQLiteRuntimeResolution,
  type SQLiteExtensionLoadResult,
  type SQLiteCustomLibraryConfig,
  type SQLiteRuntimeDiagnostics,
  type SQLiteRuntimeResolution,
  type SQLiteVectorExtensionConfig,
} from "./sqliteRuntime";

type SQLiteBindingValue = string | number | boolean | null;

interface DocumentRow {
  json: string;
}

interface DocumentPageRow extends DocumentRow {
  id: string;
}

interface DocumentSearchRow extends DocumentPageRow {
  score: number;
}

interface DocumentTextKeyRow {
  rowid: number;
}

interface SessionRow {
  json: string;
}

interface VectorRow {
  id: string;
  content: string;
  embedding_json: string;
  metadata_json: string;
}

interface SQLiteStoreOptions {
  readOnly?: boolean;
}

interface SQLiteVectorSearchRow extends VectorRow {
  score: number;
}

interface SQLiteVectorIdentityRow {
  embedding_json: string;
  rowid: number;
}

interface SQLiteVectorIndexStateRow {
  dirty: number;
}

interface SQLiteVectorRowWithRowId extends VectorRow {
  rowid: number;
}

interface SQLiteVssSearchRow {
  distance: number;
  rowid: number;
}

interface SQLiteVectorStoreDependencies {
  loadVectorExtension?: (
    config: SQLiteVectorExtensionConfig,
    loader: Database,
  ) => SQLiteExtensionLoadResult | void;
  runtimeResolution?: SQLiteRuntimeResolution;
  vectorExtensionConfig?: SQLiteVectorExtensionConfig;
  runExtensionSearch?: (input: {
    collection: string;
    config: SQLiteVectorExtensionConfig;
    database: Database;
    filter?: Record<string, unknown>;
    queryEmbedding: number[];
    topK: number;
  }) => VectorSearchResult[] | null;
}

let sqliteCustomLibraryConfig: SQLiteCustomLibraryConfig | null = null;
let sqliteRuntimeResolution: SQLiteRuntimeResolution | null = null;

const DOCUMENT_FILTER_INDEX_SCHEMA_COMPONENT = "document_filter_indexes";
const DOCUMENT_TEXT_KEY_SCHEMA_COMPONENT = "document_text_fts_keys";
const DOCUMENT_SCHEMA_VERSION = 2;
const DOCUMENT_FILTER_INDEX_SCHEMA_VERSION = 2;
const SQLITE_BUSY_TIMEOUT_MS = 1_000;
const SQLITE_INITIALIZATION_WAIT = new Int32Array(new SharedArrayBuffer(4));

function ensureSQLiteCustomLibraryConfigured(): SQLiteCustomLibraryConfig {
  if (!sqliteCustomLibraryConfig) {
    const runtimeResolution = ensureSQLiteRuntimeResolution();
    sqliteCustomLibraryConfig = {
      customLibraryPath: runtimeResolution.config.customLibraryPath,
    };
    applySQLiteCustomLibrary(sqliteCustomLibraryConfig, Database);
  }

  return sqliteCustomLibraryConfig;
}

function ensureSQLiteRuntimeResolution(): SQLiteRuntimeResolution {
  if (!sqliteRuntimeResolution) {
    sqliteRuntimeResolution = resolveSQLiteRuntimeResolution();
  }

  return sqliteRuntimeResolution;
}

function ensureParentDirectory(path: string, options?: SQLiteStoreOptions): void {
  if (options?.readOnly || path === ":memory:") {
    return;
  }

  mkdirSync(dirname(path), {
    recursive: true,
  });
}

function initializeSQLiteWal(database: Database): void {
  // Journal-mode activation can return SQLITE_BUSY without invoking SQLite's
  // busy handler. Bound retries to the same budget before enabling normal waits.
  database.exec("PRAGMA busy_timeout = 0");
  const deadline = performance.now() + SQLITE_BUSY_TIMEOUT_MS;
  while (true) {
    try {
      database.exec("PRAGMA journal_mode = WAL");
      return;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) ||
        (error.code !== "SQLITE_BUSY" && error.code !== "SQLITE_BUSY_RECOVERY")) {
        throw error;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw error;
      Atomics.wait(SQLITE_INITIALIZATION_WAIT, 0, 0, Math.min(5, remaining));
      if (performance.now() >= deadline) throw error;
    }
  }
}

function createDatabase(
  path: string,
  options?: SQLiteStoreOptions,
): Database {
  ensureSQLiteCustomLibraryConfigured();
  ensureParentDirectory(path, options);
  const database = new Database(path, {
    create: options?.readOnly ? false : true,
    readonly: options?.readOnly ?? false,
    strict: true,
  });
  try {
    if (!options?.readOnly && path !== ":memory:") {
      initializeSQLiteWal(database);
    }
    database.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    return database;
  } catch (error) {
    try {
      database.close();
    } catch {
      // Preserve the setup failure.
    }
    throw error;
  }
}

function openImmutableDatabase(path: string): Database {
  ensureSQLiteCustomLibraryConfigured();
  return new Database(
    pathToFileURL(path).href + "?immutable=1",
    constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
  );
}

/** Immutable sources must be complete, standalone files with no pending journal. */
export function serializeSQLiteDatabase(
  path: string,
  source: "live" | "immutable" = "live",
): Uint8Array {
  const database = source === "immutable"
    ? openImmutableDatabase(path)
    : createDatabase(path, { readOnly: true });
  try {
    const image = database.serialize();
    // serialize() has already folded committed WAL pages into this private image.
    // SQLite documents setting the write/read versions to 1 for standalone replay:
    // https://www.sqlite.org/c3ref/deserialize.html
    if (image[18] === 2 && image[19] === 2) {
      image[18] = 1;
      image[19] = 1;
    }
    return image;
  } finally {
    database.close();
  }
}

/** Short-lived diagnostic readers share one connection, including for runtime state. */
export async function withSQLiteInspectionStores<T>(
  path: string,
  includeVectorStore: boolean,
  read: (stores: {
    documentStore: ProjectionCapableDocumentStore;
    sessionStore: SessionStore;
    vectorStore?: VectorStore;
  }) => Promise<T>,
): Promise<T> {
  let openingLive = false;
  const inspect = async (file: string, source: "live" | "immutable") => {
    const options = { readOnly: true };
    openingLive = source === "live";
    const database = source === "immutable" ? openImmutableDatabase(file) : createDatabase(file, options);
    try {
      database.exec("BEGIN");
      const stores = {
        documentStore: documentStoreFromDatabase(file, database, options),
        sessionStore: sessionStoreFromDatabase(database, options),
        ...(includeVectorStore ? { vectorStore: vectorStoreFromDatabase(database, options) } : {}),
      };
      openingLive = false;
      return await read(stores);
    } finally {
      database.close();
    }
  };
  try {
    return await withSQLiteInspectionFile(path, inspect);
  } catch (error) {
    // The last writer can close between sidecar discovery and SQLite's first
    // read. Re-select the source only if the command has not started reading.
    if (!openingLive || (error as NodeJS.ErrnoException)?.code !== "SQLITE_CANTOPEN" ||
        await findSqliteSidecar(path)) throw error;
    return withSQLiteInspectionFile(path, inspect);
  }
}

const QUERY_FENCE_FIELDS = ["userId", "tenantId", "workspaceId", "agentId"] as const;
const QUERY_FENCE_SCHEMA_COMPONENT = "query_scope_fences_v1";
const QUERY_FENCE_SCHEMA_VERSION = 2;
const QUERY_FENCE_ANOMALY_KEY = '["anomalous-json"]';

function queryFenceAnomalySql(json: string): string {
  // SQLite path extraction uses the first duplicate key; JSON.parse uses the
  // last. Decode top-level keys structurally rather than guessing from text.
  // Unparseable/non-object rows also cannot certify a scalar-filter read set.
  const safeJson = `CASE WHEN json_valid(${json}) THEN ${json} ELSE '{}' END`;
  return `(typeof(${json}) <> 'text' OR NOT json_valid(${json}) OR json_type(${safeJson}) <> 'object' OR EXISTS (
    SELECT 1 FROM json_each(${safeJson})
    WHERE key IN (${QUERY_FENCE_FIELDS.map(field => `'${field}'`).join(", ")})
    GROUP BY key HAVING COUNT(*) > 1
  ))`;
}

function queryFenceScopeKeySql(mask: number, json: string): string {
  const values = [String(mask)];
  for (const [index, field] of QUERY_FENCE_FIELDS.entries()) {
    if (!(mask & (1 << index))) continue;
    const type = `CASE WHEN json_valid(${json}) THEN json_type(${json}, '$.${field}') END`;
    const value = `CASE WHEN json_valid(${json}) THEN json_extract(${json}, '$.${field}') END`;
    values.push(`CASE WHEN ${type} IN ('integer', 'real') THEN 'number' ELSE COALESCE(${type}, 'missing') END`);
    values.push(`CASE WHEN ${type} IN ('integer', 'real') THEN CAST(${value} AS REAL) ELSE ${value} END`);
  }
  return `json_array(${values.join(", ")})`;
}

function queryFenceScopeKey(filter?: StorageFilter): string {
  // Unknown predicate fields conservatively use the collection fence. Every
  // subset of the four durable scope keys has its own O(1) generation lookup.
  const keys = Object.keys(filter ?? {});
  const scoped = keys.every(key => QUERY_FENCE_FIELDS.includes(key as typeof QUERY_FENCE_FIELDS[number]));
  const mask = scoped ? QUERY_FENCE_FIELDS.reduce((mask, field, index) =>
    Object.hasOwn(filter ?? {}, field) ? mask | (1 << index) : mask, 0) : 0;
  const values: unknown[] = [mask];
  for (const [index, field] of QUERY_FENCE_FIELDS.entries()) {
    if (!(mask & (1 << index))) continue;
    const value = filter![field];
    values.push(value === null ? "null" : typeof value === "string" ? "text" :
      typeof value === "boolean" ? String(value) : "number", value === true ? 1 : value === false ? 0 : value);
  }
  // SQLite's JSON encoder preserves REAL as 1.0 whereas JSON.stringify uses 1.
  // Canonicalize numeric tokens through SQLite json_array() at lookup time.
  return JSON.stringify(values);
}

function ensureQueryFenceSchema(database: Database): void {
  database.exec(`CREATE TABLE IF NOT EXISTS document_query_fences (
    collection TEXT NOT NULL, fence_key TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK(typeof(generation) = 'integer' AND generation >= 0),
    PRIMARY KEY(collection, fence_key)
  )`);
  const bump = (collection: string, json: string, where = "") =>
    Array.from({ length: 16 }, (_, mask) => `
      INSERT INTO document_query_fences(collection, fence_key, generation)
      SELECT ${collection}, ${queryFenceScopeKeySql(mask, json)}, 1 ${where}
      ON CONFLICT(collection, fence_key) DO UPDATE SET generation = generation + 1;
    `).join("\n") + `
      INSERT INTO document_query_fences(collection, fence_key, generation)
      SELECT ${collection}, '${QUERY_FENCE_ANOMALY_KEY}', 1 ${where}
      ${where ? "AND" : "WHERE"} ${queryFenceAnomalySql(json)}
      ON CONFLICT(collection, fence_key) DO UPDATE SET generation = generation + 1;
    `;
  database.exec(`
    DROP TRIGGER IF EXISTS document_query_fences_before_insert;
    DROP TRIGGER IF EXISTS document_query_fences_after_insert;
    DROP TRIGGER IF EXISTS document_query_fences_after_update;
    DROP TRIGGER IF EXISTS document_query_fences_after_delete;
    CREATE TRIGGER IF NOT EXISTS document_query_fences_before_insert
    BEFORE INSERT ON documents BEGIN
      ${bump("documents.collection", "documents.json", "FROM documents WHERE collection = NEW.collection AND id = NEW.id")}
    END;
    CREATE TRIGGER IF NOT EXISTS document_query_fences_after_insert
    AFTER INSERT ON documents BEGIN ${bump("NEW.collection", "NEW.json")} END;
    CREATE TRIGGER IF NOT EXISTS document_query_fences_after_update
    AFTER UPDATE ON documents BEGIN ${bump("OLD.collection", "OLD.json")}${bump("NEW.collection", "NEW.json")} END;
    CREATE TRIGGER IF NOT EXISTS document_query_fences_after_delete
    AFTER DELETE ON documents BEGIN ${bump("OLD.collection", "OLD.json")} END;
  `);
}

function ensureDocumentSchema(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS documents (
      collection TEXT NOT NULL,
      id TEXT NOT NULL,
      json TEXT NOT NULL,
      PRIMARY KEY (collection, id)
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS document_text_fts USING fts5(
      collection UNINDEXED,
      id UNINDEXED,
      text,
      searchText,
      tokenize = 'unicode61 remove_diacritics 2'
    );

    CREATE TABLE IF NOT EXISTS document_text_fts_keys (
      rowid INTEGER PRIMARY KEY,
      collection TEXT NOT NULL,
      id TEXT NOT NULL,
      UNIQUE (collection, id)
    );

    CREATE TABLE IF NOT EXISTS document_store_schema (
      component TEXT PRIMARY KEY,
      version INTEGER NOT NULL
    );
  `);
  try {
    database.exec("BEGIN IMMEDIATE");
    const versionStatement = database.query<
      { version: number },
      [string]
    >(
      `SELECT version FROM document_store_schema WHERE component = ?1`,
    );
    if (
      versionStatement.get(DOCUMENT_TEXT_KEY_SCHEMA_COMPONENT)?.version !==
        DOCUMENT_SCHEMA_VERSION
    ) {
      database.exec(`
        DROP TABLE document_text_fts;

        CREATE VIRTUAL TABLE document_text_fts USING fts5(
          collection UNINDEXED,
          id UNINDEXED,
          text,
          searchText,
          tokenize = 'unicode61 remove_diacritics 2'
        );

        DELETE FROM document_text_fts_keys;

        INSERT INTO document_text_fts_keys (collection, id)
        SELECT collection, id
        FROM documents
        WHERE CASE WHEN json_valid(json)
          THEN json_type(json, '$.text') = 'text' OR
            json_type(json, '$.searchText') = 'text'
          ELSE 0
        END;

        INSERT INTO document_text_fts (
          rowid,
          collection,
          id,
          text,
          searchText
        )
        SELECT keys.rowid, documents.collection, documents.id,
          CASE WHEN json_type(documents.json, '$.text') = 'text'
            THEN json_extract(documents.json, '$.text')
          END,
          CASE WHEN json_type(documents.json, '$.searchText') = 'text'
            THEN json_extract(documents.json, '$.searchText')
          END
        FROM documents
        JOIN document_text_fts_keys AS keys
          ON keys.collection = documents.collection AND keys.id = documents.id;
      `);
      database
        .query(
          `INSERT INTO document_store_schema (component, version)
           VALUES (?1, ?2)
           ON CONFLICT(component) DO UPDATE SET version = excluded.version`,
        )
        .run(DOCUMENT_TEXT_KEY_SCHEMA_COMPONENT, DOCUMENT_SCHEMA_VERSION);
    }
    if (
      versionStatement.get(DOCUMENT_FILTER_INDEX_SCHEMA_COMPONENT)?.version !==
        DOCUMENT_FILTER_INDEX_SCHEMA_VERSION
    ) {
      database.exec(`
        DROP INDEX IF EXISTS documents_collection_scope_key_idx;
        DROP INDEX IF EXISTS documents_collection_memory_id_idx;
        DROP INDEX IF EXISTS documents_collection_source_memory_id_idx;
        DROP INDEX IF EXISTS documents_collection_claim_group_idx;

        CREATE INDEX documents_collection_scope_key_idx
          ON documents (collection, json_extract(json, '$.scopeKey'))
          WHERE json_valid(json);

        CREATE INDEX documents_collection_memory_id_idx
          ON documents (collection, json_extract(json, '$.memoryId'))
          WHERE json_valid(json);

        CREATE INDEX documents_collection_source_memory_id_idx
          ON documents (collection, json_extract(json, '$.sourceMemoryId'))
          WHERE json_valid(json);

        CREATE INDEX documents_collection_claim_group_idx
          ON documents (
            collection,
            json_extract(json, '$.scopeKey'),
            json_extract(json, '$.subjectEntityId'),
            json_extract(json, '$.predicateKey')
          )
          WHERE json_valid(json);
      `);
      database
        .query(
          `INSERT INTO document_store_schema (component, version)
           VALUES (?1, ?2)
           ON CONFLICT(component) DO UPDATE SET version = excluded.version`,
        )
        .run(
          DOCUMENT_FILTER_INDEX_SCHEMA_COMPONENT,
          DOCUMENT_FILTER_INDEX_SCHEMA_VERSION,
        );
    }
    if (versionStatement.get(QUERY_FENCE_SCHEMA_COMPONENT)?.version !== QUERY_FENCE_SCHEMA_VERSION) {
      // Trigger installation is atomic with its schema marker. Existing rows
      // start at generation zero; no data scan or rewrite is required.
      ensureQueryFenceSchema(database);
      database.query(`INSERT INTO document_store_schema(component, version) VALUES (?1, ?2)
        ON CONFLICT(component) DO UPDATE SET version = excluded.version`)
        .run(QUERY_FENCE_SCHEMA_COMPONENT, QUERY_FENCE_SCHEMA_VERSION);
    }
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the migration failure.
    }
    throw error;
  }
}

function ensureSessionSchema(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS session_buffers (
      scope_key TEXT PRIMARY KEY,
      json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_working_memory (
      scope_key TEXT PRIMARY KEY,
      json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_journals (
      scope_key TEXT PRIMARY KEY,
      json TEXT NOT NULL
    );
  `);
}

function ensureVectorSchema(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS vectors (
      collection TEXT NOT NULL,
      id TEXT NOT NULL,
      embedding_json TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      content TEXT NOT NULL,
      PRIMARY KEY (collection, id)
    );

    CREATE TABLE IF NOT EXISTS vector_index_state (
      table_name TEXT PRIMARY KEY,
      collection TEXT NOT NULL,
      dimension INTEGER NOT NULL,
      dirty INTEGER NOT NULL
    );
  `);
}

function parseJson<TValue>(json: string): TValue {
  return JSON.parse(json) as TValue;
}

function hasTable(database: Database, tableName: string): boolean {
  const row = database.query<{ name: string }, [string]>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1`,
  ).get(tableName);

  return row !== null && row !== undefined;
}

function hasTableColumn(
  database: Database,
  tableName: string,
  columnName: string,
): boolean {
  const escapedTableName = tableName.replaceAll('"', '""');
  return database
    .query<{ name: string }, []>(`PRAGMA table_info("${escapedTableName}")`)
    .all()
    .some(({ name }) => name === columnName);
}

function createReadOnlyMutationError(store: string): Error {
  return new Error(`SQLite ${store} store is read-only in this context.`);
}

function scoreDotProduct(left: number[], right: number[]): number {
  const length = Math.min(left.length, right.length);
  let score = 0;

  for (let index = 0; index < length; index += 1) {
    score += left[index]! * right[index]!;
  }

  return score;
}

function canUseSQLiteJsonFilterValue(value: unknown): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

function readIndexedDocumentJsonPath(key: string): string | undefined {
  switch (key) {
    case "memoryId":
      return "$.memoryId";
    case "predicateKey":
      return "$.predicateKey";
    case "scopeKey":
      return "$.scopeKey";
    case "sourceMemoryId":
      return "$.sourceMemoryId";
    case "subjectEntityId":
      return "$.subjectEntityId";
    default:
      return undefined;
  }
}

function runSQLiteImmediateTransaction<T>(
  database: Database,
  operation: () => T,
): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the mutation failure.
    }
    throw error;
  }
}

function createSQLiteJsonFilterClause(input: {
  alias: string;
  keyParameterIndex: number;
  value: SQLiteBindingValue;
  valueParameterIndex?: number;
}): string {
  const { alias, keyParameterIndex, value, valueParameterIndex } = input;
  const clausePrefix = `EXISTS (
        SELECT 1
        FROM json_each(metadata_json) AS ${alias}
        WHERE ${alias}.key = ?${keyParameterIndex}`;

  if (value === null) {
    return `${clausePrefix}
          AND ${alias}.type = 'null'
      )`;
  }

  if (typeof value === "boolean") {
    return `${clausePrefix}
          AND ${alias}.type = '${value ? "true" : "false"}'
      )`;
  }

  if (typeof value === "number") {
    return `${clausePrefix}
          AND ${alias}.type IN ('integer', 'real')
          AND ${alias}.atom = ?${valueParameterIndex}
      )`;
  }

  return `${clausePrefix}
          AND ${alias}.type = 'text'
          AND ${alias}.atom = ?${valueParameterIndex}
      )`;
}

function quoteSQLiteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll("\"", "\"\"")}"`;
}

function encodeSQLiteVssCollectionName(collection: string): string {
  if (/^[A-Za-z0-9]+$/.test(collection)) {
    return collection;
  }

  return `x_${Buffer.from(collection, "utf8").toString("hex")}`;
}

function createSQLiteVssTableName(collection: string, dimension: number): string {
  return `vss_vectors_${encodeSQLiteVssCollectionName(collection)}_dim_${dimension}`;
}

function executeSQLiteVssDelete(
  database: Database,
  tableName: string,
  rowid: number,
): void {
  database
    .query(`DELETE FROM ${quoteSQLiteIdentifier(tableName)} WHERE rowid = ?1`)
    .run(rowid);
}

function executeSQLiteVssUpsert(input: {
  database: Database;
  embeddingJson: string;
  rowid: number;
  tableName: string;
}): void {
  const { database, embeddingJson, rowid, tableName } = input;
  executeSQLiteVssDelete(database, tableName, rowid);
  database
    .query(
      `INSERT INTO ${quoteSQLiteIdentifier(tableName)} (rowid, embedding)
       VALUES (?1, json(?2))`,
    )
    .run(rowid, embeddingJson);
}

function searchSQLiteVectorsWithExtension(input: {
  collection: string;
  config: SQLiteVectorExtensionConfig;
  database: Database;
  filter?: Record<string, unknown>;
  queryEmbedding: number[];
  topK: number;
}): VectorSearchResult[] | null {
  const { collection, config, database, filter, queryEmbedding, topK } = input;
  if (config.mode === "off" || !config.paths?.length) {
    return null;
  }

  const values: SQLiteBindingValue[] = [collection, JSON.stringify(queryEmbedding)];
  const filterClauses: string[] = [];

  if (filter) {
    for (const [key, value] of Object.entries(filter)) {
      if (!canUseSQLiteJsonFilterValue(value)) {
        return null;
      }

      values.push(key);
      const keyParameterIndex = values.length;
      const alias = `metadata_filter_${filterClauses.length + 1}`;

      if (value === null || typeof value === "boolean") {
        filterClauses.push(
          createSQLiteJsonFilterClause({
            alias,
            keyParameterIndex,
            value,
          }),
        );
        continue;
      }

      values.push(value);
      filterClauses.push(
        createSQLiteJsonFilterClause({
          alias,
          keyParameterIndex,
          value,
          valueParameterIndex: values.length,
        }),
      );
    }
  }

  values.push(topK);
  const whereClauses = ["collection = ?1", ...filterClauses];
  const searchStatement = database.query<SQLiteVectorSearchRow, SQLiteBindingValue[]>(
    `SELECT
        id,
        embedding_json,
        metadata_json,
        content,
        ${(config.searchFunction || DEFAULT_SQLITE_VECTOR_SEARCH_FUNCTION)}(embedding_json, ?2) AS score
      FROM vectors
      WHERE ${whereClauses.join(" AND ")}
      ORDER BY score DESC, id ASC
      LIMIT ?${values.length}`,
  );

  return searchStatement.all(...values).map((row) => ({
    id: row.id,
    embedding: parseJson<number[]>(row.embedding_json),
    metadata: parseJson<Record<string, unknown>>(row.metadata_json),
    content: row.content,
    score: Number(row.score),
  }));
}

export function createSQLiteDocumentStore(
  path: string,
  options?: SQLiteStoreOptions,
): ProjectionCapableDocumentStore {
  return documentStoreFromDatabase(path, createDatabase(path, options), options);
}

function documentStoreFromDatabase(
  path: string, database: Database, options?: SQLiteStoreOptions,
): ProjectionCapableDocumentStore {
  if (!options?.readOnly) {
    ensureDocumentSchema(database);
  }

  const upsertStatement = database.query(
    `INSERT INTO documents (collection, id, json)
     VALUES (?1, ?2, ?3)
     ON CONFLICT(collection, id) DO UPDATE SET json = excluded.json`,
  );
  const getStatement = database.query<DocumentRow, [string, string]>(
    `SELECT json FROM documents WHERE collection = ?1 AND id = ?2`,
  );
  const listStatement = database.query<DocumentRow, [string]>(
    `SELECT json FROM documents WHERE collection = ?1`,
  );
  const deleteStatement = database.query(
    `DELETE FROM documents WHERE collection = ?1 AND id = ?2`,
  );
  const hasTextIndex = hasTable(database, "document_text_fts");
  const hasTextKeys = hasTable(database, "document_text_fts_keys");
  const hasSearchTextIndex = hasTextIndex &&
    hasTableColumn(database, "document_text_fts", "searchText");
  const insertSearchKeyStatement = hasTextKeys
    ? database.query(
        `INSERT OR IGNORE INTO document_text_fts_keys (collection, id)
         VALUES (?1, ?2)`,
      )
    : null;
  const getSearchKeyStatement = hasTextKeys
    ? database.query<DocumentTextKeyRow, [string, string]>(
        `SELECT rowid FROM document_text_fts_keys
         WHERE collection = ?1 AND id = ?2`,
      )
    : null;
  const deleteSearchStatement = hasTextIndex
    ? database.query(
        `DELETE FROM document_text_fts WHERE rowid = ?1`,
      )
    : null;
  const insertSearchStatement = hasTextIndex && hasSearchTextIndex
    ? database.query(
        `INSERT INTO document_text_fts (
           rowid,
           collection,
           id,
           text,
           searchText
         )
         VALUES (?1, ?2, ?3, ?4, ?5)`,
      )
    : null;
  const deleteSearchKeyStatement = hasTextKeys
    ? database.query(
        `DELETE FROM document_text_fts_keys WHERE rowid = ?1`,
      )
    : null;

  function deleteSearchDocument(collection: string, id: string): void {
    const key = getSearchKeyStatement?.get(collection, id);
    if (!key) {
      return;
    }
    deleteSearchStatement?.run(key.rowid);
    deleteSearchKeyStatement?.run(key.rowid);
  }

  function synchronizeSearchDocument(
    collection: string,
    id: string,
    document: StorageDocument,
  ): void {
    if (
      !deleteSearchStatement ||
      !insertSearchStatement ||
      !insertSearchKeyStatement ||
      !getSearchKeyStatement
    ) {
      return;
    }
    const existing = getSearchKeyStatement.get(collection, id);
    if (existing) {
      deleteSearchStatement.run(existing.rowid);
    }
    const searchText = readDocumentSearchText(document, "searchText");
    const text = readDocumentSearchText(document, "text");
    if (text === undefined && searchText === undefined) {
      if (existing) {
        deleteSearchKeyStatement?.run(existing.rowid);
      }
      return;
    }
    insertSearchKeyStatement.run(collection, id);
    const key = getSearchKeyStatement.get(collection, id)!;
    insertSearchStatement.run(
      key.rowid,
      collection,
      id,
      text ?? null,
      searchText ?? null,
    );
  }

  function buildSearchFilter(input: {
    alias: string;
    filter?: StorageFilter;
    values: SQLiteBindingValue[];
  }): string[] {
    const entries = Object.entries(input.filter ?? {});
    const clauses = entries.length > 0
      ? [`json_valid(${input.alias}.json)`]
      : [];
    for (const [key, value] of entries) {
      const indexedPath = readIndexedDocumentJsonPath(key);
      if (indexedPath) {
        if (value === null) {
          clauses.push(
            `json_type(${input.alias}.json, '${indexedPath}') = 'null'`,
          );
          continue;
        }
        input.values.push(value);
        clauses.push(
          `json_extract(${input.alias}.json, '${indexedPath}') = ?${input.values.length}`,
        );
        continue;
      }
      input.values.push(`$."${key.replaceAll('"', '\\"')}"`);
      const pathIndex = input.values.length;
      if (value === null) {
        clauses.push(`json_type(${input.alias}.json, ?${pathIndex}) = 'null'`);
        continue;
      }
      input.values.push(value);
      clauses.push(
        `json_extract(${input.alias}.json, ?${pathIndex}) = ?${input.values.length}`,
      );
    }
    return clauses;
  }
  function readQueryGeneration(collection: string, filter?: StorageFilter): string {
    // The generated keys distinguish missing/null and boolean/number values.
    // Normalize numeric values to REAL, matching the trigger expression.
    const key = queryFenceScopeKey(filter);
    const values = JSON.parse(key) as unknown[];
    const parts = values.map((value, index) => index > 0 && index % 2 === 0 && values[index - 1] === "number"
      ? `CAST(?${index + 1} AS REAL)` : `?${index + 1}`);
    const row = database.query<{ generation: string; anomaly: string }, SQLiteBindingValue[]>(`
      SELECT COALESCE((SELECT CAST(generation AS TEXT) FROM document_query_fences
        WHERE collection = ?${values.length + 1} AND fence_key = json_array(${parts.join(", ")})), '0') AS generation,
        COALESCE((SELECT CAST(generation AS TEXT) FROM document_query_fences
        WHERE collection = ?${values.length + 1} AND fence_key = '${QUERY_FENCE_ANOMALY_KEY}'), '0') AS anomaly
    `).get(...values as SQLiteBindingValue[], collection);
    // Anomalous rows invalidate the collection conservatively. Ordinary rows
    // still use only the matching scoped counter, preserving unrelated writers.
    return `${row?.generation ?? "0"}:${row?.anomaly ?? "0"}`;
  }

  function writeBatchIfUnchanged(input: ConditionalDocumentWriteBatch): boolean {
    const checksQuerySnapshots = (input.querySnapshots?.length ?? 0) > 0;
    let transactionOpen = false;
    try {
      if (checksQuerySnapshots) {
        // Large proof validation takes only a read lock. A relevant generation
        // certifies that proof across the short gap before writer admission;
        // unrelated WAL commits cannot invalidate the subsequent write view.
        database.exec("BEGIN DEFERRED");
        transactionOpen = true;
        const generations: Array<{ collection: string; filter?: StorageFilter; generation: string }> = [];
        for (const snapshot of input.querySnapshots ?? []) {
          assertStorageFilter(snapshot.filter);
          const current = listStatement.all(snapshot.collection)
            .map(row => parseJson<StorageDocument>(row.json))
            .filter(document => matchesFilter(document, snapshot.filter));
          if (!matchesDocumentQuerySnapshot(current, snapshot.documents)) {
            database.exec("ROLLBACK");
            transactionOpen = false;
            return false;
          }
          generations.push({ collection: snapshot.collection, filter: snapshot.filter,
            generation: readQueryGeneration(snapshot.collection, snapshot.filter) });
        }
        database.exec("COMMIT");
        transactionOpen = false;
        database.exec("BEGIN IMMEDIATE");
        transactionOpen = true;
        for (const snapshot of generations) {
          if (readQueryGeneration(snapshot.collection, snapshot.filter) !== snapshot.generation) {
            database.exec("ROLLBACK");
            transactionOpen = false;
            return false;
          }
        }
      } else {
        database.exec("BEGIN IMMEDIATE");
        transactionOpen = true;
      }
      for (const expected of [input.expected, ...(input.unchanged ?? [])]) {
        const current = getStatement.get(expected.collection, expected.id);
        const matches = expected.document === null
          ? current === null
          : current !== null && current.json === JSON.stringify(expected.document);
        if (!matches) {
          database.exec("ROLLBACK");
          return false;
        }
      }

      for (const operation of input.set) {
        upsertStatement.run(
          operation.collection,
          operation.id,
          JSON.stringify(operation.document),
        );
        synchronizeSearchDocument(
          operation.collection,
          operation.id,
          operation.document,
        );
      }


      for (const operation of input.delete ?? []) {
        deleteStatement.run(operation.collection, operation.id);
        deleteSearchDocument(operation.collection, operation.id);
      }

      database.exec("COMMIT");
      return true;
    } catch (error) {
      if (transactionOpen) {
        try { database.exec("ROLLBACK"); } catch { /* Preserve the mutation error. */ }
      }
      if (checksQuerySnapshots && error instanceof Error && "code" in error &&
        (error.code === "SQLITE_BUSY_SNAPSHOT" || error.code === "SQLITE_BUSY")) return false;
      throw error;
    }
  }

  return bindSQLiteDocumentStoreIdentity({
    projectionBatchSemantics: PROJECTION_BATCH_SEMANTICS,
    ...(!options?.readOnly ? { querySnapshotBatchSemantics: QUERY_SNAPSHOT_BATCH_SEMANTICS } : {}),
    async set<TDocument extends StorageDocument>(
      collection: string,
      id: string,
      document: TDocument,
    ) {
      runSQLiteImmediateTransaction(database, () => {
        upsertStatement.run(collection, id, JSON.stringify(document));
        synchronizeSearchDocument(collection, id, document);
      });
    },

    async get<TDocument extends StorageDocument>(collection: string, id: string) {
      const row = getStatement.get(collection, id);
      return row ? (parseJson(row.json) as TDocument) : null;
    },

    async update<TDocument extends StorageDocument>(
      collection: string,
      id: string,
      patch: Partial<TDocument>,
    ) {
      const current = await this.get(collection, id);

      if (!current) {
        throw new Error(`Document not found for update: ${collection}/${id}`);
      }

      await this.set(collection, id, shallowMergeDocument(current, patch));
    },

    async query<TDocument extends StorageDocument>(
      collection: string,
      filter?: StorageFilter,
    ) {
      assertStorageFilter(filter);
      if (
        filter &&
        Object.keys(filter).length > 0
      ) {
        const values: SQLiteBindingValue[] = [collection];
        const filterClauses = buildSearchFilter({
          alias: "documents",
          filter,
          values,
        });
        const rows = database
          .query<DocumentRow, SQLiteBindingValue[]>(
            `SELECT json FROM documents
             WHERE collection = ?1 AND ${filterClauses.join(" AND ")}`,
          )
          .all(...values);
        return rows.map((row) => parseJson<TDocument>(row.json));
      }
      const rows = listStatement.all(collection);

      return rows.map((row) => parseJson<TDocument>(row.json));
    },

    async queryPage<TDocument extends StorageDocument>(
      collection: string,
      input: DocumentQueryPageInput,
    ) {
      assertDocumentQueryPageInput(input);
      const values: SQLiteBindingValue[] = [collection];
      const filterClauses = buildSearchFilter({
        alias: "documents",
        filter: input.filter,
        values,
      });
      values.push(input.cursor ?? null);
      const cursorParameter = values.length;
      values.push(input.limit + 1);
      const rows = database
        .query<DocumentPageRow, SQLiteBindingValue[]>(
          `SELECT documents.id, documents.json
           FROM documents
           WHERE documents.collection = ?1
             ${filterClauses.length > 0 ? `AND ${filterClauses.join(" AND ")}` : ""}
             AND (?${cursorParameter} IS NULL OR documents.id > ?${cursorParameter})
           ORDER BY documents.id ASC
           LIMIT ?${values.length}`,
        )
        .all(...values);
      const page = rows.slice(0, input.limit);
      return {
        items: page.map((row) => parseJson<TDocument>(row.json)),
        ...(rows.length > input.limit
          ? { nextCursor: page.at(-1)!.id }
          : {}),
      };
    },

    async searchText<TDocument extends StorageDocument>(
      collection: string,
      input: DocumentTextSearchInput,
    ) {
      assertDocumentTextSearchInput(input);
      const query = buildDocumentSearchQuery(input.query);
      if (query.length === 0) {
        return [];
      }

      const values: SQLiteBindingValue[] = [];
      let sql: string;
      const indexedField = input.field === "text"
        ? input.field
        : input.field === "searchText" && hasSearchTextIndex
          ? input.field
          : null;
      if (hasTextIndex && indexedField) {
        values.push(query, collection);
        const filterClauses = buildSearchFilter({
          alias: "documents",
          filter: input.filter,
          values,
        });
        values.push(input.limit);
        sql = `SELECT documents.id, documents.json, bm25(document_text_fts) AS score
          FROM document_text_fts
          JOIN documents
            ON documents.collection = document_text_fts.collection
           AND documents.id = document_text_fts.id
          WHERE document_text_fts.${indexedField} MATCH ?1
            AND document_text_fts.collection = ?2
            ${filterClauses.length > 0 ? `AND ${filterClauses.join(" AND ")}` : ""}
          ORDER BY score ASC, documents.id ASC
          LIMIT ?${values.length}`;
      } else {
        values.push(collection, `$."${input.field.replaceAll('"', '\\"')}"`);
        const tokens = tokenizeDocumentSearch(input.query);
        const tokenClauses: string[] = [];
        for (const token of tokens) {
          values.push(`%${token}%`);
          tokenClauses.push(
            `lower(CAST(json_extract(documents.json, ?2) AS TEXT)) LIKE ?${values.length}`,
          );
        }
        const filterClauses = buildSearchFilter({
          alias: "documents",
          filter: input.filter,
          values,
        });
        values.push(input.limit);
        sql = `SELECT documents.id, documents.json, 1 AS score
          FROM documents
          WHERE documents.collection = ?1
            AND (${tokenClauses.join(" OR ")})
            ${filterClauses.length > 0 ? `AND ${filterClauses.join(" AND ")}` : ""}
          ORDER BY documents.id ASC
          LIMIT ?${values.length}`;
      }
      return database
        .query<DocumentSearchRow, SQLiteBindingValue[]>(sql)
        .all(...values)
        .map((row) => ({
          document: parseJson<TDocument>(row.json),
          id: row.id,
          score: Math.max(Number.EPSILON, Math.abs(Number(row.score))),
        }));
    },

    async writeBatchIfUnchanged(input: ConditionalDocumentWriteBatch) {
      if (options?.readOnly) {
        throw createReadOnlyMutationError("document");
      }

      return writeBatchIfUnchanged(input);
    },

    async delete(collection, id) {
      runSQLiteImmediateTransaction(database, () => {
        deleteSearchDocument(collection, id);
        deleteStatement.run(collection, id);
      });
    },
  }, path);
}

function createSQLiteScopedStore<TValue>(
  database: Database,
  tableName: "session_buffers" | "session_working_memory" | "session_journals",
  options?: SQLiteStoreOptions,
): CompatibleSessionStateStore<TValue> {
  function snapshot(scope?: MemoryScope): SessionStateSnapshot {
    if (options?.readOnly && !hasTable(database, tableName)) return new Map();
    const rows = scope
      ? database.query<SessionRow & { scope_key: string }, [string, string, string]>(
          `SELECT scope_key, json FROM ${tableName} WHERE scope_key IN (?1, ?2, ?3)`,
        ).all(...sessionScopeKeys(scope))
      : database.query<SessionRow & { scope_key: string }, []>(
          `SELECT scope_key, json FROM ${tableName}`,
        ).all();
    return new Map(rows.map((row) => [row.scope_key, row.json]));
  }

  function mutate<T>(scope: MemoryScope | undefined,
    operation: (state: SessionStateSnapshot) => SessionStatePlan<T>): T {
    if (options?.readOnly) throw createReadOnlyMutationError("session");
    return runSQLiteImmediateTransaction(database, () => {
      const plan = operation(snapshot(scope));
      for (const [key, json] of plan.set) {
        database.query(
          `INSERT INTO ${tableName} (scope_key, json) VALUES (?1, ?2)
           ON CONFLICT(scope_key) DO UPDATE SET json = excluded.json`,
        ).run(key, json);
      }
      for (const key of plan.delete) {
        database.query(`DELETE FROM ${tableName} WHERE scope_key = ?1`).run(key);
      }
      return plan.result;
    });
  }

  return {
    async set(scope, value) {
      mutate(scope, (state) => planSessionSet(state, scope, value));
    },
    async setIfUnchanged(scope, expectedValue, nextValue) {
      return mutate(scope, (state) => planSessionSet(state, scope, nextValue, { value: expectedValue }));
    },
    async get(scope) {
      return readSessionValue<TValue>(snapshot(scope), scope);
    },
    async deleteIfUnchanged(scope, expectedValue) {
      return mutate(scope, (state) => planSessionDelete(state, scope, expectedValue));
    },
    async deleteByScope(scope) {
      return mutate(scope.sessionId === undefined ? undefined : scope,
        (state) => planSessionDeleteByScope(state, scope));
    },
    async listLegacyScopes(kind) {
      return listLegacySessionScopes(snapshot(), kind);
    },
    async recoverLegacyState(scope, legacyKey, expected) {
      return mutate(scope, (state) => planLegacySessionRecovery(state, scope, legacyKey, expected));
    },
  };
}

export function createSQLiteSessionStore(
  path: string,
  options?: SQLiteStoreOptions,
): SessionStore {
  return sessionStoreFromDatabase(createDatabase(path, options), options);
}

function sessionStoreFromDatabase(database: Database, options?: SQLiteStoreOptions): SessionStore {
  if (!options?.readOnly) {
    ensureSessionSchema(database);
  }

  const buffers = createSQLiteScopedStore<SessionBuffer>(
    database,
    "session_buffers",
    options,
  );
  const workingMemory = createSQLiteScopedStore<WorkingMemorySnapshot>(
    database,
    "session_working_memory",
    options,
  );
  const journals = createSQLiteScopedStore<SessionJournal>(
    database,
    "session_journals",
    options,
  );

  return {
    async listLegacyScopes() {
      return (await Promise.all([
        buffers.listLegacyScopes("buffer"),
        workingMemory.listLegacyScopes("working_memory"),
        journals.listLegacyScopes("journal"),
      ])).flat();
    },

    recoverLegacyState(input) {
      switch (input.kind) {
        case "buffer":
          return buffers.recoverLegacyState(input.scope, input.legacyKey, input.expectedValue);
        case "working_memory":
          return workingMemory.recoverLegacyState(input.scope, input.legacyKey, input.expectedValue);
        case "journal":
          return journals.recoverLegacyState(input.scope, input.legacyKey, input.expectedValue);
      }
    },
    saveBuffer(scope, buffer) {
      return buffers.set(scope, buffer);
    },

    saveBufferIfUnchanged(scope, expectedBuffer, nextBuffer) {
      return buffers.setIfUnchanged(scope, expectedBuffer, nextBuffer);
    },

    getBuffer(scope) {
      return buffers.get(scope);
    },

    deleteBufferIfUnchanged(scope, expectedBuffer) {
      return buffers.deleteIfUnchanged(scope, expectedBuffer);
    },

    deleteBuffersByScope(scope) {
      return buffers.deleteByScope(scope);
    },

    saveWorkingMemory(scope, snapshot) {
      return workingMemory.set(scope, snapshot);
    },

    getWorkingMemory(scope) {
      return workingMemory.get(scope);
    },

    deleteWorkingMemoryByScope(scope) {
      return workingMemory.deleteByScope(scope);
    },

    saveJournal(scope, journal) {
      return journals.set(scope, journal);
    },

    getJournal(scope) {
      return journals.get(scope);
    },

    deleteJournalsByScope(scope) {
      return journals.deleteByScope(scope);
    },
  };
}

export function createSQLiteVectorStore(
  path: string,
  options?: SQLiteStoreOptions,
  dependencies?: SQLiteVectorStoreDependencies,
): VectorStore {
  return vectorStoreFromDatabase(createDatabase(path, options), options, dependencies);
}

function vectorStoreFromDatabase(
  database: Database,
  options?: SQLiteStoreOptions,
  dependencies?: SQLiteVectorStoreDependencies,
): VectorStore {
  const runtimeResolution =
    dependencies?.runtimeResolution ?? ensureSQLiteRuntimeResolution();
  const vectorExtensionConfig =
    dependencies?.vectorExtensionConfig ?? runtimeResolution.config.vectorExtension;
  const runtimeDiagnostics: SQLiteRuntimeDiagnostics =
    dependencies?.runtimeResolution?.diagnostics ?? runtimeResolution.diagnostics;
  if (!options?.readOnly) {
    ensureVectorSchema(database);
  }
  if (runtimeDiagnostics.requestedMode === "require" && !runtimeDiagnostics.available) {
    throw new Error(
      runtimeDiagnostics.reason ??
        "SQLite vector acceleration is required but no supported runtime is available.",
    );
  }
  const hasVectorTable = !options?.readOnly || hasTable(database, "vectors");
  const vssTables = new Set<string>();
  let extensionLoadResult: SQLiteExtensionLoadResult | null = null;

  const upsertStatement = options?.readOnly
    ? null
    : database.query(
        `INSERT INTO vectors (
            collection,
            id,
            embedding_json,
            metadata_json,
            content
          ) VALUES (?1, ?2, ?3, ?4, ?5)
          ON CONFLICT(collection, id) DO UPDATE SET
            embedding_json = excluded.embedding_json,
            metadata_json = excluded.metadata_json,
            content = excluded.content`,
      );
  const getStatement = hasVectorTable
    ? database.query<VectorRow, [string, string]>(
        `SELECT id, embedding_json, metadata_json, content
         FROM vectors
         WHERE collection = ?1 AND id = ?2`,
      )
    : null;
  const listStatement = hasVectorTable
    ? database.query<VectorRow, [string]>(
        `SELECT id, embedding_json, metadata_json, content
         FROM vectors
         WHERE collection = ?1`,
      )
    : null;
  const listWithRowIdStatement = hasVectorTable
    ? database.query<SQLiteVectorRowWithRowId, [string]>(
        `SELECT rowid, id, embedding_json, metadata_json, content
         FROM vectors
         WHERE collection = ?1`,
      )
    : null;
  const rowIdentityStatement = hasVectorTable
    ? database.query<SQLiteVectorIdentityRow, [string, string]>(
        `SELECT rowid, embedding_json
         FROM vectors
         WHERE collection = ?1 AND id = ?2`,
      )
    : null;
  const rowByRowIdStatement = hasVectorTable
    ? database.query<
        VectorRow & { rowid: number },
        [string, number]
      >(
        `SELECT rowid, id, embedding_json, metadata_json, content
         FROM vectors
         WHERE collection = ?1 AND rowid = ?2`,
      )
    : null;
  const deleteStatement = options?.readOnly
    ? null
    : database.query(
        `DELETE FROM vectors WHERE collection = ?1 AND id = ?2`,
      );
  const hasIndexStateTable =
    !options?.readOnly || hasTable(database, "vector_index_state");
  const getIndexStateStatement = hasIndexStateTable
    ? database.query<SQLiteVectorIndexStateRow, [string]>(
        `SELECT dirty
         FROM vector_index_state
         WHERE table_name = ?1`,
      )
    : null;
  const markIndexDirtyStatement = options?.readOnly
    ? null
    : database.query(
        `INSERT INTO vector_index_state (table_name, collection, dimension, dirty)
         VALUES (?1, ?2, ?3, 1)
         ON CONFLICT(table_name) DO UPDATE SET
           collection = excluded.collection,
           dimension = excluded.dimension,
           dirty = 1`,
      );
  const markIndexCleanStatement = options?.readOnly
    ? null
    : database.query(
        `INSERT INTO vector_index_state (table_name, collection, dimension, dirty)
         VALUES (?1, ?2, ?3, 0)
         ON CONFLICT(table_name) DO UPDATE SET
           collection = excluded.collection,
           dimension = excluded.dimension,
           dirty = 0`,
      );

  function ensureVectorExtensionLoaded(): SQLiteExtensionLoadResult {
    if (extensionLoadResult) {
      return extensionLoadResult;
    }

    const rawResult = (
      dependencies?.loadVectorExtension ?? loadSQLiteVectorExtension
    )(
      vectorExtensionConfig,
      database,
    );
    extensionLoadResult =
      rawResult &&
      typeof rawResult === "object" &&
      "loaded" in rawResult
        ? rawResult
        : {
            loaded:
              vectorExtensionConfig.mode !== "off" &&
              Boolean(vectorExtensionConfig.paths?.length),
          };

    return extensionLoadResult;
  }

  function hasAcceleratedSQLiteVss(): boolean {
    return (
      vectorExtensionConfig.backend === "sqlite-vss" &&
      ensureVectorExtensionLoaded().loaded
    );
  }

  function markSQLiteVssIndexDirty(
    collection: string,
    dimension: number,
  ): void {
    const tableName = createSQLiteVssTableName(collection, dimension);
    markIndexDirtyStatement!.run(tableName, collection, dimension);
  }

  function markSQLiteVssIndexClean(input: {
    collection: string;
    dimension: number;
    tableName: string;
  }): void {
    markIndexCleanStatement!.run(
      input.tableName,
      input.collection,
      input.dimension,
    );
  }

  function shouldSynchronizeSQLiteVssTable(input: {
    existed: boolean;
    tableName: string;
  }): boolean {
    if (!input.existed) {
      return true;
    }

    const state = getIndexStateStatement!.get(input.tableName);
    return !state || state.dirty !== 0;
  }

  function canUseReadOnlySQLiteVssTable(tableName: string): boolean {
    const state = getIndexStateStatement?.get(tableName);
    return state?.dirty === 0;
  }

  function synchronizeSQLiteVssTable(
    collection: string,
    dimension: number,
    tableName: string,
  ): void {
    const durableRows = listWithRowIdStatement!.all(collection).filter((row) => {
      const embedding = parseJson<number[]>(row.embedding_json);
      return embedding.length === dimension;
    });
    const durableRowIds = new Set(durableRows.map((row) => row.rowid));
    const indexedRows = database
      .query<{ rowid: number }, []>(
        `SELECT rowid FROM ${quoteSQLiteIdentifier(tableName)}`,
      )
      .all();

    for (const row of indexedRows) {
      if (!durableRowIds.has(row.rowid)) {
        executeSQLiteVssDelete(database, tableName, row.rowid);
      }
    }

    for (const row of durableRows) {
      executeSQLiteVssUpsert({
        database,
        embeddingJson: row.embedding_json,
        rowid: row.rowid,
        tableName,
      });
    }

    markSQLiteVssIndexClean({
      collection,
      dimension,
      tableName,
    });
  }

  function ensureSQLiteVssTable(
    collection: string,
    dimension: number,
  ): string | null {
    if (!hasAcceleratedSQLiteVss()) {
      return null;
    }

    const tableName = createSQLiteVssTableName(collection, dimension);
    if (vssTables.has(tableName)) {
      if (options?.readOnly) {
        if (!canUseReadOnlySQLiteVssTable(tableName)) {
          vssTables.delete(tableName);
          return null;
        }
        return tableName;
      }

      if (
        shouldSynchronizeSQLiteVssTable({
          existed: true,
          tableName,
        })
      ) {
        synchronizeSQLiteVssTable(collection, dimension, tableName);
      }
      return tableName;
    }

    if (options?.readOnly) {
      if (!hasTable(database, tableName)) {
        return null;
      }
      if (!canUseReadOnlySQLiteVssTable(tableName)) {
        return null;
      }
      vssTables.add(tableName);
      return tableName;
    }

    const existed = hasTable(database, tableName);
    database.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS ${quoteSQLiteIdentifier(tableName)}
       USING vss0(embedding(${dimension}))`,
    );
    if (
      shouldSynchronizeSQLiteVssTable({
        existed,
        tableName,
      })
    ) {
      synchronizeSQLiteVssTable(collection, dimension, tableName);
    }
    vssTables.add(tableName);
    return tableName;
  }

  function searchSQLiteVectorsWithVss(input: {
    collection: string;
    filter?: StorageFilter;
    queryEmbedding: number[];
    topK: number;
  }): VectorSearchResult[] | null {
    const { collection, filter, queryEmbedding, topK } = input;
    const dimension = queryEmbedding.length;
    const tableName = ensureSQLiteVssTable(collection, dimension);

    if (!tableName) {
      return null;
    }

    const totalRows = listStatement!.all(collection).filter((row) => {
      const embedding = parseJson<number[]>(row.embedding_json);
      return embedding.length === dimension;
    }).length;
    if (totalRows === 0) {
      return [];
    }

    const queryJson = JSON.stringify(queryEmbedding);
    let candidateLimit = Math.min(
      totalRows,
      Math.max(topK, filter ? topK * 4 : topK),
    );

    while (candidateLimit > 0) {
      const candidateRows = database
        .query<SQLiteVssSearchRow, [string, number]>(
          `SELECT rowid, distance
           FROM ${quoteSQLiteIdentifier(tableName)}
           WHERE vss_search(embedding, vss_search_params(json(?1), ?2))`,
        )
        .all(queryJson, candidateLimit);

      const matches: VectorSearchResult[] = [];
      for (const candidate of candidateRows) {
        const row = rowByRowIdStatement!.get(collection, candidate.rowid);
        if (!row) {
          continue;
        }

        const embedding = parseJson<number[]>(row.embedding_json);
        const metadata = parseJson<Record<string, unknown>>(row.metadata_json);
        if (!matchesFilter(metadata, filter)) {
          continue;
        }

        matches.push({
          id: row.id,
          embedding,
          metadata,
          content: row.content,
          score: 1 / (1 + Number(candidate.distance)),
        });
      }

      if (
        !filter ||
        matches.length >= topK ||
        candidateLimit >= totalRows
      ) {
        return matches.slice(0, topK);
      }

      candidateLimit = Math.min(totalRows, candidateLimit * 2);
    }

    return [];
  }

  return {
    async upsert(collection, records) {
      if (options?.readOnly) {
        throw createReadOnlyMutationError("vector");
      }

      const transaction = database.transaction((batched: VectorRecord[]) => {
        const acceleratedSQLiteVss = hasAcceleratedSQLiteVss();
        for (const record of batched) {
          const previousIdentity = rowIdentityStatement!.get(collection, record.id);
          const previousDimension = previousIdentity
            ? parseJson<number[]>(previousIdentity.embedding_json).length
            : null;
          const nextEmbeddingJson = JSON.stringify(record.embedding);

          upsertStatement!.run(
            collection,
            record.id,
            nextEmbeddingJson,
            JSON.stringify(record.metadata),
            record.content,
          );

          if (!acceleratedSQLiteVss) {
            if (
              previousIdentity &&
              previousDimension !== null &&
              previousDimension !== record.embedding.length
            ) {
              markSQLiteVssIndexDirty(collection, previousDimension);
            }
            markSQLiteVssIndexDirty(collection, record.embedding.length);
            continue;
          }

          const nextIdentity = rowIdentityStatement!.get(collection, record.id);
          if (!nextIdentity) {
            continue;
          }

          if (
            previousIdentity &&
            previousDimension !== null &&
            previousDimension !== record.embedding.length
          ) {
            const previousTable = ensureSQLiteVssTable(
              collection,
              previousDimension,
            );
            if (previousTable) {
              executeSQLiteVssDelete(
                database,
                previousTable,
                previousIdentity.rowid,
              );
            }
          }

          const nextTable = ensureSQLiteVssTable(
            collection,
            record.embedding.length,
          );
          if (!nextTable) {
            continue;
          }

          executeSQLiteVssUpsert({
            database,
            embeddingJson: nextEmbeddingJson,
            rowid: nextIdentity.rowid,
            tableName: nextTable,
          });
        }
      });

      // Acquire writer admission before reading vector identity. A deferred
      // read snapshot cannot be upgraded after another connection commits.
      // Empty batches retain their existing non-writing initialization path.
      try {
        if (records.length === 0) {
          transaction(records);
        } else {
          transaction.immediate(records);
        }
      } catch (error) {
        // A rollback may remove tables already remembered by this facade.
        vssTables.clear();
        throw error;
      }
    },

    async get(collection, id) {
      if (!hasVectorTable) {
        return null;
      }

      const row = getStatement!.get(collection, id);
      if (!row) {
        return null;
      }

      return {
        id: row.id,
        embedding: parseJson<number[]>(row.embedding_json),
        metadata: parseJson<Record<string, unknown>>(row.metadata_json),
        content: row.content,
      };
    },

    async search(collection, queryEmbedding, input) {
      if (input.topK <= 0 || queryEmbedding.length === 0) {
        return [];
      }

      if (!hasVectorTable) {
        return [];
      }

      if (
        vectorExtensionConfig.mode !== "off" &&
        vectorExtensionConfig.paths?.length &&
        ensureVectorExtensionLoaded().loaded
      ) {
        try {
          const extensionResults =
            vectorExtensionConfig.backend === "sqlite-vss"
              ? searchSQLiteVectorsWithVss({
                  collection,
                  filter: input.filter,
                  queryEmbedding,
                  topK: input.topK,
                })
              : (
                  dependencies?.runExtensionSearch ??
                  searchSQLiteVectorsWithExtension
                )({
                  collection,
                  config: vectorExtensionConfig,
                  database,
                  filter: input.filter,
                  queryEmbedding,
                  topK: input.topK,
                });

          if (extensionResults !== null) {
            return extensionResults;
          }

          if (vectorExtensionConfig.mode === "require") {
            throw new Error(
              "SQLite vector extension search could not satisfy the current query without durable fallback.",
            );
          }
        } catch (error) {
          if (vectorExtensionConfig.mode === "require") {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(
              `Failed to execute SQLite vector extension search for ${collection}: ${message}`,
            );
          }
        }
      }

      return listStatement!
        .all(collection)
        .map<VectorSearchResult>((row) => {
          const embedding = parseJson<number[]>(row.embedding_json);
          const metadata = parseJson<Record<string, unknown>>(row.metadata_json);
          return {
            id: row.id,
            embedding,
            metadata,
            content: row.content,
            score: scoreDotProduct(embedding, queryEmbedding),
          };
        })
        .filter((record) => matchesFilter(record.metadata, input.filter))
        .sort((left, right) => {
          if (right.score !== left.score) {
            return right.score - left.score;
          }

          return left.id.localeCompare(right.id);
        })
        .slice(0, input.topK);
    },

    async delete(collection, id) {
      if (options?.readOnly) {
        throw createReadOnlyMutationError("vector");
      }

      const transaction = database.transaction(() => {
        const current = rowIdentityStatement!.get(collection, id);
        const acceleratedSQLiteVss = hasAcceleratedSQLiteVss();
        if (
          current &&
          acceleratedSQLiteVss
        ) {
          const dimension = parseJson<number[]>(current.embedding_json).length;
          const tableName = ensureSQLiteVssTable(collection, dimension);
          if (tableName) {
            executeSQLiteVssDelete(database, tableName, current.rowid);
          }
        }

        if (
          current &&
          !acceleratedSQLiteVss
        ) {
          const dimension = parseJson<number[]>(current.embedding_json).length;
          markSQLiteVssIndexDirty(collection, dimension);
        }

        deleteStatement!.run(collection, id);
      });

      try {
        transaction.immediate();
      } catch (error) {
        vssTables.clear();
        throw error;
      }
    },
  };
}
