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

function numbers(value) {
  try {
    const parsed = JSON.parse(String(value ?? ''));
    if (!Array.isArray(parsed) || !parsed.length || new Set(parsed).size !== parsed.length ||
      parsed.some(n => !Number.isInteger(n) || n < 1 || n > 49)) return null;
    return [...new Set(parsed)].sort((a, b) => a - b);
  } catch { return null; }
}

// A numeric legacy key without a recorded year cannot identify an annual issue.
export function auditAnnualKey(row) {
  const issue = Number(row.issue_no);
  if (!Number.isSafeInteger(issue) || issue <= 0) return null;
  const match = /^(\d{4})-(\d+)$/u.exec(String(row.issue_key ?? ''));
  const storedYear = row.issue_year == null ? null : Number(row.issue_year);
  const keyYear = match ? Number(match[1]) : null;
  if (match && Number(match[2]) !== issue) return null;
  if (storedYear != null && (!Number.isInteger(storedYear) || storedYear < 2000 || storedYear > 2100)) return null;
  if (keyYear != null && (keyYear < 2000 || keyYear > 2100 || (storedYear != null && keyYear !== storedYear))) return null;
  if (!match && String(row.issue_key ?? '') !== String(issue)) return null;
  const year = storedYear ?? keyYear;
  return year == null ? null : `${year}-${issue}`;
}

function recordedRuleRefs(row) {
  try {
    const data = JSON.parse(String(row.evidence_json ?? '{}'));
    // Only explicit per-record provenance counts. Catalog versions alone do
    // not establish which version produced a historical record.
    return typeof data.ruleKey === 'string' && data.ruleKey.trim() && typeof data.ruleVersion === 'string' && data.ruleVersion.trim()
      ? key([data.ruleKey, data.ruleVersion]) : null;
  } catch { return null; }
}

