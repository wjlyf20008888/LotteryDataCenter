// Read-only business-identity audit. All replay writes are confined to SQLite :memory:.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export const BASELINE = 'db89a140b889ffb1b341184965105e6b7e841f18';
export const EXPORT_SHA256 = 'F2FAF854F36ABDF427AF83998B0F37749A8C8EB4C907C7811935BD4AA33B7051';
export const MANIFEST_SHA256 = '650B35E21CFB1B452499F63D31BD9580637F8B0375217CC6CCAEC8BE028573E2';
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCHEME = 'organizer-baseline:///';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex').toUpperCase();

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function git(...args) {
  return execFileSync('git', args, {
    cwd: ROOT, maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function pinnedFile(path) {
  return git('show', BASELINE + ':' + path);
}

function pinnedModule(path) {
  // These reviewed modules have no imports. Loading from bytes avoids reading
  // uncommitted working-tree versions or creating temporary files.
  const bytes = pinnedFile(path);
  return import('data:text/javascript;base64,' + bytes.toString('base64'));
}

async function loadBaselineOrganizer() {
  const files = new Set(git('ls-tree', '-r', '--name-only', BASELINE, '--', 'cloudflare/src')
    .toString('utf8').trim().split(/\r?\n/));
  const cache = new Map();
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith(SCHEME)) return { url: specifier, shortCircuit: true };
      if (context.parentURL?.startsWith(SCHEME) && specifier.startsWith('.')) {
        const parent = context.parentURL.slice(SCHEME.length);
        const base = posix.normalize(posix.join(posix.dirname(parent), specifier));
        const path = [base, base + '.ts', base + '/index.ts'].find((p) => files.has(p));
        check(path, 'Missing baseline import: ' + base);
        return { url: SCHEME + path, shortCircuit: true };
      }
      if (context.parentURL?.startsWith(SCHEME) && !specifier.startsWith('node:')) {
        throw new Error('Unexpected baseline dependency: ' + specifier);
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (!url.startsWith(SCHEME)) return next(url, context);
      const path = url.slice(SCHEME.length);
      check(files.has(path) && path.endsWith('.ts'), 'Invalid baseline module: ' + path);
      if (!cache.has(path)) {
        cache.set(path, stripTypeScriptTypes(pinnedFile(path).toString('utf8'), { mode: 'transform' }));
      }
      return { format: 'module', source: cache.get(path), shortCircuit: true };
    },
  });
  try {
    const organizer = await import(SCHEME + 'cloudflare/src/article-organizer.ts');
    const rules = await import(SCHEME + 'cloudflare/src/article-organizer-rule-library.ts');
    return { organizeArticles: organizer.organizeArticles, canonicalGameplayName: rules.canonicalGameplayName };
  } finally {
    hook.deregister();
  }
}

export function normalizeAuditTitle(value) {
  return String(value ?? '').normalize('NFKC')
    .replace(/[码碼玛瑪]/g, '码').replace(/殺/g, '杀').replace(/俏/g, '肖')
    .replace(/頭/g, '头').replace(/單/g, '单').replace(/雙/g, '双')
    .replace(/[龍馬雞豬]/g, (c) => '龙马鸡猪'['龍馬雞豬'.indexOf(c)])
    .replace(/\s+/g, '').replace(/[\p{P}\p{S}㊣]/gu, '');
}

function group(rows, key) {
  const map = new Map();
  for (const row of rows) {
    const k = key(row);
    const values = map.get(k) ?? [];
    values.push(row);
    map.set(k, values);
  }
  return map;
}

const pick = (value) => String(value ?? '').normalize('NFKC').replace(/\s+/g, '');
const key = (values) => JSON.stringify(values);
const titleKey = (row) => key([row.source_id, row.column_id, normalizeAuditTitle(row.normalized_title)]);
const articleKey = (row) => row.article_id == null ? null : key([row.article_id, row.issue_key]);
const unitKey = (row) => articleKey(row) && pick(row.pick_text)
  ? key([row.article_id, row.issue_key, pick(row.pick_text)]) : null;

