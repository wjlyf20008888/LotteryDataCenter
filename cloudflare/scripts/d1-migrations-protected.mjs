import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cloudflareRoot = join(repositoryRoot, 'cloudflare');
const configFile = 'wrangler.admin-preview.toml';
const configPath = join(cloudflareRoot, configFile);
const workerName = 'lottery-data-center-preview';
const accountId = '3e0ba8165b1c80d43e80eb7bf397ca22';
const databaseId = 'd648ac78-5e57-44b8-9e08-d275d9a58104';
const databaseName = 'lottery-data-admin-cpu-preview';
const legacyFullTenMigrationName = '0044_article_organizer_full_ten_archive.sql';
const tenPlusMigrationName = '0045_article_organizer_ten_plus_archive.sql';
const drawAttributeMigrationName = '0046_draw_attribute_context.sql';
const commentWatchdogMigrationName = '0047_comment_runner_watchdog.sql';
const migrationName = '0048_article_organizer_number_frequency.sql';
const numberSnapshotMigrationName = '0049_number_frequency_snapshots.sql';
const imageVariantMigrationName = '0050_image_variants.sql';
const migrationManifest = [
  { name: legacyFullTenMigrationName, sha256: 'aa6b15d2a80c49f36db797f72473a24f1ce05cf37aaae3b4d70dea33d7265b23' },
  { name: tenPlusMigrationName, sha256: '40dfc22066b11b7c071043289447f6af33a8ddc41e39c1614462904a915e196d' },
  { name: drawAttributeMigrationName, sha256: 'e1da647fd58dd894ba9e213d517f684c5ecbfe9b48582c873a9b39925688f068' },
  { name: commentWatchdogMigrationName, sha256: 'a10cff2cb9883ea60e4b0238d6e10658b0a4e1ae2ce98d0fdddaa13cde9b9089' },
  { name: migrationName, sha256: '41aaDE04C7A00D8B8C1B83081A158459E0F24871C33E711B4AE7F4E4C7D588C0'.toLowerCase() },
  { name: numberSnapshotMigrationName, sha256: '37395d8397149f256494447bfd71e0303897b640ac7744e2afcfe92223f498c7' },
  { name: imageVariantMigrationName, sha256: '1b03d9c4dbc0c831771e52a665da5cb1fbf0849f411cfb64d529a6f15eaa74a0' },
];
const apiBaseUrl = 'https://api.cloudflare.com/client/v4';
const d1TokenPath = join(process.env.LOCALAPPDATA || join(process.env.USERPROFILE || '', 'AppData', 'Local'), 'LotteryDataCenter', 'd1-migrate-token.dpapi');

function configValue(name) {
  const content = readFileSync(configPath, 'utf8');
  const match = content.match(new RegExp(`^\\s*${name}\\s*=\\s*["']([^"']+)["']\\s*$`, 'mu'));
  if (!match?.[1]) throw new Error(`部署配置缺少 ${name}。`);
  return match[1];
}

if (configValue('name') !== workerName || configValue('account_id') !== accountId) {
  throw new Error('D1 迁移配置不是固定的 Preview Worker/account，已阻止操作。');
}

function decryptDpapiToken() {
  if (process.platform !== 'win32') throw new Error('D1 迁移 Token 仅支持 Windows 当前用户 DPAPI；已阻止 OAuth 回退。');
  if (!existsSync(d1TokenPath)) throw new Error(`缺少 D1 迁移 DPAPI 文件：${d1TokenPath}。已阻止 OAuth 回退。`);
  const powershell = process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$encrypted = [IO.File]::ReadAllText($env:LOTTERY_D1_TOKEN_FILE).Trim()',
    '$secure = ConvertTo-SecureString -String $encrypted',
    '$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)',
    'try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)) }',
    'finally { if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) } }',
  ].join('\n');
  const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    cwd: cloudflareRoot,
    env: {
      ...process.env,
      LOTTERY_D1_TOKEN_FILE: d1TokenPath,
      PSModulePath: [
        process.env.USERPROFILE ? join(process.env.USERPROFILE, 'Documents', 'WindowsPowerShell', 'Modules') : undefined,
        process.env.ProgramFiles ? join(process.env.ProgramFiles, 'WindowsPowerShell', 'Modules') : undefined,
        join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'Modules'),
      ].filter(Boolean).join(';'),
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.status !== 0 || !String(result.stdout ?? '').trim()) throw new Error('D1 迁移 DPAPI 解密失败；已阻止 OAuth 回退。');
  return String(result.stdout).trim();
}