/** Descriptive evidence for one pair, never a merge authorization. */
export function auditSeriesPair(left, right, leftRecords = [], rightRecords = [], leftEvidence = [], rightEvidence = [], catalog = []) {
  const usable = rows => rows.filter(r => r.mark !== 'missing');
  const a = usable(leftRecords), b = usable(rightRecords);
  const annual = rows => group(rows.filter(r => auditAnnualKey(r)), auditAnnualKey);
  const aa = annual(a), bb = annual(b);
  const overlaps = [];
  const compareValues = (ar, br) => {
    const values = rows => rows.map(r => ({ recordId: r.id, articleId: r.article_id ?? null, mark: r.mark,
      pickText: pick(r.pick_text), numbers: numbers(r.numbers_json), ruleRef: recordedRuleRefs(r) }));
    const av = values(ar), bv = values(br);
    const valid = [...av, ...bv].every(r => r.numbers && r.pickText && r.mark !== 'conflict');
    const numberSets = rows => new Set(rows.map(r => key(r.numbers)));
    const an = numberSets(av), bn = numberSets(bv);
    const same = valid && an.size === 1 && bn.size === 1 && key(av[0].numbers) === key(bv[0].numbers);
    const refsA = [...new Set(av.map(r => r.ruleRef).filter(Boolean))];
    const refsB = [...new Set(bv.map(r => r.ruleRef).filter(Boolean))];
    return { values: same ? 'equal' : valid ? 'different' : 'unverified',
      pickText: new Set([...av, ...bv].map(r => r.pickText)).size === 1 ? 'equal' : 'different',
      sameArticle: av.some(x => x.articleId != null && bv.some(y => x.articleId === y.articleId)),
      ruleVersion: refsA.length === 1 && refsB.length === 1 && [...av, ...bv].every(r => r.ruleRef)
        ? refsA[0] === refsB[0] ? 'same_recorded_reference' : 'different_recorded_reference' : 'not_recorded',
      left: av, right: bv };
  };
  for (const [issue, ar] of aa) {
    const br = bb.get(issue);
    if (!br) continue;
    overlaps.push({ issue, ...compareValues(ar, br) });
  }
  const numeric = rows => group(rows.filter(r => Number.isSafeInteger(Number(r.issue_no)) && Number(r.issue_no) > 0), r => Number(r.issue_no));
  const na = numeric(a), nb = numeric(b), numericOnly = [];
  for (const [issue, ar] of na) {
    const br = nb.get(issue);
    if (br && [...ar, ...br].some(r => !auditAnnualKey(r)))
      numericOnly.push({ issue, ...compareValues(ar, br), identity: 'year_unproven' });
  }
  const titles = rows => [...new Set(rows.map(r => String(r.raw_title ?? '')).filter(Boolean))];
  const lt = titles(leftEvidence), rt = titles(rightEvidence);
  const rawLeft = String(left.raw_title ?? ''), rawRight = String(right.raw_title ?? '');
  const title = { left: rawLeft, right: rawRight,
    normalizedEqual: normalizeAuditTitle(left.normalized_title) === normalizeAuditTitle(right.normalized_title),
    rawEqual: Boolean(rawLeft && rawRight && pick(rawLeft) === pick(rawRight)),
    evidenceTitlesLeft: lt, evidenceTitlesRight: rt,
    sharedEvidenceTitles: lt.filter(t => rt.some(u => pick(t) === pick(u))) };
  const unknown = { left: a.filter(r => !auditAnnualKey(r)).length, right: b.filter(r => !auditAnnualKey(r)).length };
  const currentCatalog = catalog.filter(r => [left.gameplay, right.gameplay].includes(r.category_key))
    .map(r => ({ key: r.rule_key, version: r.version, status: r.verification_status, enabled: r.is_enabled }));
  const counts = { equal: overlaps.filter(r => r.values === 'equal').length,
    different: overlaps.filter(r => r.values === 'different').length,
    unverified: overlaps.filter(r => r.values === 'unverified').length };
  const classification = counts.different ? 'prediction_value_conflict'
    : counts.unverified ? 'prediction_unverified'
      : !overlaps.length && numericOnly.some(r => r.values === 'different') ? 'possible_value_conflict_unproven_year'
        : !overlaps.length && numericOnly.some(r => r.values === 'equal') ? 'matching_numeric_unproven_year'
          : !overlaps.length ? 'no_proven_annual_overlap'
        : counts.equal && unknown.left + unknown.right ? 'partial_annual_evidence'
          : counts.equal ? 'matching_annual_predictions' : 'prediction_unverified';
  return { classification, prediction: counts, annual: { unknown, overlapping: overlaps.length }, title,
    ruleVersion: overlaps.length && overlaps.every(r => r.ruleVersion === 'same_recorded_reference') ? 'same_recorded_reference'
      : overlaps.some(r => r.ruleVersion === 'different_recorded_reference') ? 'different_recorded_reference' : 'not_recorded',
    currentCatalogContextOnly: currentCatalog, overlaps, numericOnly };
}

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
export function classifyAddedSeries({ beforeSeries, afterSeries, beforeEvidence, afterEvidence, canonicalGameplayName,
  beforeRecords = [], afterRecords = [], beforeSnapshots = [], afterSnapshots = [], ruleCatalog = [] }) {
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
  const oldRecords = evidenceBySeries(beforeRecords), newRecords = evidenceBySeries(afterRecords);
  const oldSnapshots = evidenceBySeries(beforeSnapshots), newSnapshots = evidenceBySeries(afterSnapshots);
  const pairEvidence = (old, incoming) => auditSeriesPair(old, incoming,
    oldRecords.get(old.id) ?? [], newRecords.get(incoming.id) ?? [],
    [...(oldEvidence.get(old.id) ?? []), ...(oldSnapshots.get(old.id) ?? [])],
    [...(newEvidence.get(incoming.id) ?? []), ...(newSnapshots.get(incoming.id) ?? [])], ruleCatalog);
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
        identityEvidence: pairEvidence(old, r),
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
      titleOnlyEvidence: sameTitle.filter(old => !sameBusiness.some(b => b.id === old.id))
        .map(old => ({ id: old.id, identityEvidence: pairEvidence(old, r) })),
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
  const evidenceClassification = Object.fromEntries([...group(rows, r => {
    if (!r.candidates.length) return r.titleOnlyEvidence.length ? 'different_play_or_direction' : 'no_normalized_title_match';
    if (r.candidates.length !== 1 || r.newIdentityIds.length !== 1) return 'ambiguous_identity';
    return r.candidates[0].identityEvidence.classification;
  })].map(([k, rs]) => [k, rs.length]));
  const ruleVersionEvidence = Object.fromEntries([...group(rows, r => {
    if (r.candidates.length !== 1) return 'no_unique_pair';
    return r.candidates[0].identityEvidence.ruleVersion;
  })].map(([k, rs]) => [k, rs.length]));
  const dimension = fn => Object.fromEntries([...group(rows, fn)].map(([k, rs]) => [k, rs.length]));
  const uniquePair = r => r.candidates.length === 1 && r.newIdentityIds.length === 1 ? r.candidates[0].identityEvidence : null;
  const evidenceDimensions = {
    title: dimension(r => {
      const e = uniquePair(r);
      return !e ? 'no_unique_pair' : !e.title.left || !e.title.right ? 'raw_title_missing'
        : e.title.rawEqual ? 'raw_title_equal' : e.title.normalizedEqual ? 'normalized_only' : 'different';
    }),
    annual: dimension(r => {
      const e = uniquePair(r);
      return !e ? 'no_unique_pair' : e.annual.overlapping ? (e.annual.unknown.left + e.annual.unknown.right
        ? 'stored_annual_overlap_with_unknowns' : 'stored_annual_overlap')
        : e.numericOnly.length ? 'numeric_only_year_unverified' : 'no_overlap';
    }),
    prediction: dimension(r => {
      const e = uniquePair(r);
      return !e ? 'no_unique_pair' : e.classification;
    }),
  };
  return {
    before: beforeSeries.length, after: afterSeries.length, added: rows.length,
    removedOldIds: beforeSeries.filter((r) => !afterById.has(r.id)).length,
    categories: counts('category'), actions: counts('action'), statuses: counts('status'),
    sources: counts('source'), evidenceClassification, ruleVersionEvidence, evidenceDimensions, samples, rows,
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
      'Current catalog versions do not prove which rule version generated a historical record. Numeric keys without a recorded year remain unverified.',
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
    const evidence = () => sqlite.prepare('SELECT r.series_id,r.issue_key,r.issue_no,r.issue_year,r.source_label,r.mark,e.article_id,e.raw_title,e.pick_text,e.numbers_json,e.direction,e.evidence_hash FROM article_organizer_evidence e JOIN article_organizer_records r ON r.id=e.record_id ORDER BY e.id').all();
    const records = () => sqlite.prepare('SELECT * FROM article_organizer_records ORDER BY id').all();
    const snapshots = () => sqlite.prepare('SELECT e.*,r.series_id FROM article_organizer_evidence_snapshots e JOIN article_organizer_records r ON r.id=e.record_id ORDER BY e.id').all();
    const ruleCatalog = sqlite.prepare('SELECT rule_key,category_key,version,verification_status,is_enabled FROM article_organizer_rule_catalog ORDER BY id').all();
    const beforeSeries = series(), beforeEvidence = evidence(), beforeRecords = records(), beforeSnapshots = snapshots();
    const result = await organizeArticles({
      DB: db, CURRENT_ISSUE_API_URL: 'http://127.0.0.1:1/unavailable', WORKER_ENVIRONMENT: 'preview',
    }, 'manual');
    check(result.completed && result.currentIssue === 362, 'Baseline replay failed: ' + (result.error ?? 'unknown'));
    const afterSeries = series(), afterEvidence = evidence(), afterRecords = records(), afterSnapshots = snapshots();
    const report = classifyAddedSeries({ beforeSeries, beforeEvidence, afterSeries, afterEvidence, canonicalGameplayName,
      beforeRecords, afterRecords, beforeSnapshots, afterSnapshots, ruleCatalog });
    if (inspectIdentityData) {
      const tombstones = sqlite.prepare('SELECT source_id, column_id, series_key FROM article_organizer_tombstones').all();
      inspectIdentityData({ beforeSeries, beforeEvidence, afterSeries, afterEvidence, beforeRecords, afterRecords,
        beforeSnapshots, afterSnapshots, ruleCatalog, tombstones, canonicalGameplayName, report });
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
