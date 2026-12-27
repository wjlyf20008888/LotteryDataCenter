-- Phase 2 rule data: the 2026 01-49 attribute fixture from the read-only
-- LotteryManager reference project.  This is additive and does not touch raw
-- articles, organizer history, images, comments or collection state.
--
-- Reference files (identical in both local LotteryManager directories):
--   src/LotteryManager.V6_1.Domain/NumberAttributes.cs
--   fixtures/attributes_2026.csv
-- The source fixture and its tests use the 01-24 / 25-49 size boundary.

UPDATE article_organizer_rule_catalog
SET rule_kind='annual', verification_status='verified', is_enabled=1,
    version='lotterymanager-2026-v1',
    source_reference='LotteryManager V6.1 read-only reference: NumberAttributes.cs + attributes_2026.csv (SHA-256 2D943FB47FA3981C66C9B335E52D241C81813D2CCA9BC2A89BFF95EDEDB6B2B1 / 567CDBF8335E9AACEBCFE399D472AB113776F50281288E49F9719465A605D3BC)',
    notes='2026年号码属性基准；2027年及年度生效边界未据此推断。', updated_at=datetime('now')
WHERE rule_key IN ('builtin.生肖','builtin.家禽野兽');

UPDATE article_organizer_rule_catalog
SET rule_kind='source_custom', verification_status='verified', is_enabled=1,
    version='lotterymanager-2026-v1',
    source_reference='LotteryManager V6.1 read-only reference: NumberAttributes.cs + attributes_2026.csv (SHA-256 2D943FB47FA3981C66C9B335E52D241C81813D2CCA9BC2A89BFF95EDEDB6B2B1 / 567CDBF8335E9AACEBCFE399D472AB113776F50281288E49F9719465A605D3BC)',
    notes='来源参考项目的2026年固定号码表；启用前仍保留版本和来源追踪。', updated_at=datetime('now')
WHERE rule_key IN ('builtin.波色','builtin.大小','builtin.半波','builtin.半半波','builtin.波色大小','builtin.大小单双');

WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM nums WHERE n < 49),
attrs AS (
  SELECT n,
    CASE WHEN n IN (1,2,7,8,12,13,18,19,23,24,29,30,34,35,40,45,46) THEN '红波'
         WHEN n IN (3,4,9,10,14,15,20,25,26,31,36,37,41,42,47,48) THEN '蓝波'
         ELSE '绿波' END AS wave,
    CASE ((n - 1) % 12)
      WHEN 0 THEN '马' WHEN 1 THEN '蛇' WHEN 2 THEN '龙' WHEN 3 THEN '兔'
      WHEN 4 THEN '虎' WHEN 5 THEN '牛' WHEN 6 THEN '鼠' WHEN 7 THEN '猪'
      WHEN 8 THEN '狗' WHEN 9 THEN '鸡' WHEN 10 THEN '猴' ELSE '羊' END AS zodiac,
    CASE WHEN n <= 24 THEN '小' ELSE '大' END AS size,
    CASE WHEN n % 2 = 0 THEN '双' ELSE '单' END AS parity
  FROM nums
)
INSERT OR IGNORE INTO article_organizer_rule_values
  (rule_id,effective_year,number,value,verification_status,source_reference,notes,created_at,updated_at)
SELECT c.id,2026,a.n,a.zodiac,'verified',c.source_reference,'LotteryManager 2026 fixture；年度生效边界待独立资料确认。',datetime('now'),datetime('now')
FROM attrs a JOIN article_organizer_rule_catalog c ON c.rule_key='builtin.生肖';

WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM nums WHERE n < 49),
attrs AS (
  SELECT n,
    CASE WHEN n IN (1,2,7,8,12,13,18,19,23,24,29,30,34,35,40,45,46) THEN '红波'
         WHEN n IN (3,4,9,10,14,15,20,25,26,31,36,37,41,42,47,48) THEN '蓝波'
         ELSE '绿波' END AS wave,
    CASE WHEN n <= 24 THEN '小' ELSE '大' END AS size
  FROM nums
)
INSERT OR IGNORE INTO article_organizer_rule_values
  (rule_id,effective_year,number,value,verification_status,source_reference,notes,created_at,updated_at)
SELECT c.id,2026,a.n,a.wave,'verified',c.source_reference,'LotteryManager 2026 fixture。',datetime('now'),datetime('now')
FROM attrs a JOIN article_organizer_rule_catalog c ON c.rule_key='builtin.波色';

WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM nums WHERE n < 49)
INSERT OR IGNORE INTO article_organizer_rule_values
  (rule_id,effective_year,number,value,verification_status,source_reference,notes,created_at,updated_at)
SELECT c.id,2026,n,CASE WHEN n <= 24 THEN '小' ELSE '大' END,'verified',c.source_reference,'LotteryManager 2026 fixture；01–24为小，25–49为大。',datetime('now'),datetime('now')
FROM nums JOIN article_organizer_rule_catalog c ON c.rule_key='builtin.大小';

WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM nums WHERE n < 49),
attrs AS (
  SELECT n,
    CASE ((n - 1) % 12)
      WHEN 0 THEN '马' WHEN 1 THEN '蛇' WHEN 2 THEN '龙' WHEN 3 THEN '兔'
      WHEN 4 THEN '虎' WHEN 5 THEN '牛' WHEN 6 THEN '鼠' WHEN 7 THEN '猪'
      WHEN 8 THEN '狗' WHEN 9 THEN '鸡' WHEN 10 THEN '猴' ELSE '羊' END AS zodiac
  FROM nums
)
INSERT OR IGNORE INTO article_organizer_rule_values
  (rule_id,effective_year,number,value,verification_status,source_reference,notes,created_at,updated_at)
SELECT c.id,2026,a.n,CASE WHEN a.zodiac IN ('牛','马','羊','鸡','狗','猪') THEN '家禽' ELSE '野兽' END,
  'verified',c.source_reference,'由2026年生肖映射及LotteryManager家禽/野兽白名单派生。',datetime('now'),datetime('now')
FROM attrs a JOIN article_organizer_rule_catalog c ON c.rule_key='builtin.家禽野兽';

WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM nums WHERE n < 49),
attrs AS (
  SELECT n,
    CASE WHEN n IN (1,2,7,8,12,13,18,19,23,24,29,30,34,35,40,45,46) THEN '红波'
         WHEN n IN (3,4,9,10,14,15,20,25,26,31,36,37,41,42,47,48) THEN '蓝波'
         ELSE '绿波' END AS wave,
    CASE WHEN n <= 24 THEN '小' ELSE '大' END AS size,
    CASE WHEN n % 2 = 0 THEN '双' ELSE '单' END AS parity
  FROM nums
)
INSERT OR IGNORE INTO article_organizer_rule_values
  (rule_id,effective_year,number,value,verification_status,source_reference,notes,created_at,updated_at)
SELECT c.id,2026,a.n,substr(a.wave,1,1)||a.parity,'verified',c.source_reference,'由2026年波色基准与单双公式派生。',datetime('now'),datetime('now')
FROM attrs a JOIN article_organizer_rule_catalog c ON c.rule_key='builtin.半波';

WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM nums WHERE n < 49),
attrs AS (
  SELECT n,
    CASE WHEN n IN (1,2,7,8,12,13,18,19,23,24,29,30,34,35,40,45,46) THEN '红'
         WHEN n IN (3,4,9,10,14,15,20,25,26,31,36,37,41,42,47,48) THEN '蓝'
         ELSE '绿' END AS wave,
    CASE WHEN n <= 24 THEN '小' ELSE '大' END AS size,
    CASE WHEN n % 2 = 0 THEN '双' ELSE '单' END AS parity
  FROM nums
)
INSERT OR IGNORE INTO article_organizer_rule_values
  (rule_id,effective_year,number,value,verification_status,source_reference,notes,created_at,updated_at)
SELECT c.id,2026,a.n,a.wave||a.size,'verified',c.source_reference,'由2026年波色基准与大小边界派生。',datetime('now'),datetime('now')
FROM attrs a JOIN article_organizer_rule_catalog c ON c.rule_key='builtin.波色大小';

WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM nums WHERE n < 49),
attrs AS (
  SELECT n,
    CASE WHEN n IN (1,2,7,8,12,13,18,19,23,24,29,30,34,35,40,45,46) THEN '红'
         WHEN n IN (3,4,9,10,14,15,20,25,26,31,36,37,41,42,47,48) THEN '蓝'
         ELSE '绿' END AS wave,
    CASE WHEN n <= 24 THEN '小' ELSE '大' END AS size,
    CASE WHEN n % 2 = 0 THEN '双' ELSE '单' END AS parity
  FROM nums
)
INSERT OR IGNORE INTO article_organizer_rule_values
  (rule_id,effective_year,number,value,verification_status,source_reference,notes,created_at,updated_at)
SELECT c.id,2026,a.n,a.wave||a.size||a.parity,'verified',c.source_reference,'由2026年波色、大小、单双基础属性派生。',datetime('now'),datetime('now')
FROM attrs a JOIN article_organizer_rule_catalog c ON c.rule_key='builtin.半半波';

WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM nums WHERE n < 49),
attrs AS (
  SELECT n,CASE WHEN n <= 24 THEN '小' ELSE '大' END AS size,CASE WHEN n % 2 = 0 THEN '双' ELSE '单' END AS parity FROM nums
)
INSERT OR IGNORE INTO article_organizer_rule_values
  (rule_id,effective_year,number,value,verification_status,source_reference,notes,created_at,updated_at)
SELECT c.id,2026,a.n,a.size||a.parity,'verified',c.source_reference,'由2026年大小边界与单双公式派生。',datetime('now'),datetime('now')
FROM attrs a JOIN article_organizer_rule_catalog c ON c.rule_key='builtin.大小单双';