let d1Token;
function authToken() {
  if (!d1Token) d1Token = decryptDpapiToken();
  return d1Token;
}

async function apiRequest(path, options = {}) {
  const response = await fetch(`${apiBaseUrl}${path}`, {
    method: options.method || 'GET',
    headers: { Authorization: `Bearer ${authToken()}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body?.success === false) {
    const code = Array.isArray(body?.errors) && body.errors[0]?.code ? ` (${body.errors[0].code})` : '';
    throw new Error(`D1 API ${options.method || 'GET'} ${path} 失败：HTTP ${response.status}${code}`);
  }
  return body;
}

async function verifyD1Identity() {
  const database = await apiRequest(`/accounts/${accountId}/d1/database/${databaseId}`);
  const actual = database?.result;
  if (actual?.uuid !== databaseId || actual?.name !== databaseName) throw new Error('D1 身份与 Preview 配置不一致，已停止。');
  const query = await apiRequest(`/accounts/${accountId}/d1/database/${databaseId}/query`, {
    method: 'POST', body: { sql: 'SELECT id,name,applied_at FROM d1_migrations ORDER BY id DESC LIMIT 1' },
  });
  return { database: actual, query };
}

function wranglerPath() {
  const value = join(cloudflareRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  if (!existsSync(value)) throw new Error(`缺少项目 Wrangler：${value}`);
  return value;
}

function runWrangler(args) {
  const childEnv = { ...process.env, CLOUDFLARE_API_TOKEN: authToken(), CLOUDFLARE_ACCOUNT_ID: accountId, WRANGLER_HIDE_BANNER: 'true' };
  delete childEnv.CLOUDFLARE_ENV;
  const result = spawnSync(process.execPath, [wranglerPath(), ...args], { cwd: cloudflareRoot, env: childEnv, encoding: 'utf8', stdio: ['inherit', 'pipe', 'pipe'] });
  if (result.status !== 0) throw new Error(`Wrangler D1 命令失败，退出码 ${result.status ?? 'unknown'}。`);
  return result;
}

function normalizedSha256(path) {
  const text = readFileSync(path, 'utf8').replace(/\r\n?/gu, '\n');
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function migrationPath(name = migrationName, expectedSha256 = migrationManifest.find((entry) => entry.name === name)?.sha256) {
  const path = join(cloudflareRoot, 'migrations', name);
  if (!existsSync(path)) throw new Error(`缺少迁移文件：${name}`);
  const actual = normalizedSha256(path);
  if (!expectedSha256 || actual !== expectedSha256) throw new Error(`迁移文件 SHA-256 不匹配：${name}`);
  return path;
}

function assertLocalMigrationManifest() {
  for (const entry of migrationManifest) migrationPath(entry.name, entry.sha256);
}

function listLocalMigrations() {
  const names = readdirSync(join(cloudflareRoot, 'migrations'));
  return names.filter((name) => /^[0-9]{4}_.+\.sql$/u.test(name)).sort();
  return readdirSync(join(cloudflareRoot, 'migrations')).filter((name) => /^\\d{4}_.+\\.sql$/u.test(name)).sort();
}

async function appliedMigrations() {
  const response = await apiRequest(`/accounts/${accountId}/d1/database/${databaseId}/query`, {
    method: 'POST', body: { sql: 'SELECT name FROM d1_migrations ORDER BY id' },
  });
  const result = Array.isArray(response?.result) ? response.result[0] : response?.result;
  return new Set((result?.results ?? []).map((row) => String(row.name ?? '')).filter(Boolean));
}

async function queryD1(sql, params = []) {
  const response = await apiRequest(`/accounts/${accountId}/d1/database/${databaseId}/query`, {
    method: 'POST', body: { sql, params },
  });
  return Array.isArray(response?.result) ? response.result[0] : response?.result;
}

const fullTenArchiveUpsertSql = [
  'INSERT INTO article_organizer_full_ten_archive(',
  'archive_date,issue_key,issue_no,issue_year,issue_epoch,series_id,record_id,run_id,source_id,column_id,',
  'source_name,column_name,series_title,gameplay,sub_play,direction,pick_text,verification_status,updated_at)',
  "SELECT COALESCE(NULLIF(a.archive_date,''),substr(datetime(a.collected_at,'+8 hours'),1,10),substr(datetime(r.updated_at,'+8 hours'),1,10)),",
  'r.issue_key,r.issue_no,r.issue_year,r.issue_epoch,s.id,r.id,NULL,s.source_id,s.column_id,',
  "COALESCE(src.name,''),COALESCE(c.name,''),s.normalized_title,s.gameplay,s.sub_play,s.direction,",
  'r.pick_text,r.verification_status,?',
  'FROM article_organizer_records r',
  'JOIN article_organizer_series s ON s.id=r.series_id',
  'LEFT JOIN articles a ON a.id=r.article_id',
  'LEFT JOIN sources src ON src.id=s.source_id',
  'LEFT JOIN source_columns c ON c.id=s.column_id',
  "WHERE r.issue_no=? AND r.mark='prediction' AND length(trim(r.pick_text))>0",
  'AND s.window_span=10 AND s.real_count=10 AND s.gap_count=0 AND s.is_ready=1',
  'ON CONFLICT(issue_key,series_id) DO UPDATE SET',
  'archive_date=excluded.archive_date,issue_no=excluded.issue_no,issue_year=excluded.issue_year,',
  'issue_epoch=excluded.issue_epoch,record_id=excluded.record_id,run_id=excluded.run_id,',
  'source_id=excluded.source_id,column_id=excluded.column_id,source_name=excluded.source_name,',
  'column_name=excluded.column_name,series_title=excluded.series_title,gameplay=excluded.gameplay,',
  'sub_play=excluded.sub_play,direction=excluded.direction,pick_text=excluded.pick_text,',
  'verification_status=excluded.verification_status,updated_at=excluded.updated_at',
  'WHERE article_organizer_full_ten_archive.archive_date IS NOT excluded.archive_date',
  'OR article_organizer_full_ten_archive.issue_no IS NOT excluded.issue_no',
  'OR article_organizer_full_ten_archive.issue_year IS NOT excluded.issue_year',
  'OR article_organizer_full_ten_archive.issue_epoch IS NOT excluded.issue_epoch',
  'OR article_organizer_full_ten_archive.record_id IS NOT excluded.record_id',
  'OR article_organizer_full_ten_archive.source_name IS NOT excluded.source_name',
  'OR article_organizer_full_ten_archive.column_name IS NOT excluded.column_name',
  'OR article_organizer_full_ten_archive.series_title IS NOT excluded.series_title',
  'OR article_organizer_full_ten_archive.gameplay IS NOT excluded.gameplay',
  'OR article_organizer_full_ten_archive.sub_play IS NOT excluded.sub_play',
  'OR article_organizer_full_ten_archive.direction IS NOT excluded.direction',
  'OR article_organizer_full_ten_archive.pick_text IS NOT excluded.pick_text',
  'OR article_organizer_full_ten_archive.verification_status IS NOT excluded.verification_status',
].join(String.fromCharCode(10));

const fullTenArchiveStaleDeleteSql = [
  'DELETE FROM article_organizer_full_ten_archive AS archive',
  'WHERE archive.issue_no=?',
  'AND NOT EXISTS (',
  'SELECT 1 FROM article_organizer_records r',
  'JOIN article_organizer_series s ON s.id=r.series_id',
  'WHERE r.issue_key=archive.issue_key AND r.issue_no=archive.issue_no AND s.id=archive.series_id',
  "AND r.mark='prediction' AND length(trim(r.pick_text))>0",
  'AND s.window_span=10 AND s.real_count=10 AND s.gap_count=0 AND s.is_ready=1',
  ')',
].join(String.fromCharCode(10));

async function backfillFullTenArchive(issueNos) {
  let rowsRead = 0;
  let rowsWritten = 0;
  const issues = [];
  for (const issueNo of issueNos) {
    const before = await queryD1('SELECT COUNT(*) AS count FROM article_organizer_full_ten_archive WHERE issue_no=?', [issueNo]);
    const beforeCount = Number(before?.results?.[0]?.count ?? 0);
    const upsert = await queryD1(fullTenArchiveUpsertSql, [new Date().toISOString(), issueNo]);
    const remove = await queryD1(fullTenArchiveStaleDeleteSql, [issueNo]);
    const after = await queryD1('SELECT COUNT(*) AS count FROM article_organizer_full_ten_archive WHERE issue_no=?', [issueNo]);
    const afterCount = Number(after?.results?.[0]?.count ?? 0);
    for (const result of [before, upsert, remove, after]) {
      rowsRead += Number(result?.meta?.rows_read ?? 0);
      rowsWritten += Number(result?.meta?.rows_written ?? 0);
    }
    issues.push({ issueNo, before: beforeCount, after: afterCount });
  }
  return { issues, rowsRead, rowsWritten };
}

function tenPlusRecords(body, title, currentIssue) {
  const lines = String(body ?? '').replace(/\r\n?/gu, '\n').split('\n').map((line) => line.replace(/\u00a0/gu, ' ').trim()).filter(Boolean);
  const blocks = [];
  let current;
  for (const line of lines) {
    if (/^(?:上一篇|下一篇|上篇|下篇)\s*[：:]/u.test(line)) break;
    if (line === String(title ?? '').trim()) continue;
    const match = line.match(/^\s*(?:(20\d{2})\s*年)?\s*(?:第\s*)?(\d{1,3})\s*期\s*(?:[：:：\-]|\s)?\s*(.*)$/u);
    if (match) {
      const issueNo = Number(match[2]);
      if (!Number.isSafeInteger(issueNo) || issueNo < 1 || issueNo > 999) { current = undefined; continue; }
      current = { issueNo, issueYear: match[1] ? Number(match[1]) : undefined, lines: [] };
      blocks.push(current);
      if (match[3]) current.lines.push(match[3]);
    } else if (current) current.lines.push(line);
  }
  const valid = (text) => {
    const value = String(text ?? '').replace(/\s+/gu, ' ').trim();
    if (value.length < 2 || /^(?:开奖|開獎|开奖号码|開獎號碼|日期|资料|資料|待补|待補|漏期|暂无|暫無|未采集|未採集|—|-)+[：:：\s]*$/u.test(value)) return false;
    return /生肖|肖|尾|头|頭|码|碼|波|单双|單雙|大小|合数|合數|五行|家禽|野兽|野獸|半波|正选|正選|排除|杀|殺|不中|必出|预测|預測|特|平码|平碼|[【\[][^】\]]+[】\]]|\b(?:[0-4]?\d)\b/iu.test(value)
      && !/^(?:第?\d{1,3}期|20\d{2}年第?\d{1,3}期)[：:：\s]*$/u.test(value);
  };
  const byIssue = new Map();
  for (const block of blocks) {
    const text = block.lines.filter(valid).join(' ').replace(/\s+/gu, ' ').trim();
    if (!valid(text)) continue;
    const item = { issueNo: block.issueNo, ...(block.issueYear ? { issueYear: block.issueYear } : {}), sourceLabel: block.lines[0] ?? '', text: text.slice(0, 2048), isCurrentPrediction: block.issueNo === Number(currentIssue) };
    const previous = byIssue.get(block.issueNo);
    if (!previous || item.text.length > previous.text.length) byIssue.set(block.issueNo, item);
  }
  return [...byIssue.values()].sort((a, b) => a.issueNo - b.issueNo);
}

function detectTenPlusGameplay(text) {
  const value = String(text ?? '');
  for (const [pattern, name] of [[/生肖|肖/u, '生肖'], [/尾/u, '尾数'], [/头|頭/u, '头数'], [/波/u, '波色'], [/单双|單雙/u, '单双'], [/大小/u, '大小'], [/合数|合數/u, '合数'], [/五行/u, '五行'], [/号码|號碼|码|碼/u, '号码']]) {
    if (pattern.test(value)) return name;
  }
  return '';
}

async function backfillTenPlusArchive(issueNos) {
  let rowsRead = 0;
  let rowsWritten = 0;
  const issues = [];
  for (const issueNo of issueNos) {
    const selected = await queryD1(`SELECT a.id,a.source_id AS sourceId,a.source_column_id AS columnId,a.issue_no AS issueNo,
      a.title,a.body_text AS bodyText,a.content_hash AS contentHash,a.source_article_id AS sourceArticleId,
      a.collected_at AS collectedAt,a.updated_at AS updatedAt,a.archive_date AS archiveDate,
      s.name AS sourceName,sc.name AS columnName,cat.kind AS categoryKind
      FROM articles a JOIN sources s ON s.id=a.source_id JOIN source_columns sc ON sc.id=a.source_column_id
      LEFT JOIN categories cat ON cat.id=a.category_id
      WHERE a.is_deleted=0 AND a.issue_no=? AND length(trim(coalesce(a.body_text,'')))>0
        AND (cat.kind IS NULL OR cat.kind!='comment')`, [issueNo]);
    rowsRead += Number(selected?.meta?.rows_read ?? 0);
    const rows = selected?.results ?? [];
    let scanned = 0; let qualifying = 0; let changed = 0;
    const pending = [];
    const flush = async () => {
      if (!pending.length) return;
      const placeholders = pending.map(() => '(' + Array.from({ length: 22 }, () => '?').join(',') + ')').join(',');
      const write = await queryD1(`INSERT INTO article_organizer_ten_plus_archive(
        article_key,article_id,source_id,column_id,source_article_id,archive_date,current_issue_no,current_issue_key,
        source_name,column_name,title,gameplay,sub_play,direction,record_count,issue_numbers_json,records_json,
        current_prediction_text,content_hash,verification_status,created_at,updated_at)
        VALUES ${placeholders}
        ON CONFLICT(article_key) DO UPDATE SET article_id=excluded.article_id,source_id=excluded.source_id,column_id=excluded.column_id,
          source_article_id=excluded.source_article_id,archive_date=excluded.archive_date,current_issue_no=excluded.current_issue_no,
          current_issue_key=excluded.current_issue_key,source_name=excluded.source_name,column_name=excluded.column_name,title=excluded.title,
          gameplay=excluded.gameplay,sub_play=excluded.sub_play,direction=excluded.direction,record_count=excluded.record_count,
          issue_numbers_json=excluded.issue_numbers_json,records_json=excluded.records_json,current_prediction_text=excluded.current_prediction_text,
          content_hash=excluded.content_hash,verification_status=excluded.verification_status,updated_at=excluded.updated_at
        WHERE article_organizer_ten_plus_archive.article_id IS NOT excluded.article_id
          OR article_organizer_ten_plus_archive.content_hash IS NOT excluded.content_hash
          OR article_organizer_ten_plus_archive.record_count IS NOT excluded.record_count
          OR article_organizer_ten_plus_archive.issue_numbers_json IS NOT excluded.issue_numbers_json
          OR article_organizer_ten_plus_archive.records_json IS NOT excluded.records_json
          OR article_organizer_ten_plus_archive.current_prediction_text IS NOT excluded.current_prediction_text
          OR article_organizer_ten_plus_archive.title IS NOT excluded.title`, pending.flat());
      rowsRead += Number(write?.meta?.rows_read ?? 0); rowsWritten += Number(write?.meta?.rows_written ?? 0);
      pending.length = 0;
    };
    for (const row of rows) {
      scanned++;
      const records = tenPlusRecords(row.bodyText, row.title, row.issueNo);
      if (records.length < 10) continue;
      qualifying++;
      const archiveDate = row.archiveDate || String(row.collectedAt ?? '').slice(0, 10) || null;
      const key = `${Number(row.sourceId)}:${String(row.sourceArticleId ?? row.id)}:${archiveDate || 'unknown-date'}:${Number(row.issueNo)}`;
      const current = records.find((record) => record.isCurrentPrediction);
      pending.push([
        key, Number(row.id), Number(row.sourceId), Number(row.columnId), String(row.sourceArticleId ?? row.id), archiveDate, Number(row.issueNo), String(row.issueNo),
        String(row.sourceName ?? ''), String(row.columnName ?? ''), String(row.title ?? ''), detectTenPlusGameplay(current?.text ?? row.title), '', '', records.length,
        JSON.stringify(records.map((record) => record.issueNo)), JSON.stringify(records), current?.text ?? '', String(row.contentHash ?? ''), 'unverified', new Date().toISOString(), new Date().toISOString(),
      ]);
      changed++;
      if (pending.length >= 4) await flush();
    }
    await flush();
    issues.push({ issueNo, scanned, qualifying, changed });
  }
  return { issues, rowsRead, rowsWritten };
}

async function reportTenPlusArchive(issueNos) {
  let rowsRead = 0;
  const issues = [];
  for (const issueNo of issueNos) {
    const source = await queryD1(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN a.is_deleted=1 OR length(trim(coalesce(a.body_text,'')))=0 THEN 1 ELSE 0 END) AS missingOriginal
      FROM articles a WHERE a.issue_no=?`, [issueNo]);
    const archive = await queryD1(`SELECT
      SUM(CASE WHEN record_count=10 THEN 1 ELSE 0 END) AS exactTen,
      SUM(CASE WHEN record_count BETWEEN 11 AND 20 THEN 1 ELSE 0 END) AS elevenToTwenty,
      SUM(CASE WHEN record_count>=21 THEN 1 ELSE 0 END) AS twentyOnePlus,
      COUNT(*) AS qualifying,COUNT(DISTINCT article_key) AS archived
      FROM article_organizer_ten_plus_archive WHERE current_issue_no=?`, [issueNo]);
    rowsRead += Number(source?.meta?.rows_read ?? 0) + Number(archive?.meta?.rows_read ?? 0);
    const sourceRow = source?.results?.[0] ?? {};
    const archiveRow = archive?.results?.[0] ?? {};
    issues.push({ issueNo, totalArticles: Number(sourceRow.total ?? 0), missingOriginal: Number(sourceRow.missingOriginal ?? 0), exactTen: Number(archiveRow.exactTen ?? 0), elevenToTwenty: Number(archiveRow.elevenToTwenty ?? 0), twentyOnePlus: Number(archiveRow.twentyOnePlus ?? 0), qualifying: Number(archiveRow.qualifying ?? 0), archived: Number(archiveRow.archived ?? 0) });
  }
  return { issues, rowsRead };
}

function backupPath(label = '0048-number-frequency') {
  const stamp = new Date().toISOString().replace(/[-:]/gu, '').replace(/\..+$/u, '').replace('T', '-');
  const directory = join(repositoryRoot, 'backups', `preview-d1-before-${label}-${stamp}`);
  mkdirSync(directory, { recursive: true });
  return { directory, sql: join(directory, 'preview-d1.sql') };
}

function backupD1(label) {
  const output = backupPath(label);
  runWrangler(['d1', 'export', databaseName, '--remote', '--config', configFile, '--output', output.sql, '--skip-confirmation']);
  const hash = createHash('sha256').update(readFileSync(output.sql)).digest('hex');
  writeFileSync(join(output.directory, 'SHA256SUM.txt'), `${hash}  preview-d1.sql\\n`, 'utf8');
  return { ...output, hash };
}

async function applyMigration(target = migrationName) {
  assertLocalMigrationManifest();
  await verifyD1Identity();
  const applied = await appliedMigrations();
  const pending = listLocalMigrations().filter((name) => !applied.has(name));
  if (pending.length && (pending.length !== 1 || pending[0] !== target)) {
    throw new Error(`检测到非预期未应用迁移，已停止：${pending.join(', ')}`);
  }
  // Exact target and preceding-migration safeguards, no legacy reruns.
  if(target===imageVariantMigrationName&&(!applied.has(migrationName)||!applied.has(numberSnapshotMigrationName)))throw new Error('0048/0049 must already be applied; refusing 0050.');
  const backup = backupD1(target===imageVariantMigrationName?'0050-image-variants':target===numberSnapshotMigrationName?'0049-number-snapshots':undefined);
  if (!pending.length) return { applied: false, backup };
  runWrangler(['d1', 'migrations', 'apply', databaseName, '--remote', '--config', configFile]);
  const after = await appliedMigrations();
  if (!after.has(target)) throw new Error('目标迁移命令返回成功但迁移记录未出现，已停止验收。');
  return { applied: true, backup };
}

async function main() {
  if (process.env.CLOUDFLARE_ENV && process.env.CLOUDFLARE_ENV !== 'preview') throw new Error('仅允许 Preview 环境。');
  const command = process.argv.slice(2).find((arg) => arg.startsWith('--')) || '--verify-auth';
  assertLocalMigrationManifest();
  if (command === '--verify-auth') {
    const result = await verifyD1Identity();
    const latest = result.query?.result?.[0]?.results?.[0];
    console.log(`D1 DPAPI 认证通过：Preview 数据库 ${databaseName}（${databaseId}）；最新迁移 ${latest?.name ?? '未确认'}；未执行写入。`);
  } else if (command === '--backup') {
    await verifyD1Identity();
    const backup = backupD1();
    console.log(`Preview D1 备份完成：${backup.directory}；SHA-256 ${backup.hash}。`);
  } else if (command.startsWith('--backfill-full-ten=')) {
    await verifyD1Identity();
    const applied = await appliedMigrations();
    if (!applied.has(legacyFullTenMigrationName)) throw new Error('0044 尚未在 Preview D1 应用，已阻止满十期归档写入。');
    const issueNos = command.slice('--backfill-full-ten='.length).split(',').map((value) => Number(value.trim()))
      .filter((value) => Number.isSafeInteger(value) && value > 0);
    if (!issueNos.length || issueNos.length > 10) throw new Error('满十期回填必须提供 1-10 个有效期号。');
    const result = await backfillFullTenArchive([...new Set(issueNos)]);
    console.log('满十期归档定向回填完成：' + JSON.stringify(result.issues) + '；rows_read=' + result.rowsRead + '；rows_written=' + result.rowsWritten + '。');
  } else if (command.startsWith('--backfill-ten-plus=')) {
    await verifyD1Identity();
    const applied = await appliedMigrations();
    if (!applied.has(tenPlusMigrationName)) throw new Error('0045 尚未在 Preview D1 应用，已阻止十期及以上资料回填。');
    const issueNos = command.slice('--backfill-ten-plus='.length).split(',').map((value) => Number(value.trim()))
      .filter((value) => Number.isSafeInteger(value) && value > 0);
    if (!issueNos.length || issueNos.length > 10) throw new Error('十期及以上资料回填必须提供 1-10 个有效期号。');
    const result = await backfillTenPlusArchive([...new Set(issueNos)]);
    console.log('十期及以上资料定向回填完成：' + JSON.stringify(result.issues) + '；rows_read=' + result.rowsRead + '；rows_written=' + result.rowsWritten + '。');
  } else if (command.startsWith('--report-ten-plus=')) {
    await verifyD1Identity();
    const applied = await appliedMigrations();
    if (!applied.has(tenPlusMigrationName)) throw new Error('0045 尚未在 Preview D1 应用，已阻止十期及以上资料统计。');
    const issueNos = command.slice('--report-ten-plus='.length).split(',').map((value) => Number(value.trim()))
      .filter((value) => Number.isSafeInteger(value) && value > 0);
    if (!issueNos.length || issueNos.length > 10) throw new Error('十期及以上资料统计必须提供 1-10 个有效期号。');
    const result = await reportTenPlusArchive([...new Set(issueNos)]);
    console.log('十期及以上资料统计：' + JSON.stringify(result.issues) + '；rows_read=' + result.rowsRead + '。');
  } else if (command === '--apply-image-variants') {
    const result = await applyMigration(imageVariantMigrationName);
    console.log('0050 '+(result.applied?'applied':'already present; not rerun')+'; backup SHA-256 '+result.backup.hash+'; '+result.backup.directory);
  } else if (command === '--apply-number-snapshots') {
    const result = await applyMigration(numberSnapshotMigrationName);
    console.log(`0049 迁移${result.applied ? '已执行' : '已存在，无需重复执行'}；备份 SHA-256 ${result.backup.hash}。`);
  } else if (command === '--apply') {
    const result = await applyMigration();
    console.log(`0048 迁移${result.applied ? '已执行' : '已存在，无需重复执行'}；备份 ${result.backup.directory}；备份 SHA-256 ${result.backup.hash}。`);
  } else {
    throw new Error('用法：--verify-auth | --backup | --apply | --apply-number-snapshots | --apply-image-variants | --backfill-ten-plus=360,361,362,363');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'D1 受保护迁移失败。');
    process.exitCode = 1;
  }).finally(() => { d1Token = undefined; });
}

export { appliedMigrations, backfillFullTenArchive, migrationPath, verifyD1Identity };
