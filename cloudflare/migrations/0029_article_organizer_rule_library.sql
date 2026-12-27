-- Article organizer phase 2: one versioned rule catalog for recognition and
-- number attributes.  This migration is additive and does not rewrite raw
-- articles, organizer history, images, comments or collection state.

CREATE TABLE IF NOT EXISTS article_organizer_rule_catalog (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_key TEXT NOT NULL UNIQUE,
  category_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  rule_kind TEXT NOT NULL CHECK (rule_kind IN ('fixed', 'annual', 'source_custom')),
  verification_status TEXT NOT NULL DEFAULT 'pending_review'
    CHECK (verification_status IN ('pending_review', 'verified', 'disabled')),
  is_enabled INTEGER NOT NULL DEFAULT 0 CHECK (is_enabled IN (0, 1)),
  version TEXT NOT NULL DEFAULT 'v1',
  source_reference TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_article_organizer_rule_catalog_category
  ON article_organizer_rule_catalog(category_key, verification_status, is_enabled, updated_at);

CREATE TABLE IF NOT EXISTS article_organizer_rule_values (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id INTEGER NOT NULL REFERENCES article_organizer_rule_catalog(id) ON DELETE CASCADE,
  effective_year INTEGER,
  effective_issue_from INTEGER,
  effective_issue_to INTEGER,
  effective_date_from TEXT,
  effective_date_to TEXT,
  number INTEGER CHECK (number IS NULL OR (number >= 1 AND number <= 49)),
  value TEXT NOT NULL,
  verification_status TEXT NOT NULL DEFAULT 'pending_review'
    CHECK (verification_status IN ('pending_review', 'verified', 'disabled')),
  source_reference TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(rule_id, effective_year, effective_issue_from, effective_issue_to,
    effective_date_from, effective_date_to, number, value)
);

CREATE INDEX IF NOT EXISTS idx_article_organizer_rule_values_lookup
  ON article_organizer_rule_values(rule_id, effective_year, number, verification_status);

CREATE TABLE IF NOT EXISTS article_organizer_rule_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id INTEGER NOT NULL REFERENCES article_organizer_rule_catalog(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  changed_at TEXT NOT NULL,
  change_reason TEXT NOT NULL DEFAULT '',
  UNIQUE(rule_id, version)
);

CREATE INDEX IF NOT EXISTS idx_article_organizer_rule_versions_rule
  ON article_organizer_rule_versions(rule_id, changed_at DESC, id DESC);

-- Seed only the catalog metadata.  Annual and source-defined mappings remain
-- pending and disabled until a reliable rule source is entered by an admin.
INSERT OR IGNORE INTO article_organizer_rule_catalog
  (rule_key,category_key,display_name,rule_kind,verification_status,is_enabled,version,source_reference,notes,created_at,updated_at)
VALUES
  ('builtin.生肖','生肖','生肖及年度映射','annual','pending_review',0,'v1','尚未录入经过核验的规则来源','未确认年度映射前不得用于派生号码。',datetime('now'),datetime('now')),
  ('builtin.波色','波色','波色','source_custom','pending_review',0,'v1','尚未录入经过核验的规则来源','不得使用隐藏硬编码号码表。',datetime('now'),datetime('now')),
  ('builtin.单双','单双','号码单双','fixed','verified',1,'v1','01–49 算术属性公式','由号码奇偶性直接计算。',datetime('now'),datetime('now')),
  ('builtin.大小','大小','号码大小','source_custom','pending_review',0,'v1','尚未核实当前来源的大小边界','不同来源边界未确认前不派生号码。',datetime('now'),datetime('now')),
  ('builtin.家禽野兽','家禽野兽','家禽野兽','annual','pending_review',0,'v1','尚未录入年度生肖分组来源','依赖年度生肖映射。',datetime('now'),datetime('now')),
  ('builtin.头数','头数','头数','fixed','verified',1,'v1','01–49 算术属性公式','号码十位头数，01–09 为 0 头。',datetime('now'),datetime('now')),
  ('builtin.尾数','尾数','尾数','fixed','verified',1,'v1','01–49 算术属性公式','号码个位尾数。',datetime('now'),datetime('now')),
  ('builtin.合数','合数','合数','fixed','verified',1,'v1','01–49 算术属性公式','号码十位与个位相加。',datetime('now'),datetime('now')),
  ('builtin.合数单双','合数单双','合数单双','fixed','verified',1,'v1','01–49 算术属性公式','合数结果的奇偶性。',datetime('now'),datetime('now')),
  ('builtin.半波','半波','半波','source_custom','pending_review',0,'v1','尚未录入经过核验的规则来源','依赖波色及来源定义。',datetime('now'),datetime('now')),
  ('builtin.半半波','半半波','半半波','source_custom','pending_review',0,'v1','尚未录入经过核验的规则来源','依赖来源定义。',datetime('now'),datetime('now')),
  ('builtin.波色大小','波色大小','波色大小','source_custom','pending_review',0,'v1','尚未录入经过核验的规则来源','依赖波色与大小规则。',datetime('now'),datetime('now')),
  ('builtin.大小单双','大小单双','大小单双','source_custom','pending_review',0,'v1','尚未核实当前来源的组合规则','不得使用未核实边界。',datetime('now'),datetime('now')),
  ('builtin.前后肖','前后肖','前肖后肖','source_custom','pending_review',0,'v1','尚未录入来源定义','来源定义不一致时保持待核验。',datetime('now'),datetime('now')),
  ('builtin.号码段','号码段','号码段','source_custom','pending_review',0,'v1','尚未录入来源定义','不得把具体分段值当作规则本身。',datetime('now'),datetime('now')),
  ('builtin.五行','五行','年度五行','annual','pending_review',0,'v1','尚未录入经过核验的年度来源','年度无法确认时暂停映射。',datetime('now'),datetime('now')),
  ('builtin.生肖号码组合','生肖号码组合','生肖与号码组合','annual','pending_review',0,'v1','尚未录入经过核验的年度来源','生肖与号码必须分别核验。',datetime('now'),datetime('now')),
  ('builtin.其他','其他','其他已识别玩法','source_custom','pending_review',0,'v1','待人工核验','无法确认的内容进入待核验。',datetime('now'),datetime('now'));

