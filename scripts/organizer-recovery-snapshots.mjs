/**
 * Offline snapshot recovery planning, Node 24 with node:sqlite.
 *
 * loadDump(bytes) returns a new in-memory database. Close it after use.
 * planSnapshotRecovery(sqliteReader(backupDb), sqliteReader(currentDb),
 *   { includeSql: false, batchSize: 4 }) returns batches[].items.
 * Each item contains snapshot (all original columns), parents (table, columns,
 * values and SHA-256 of the JSON array in column order), uniqueKeys and
 * articleAbsent. The writer must recheck these guards and tombstones atomically
 * with each insert, reject collisions, and skip only an identical snapshot.
 *
 * Default batches also contain rows with sql and params for one prepared
 * statement per snapshot. A valid statement inserts one row or skips an exact
 * existing row. A changed parent or collision fails the statement. No statement
 * is executed by the planner. CLI --out creates a new local directory with
 * rows.jsonl and manifest.json. The CLI defaults to a summary on stdout.
 *
 * Batch line numbers are one based and inclusive. Query hashes cover UTF-8
 * JSONL including newlines. Checkpoint hashes chain SHA-256 of the previous
 * checkpoint hex string plus the next batch's snapshot hash. Supply a prior
 * manifest with --checkpoint to verify its completed prefix against a new dump.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, openSync, closeSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync, constants as sqlite } from 'node:sqlite';

const T = {
  series: 'article_organizer_series', records: 'article_organizer_records',
  evidence: 'article_organizer_evidence', snapshots: 'article_organizer_evidence_snapshots',
  tombstones: 'article_organizer_tombstones', articles: 'articles',
  sources: 'sources', columns: 'source_columns',
};
const SNAPSHOT_COLUMNS = [
  'id', 'record_id', 'source_id', 'column_id', 'issue_key', 'issue_no', 'issue_epoch', 'issue_year',
  'article_id', 'source_article_id', 'source_url', 'author', 'raw_title', 'body_fragment',
  'pick_text', 'numbers_json', 'direction', 'evidence_hash', 'raw_article_deleted', 'captured_at',
];
const TABLES = Object.values(T);
const REQUIRED = {
  [T.series]: ['id', 'source_id', 'column_id', 'series_key'],
  [T.records]: ['id', 'series_id', 'issue_key', 'issue_no', 'issue_epoch', 'issue_year'],
  [T.evidence]: ['id', 'record_id', 'article_id', 'evidence_hash'],
  [T.snapshots]: ['id', 'record_id'],
  [T.tombstones]: ['series_key'],
  [T.articles]: ['id', 'source_id', 'source_column_id', 'source_article_id', 'source_url', 'is_deleted'],
  [T.sources]: ['id', 'source_key'],
  [T.columns]: ['id', 'source_id', 'column_key'],
};
const hash = (value) => createHash('sha256').update(value).digest('hex');
const json = (value) => JSON.stringify(value);
const quoteId = (name) => `"${name.replaceAll('"', '""')}"`;
const key = (...parts) => json(parts);
const fail = (message) => { throw new Error(message); };
const id = (value, name) => {
  if (!Number.isSafeInteger(value) || value < 1) fail(`Invalid ${name}`);
  return value;
};

// Split SQLite dump statements without interpreting semicolons in quoted data.
function* statements(text) {
  let start = 0, quote = '', comment = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i], n = text[i + 1];
    if (comment === 'line') { if (c === '\n') comment = ''; continue; }
    if (comment === 'block') { if (c === '*' && n === '/') { comment = ''; i++; } continue; }
    if (quote) {
      if (c === quote) {
        if (quote !== ']' && n === quote) i++;
        else quote = '';
      }
      continue;
    }
    if (c === '-' && n === '-') { comment = 'line'; i++; continue; }
    if (c === '/' && n === '*') { comment = 'block'; i++; continue; }
    if (c === "'" || c === '"' || c === '`' || c === '[') { quote = c === '[' ? ']' : c; continue; }
    if (c === ';') {
      const candidate = text.slice(start, i + 1).trim();
      if (/^CREATE\s+TRIGGER\b/i.test(candidate) && !/\n\s*END\s*;$/i.test(candidate)) continue;
      yield candidate; start = i + 1;
    }
  }
  if (quote || comment === 'block' || text.slice(start).trim()) fail('Incomplete SQL dump');
}

/** Load only the required tables into a new in-memory SQLite database. */
export function loadDump(bytes) {
  const db = new DatabaseSync(':memory:', { allowExtension: false, enableForeignKeyConstraints: false });
  const allowed = new Set(TABLES), created = new Set();
  const permittedFunctions = new Set(['length', 'typeof', 'coalesce', 'ifnull', 'nullif', 'datetime', 'date', 'time', 'strftime', 'json_valid', 'replace', 'char']);
  let activeTable = '';
  db.setAuthorizer((action, a, b) => {
    if (action === sqlite.SQLITE_CREATE_TABLE && (a === activeTable || a === 'sqlite_sequence')) return sqlite.SQLITE_OK;
    if (action === sqlite.SQLITE_CREATE_INDEX && a?.startsWith('sqlite_autoindex_') && b === activeTable) return sqlite.SQLITE_OK;
    if (action === sqlite.SQLITE_INSERT && (a === activeTable || a === 'sqlite_master' || a === 'sqlite_schema')) return sqlite.SQLITE_OK;
    if (action === sqlite.SQLITE_UPDATE && (a === 'sqlite_master' || a === 'sqlite_schema')) return sqlite.SQLITE_OK;
    if (action === sqlite.SQLITE_READ && (a === activeTable || a === 'sqlite_master' || a === 'sqlite_schema')) return sqlite.SQLITE_OK;
    if (action === sqlite.SQLITE_FUNCTION && permittedFunctions.has(String(b).toLowerCase())) return sqlite.SQLITE_OK;
    return sqlite.SQLITE_DENY;
  });
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(bytes)).replace(/^\uFEFF/, '');
    for (const statement of statements(text)) {
      if (!statement) continue;
      const match = /^(CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|INSERT\s+INTO)\s+(?:"([^"]+)"|([a-z_][\w]*))(?=\s|\()/i.exec(statement);
      if (!match) {
        if (/^(?:PRAGMA\s+defer_foreign_keys\s*=\s*TRUE|BEGIN\s+TRANSACTION|COMMIT(?:\s+TRANSACTION)?|BEGIN|CREATE\s+(?:UNIQUE\s+)?INDEX\b|CREATE\s+(?:TRIGGER|VIEW)\b|DELETE\s+FROM\s+"?sqlite_sequence"?\b)/i.test(statement)) continue;
        fail(`Unsupported SQL dump statement (${statement.match(/^[a-z_]+(?:\s+[a-z_]+){0,2}/i)?.[0] ?? 'non-keyword'})`);
      }
      const table = match[2] ?? match[3];
      if (!allowed.has(table)) continue;
      const isCreate = /^CREATE/i.test(match[1]);
      if (isCreate) {
        if (created.has(table) || !/^\s*\(/.test(statement.slice(match[0].length))) fail(`Invalid table definition: ${table}`);
      } else if (!created.has(table) || !/^\s*\([^)]*\)\s*VALUES\s*\(/i.test(statement.slice(match[0].length))) {
        fail(`Invalid insert: ${table}`);
      }
      activeTable = table;
      db.exec(statement);
      if (isCreate) created.add(table);
    }
    db.setAuthorizer(null);
    for (const table of TABLES) if (!created.has(table)) fail(`Missing dump table: ${table}`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Read-only adapter contract: all(sql, parameters) returns an array of rows. */
export function sqliteReader(db) {
  return { all: (sql, parameters = []) => db.prepare(sql).all(...parameters) };
}

function readTable(reader, table) {
  const info = reader.all(`PRAGMA table_info(${quoteId(table)})`);
  const columns = info.map((row) => row.name);
  if (!columns.length) fail(`Missing table: ${table}`);
  for (const column of REQUIRED[table]) if (!columns.includes(column)) fail(`Missing column: ${table}.${column}`);
  if (table === T.snapshots && (!info.find((c) => c.name === 'record_id')?.notnull ||
      info.find((c) => c.name === 'id')?.pk !== 1)) fail('Unsafe snapshot constraints');
  const rows = reader.all(`SELECT * FROM ${quoteId(table)} ORDER BY ${table === T.tombstones ? 'series_key' : 'id'}`);
  return { columns, rows };
}
function index(rows, getKey) {
  const map = new Map();
  for (const row of rows) {
    const k = getKey(row), group = map.get(k) ?? [];
    group.push(row); map.set(k, group);
  }
  return map;
}
function one(map, k, label) {
  const rows = map.get(k) ?? [];
  if (rows.length !== 1) fail(`${label}: expected one row, found ${rows.length}`);
  return rows[0];
}
const rowHash = (columns, row) => hash(json(columns.map((column) => row[column])));
const sqlValue = (v) => {
  if (v === null) return 'NULL';
  if (typeof v === 'number' && Number.isSafeInteger(v)) return String(v);
  if (typeof v === 'string') {
    if (v.includes('\0')) return `CAST(X'${Buffer.from(v).toString('hex')}' AS TEXT)`;
    return `'${v.replaceAll("'", "''")}'`;
  }
  return fail('Unsupported SQLite value');
};
const predicate = (row, columns) => columns.map((c) => `${quoteId(c)} IS ${sqlValue(row[c])}`).join(' AND ');

function prepareTables(reader) {
  return Object.fromEntries(TABLES.map((table) => [table, readTable(reader, table)]));
}
function indexes(tables) {
  const byId = (table) => index(tables[table].rows, (r) => r.id);
  return {
    ids: Object.fromEntries(TABLES.filter((t) => t !== T.tombstones).map((t) => [t, byId(t)])),
    series: index(tables[T.series].rows, (r) => key(r.source_id, r.column_id, r.series_key)),
    records: index(tables[T.records].rows, (r) => key(r.series_id, r.issue_key)),
    evidence: index(tables[T.evidence].rows, (r) => key(r.record_id, r.evidence_hash)),
    snapshots: index(tables[T.snapshots].rows, (r) => key(r.record_id, r.evidence_hash)),
    tombstones: index(tables[T.tombstones].rows, (r) => r.series_key),
  };
}
function sameRow(a, b, columns, label) {
  if (rowHash(columns, a) !== rowHash(columns, b)) fail(`${label}: row hash mismatch`);
}
function sameIdentity(a, b, columns, label) {
  for (const c of columns) if (a[c] !== b[c]) fail(`${label}: ${c} mismatch`);
}

/** Build a dry-run plan using two read-only adapters. Any unsafe row blocks the plan. */
export function planSnapshotRecovery(backupReader, currentReader, options = {}) {
  const batchSize = options.batchSize ?? 4;
  if (options.includeSql !== undefined && typeof options.includeSql !== 'boolean') fail('includeSql must be boolean');
  const includeSql = options.includeSql !== false;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 4) fail('batchSize must be 1..4');
  const normalizeScope = (values, label) => [...new Set((values ?? []).map((v) => id(v, label)))].sort((a, b) => a - b);
  const recordIds = normalizeScope(options.recordIds, 'record ID');
  const seriesIds = normalizeScope(options.seriesIds, 'series ID');
  const before = prepareTables(backupReader), now = prepareTables(currentReader);
  for (const table of [T.series, T.records, T.evidence, T.snapshots]) {
    if (json(before[table].columns) !== json(now[table].columns)) fail(`Schema mismatch: ${table}`);
  }
  if (json(before[T.snapshots].columns) !== json(SNAPSHOT_COLUMNS)) fail('Unexpected snapshot columns');
  const b = indexes(before), n = indexes(now);
  const selected = before[T.snapshots].rows.filter((s) => {
    if (!recordIds.length && !seriesIds.length) return true;
    const record = one(b.ids[T.records], s.record_id, 'Backup record');
    return recordIds.includes(s.record_id) || seriesIds.includes(record.series_id);
  });
  if (recordIds.length || seriesIds.length) {
    const foundRecords = new Set(selected.map((s) => s.record_id));
    const foundSeries = new Set(selected.map((s) => one(b.ids[T.records], s.record_id, 'Backup record').series_id));
    for (const r of recordIds) if (!foundRecords.has(r)) fail(`No backup snapshots for record ${r}`);
    for (const s of seriesIds) if (!foundSeries.has(s)) fail(`No backup snapshots for series ${s}`);
  }
  if (!selected.length) fail('No backup snapshots selected');
  const checked = [], parentDigests = new Map();
  let existing = 0, deleted = 0;
  for (const s of selected) {
    id(s.id, 'snapshot ID'); id(s.record_id, 'record ID');
    if (typeof s.evidence_hash !== 'string' || !s.evidence_hash.length) fail(`Snapshot ${s.id}: empty evidence hash`);
    if (![0, 1].includes(s.raw_article_deleted)) fail(`Snapshot ${s.id}: invalid deletion flag`);
    const br = one(b.ids[T.records], s.record_id, 'Backup record');
    const bs = one(b.ids[T.series], br.series_id, 'Backup series');
    const be = one(b.evidence, key(s.record_id, s.evidence_hash), 'Backup evidence key');
    if (one(b.snapshots, key(s.record_id, s.evidence_hash), 'Backup snapshot key').id !== s.id) fail('Backup snapshot collision');
    sameIdentity(s, br, ['issue_key', 'issue_no', 'issue_epoch', 'issue_year'], `Snapshot ${s.id} issue`);
    sameIdentity(s, bs, ['source_id', 'column_id'], `Snapshot ${s.id} series`);
    if (be.article_id !== s.article_id && !(s.raw_article_deleted === 1 && be.article_id === null)) fail(`Snapshot ${s.id}: evidence article mismatch`);
    if ((n.tombstones.get(bs.series_key) ?? []).length) fail(`Series ${bs.id}: deleted by tombstone`);
    const ns = one(n.ids[T.series], bs.id, 'Current series');
    const nr = one(n.ids[T.records], br.id, 'Current record');
    const ne = one(n.ids[T.evidence], be.id, 'Current evidence');
    if (one(b.series, key(bs.source_id, bs.column_id, bs.series_key), 'Backup series key').id !== bs.id ||
        one(b.records, key(br.series_id, br.issue_key), 'Backup record key').id !== br.id ||
        one(n.series, key(bs.source_id, bs.column_id, bs.series_key), 'Current series key').id !== bs.id ||
        one(n.records, key(br.series_id, br.issue_key), 'Current record key').id !== br.id ||
        one(n.evidence, key(s.record_id, s.evidence_hash), 'Current evidence key').id !== be.id) fail(`Snapshot ${s.id}: natural key collision`);
    for (const [table, oldRow, newRow] of [[T.series, bs, ns], [T.records, br, nr], [T.evidence, be, ne]]) {
      sameRow(oldRow, newRow, before[table].columns, `${table} ${oldRow.id}`);
      parentDigests.set(key(table, oldRow.id), rowHash(before[table].columns, oldRow));
    }
    const source = one(b.ids[T.sources], bs.source_id, 'Backup source');
    const currentSource = one(n.ids[T.sources], bs.source_id, 'Current source');
    sameIdentity(source, currentSource, ['source_key'], 'Source identity');
    const column = one(b.ids[T.columns], bs.column_id, 'Backup column');
    const currentColumn = one(n.ids[T.columns], bs.column_id, 'Current column');
    sameIdentity(column, currentColumn, ['source_id', 'column_key'], 'Column identity');
    if (column.source_id !== source.id) fail('Column source mismatch');
    for (const tables of [before, now]) {
      if (tables[T.sources].rows.filter((r) => r.source_key === source.source_key).length !== 1 ||
          tables[T.columns].rows.filter((r) => r.source_id === column.source_id && r.column_key === column.column_key).length !== 1) {
        fail('Source or column natural key collision');
      }
    }
    parentDigests.set(key(T.sources, source.id), rowHash(['id', 'source_key'], source));
    parentDigests.set(key(T.columns, column.id), rowHash(['id', 'source_id', 'column_key'], column));
    let articleGuard = null;
    if (s.article_id !== null) {
      id(s.article_id, 'article ID');
      const oldArticle = (b.ids[T.articles].get(s.article_id) ?? [])[0];
      const currentArticle = (n.ids[T.articles].get(s.article_id) ?? [])[0];
      if (!oldArticle && s.raw_article_deleted !== 1) fail(`Snapshot ${s.id}: missing backup article`);
      if (!currentArticle && s.raw_article_deleted !== 1) fail(`Snapshot ${s.id}: missing current article`);
      if (currentArticle && !oldArticle) fail(`Snapshot ${s.id}: reused article ID`);
      if (currentArticle && oldArticle) {
        const identity = ['source_id', 'source_column_id', 'source_article_id', 'source_url', 'is_deleted'];
        sameIdentity(oldArticle, currentArticle, identity, `Article ${s.article_id}`);
        if (currentArticle.source_id !== s.source_id || currentArticle.source_column_id !== s.column_id ||
            (s.source_article_id !== null && currentArticle.source_article_id !== s.source_article_id) ||
            (s.raw_article_deleted === 0 && currentArticle.is_deleted !== 0)) fail(`Snapshot ${s.id}: article ownership or deletion mismatch`);
        articleGuard = { row: currentArticle, columns: ['id', ...identity] };
        parentDigests.set(key(T.articles, s.article_id), rowHash(articleGuard.columns, currentArticle));
      }
    } else if (s.raw_article_deleted !== 1) fail(`Snapshot ${s.id}: missing article identity`);
    const byId = n.ids[T.snapshots].get(s.id) ?? [];
    const byKey = n.snapshots.get(key(s.record_id, s.evidence_hash)) ?? [];
    if (byId.length || byKey.length) {
      if (byId.length !== 1 || byKey.length !== 1 || byId[0].id !== byKey[0].id) fail(`Snapshot ${s.id}: ID or natural key collision`);
      sameRow(s, byId[0], SNAPSHOT_COLUMNS, `Snapshot ${s.id}`);
      existing++;
    }
    if (s.raw_article_deleted) deleted++;
    const guards = [
      [T.series, bs, before[T.series].columns], [T.records, br, before[T.records].columns],
      [T.evidence, be, before[T.evidence].columns], [T.sources, source, ['id', 'source_key']],
      [T.columns, column, ['id', 'source_id', 'column_key']],
    ];
    if (articleGuard) guards.push([T.articles, articleGuard.row, articleGuard.columns]);
    const uniqueKeys = [
      [T.series, { source_id: bs.source_id, column_id: bs.column_id, series_key: bs.series_key }],
      [T.records, { series_id: br.series_id, issue_key: br.issue_key }],
      [T.evidence, { record_id: be.record_id, evidence_hash: be.evidence_hash }],
      [T.sources, { source_key: source.source_key }],
      [T.columns, { source_id: column.source_id, column_key: column.column_key }],
    ];
    checked.push({ row: s, guards, uniqueKeys, articleAbsent: s.article_id !== null && !articleGuard });
  }
  const parentHash = hash(json([...parentDigests.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
  const batches = [];
  let completedBatchCount = 0, prefix = '';
  const currentIds = new Set(now[T.snapshots].rows.map((s) => s.id));
  for (let start = 0; start < checked.length; start += batchSize) {
    const items = checked.slice(start, start + batchSize);
    const batchHash = hash(json(items.map(({ row }) => SNAPSHOT_COLUMNS.map((c) => row[c]))));
    prefix = hash(prefix + batchHash);
    const present = items.filter(({ row }) => currentIds.has(row.id)).length;
    const index = batches.length;
    if (index === completedBatchCount && present === items.length) completedBatchCount++;
    const validatedItems = items.map(({ row, guards, uniqueKeys, articleAbsent }) => ({
      snapshot: Object.fromEntries(SNAPSHOT_COLUMNS.map((c) => [c, row[c]])),
      parents: guards.map(([table, r, columns]) => ({
        table, columns, values: Object.fromEntries(columns.map((c) => [c, r[c]])), sha256: rowHash(columns, r),
      })),
      uniqueKeys: uniqueKeys.map(([table, values]) => ({ table, values })),
      articleAbsent,
    }));
    const itemsSha256 = hash(json(validatedItems));
    const rows = includeSql ? items.map(recoveryQuery) : undefined;
    const querySha256 = rows ? hash(rows.map((row) => `${json(row)}\n`).join('')) : undefined;
    batches.push({ index, firstId: items[0].row.id, lastId: items.at(-1).row.id, count: items.length,
      startLine: start + 1, endLine: start + items.length, existing: present,
      sha256: batchHash, itemsSha256, ...(rows ? { querySha256, rows } : {}),
      checkpointSha256: prefix, items: validatedItems });
  }
  const scope = { recordIds, seriesIds };
  const planSha256 = hash(json({ version: 1, scope, batchSize, parentHash,
    batches: batches.map((b) => [b.sha256, b.itemsSha256]) }));
  if (options.checkpoint) {
    const cp = options.checkpoint;
    if (cp.version !== 1 || cp.planSha256 !== planSha256 || !Number.isInteger(cp.completedBatchCount) ||
        cp.completedBatchCount < 0 || cp.completedBatchCount > completedBatchCount ||
        cp.checkpointSha256 !== (cp.completedBatchCount ? batches[cp.completedBatchCount - 1].checkpointSha256 : '')) {
      fail('Checkpoint does not match the plan or verified current rows');
    }
  }
  return { version: 1, mode: 'dry-run', scope, batchSize, parentHash, planSha256,
    selected: checked.length, existing, pending: checked.length - existing, deletedSnapshots: deleted,
    completedBatchCount, checkpointSha256: completedBatchCount ? batches[completedBatchCount - 1].checkpointSha256 : '', batches };
}

// One D1 prepared statement per row. A changed parent or collision produces a
// NOT NULL violation. Only an exact existing row with valid parents is skipped.
function recoveryQuery({ row, guards, uniqueKeys, articleAbsent }) {
  const conditions = guards.map(([table, r, cols]) => `EXISTS (SELECT 1 FROM ${quoteId(table)} WHERE ${predicate(r, cols)})`);
  for (const [table, values] of uniqueKeys) {
    conditions.push(`(SELECT COUNT(*) FROM ${quoteId(table)} WHERE ${predicate(values, Object.keys(values))}) = 1`);
  }
  conditions.push(`NOT EXISTS (SELECT 1 FROM ${quoteId(T.tombstones)} WHERE series_key = ${sqlValue(guards[0][1].series_key)})`);
  if (articleAbsent) conditions.push(`NOT EXISTS (SELECT 1 FROM ${quoteId(T.articles)} WHERE id = ${sqlValue(row.article_id)})`);
  const exact = predicate(row, SNAPSHOT_COLUMNS);
  const collision = `id = ${sqlValue(row.id)} OR (record_id = ${sqlValue(row.record_id)} AND evidence_hash = ${sqlValue(row.evidence_hash)})`;
  const values = SNAPSHOT_COLUMNS.map((c) => c === 'record_id'
    ? 'CASE WHEN (SELECT valid FROM recovery_guard) = 1 AND (SELECT collisions FROM recovery_match) = 0 THEN ? ELSE NULL END' : '?');
  const sql = `WITH recovery_guard AS (SELECT CASE WHEN ${conditions.join(' AND ')} THEN 1 ELSE 0 END AS valid),\n` +
    `recovery_match AS (SELECT COUNT(*) AS collisions, COALESCE(SUM(CASE WHEN ${exact} THEN 1 ELSE 0 END),0) AS matches FROM ${quoteId(T.snapshots)} WHERE ${collision})\n` +
    `INSERT INTO ${quoteId(T.snapshots)} (${SNAPSHOT_COLUMNS.map(quoteId).join(',')})\nSELECT ${values.join(',')}\n` +
    'WHERE NOT ((SELECT valid FROM recovery_guard) = 1 AND (SELECT collisions FROM recovery_match) = 1 AND (SELECT matches FROM recovery_match) = 1);';
  if (Buffer.byteLength(sql) > 100_000 || SNAPSHOT_COLUMNS.some((c) => typeof row[c] === 'string' && Buffer.byteLength(row[c]) > 2_000_000)) {
    fail(`Snapshot ${row.id}: exceeds D1 statement or value size limit`);
  }
  return { snapshotId: row.id, recordId: row.record_id, evidenceHash: row.evidence_hash, sql,
    params: SNAPSHOT_COLUMNS.map((c) => row[c]) };
}

function manifest(plan, backupSha256, currentSha256) {
  const digest = createHash('sha256');
  for (const batch of plan.batches) for (const row of batch.rows) digest.update(`${json(row)}\n`);
  return { ...plan, backupSha256, currentSha256, rowsFile: 'rows.jsonl', rowsSha256: digest.digest('hex'),
    batches: plan.batches.map(({ rows, items, ...batch }) => batch) };
}
function localPath(value, label) {
  if (!value || /^(?:[a-z]+:\/\/|\\\\|\/\/)/i.test(value)) fail(`Expected local ${label} path`);
  return resolve(value);
}
function main(args) {
  const values = {}, recordIds = [], seriesIds = [];
  const allowed = new Set(['--backup', '--current', '--backup-sha256', '--current-sha256', '--batch-size', '--out', '--checkpoint', '--record-id', '--series-id']);
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i], value = args[i + 1];
    if (!allowed.has(flag) || !value || value.startsWith('--')) fail(`Invalid argument: ${flag}`);
    if (flag === '--record-id') recordIds.push(id(Number(value), 'record ID'));
    else if (flag === '--series-id') seriesIds.push(id(Number(value), 'series ID'));
    else { if (values[flag]) fail(`Duplicate argument: ${flag}`); values[flag] = value; }
  }
  const readVerified = (flag, shaFlag) => {
    const expected = values[shaFlag];
    if (!expected || !/^[a-f\d]{64}$/i.test(expected)) fail(`Required SHA-256: ${shaFlag}`);
    const bytes = readFileSync(localPath(values[flag], flag));
    if (hash(bytes) !== expected.toLowerCase()) fail(`SHA-256 mismatch: ${flag}`);
    return bytes;
  };
  const backup = readVerified('--backup', '--backup-sha256');
  const current = readVerified('--current', '--current-sha256');
  let b, c;
  try {
    b = loadDump(backup); c = loadDump(current);
    const checkpoint = values['--checkpoint'] ? JSON.parse(readFileSync(localPath(values['--checkpoint'], 'checkpoint'), 'utf8')) : undefined;
    const plan = planSnapshotRecovery(sqliteReader(b), sqliteReader(c), { recordIds, seriesIds,
      batchSize: values['--batch-size'] ? Number(values['--batch-size']) : 4, checkpoint });
    const result = manifest(plan, hash(backup), hash(current));
    if (values['--out']) {
      const out = localPath(values['--out'], 'output');
      mkdirSync(out); // Refuse to reuse or overwrite an existing directory.
      const fd = openSync(join(out, result.rowsFile), 'wx');
      try {
        for (const batch of plan.batches) writeFileSync(fd, batch.rows.map((row) => `${json(row)}\n`).join(''));
      } finally { closeSync(fd); }
      writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
    }
    const { batches, ...summary } = result;
    process.stdout.write(`${JSON.stringify({ ...summary, batchCount: batches.length }, null, 2)}\n`);
  } finally { b?.close(); c?.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`Recovery planning blocked: ${error.message}\n`); process.exitCode = 1; }
}
