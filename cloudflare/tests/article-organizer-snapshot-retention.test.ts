import { readFile, readdir } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler';
import { organizeArticles } from '../src/article-organizer';
import { nowIso, type Env } from '../src/domain';

// A retained in-window record may own evidence whose raw article is gone.
describe('organizer snapshot retention', () => {
  it('preserves an in-window snapshot after its raw article is gone', async () => {
    const platform = await getPlatformProxy<Env>({
      configPath: 'wrangler.admin-local.toml', persist: false, remoteBindings: false,
    });
    try {
      const db = platform.env.DB;
      const migrations = new URL('../migrations/', import.meta.url);
      const files = (await readdir(migrations)).filter((file) => file.endsWith('.sql')).sort();
      if (!files.length) throw new Error('Missing local migrations');
      for (const file of files) {
        const sql = await readFile(new URL(file, migrations), 'utf8');
        await db.batch(unstable_splitSqlQuery(sql).map((query) => db.prepare(query)));
      }
      const now = nowIso();
      const source = await db.prepare(`INSERT INTO sources(source_key,name,base_url,lottery_id,license_status,access_status,is_enabled,created_at,updated_at)
        VALUES('retention-fixture','本地测试来源','https://organizer.test','new_macau_mark_six','approved','allowed',1,?,?) RETURNING id`)
        .bind(now, now).first<{ id: number }>();
      if (!source) throw new Error('Missing source');
      const column = await db.prepare(`INSERT INTO source_columns(source_id,column_key,name,list_url,rules_json,schedule_json,is_enabled,created_at,updated_at)
        VALUES(?,?,?,?,?,?,1,?,?) RETURNING id`)
        .bind(source.id, 'retention', '测试栏目', 'https://organizer.test/list', '{}', '{}', now, now).first<{ id: number }>();
      if (!column) throw new Error('Missing column');
      await db.prepare("INSERT INTO archives(archive_date,lottery_id,updated_at) VALUES('2026-12-22','new_macau_mark_six',?)").bind(now).run();
      await db.prepare(`INSERT INTO collection_issue_state(lottery_id,issue_no,issue_epoch,latest_draw_issue,open_time,effective_at,observed_at,source,source_payload_hash,status,updated_at)
        VALUES('new_macau_mark_six',356,1,355,?,?,?,?,?,'confirmed',?)`).bind(now, now, now, 'fixture', 'fixture', now).run();
      for (const issue of [355, 356]) {
        const title = issue + '期：回归系列0';
        const body = title + '\n' + issue + '期 回归系列0：【' + (issue === 356 ? '3' : '7') + '尾】开 ' + (issue === 356 ? '??' : '07 准');
        await db.prepare(`INSERT INTO articles(lottery_id,source_id,archive_date,issue_no,source_article_id,title,body_html,body_text,source_url,collected_at,updated_at,content_hash,review_status,is_prediction,is_deleted,source_column_id)
          VALUES('new_macau_mark_six',?,?,?,?,?,?,?,?,?,?,?,'approved',1,0,?)`)
          .bind(source.id, '2026-12-22', issue, 'article-' + issue, title, '<p>' + body + '</p>', body,
            'https://organizer.test/' + issue, now, now, 'hash-' + issue, column.id).run();
      }
      const env = { ...platform.env, CURRENT_ISSUE_API_URL: 'http://127.0.0.1:1/unavailable' };
      const initial = await organizeArticles(env, 'manual');
      expect(initial, initial.error).toMatchObject({ completed: true });
      const series = await db.prepare('SELECT id FROM article_organizer_series ORDER BY id LIMIT 1').first<{ id: number }>();
      if (!series) throw new Error('Missing organized series');
      const retainedRecord = await db.prepare('SELECT id,issue_key FROM article_organizer_records WHERE series_id=? AND issue_no=356')
        .bind(series.id).first<{ id: number; issue_key: string }>();
      if (!retainedRecord) throw new Error('Missing in-window record');
      // This snapshot represents a removed raw article. It cannot be rebuilt
      // from the candidates available during the next run.
      const snapshot = await db.prepare(`INSERT INTO article_organizer_evidence_snapshots
        (record_id,source_id,column_id,issue_key,issue_no,article_id,source_article_id,raw_title,body_fragment,direction,evidence_hash,raw_article_deleted,captured_at)
        VALUES(?,?,?,?,356,999999,'retired-article','historical','retained fragment','待核','historical-hash',1,?) RETURNING id`)
        .bind(retainedRecord.id, source.id, column.id, retainedRecord.issue_key, now).first<{ id: number }>();
      if (!snapshot) throw new Error('Missing historical snapshot');


      const previousRecord = await db.prepare('SELECT id,pick_text,numbers_json FROM article_organizer_records WHERE series_id=? AND issue_no=355')
        .bind(series.id).first<{ id: number; pick_text: string; numbers_json: string }>();
      if (!previousRecord) throw new Error('Missing previous issue record');
      await new Promise((resolve) => setTimeout(resolve, 20));
      await db.prepare(`UPDATE articles SET body_text=replace(body_text,'7尾','8尾'),
        body_html=replace(body_html,'7尾','8尾'),content_hash='changed-history',updated_at=? WHERE issue_no=355`).bind(nowIso()).run();
      const result = await organizeArticles(env, 'manual');
      expect(result, result.error).toMatchObject({ completed: true });
      const updatedRecord = await db.prepare('SELECT id,pick_text,numbers_json FROM article_organizer_records WHERE series_id=? AND issue_no=355')
        .bind(series.id).first<{ id: number; pick_text: string; numbers_json: string }>();
      expect(updatedRecord).not.toBeNull();
      expect([updatedRecord?.pick_text, updatedRecord?.numbers_json]).not.toEqual([previousRecord.pick_text, previousRecord.numbers_json]);
      const retained = await db.prepare('SELECT record_id,body_fragment,evidence_hash FROM article_organizer_evidence_snapshots WHERE id=?')
        .bind(snapshot.id).first<{ record_id: number; body_fragment: string; evidence_hash: string }>();
      expect(retained).toEqual({ record_id: retainedRecord.id, body_fragment: 'retained fragment', evidence_hash: 'historical-hash' });
    } finally {
      await platform.dispose();
    }
  }, 120_000);
});