function evidenceBySeries(rows) {
  return group(rows, (row) => row.series_id);
}

function evidenceComparison(left, right) {
  const leftUnits = new Set(left.map(unitKey).filter(Boolean));
  const leftArticles = new Set(left.map(articleKey).filter(Boolean));
  const rightUnits = new Set(right.map(unitKey).filter(Boolean));
  const rightArticles = new Set(right.map(articleKey).filter(Boolean));
  const sharedExactUnits = [...rightUnits].filter((k) => leftUnits.has(k)).length;
  const sharedArticleIssues = [...rightArticles].filter((k) => leftArticles.has(k)).length;
  const picks = (rows) => group(rows.filter((r) => pick(r.pick_text)), (r) => key([r.issue_key]))
    .entries();
  const byIssue = (rows) => new Map([...picks(rows)].map(([k, rs]) => [k, new Set(rs.map((r) => pick(r.pick_text)))]));
  const a = byIssue(left), b = byIssue(right);
  let sharedIssues = 0, differingIssues = 0;
  for (const [issue, values] of b) {
    const old = a.get(issue);
    if (!old) continue;
    sharedIssues++;
    if (old.size !== values.size || [...values].some((v) => !old.has(v))) differingIssues++;
  }
  return { sharedExactUnits, sharedArticleIssues, sharedIssues, differingIssues };
}

function describe(row) {
  return {
    id: row.id, sourceId: row.source_id, columnId: row.column_id,
    source: row.source_name ?? null, column: row.column_name ?? null,
    title: row.normalized_title, gameplay: row.gameplay, subPlay: row.sub_play ?? null, direction: row.direction,
    status: row.recognition_status, reason: row.reason ?? null, seriesKey: row.series_key,
  };
}

/**
 * Classify added IDs against the pre-replay materialization. A matching
 * normalized title alone never establishes a business duplicate.
 */
