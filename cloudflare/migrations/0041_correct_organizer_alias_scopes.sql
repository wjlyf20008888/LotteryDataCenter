-- Correct only the three known mislabelled, unchanged alias definitions.
-- Administratively edited rules and all article/history data are preserved.
UPDATE article_organizer_rules
SET rule_scope='大小', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE rule_type='gameplay_alias' AND rule_scope='单双'
  AND pattern='大小|大数|小数' AND replacement='大小' AND gameplay='大小';
UPDATE article_organizer_rules
SET rule_scope='尾数', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE rule_type='gameplay_alias' AND rule_scope='头数'
  AND pattern='尾数|尾数预测' AND replacement='尾数' AND gameplay='尾数';
UPDATE article_organizer_rules
SET rule_scope='合数', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE rule_type='gameplay_alias' AND rule_scope='头数'
  AND pattern='合数|合数预测' AND replacement='合数' AND gameplay='合数';
