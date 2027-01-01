import { readdir, readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery, type PlatformProxy } from 'wrangler';
import { lotteryManagerBaselineAttributes } from '../src/article-organizer-rule-library';
import { readPersistedDrawAttributes, persistDrawResult } from '../src/draw-persistence';

const lotteryId = 'draw_attribute_read_test';
const baseline = lotteryManagerBaselineAttributes(2026);

describe('persisted draw attribute reads', () => {
  let local: PlatformProxy<{ DB: D1Database }>;
  let db: D1Database;

  beforeAll(async () => {
    local = await getPlatformProxy<{ DB: D1Database }>({
      configPath: 'wrangler.collector-local.toml', persist: false, remoteBindings: false,
    });
    db = local.env.DB;
    const directory = new URL('../migrations/', import.meta.url);
    const files = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = await readFile(new URL(file, directory), 'utf8');
      await db.batch(unstable_splitSqlQuery(sql).map((statement) => db.prepare(statement)));
    }
  }, 60_000);

  afterAll(async () => { if (local) await local.dispose(); });

  const seed = async (issueNo: number, numbers: number[]) => {
    const source = `test:attributes:${issueNo}`;
    const zodiac = numbers.map((number) => baseline[number - 1].values.生肖);
    const wave = numbers.map((number) => baseline[number - 1].values.波色);
    await persistDrawResult(db, {
      lotteryId, issueYear: 2026, issueNo, drawDate: `2026-12-${String(issueNo - 350).padStart(2, '0')}`,
      numbers, source, sourceVerified: true, ruleYear: 2026,
      ruleVersion: 'lotterymanager-2026-reference', sourceAttributes: { 生肖: zodiac, 波色: wave },
    });
  };

  it('reads 360-363 numbers and both attributes from issues plus 0046', async () => {
    const cases = [
      [360, [1, 2, 3, 4, 5, 6, 7]],
      [361, [8, 9, 10, 11, 12, 13, 14]],
      [362, [15, 16, 17, 18, 19, 20, 21]],
      [363, [22, 23, 24, 25, 26, 27, 28]],
    ] as const;
    for (const [issueNo, numbers] of cases) await seed(issueNo, [...numbers]);

    for (const [issueNo, numbers] of cases) {
      const read = await readPersistedDrawAttributes(db, { lotteryId, issueYear: 2026, issueNo });
      expect(read?.status).toBe('ready');
      expect(read?.record?.orderedNumbers).toEqual(numbers);
      expect(read?.record?.frontSix).toEqual(numbers.slice(0, 6));
      expect(read?.record?.specialNumber).toBe(numbers[6]);
      expect(read?.record?.positions).toHaveLength(7);
      expect(read?.record?.positions.map((position) => position.attributes.生肖.value))
        .toEqual(numbers.map((number) => baseline[number - 1].values.生肖));
      expect(read?.record?.positions.map((position) => position.attributes.波色.value))
        .toEqual(numbers.map((number) => baseline[number - 1].values.波色));
      expect(read?.record?.positions.every((position) => position.sourceAttributes?.生肖 && position.sourceAttributes?.波色))
        .toBe(true);
    }
  });

  it('binds a new 2027 draw to 2026 and never repaints it on a replay', async () => {
    const key = { lotteryId: lotteryId + '_crossyear', issueYear: 2027, issueNo: 1 };
    const draw = { ...key, drawDate: '2027-01-01', numbers: [1,2,3,4,5,6,49], source: 'test:crossyear',
      sourceVerified: true, ruleYear: 2026, ruleVersion: 'lotterymanager-2026-reference' };
    expect((await persistDrawResult(db, draw)).status).toBe('inserted');
    expect((await readPersistedDrawAttributes(db, key))?.ruleYear).toBe(2026);
    expect((await persistDrawResult(db, { ...draw, ruleYear: 2027, ruleVersion: 'manual-newer' })).status).toBe('unchanged');
    const context = await db.prepare('SELECT rule_year,rule_version FROM draw_rule_contexts WHERE lottery_id=? AND issue_year=? AND issue_no=?')
      .bind(key.lotteryId, key.issueYear, key.issueNo).first();
    expect(context).toMatchObject({ rule_year: 2026, rule_version: 'lotterymanager-2026-reference' });
    const read = await readPersistedDrawAttributes(db, key);
    expect(read?.ruleYear).toBe(2026);
    expect(read?.status).toBe('ready');
    expect(read?.record?.positions[0].attributes.生肖.value).toBe(baseline[0].values.生肖);
  });

  it('does not read the 0045 article archive as draw data', async () => {
    await db.prepare(`INSERT INTO article_organizer_ten_plus_archive
      (article_key,source_id,column_id,source_article_id,archive_date,current_issue_no,current_issue_key,
       source_name,column_name,title,gameplay,sub_play,direction,record_count,issue_numbers_json,records_json,
       current_prediction_text,content_hash,verification_status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind('misleading-0045-360', 1, 1, 'misleading-article', '2026-12-30', 360, '2026-360',
        'archive-only', 'archive-only', 'not a draw source', '伪造生肖', '', '正选', 7, '[1,2,3,4,5,6,7]',
        JSON.stringify({ 生肖: ['伪造'], 波色: ['伪造'] }), '伪造', 'archive-hash', 'unverified', 'now', 'now').run();

    const read = await readPersistedDrawAttributes(db, { lotteryId, issueYear: 2026, issueNo: 360 });
    expect(read?.status).toBe('ready');
    expect(read?.record?.positions[0].attributes.生肖.value).toBe(baseline[0].values.生肖);
    expect(read?.record?.positions[0].attributes.波色.value).toBe(baseline[0].values.波色);
    expect(read?.record?.positions[0].attributes.生肖.value).not.toBe('伪造');
  });

  it('keeps seven numbers but leaves attributes pending without 0046 rule context', async () => {
    await persistDrawResult(db, {
      lotteryId: `${lotteryId}_pending`, issueYear: 2026, issueNo: 364, drawDate: '2026-12-14',
      numbers: [29, 30, 31, 32, 33, 34, 35], source: 'test:pending', sourceVerified: true,
    });
    const read = await readPersistedDrawAttributes(db, {
      lotteryId: `${lotteryId}_pending`, issueYear: 2026, issueNo: 364,
    });
    expect(read?.status).toBe('pending_review');
    expect(read?.record?.orderedNumbers).toEqual([29, 30, 31, 32, 33, 34, 35]);
    expect(read?.record?.positions[0].attributes.生肖).toEqual({ value: null, status: 'pending_review' });
    expect(read?.record?.positions[0].attributes.波色).toEqual({ value: null, status: 'pending_review' });

    await persistDrawResult(db, {
      lotteryId: `${lotteryId}_unregistered`, issueYear: 2026, issueNo: 365, drawDate: '2026-12-15',
      numbers: [36, 37, 38, 39, 40, 41, 42], source: 'test:unregistered', sourceVerified: true,
      ruleYear: 2026, ruleVersion: 'unregistered-rule-version',
    });
    const unregistered = await readPersistedDrawAttributes(db, {
      lotteryId: `${lotteryId}_unregistered`, issueYear: 2026, issueNo: 365,
    });
    expect(unregistered?.status).toBe('pending_review');
    expect(unregistered?.record?.positions[0].attributes.生肖).toEqual({ value: null, status: 'pending_review' });
  });
});
