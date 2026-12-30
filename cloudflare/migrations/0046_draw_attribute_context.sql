-- Draw attributes are an additive audit projection. Raw ordered numbers stay
-- in issues; source observations and the manually selected rule context are
-- retained separately so changing the current year cannot repaint history.

CREATE TABLE IF NOT EXISTS draw_rule_contexts (
  lottery_id TEXT NOT NULL,
  issue_year INTEGER NOT NULL,
  issue_no INTEGER NOT NULL,
  rule_year INTEGER NOT NULL,
  rule_version TEXT NOT NULL,
  selected_at TEXT NOT NULL,
  PRIMARY KEY (lottery_id, issue_year, issue_no)
);

CREATE INDEX IF NOT EXISTS idx_draw_rule_contexts_issue
  ON draw_rule_contexts(lottery_id, issue_year DESC, issue_no DESC);

CREATE TABLE IF NOT EXISTS draw_source_attributes (
  lottery_id TEXT NOT NULL,
  issue_year INTEGER NOT NULL,
  issue_no INTEGER NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('生肖', '波色')),
  values_json TEXT NOT NULL CHECK (json_valid(values_json)),
  source_ref TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  PRIMARY KEY (lottery_id, issue_year, issue_no, category, source_ref)
);

CREATE INDEX IF NOT EXISTS idx_draw_source_attributes_issue
  ON draw_source_attributes(lottery_id, issue_year DESC, issue_no DESC, category);
