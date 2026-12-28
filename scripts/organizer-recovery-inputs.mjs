import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { constants, DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';

// These hashes identify the reviewed Preview exports. The CLI accepts no hash overrides.
export const BACKUP_SHA256 = '0187373D9D159EBF2854CC8000A9C0C3E043CB7EE1390D4147EF6F1A44BCC3AC';
export const CURRENT_SHA256 = 'F2FAF854F36ABDF427AF83998B0F37749A8C8EB4C907C7811935BD4AA33B7051';

const COLUMNS = {
  articles: [
    'id', 'lottery_id', 'source_id', 'category_id', 'archive_date', 'issue_no',
    'source_article_id', 'title', 'body_html', 'body_text', 'source_url',
    'published_at', 'collected_at', 'updated_at', 'content_hash', 'review_status',
    'is_prediction', 'is_deleted', 'source_column_id',
  ],
  article_organizer_inputs: [
    'article_id', 'source_id', 'column_id', 'issue_no', 'content_hash', 'series_key',
    'is_comment', 'is_pure_image', 'is_eligible', 'updated_checkpoint_at',
    'issue_key', 'issue_epoch', 'issue_year',
  ],
};
const TARGET_KEYS = new Set(['360', '361']);

function quoteIdentifier(value) {
  return '"' + value.replaceAll('"', '""') + '"';
}

// Only the two tables needed for this repair are loaded into an in-memory database.
// The exports use one INSERT per line. Reject an unexpected layout instead of
// executing the full dump, which can contain unrelated DDL and triggers.
export function loadVerifiedDump(path, expectedSha256) {
  if (!/^[A-F0-9]{64}$/.test(expectedSha256)) throw new Error('Expected a SHA-256 pin');
  const bytes = readFileSync(path);
  const actual = createHash('sha256').update(bytes).digest('hex').toUpperCase();
  if (actual !== expectedSha256) throw new Error('Backup SHA-256 mismatch for ' + path);
  const db = new DatabaseSync(':memory:');
  try {
    for (const [table, columns] of Object.entries(COLUMNS)) {
      db.exec('CREATE TABLE ' + quoteIdentifier(table) + '(' +
        columns.map((column, index) => quoteIdentifier(column) +
          (index === 0 ? ' INTEGER PRIMARY KEY' : '')).join(',') + ')');
    }
    let target = '';
    db.setAuthorizer((action, arg1, arg2) => {
      if (action === constants.SQLITE_INSERT && arg1 === target) return constants.SQLITE_OK;
      if (action === constants.SQLITE_SELECT) return constants.SQLITE_OK;
      if (action === constants.SQLITE_FUNCTION && ['replace', 'char'].includes(arg2)) return constants.SQLITE_OK;
      return constants.SQLITE_DENY;
    });
    const counts = { articles: 0, article_organizer_inputs: 0 };
    for (const line of bytes.toString('utf8').split(/\r?\n/)) {
      const match = /^INSERT INTO "(articles|article_organizer_inputs)"\s*\(([^)]*)\) VALUES\(/.exec(line);
      if (!match) {
        if (/^\s*INSERT\s+(?:OR\s+\w+\s+)?INTO\s+["\x60\[]?(?:articles|article_organizer_inputs)\b/i.test(line)) {
          throw new Error('Unsupported INSERT layout');
        }
        continue;
      }
      target = match[1];
      const expected = COLUMNS[target].map(quoteIdentifier).join(',');
      if (match[2] !== expected || !line.endsWith(';')) throw new Error('Unexpected columns or incomplete INSERT for ' + target);
      db.prepare(line).run();
      counts[target]++;
    }
    db.setAuthorizer(null);
    if (!counts.articles || !counts.article_organizer_inputs) throw new Error('Required table data missing');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function readTable(db, table) {
  const columns = COLUMNS[table];
  // Some Node SQLite versions read TEXT through a NUL-terminated interface.
  // Read its bytes instead so guarded predicates retain the complete value.
  const encoding = db.prepare('PRAGMA encoding').get()?.encoding;
  if (encoding !== 'UTF-8') throw new Error('Expected UTF-8 SQLite database');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const projections = columns.flatMap((column, index) => {
    const name = quoteIdentifier(column);
    return ['typeof(' + name + ') AS "__type_' + index + '"',
      "CASE WHEN typeof(" + name + ")='text' THEN CAST(" + name + ' AS BLOB) ELSE ' + name + ' END AS ' + name];
  });
  const rows = db.prepare('SELECT ' + projections.join(',') +
    ' FROM ' + quoteIdentifier(table) + ' ORDER BY ' + quoteIdentifier(columns[0])).all();
  const result = new Map();
  for (const raw of rows) {
    const row = {};
    for (const [index, column] of columns.entries()) {
      const type = raw['__type_' + index];
      if (type === 'blob') throw new Error('Unexpected BLOB in ' + table + '.' + column);
      row[column] = type === 'text' ? decoder.decode(raw[column]) : raw[column];
    }
    const id = row[columns[0]];
    if (!Number.isSafeInteger(id) || id <= 0 || result.has(id)) throw new Error('Invalid or duplicate ID in ' + table);
    result.set(id, row);
  }
  return result;
}

function sameFields(left, right, columns) {
  return columns.every((column) => left[column] === right[column]);
}

function validIdentity(input, article) {
  return article.is_deleted === 0 &&
    typeof article.source_article_id === 'string' && article.source_article_id.length > 0 &&
    typeof input.content_hash === 'string' && input.content_hash.length > 0 &&
    Number.isSafeInteger(input.issue_no) && input.issue_no > 0 &&
    Number.isSafeInteger(input.source_id) && input.source_id > 0 &&
    Number.isSafeInteger(input.column_id) && input.column_id > 0 &&
    input.article_id === article.id &&
    input.source_id === article.source_id &&
    input.column_id === article.source_column_id &&
    input.issue_no === article.issue_no &&
    input.content_hash === article.content_hash;
}

// The historical key is copied verbatim. No year or epoch is derived.
export function buildRecoveryPlan(backupDb, currentDb) {
  const oldInputs = readTable(backupDb, 'article_organizer_inputs');
  const currentInputs = readTable(currentDb, 'article_organizer_inputs');
  const oldArticles = readTable(backupDb, 'articles');
  const currentArticles = readTable(currentDb, 'articles');
  const repairs = [];
  const skipped = [];
  const byKey = {};
  const skippedByReason = {};
  const inputFields = COLUMNS.article_organizer_inputs.filter((field) => field !== 'issue_key');

  function skip(id, reason) {
    skipped.push({ articleId: id, reason });
    skippedByReason[reason] = (skippedByReason[reason] ?? 0) + 1;
  }

  for (const [id, oldInput] of oldInputs) {
    const key = oldInput.issue_key;
    if (key === null) { skip(id, 'backup_key_null'); continue; }
    if (!TARGET_KEYS.has(key) || !Number.isSafeInteger(oldInput.issue_no) || key !== String(oldInput.issue_no)) {
      skip(id, 'outside_scope'); continue;
    }
    const input = currentInputs.get(id);
    if (!input) { skip(id, 'input_missing'); continue; }
    if (input.issue_key !== null) {
      skip(id, input.issue_key === key ? 'already_restored' : 'current_key_conflict'); continue;
    }
    if (!sameFields(oldInput, input, inputFields)) { skip(id, 'input_changed'); continue; }
    const oldArticle = oldArticles.get(id);
    const article = currentArticles.get(id);
    if (!oldArticle || !article) { skip(id, 'article_missing'); continue; }
    if (oldArticle.is_deleted !== 0 || article.is_deleted !== 0) { skip(id, 'article_deleted'); continue; }
    if (!validIdentity(oldInput, oldArticle) || !validIdentity(input, article)) {
      skip(id, 'article_identity_mismatch'); continue;
    }
    if (!sameFields(oldArticle, article, COLUMNS.articles)) { skip(id, 'article_changed'); continue; }
    repairs.push({ articleId: id, issueKey: key, input, article });
    byKey[key] = (byKey[key] ?? 0) + 1;
  }
  return {
    repairs,
    skipped,
    summary: { backupInputs: oldInputs.size, currentInputs: currentInputs.size, repairCount: repairs.length, byKey, skippedByReason },
  };
}

function sqlValue(value) {
  if (value === null) return 'NULL';
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string') {
    if (value.includes('\0')) return "CAST(X'" + Buffer.from(value, 'utf8').toString('hex') + "' AS TEXT)";
    return "'" + value.replaceAll("'", "''") + "'";
  }
  throw new Error('Unsupported SQLite value');
}

// The JSONL checksum covers the exact UTF-8 repair lines, including each LF.
// Pinning it also lets the consumer reject a modified plan with a recomputed manifest.
export const REVIEWED_ROWS_SHA256 = 'B81C8F0E116BBBDD9E73878D3D1501DDD9210EB1A41B04D7293931C8AD076F39';
const JSONL_FORMAT = 'organizer-input-recovery';
const PARAMETER_COUNT = 1 + COLUMNS.article_organizer_inputs.length + COLUMNS.articles.length;

function validateRepair(repair) {
  if (!repair || !repair.input || !repair.article ||
      !TARGET_KEYS.has(repair.issueKey) || repair.issueKey !== String(repair.input.issue_no) ||
      repair.input.issue_key !== null || repair.articleId !== repair.input.article_id ||
      !validIdentity(repair.input, repair.article)) throw new Error('Invalid repair');
}

// SQL and parameter order are fixed for every row. IS is null safe in SQLite.
// The D1 consumer can prepare(sql).bind(...params).run() for one row at a time.
function guardedQuery(repair, encode) {
  validateRepair(repair);
  const key = encode(repair.issueKey);
  const inputConditions = COLUMNS.article_organizer_inputs.map((field) =>
    'i.' + quoteIdentifier(field) + ' IS ' + encode(repair.input[field]));
  const articleConditions = COLUMNS.articles.map((field) =>
    'a.' + quoteIdentifier(field) + ' IS ' + encode(repair.article[field]));
  return 'UPDATE article_organizer_inputs AS i SET issue_key=' + key +
    ' WHERE ' + inputConditions.join(' AND ') +
    ' AND EXISTS (SELECT 1 FROM articles AS a WHERE ' + articleConditions.join(' AND ') + ');';
}

export function guardedUpdateSql(repair) {
  return guardedQuery(repair, sqlValue) + '\n';
}

export function buildConditionalQuery(repair) {
  const params = [];
  const sql = guardedQuery(repair, (value) => {
    if (value !== null && typeof value !== 'string' && !Number.isSafeInteger(value)) {
      throw new Error('Unsupported SQLite value');
    }
    params.push(value);
    return '?';
  });
  if (params.length !== PARAMETER_COUNT || params.length > 100) throw new Error('Invalid parameter count');
  return { sql, params };
}

function sha256Lines(lines) {
  const hash = createHash('sha256');
  for (const line of lines) hash.update(line + '\n', 'utf8');
  return hash.digest('hex').toUpperCase();
}

export function createJsonlPlan(plan) {
  const rows = plan.repairs.map((repair) => ({
    type: 'repair',
    articleId: repair.articleId,
    issueKey: repair.issueKey,
    ...buildConditionalQuery(repair),
  }));
  const manifest = {
    type: 'manifest',
    format: JSONL_FORMAT,
    version: 1,
    backupSha256: BACKUP_SHA256,
    currentSha256: CURRENT_SHA256,
    summary: plan.summary,
    rowsSha256: sha256Lines(rows.map((row) => JSON.stringify(row))),
    parametersPerRow: PARAMETER_COUNT,
    expectedChangesPerRow: 1,
  };
  return { manifest, rows };
}

// Consumer interface
// 1. Read the complete file as UTF-8 and call verifyJsonlPlan(text). It checks
//    the pinned manifest, checksum, row order, SQL and parameter shape.
// 2. Each row contains articleId, issueKey, sql and params. For an authorized
//    D1 operation, use db.prepare(row.sql).bind(...row.params).run() once per row.
// 3. Continue only if result.success is true and result.meta.changes is 1.
//    On error or zero changes, stop and record the manifest rowsSha256, articleId,
//    issueKey, result and last confirmed ID in the execution receipt.
// 4. A crash can occur after a write and before its receipt. Reconcile the live
//    preimage and target key read only before resuming. Do not replay blindly.
// The JSONL contains article text in params. Handle it as a local data export.
//// Verify the entire UTF-8 JSONL before executing any query. The caller must
// stop on a failed D1 result or meta.changes !== 1 and retain the failed ID.
// A resumed run needs a separate reconciliation of already applied rows.
export function verifyJsonlPlan(text) {
  if (typeof text !== 'string' || !text.endsWith('\n') || text.includes('\r')) throw new Error('Expected LF terminated JSONL');
  const lines = text.slice(0, -1).split('\n');
  if (lines.length < 2 || lines.some((line) => !line)) throw new Error('Invalid JSONL lines');
  const parseLine = (line) => {
    const value = JSON.parse(line);
    if (JSON.stringify(value) !== line) throw new Error('Noncanonical JSONL');
    return value;
  };
  const manifest = parseLine(lines[0]);
  const expectedSummary = {
    backupInputs: 2196, currentInputs: 2196, repairCount: 1839,
    byKey: { '360': 917, '361': 922 }, skippedByReason: { backup_key_null: 357 },
  };
  const expectedManifest = {
    type: 'manifest', format: JSONL_FORMAT, version: 1,
    backupSha256: BACKUP_SHA256, currentSha256: CURRENT_SHA256,
    summary: expectedSummary, rowsSha256: REVIEWED_ROWS_SHA256,
    parametersPerRow: PARAMETER_COUNT, expectedChangesPerRow: 1,
  };
  if (JSON.stringify(manifest) !== JSON.stringify(expectedManifest) ||
      lines.length !== expectedSummary.repairCount + 1 ||
      sha256Lines(lines.slice(1)) !== REVIEWED_ROWS_SHA256) throw new Error('Manifest or repair checksum mismatch');
  let previousId = 0;
  const rows = lines.slice(1).map((line) => {
    const row = parseLine(line);
    if (row.type !== 'repair' || !Number.isSafeInteger(row.articleId) || row.articleId <= previousId ||
        !Array.isArray(row.params) || row.params.length !== PARAMETER_COUNT) throw new Error('Invalid repair row');
    previousId = row.articleId;
    let offset = 1;
    const input = Object.fromEntries(COLUMNS.article_organizer_inputs.map((field) => [field, row.params[offset++]]));
    const article = Object.fromEntries(COLUMNS.articles.map((field) => [field, row.params[offset++]]));
    const query = buildConditionalQuery({ articleId: row.articleId, issueKey: row.issueKey, input, article });
    if (row.params[0] !== row.issueKey || row.sql !== query.sql ||
        JSON.stringify(row.params) !== JSON.stringify(query.params) ||
        Object.keys(row).join(',') !== 'type,articleId,issueKey,sql,params') throw new Error('Invalid conditional query');
    return row;
  });
  return { manifest, rows };
}
function parseArgs(args) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const options = {
    backup: resolve(root, 'backups/preview-d1-before-0030-20261227/preview-d1.sql'),
    current: resolve(root, 'backups/preview-d1-p0-before-recovery-20261228-0519/preview-d1.sql'),
    sql: false,
    jsonl: false,
    verifyJsonl: null,
    help: false,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--sql') options.sql = true;
    else if (arg === '--jsonl') options.jsonl = true;
    else if (arg === '--help') options.help = true;
    else if (arg === '--verify-jsonl') {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error('Missing path for ' + arg);
      options.verifyJsonl = resolve(args[++i]);
    } else if (arg === '--backup' || arg === '--current') {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error('Missing path for ' + arg);
      options[arg.slice(2)] = resolve(args[++i]);
    } else throw new Error('Unknown argument ' + arg);
  }
  if (Number(options.sql) + Number(options.jsonl) + Number(Boolean(options.verifyJsonl)) > 1) throw new Error('Choose one output or verification mode');
  return options;
}

async function writeOutput(value) {
  if (!process.stdout.write(value)) await once(process.stdout, 'drain');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    await writeOutput('Usage: node scripts/organizer-recovery-inputs.mjs [--backup PATH] [--current PATH] [--sql | --jsonl]\n' +
      '       node scripts/organizer-recovery-inputs.mjs --verify-jsonl PATH\n' +
      'Defaults to the reviewed exports. SHA-256 pins are mandatory. Output is local only.\n' +
      'Default output is a JSON plan. --sql prints offline SQLite updates.\n' +
      '--jsonl prints a manifest followed by conditional queries with bound parameters.\n' +
      'Verify the complete JSONL before execution. Stop on any failed result or meta.changes !== 1.\n');
    return;
  }
  if (options.verifyJsonl) {
    const { manifest } = verifyJsonlPlan(readFileSync(options.verifyJsonl, 'utf8'));
    await writeOutput(JSON.stringify({ verified: true, manifest }) + '\n');
    return;
  }
  let backupDb;
  let currentDb;
  try {
    backupDb = loadVerifiedDump(options.backup, BACKUP_SHA256);
    currentDb = loadVerifiedDump(options.current, CURRENT_SHA256);
    const plan = buildRecoveryPlan(backupDb, currentDb);
    // A changed interpretation of these pinned exports must be reviewed.
    if (plan.summary.repairCount !== 1839 || plan.summary.byKey['360'] !== 917 || plan.summary.byKey['361'] !== 922) {
      throw new Error('Pinned export counts differ from the reviewed recovery scope');
    }
    if (options.jsonl) {
      const { manifest, rows } = createJsonlPlan(plan);
      const jsonl = [JSON.stringify(manifest), ...rows.map((row) => JSON.stringify(row))].join('\n') + '\n';
      verifyJsonlPlan(jsonl);
      await writeOutput(jsonl);
    } else if (options.sql) {
      await writeOutput('-- Offline SQLite recovery only. Review before execution.\n' +
        '-- Backup SHA-256 ' + BACKUP_SHA256 + '\n-- Current SHA-256 ' + CURRENT_SHA256 +
        '\n-- Conditional updates: 1839\nBEGIN IMMEDIATE;\n');
      for (const repair of plan.repairs) await writeOutput(guardedUpdateSql(repair));
      await writeOutput('COMMIT;\n');
    } else {
      const candidates = plan.repairs.map(({ articleId, issueKey, input, article }) => ({
        articleId, issueKey, sourceId: input.source_id, columnId: input.column_id,
        issueNo: input.issue_no, contentHash: input.content_hash, sourceArticleId: article.source_article_id,
      }));
      await writeOutput(JSON.stringify({
        backupSha256: BACKUP_SHA256, currentSha256: CURRENT_SHA256,
        summary: plan.summary, candidates, skipped: plan.skipped,
      }, null, 2) + '\n');
    }
  } finally {
    backupDb?.close();
    currentDb?.close();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  });
}