export function classifyAddedSeries({ beforeSeries, afterSeries, beforeEvidence, afterEvidence, canonicalGameplayName }) {
  check(typeof canonicalGameplayName === 'function', 'Missing baseline gameplay normalizer');
  const oldIds = new Set(beforeSeries.map((r) => r.id));
  const afterById = new Map(afterSeries.map((r) => [r.id, r]));
  const added = afterSeries.filter((r) => !oldIds.has(r.id));
  const businessKey = (r) => key([titleKey(r), canonicalGameplayName(r.gameplay ?? ''), r.direction]);
  const oldTitles = group(beforeSeries, titleKey);
  const oldBusiness = group(beforeSeries, businessKey);
  const newBusiness = group(added, businessKey);
  const oldEvidence = evidenceBySeries(beforeEvidence);
  const newEvidence = evidenceBySeries(afterEvidence);
  const rows = added.map((r) => {
    const sameTitle = oldTitles.get(titleKey(r)) ?? [];
    const sameBusiness = oldBusiness.get(businessKey(r)) ?? [];
    const ev = newEvidence.get(r.id) ?? [];
    const candidates = sameBusiness.map((old) => {
      const current = afterById.get(old.id);
      return {
        ...describe(old),
        targetStillSame: Boolean(current && businessKey(current) === businessKey(old)),
        evidence: evidenceComparison(oldEvidence.get(old.id) ?? [], ev),
        currentEvidence: evidenceComparison(newEvidence.get(old.id) ?? [], ev),
      };
    });
    const category = sameBusiness.length ? 'existing_business_identity'
      : sameTitle.length ? 'same_title_different_play_or_direction' : 'new_source_column_title';
    const unique = candidates.length === 1 && (newBusiness.get(businessKey(r)) ?? []).length === 1;
    const evidence = unique ? candidates[0].evidence : null;
    const action = category === 'new_source_column_title' ? 'keep_and_review_title'
      : category === 'same_title_different_play_or_direction' ? 'review_distinct_play'
      : unique && candidates[0].targetStillSame && evidence.sharedExactUnits > 0 && evidence.differingIssues === 0
        && candidates[0].currentEvidence.sharedExactUnits > 0 && candidates[0].currentEvidence.differingIssues === 0
        ? 'priority_merge_review' : 'manual_identity_review';
    return {
      ...describe(r), category, action, evidenceCount: ev.length,
      sameTitleIds: sameTitle.map((old) => old.id),
      proposedTargetId: action === 'priority_merge_review' ? candidates[0].id : null,
      candidates, newIdentityIds: (newBusiness.get(businessKey(r)) ?? []).map((n) => n.id),
    };
  });
  const counts = (field) => Object.fromEntries([...group(rows, (r) => r[field])]
    .map(([k, values]) => [k, values.length]).sort((a, b) => b[1] - a[1]));
  const samples = {};
  for (const row of rows) {
    if (!samples[row.action]) samples[row.action] = [];
    if (samples[row.action].length < 3) samples[row.action].push(row);
  }
  return {
    before: beforeSeries.length, after: afterSeries.length, added: rows.length,
    removedOldIds: beforeSeries.filter((r) => !afterById.has(r.id)).length,
    categories: counts('category'), actions: counts('action'), statuses: counts('status'),
    sources: counts('source'), samples, rows,
    mergePlan: [
      'Review priority pairs individually. Canonical gameplay aliases can hide distinct subplays.',
      'Before any separately authorized write, re-read both identities, all issue records, evidence, snapshots and references. Stop on changes or conflicts.',
      'For approved pairs, retain the verified existing series ID. Reconcile records by issue key and evidence by hash, preserving historical snapshots and provenance.',
      'Check frequency, run-change references, checkpoints and tombstones. Verify counts, hashes, foreign keys and rollback material before retiring any duplicate.',
      'Keep different-play and new-title rows separate until reviewed. No merge or database write is performed by this tool.',
    ],
    uncertainty: [
      'Canonical gameplay aliases can collapse distinct subplays. Review source evidence and issue-level conflicts before merging.',
      'Exact evidence units compare article ID, issue key and normalized pick text. Missing raw evidence or changed extraction can hide matches.',
      'The replay uses a pinned export and SQLite. It does not verify current live state or D1 execution behavior.',
    ],
  };
}


/**
 * Compare a separately captured, read-only live audit with the pinned replay.
 * The live capture describes post-run state. Baseline identities come from the
 * backup, so changed old identities remain manual-review cases.
 */
export function compareLiveAudit(replay, lines) {
  check(Array.isArray(lines) && lines.length > 0, 'Missing live audit');
  const [header, ...liveRows] = lines;
  check(header.kind === 'summary' && header.runId === 'a8a2ff1e-2b65-4df2-af76-548fa7546f4c', 'Unexpected live run');
  check(liveRows.every((r) => r.kind === 'series'), 'Unexpected live audit row');
  const byId = new Map(liveRows.map((r) => [r.id, r]));
  check(byId.size === liveRows.length && byId.size === replay.rows.length, 'Live series count or IDs differ');
  const fields = ['sourceId', 'columnId', 'title', 'gameplay', 'direction', 'seriesKey', 'status', 'reason'];
  const rows = replay.rows.map((row) => {
    const live = byId.get(row.id);
    const metadataMatches = Boolean(live && fields.every((field) => row[field] === live[field]));
    const targetMatches = metadataMatches && row.proposedTargetId === live.proposedTargetId;
    const evidenceMatches = targetMatches && (row.proposedTargetId === null ||
      key(row.candidates[0]?.evidence) === key(live.candidates[0]?.evidence));
    const action = metadataMatches && targetMatches && evidenceMatches
      ? row.action : 'manual_identity_review';
    return {
      id: row.id, category: row.category, action, metadataMatches, targetMatches, evidenceMatches,
      proposedTargetId: action === 'priority_merge_review' ? row.proposedTargetId : null,
      baselineCandidates: row.candidates, liveCategory: live?.category ?? null,
      liveTargetId: live?.proposedTargetId ?? null,
    };
  });
  const count = (field) => Object.fromEntries([...group(rows, (r) => r[field])].map(([k, rs]) => [k, rs.length]));
  return {
    runId: header.runId, observedAt: header.observedAt, count: rows.length,
    metadataMatched: rows.filter((r) => r.metadataMatches).length,
    categoryDifferences: rows.filter((r) => r.category !== r.liveCategory).map((r) => r.id),
    categories: count('category'), actions: count('action'), rows,
    limitation: 'Live metadata and evidence were read after the run in separate queries. The backup supplies pre-run identities; this comparison is not an atomic live snapshot.',
  };
}

function readPinned(path, expected) {
  const bytes = readFileSync(path);
  check(sha(bytes) === expected, 'SHA-256 mismatch: ' + path);
  return bytes;
}

export async function runAudit(backupDirectory, inspectIdentityData) {
  check(backupDirectory, 'A backup directory is required');
  const dir = resolve(backupDirectory);
  const bytes = readPinned(resolve(dir, 'preview-d1.sql'), EXPORT_SHA256);
  const manifest = JSON.parse(readPinned(resolve(dir, 'p0-payloads/manifest.json'), MANIFEST_SHA256));
  check(manifest.currentSha256 === EXPORT_SHA256, 'Manifest export mismatch');
  const { snapshotStatements, inputStatements } = await pinnedModule('scripts/organizer-p0-statements.mjs');
  const { retireStaleRunsStatement } = await pinnedModule('scripts/organizer-p0-retire-runs.mjs');
  const { organizeArticles, canonicalGameplayName } = await loadBaselineOrganizer();
  const sqlite = new DatabaseSync(':memory:');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('Network disabled for audit replay'); };
  try {
    sqlite.exec('PRAGMA foreign_keys=OFF');
    sqlite.exec(bytes.toString('utf8'));
    sqlite.exec(pinnedFile('cloudflare/migrations/0031_draw_results_by_year.sql').toString('utf8'));
    sqlite.exec('PRAGMA foreign_keys=ON');
    function execute(sql, params = []) {
      const before = Number(sqlite.prepare('SELECT total_changes() n').get().n);
      const results = sqlite.prepare(sql).all(...params);
      const changes = Number(sqlite.prepare('SELECT total_changes() n').get().n) - before;
      return { success: true, results, meta: { changes, rows_read: 0, rows_written: changes, duration: 0, last_row_id: 0 } };
    }
    class Statement {
      constructor(sql, params = []) { this.sql = sql; this.params = params; }
      bind(...params) { return new Statement(this.sql, params); }
      async all() { return execute(this.sql, this.params); }
      async run() { return execute(this.sql, this.params); }
      async first(column) {
        const row = execute(this.sql, this.params).results[0];
        return row ? column ? row[column] : row : null;
      }
      async raw() { return execute(this.sql, this.params).results.map(Object.values); }
    }
    const db = {
      prepare: (sql) => new Statement(sql),
      async batch(statements) {
        sqlite.exec('BEGIN');
        try {
          const results = statements.map((s) => execute(s.sql, s.params));
          sqlite.exec('COMMIT');
          return results;
        } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
      },
    };
    const totals = { snapshots: 0, inputs: 0 };
    for (const batch of manifest.batches) {
      check(/^(snapshots|inputs)-\d+\.json$/.test(batch.file) && batch.file.startsWith(batch.kind + '-'), 'Invalid payload path');
      check(batch.kind === 'snapshots' || batch.kind === 'inputs', 'Invalid payload kind');
      const rows = JSON.parse(readPinned(resolve(dir, 'p0-payloads', batch.file), batch.sha256.toUpperCase()));
      const statements = batch.kind === 'snapshots' ? snapshotStatements(rows) : inputStatements(rows);
      sqlite.exec('BEGIN');
      try {
        execute(statements[0].sql, statements[0].params);
        check(Number(execute(statements[1].sql, statements[1].params).results[0].matched) === batch.count, 'Payload guard mismatch: ' + batch.file);
        sqlite.exec('COMMIT');
      } catch (error) { sqlite.exec('ROLLBACK'); throw error; }
      totals[batch.kind] += rows.length;
    }
    check(totals.snapshots === 9309 && totals.inputs === 1839, 'Unexpected recovery payload totals');
    const retire = retireStaleRunsStatement(new Date().toISOString());
    check(execute(retire.sql, retire.params).meta.changes === 2, 'Unexpected stale run count');
    const series = () => sqlite.prepare('SELECT s.*,so.name AS source_name,sc.name AS column_name FROM article_organizer_series s LEFT JOIN sources so ON so.id=s.source_id LEFT JOIN source_columns sc ON sc.id=s.column_id ORDER BY s.id').all();
    const evidence = () => sqlite.prepare('SELECT r.series_id,r.issue_key,r.issue_no,r.source_label,r.mark,e.article_id,e.pick_text,e.numbers_json,e.direction,e.evidence_hash FROM article_organizer_evidence e JOIN article_organizer_records r ON r.id=e.record_id').all();
    const beforeSeries = series(), beforeEvidence = evidence();
    const result = await organizeArticles({
      DB: db, CURRENT_ISSUE_API_URL: 'http://127.0.0.1:1/unavailable', WORKER_ENVIRONMENT: 'preview',
    }, 'manual');
    check(result.completed && result.currentIssue === 362, 'Baseline replay failed: ' + (result.error ?? 'unknown'));
    const afterSeries = series(), afterEvidence = evidence();
    const report = classifyAddedSeries({ beforeSeries, beforeEvidence, afterSeries, afterEvidence, canonicalGameplayName });
    if (inspectIdentityData) {
      const tombstones = sqlite.prepare('SELECT source_id, column_id, series_key FROM article_organizer_tombstones').all();
      inspectIdentityData({ beforeSeries, beforeEvidence, afterSeries, afterEvidence, tombstones, canonicalGameplayName, report });
    }
    check(report.before === 982 && report.after === 1423 && report.added === 441, 'Unexpected replay series counts');
    check(sqlite.prepare('PRAGMA foreign_key_check').all().length === 0, 'Replay foreign key violation');
    return {
      baseline: BASELINE, exportSha256: EXPORT_SHA256, manifestSha256: MANIFEST_SHA256,
      issue: 362, localOnly: true, recoveryPayloads: totals, replaySummary: result.changeSummary, ...report,
    };
  } finally {
    sqlite.close();
    globalThis.fetch = originalFetch;
  }
}

async function main(args) {
  if (args.includes('--help')) {
    process.stdout.write('Usage: node scripts/organizer-362-audit.mjs --backup-dir <pinned export directory> [--live-audit <local JSONL>] [--details]\n');
    return;
  }
  let dir, livePath, details = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--backup-dir') {
      check(!dir && args[i + 1] && !args[i + 1].startsWith('--'), 'Invalid --backup-dir');
      dir = args[++i];
    } else if (args[i] === '--live-audit') {
      check(!livePath && args[i + 1] && !args[i + 1].startsWith('--'), 'Invalid --live-audit');
      livePath = args[++i];
    } else if (args[i] === '--details') details = true;
    else throw new Error('Unknown option: ' + args[i]);
  }
  const report = await runAudit(dir);
  if (livePath) {
    const lines = readFileSync(resolve(livePath), 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
    report.liveComparison = compareLiveAudit(report, lines);
    if (!details) delete report.liveComparison.rows;
  }
  if (!details) delete report.rows;
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write('Audit failed: ' + error.message + '\n');
    process.exitCode = 1;
  });
}
