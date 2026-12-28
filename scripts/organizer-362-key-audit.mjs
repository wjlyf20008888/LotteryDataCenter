import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAudit } from './organizer-362-audit.mjs';
import { planOrganizerSeriesKeyReuse } from '../cloudflare/src/organizer-series-key-reuse.ts';

// The helper is the working-tree planner. Its proposal is evidence for review,
// never permission to merge or proof of historical rule/annual identity.
export function summarizeKeyAudit({ beforeSeries, beforeEvidence, afterSeries, afterEvidence, tombstones, canonicalGameplayName, report }) {
  const group = rows => {
    const result = new Map();
    for (const r of rows) {
      const list = result.get(r.series_id) ?? [];
      list.push({ articleId: r.article_id, issueKey: r.issue_key, pickText: r.pick_text,
        sourceLabel: r.source_label, direction: r.direction, conflict: r.mark === 'conflict' });
      result.set(r.series_id, list);
    }
    return result;
  };
  const identity = (r, evidence) => ({
    id: r.id, sourceId: r.source_id, columnId: r.column_id, seriesKey: r.series_key,
    normalizedTitle: r.normalized_title, gameplay: r.gameplay, subPlay: r.sub_play ?? '',
    direction: r.direction, recognitionStatus: r.recognition_status, evidence: evidence.get(r.id) ?? [],
  });
  const oldEv = group(beforeEvidence), newEv = group(afterEvidence);
  const old = beforeSeries.map(r => identity(r, oldEv));
  const addedIds = new Set(report.rows.map(r => r.id));
  const incoming = afterSeries.filter(r => addedIds.has(r.id)).map(r => identity(r, newEv));
  const blocked = tombstones.map(r => ({ sourceId: r.source_id, columnId: r.column_id, seriesKey: r.series_key }));
  const plans = planOrganizerSeriesKeyReuse(incoming, old, blocked, canonicalGameplayName);
  const reused = new Map(plans.map(p => [incoming[p.incomingIndex].id, p]));
  const transitions = {}, subPlay = {}, keyChanges = {}, samples = {};
  const priority = report.rows.filter(r => r.action === 'priority_merge_review');
  for (const r of priority) {
    const o = r.candidates[0], a = o.seriesKey.split('|'), b = r.seriesKey.split('|');
    const transition = o.gameplay + ' → ' + r.gameplay;
    transitions[transition] = (transitions[transition] ?? 0) + 1;
    const x = (o.subPlay ?? '').split('·'), y = (r.subPlay ?? '').split('·');
    const shape = o.subPlay === r.subPlay ? 'equal'
      : x.length === 2 && y.length === 2 && x[1] === y[1]
        ? x[0] === o.gameplay && y[0] === r.gameplay ? 'same_tail_gameplay_heads' : 'same_tail_other_heads'
        : 'different_tail_or_shape';
    subPlay[shape] = (subPlay[shape] ?? 0) + 1;
    const changed = a.slice(0, -2).join('|') === b.slice(0, -2).join('|')
      && a.at(-1) === b.at(-1) && a.at(-2) !== b.at(-2);
    const change = changed ? 'gameplay_only' : 'other';
    keyChanges[change] = (keyChanges[change] ?? 0) + 1;
    if (!samples[transition]) samples[transition] = { oldId: o.id, newId: r.id, oldKey: o.seriesKey, newKey: r.seriesKey };
  }
  const matches = priority.filter(r => reused.get(r.id)?.existingId === r.proposedTargetId);
  return { baseline: report.baseline ?? 'db89a140', total: report.rows.length, priority: priority.length, keyChanges,
    transitions, subPlay, helperProposedForPriority: matches.length,
    priorityNotProposed: priority.length - matches.length, evidenceClassification: report.evidenceClassification,
    ruleVersionEvidence: report.ruleVersionEvidence, evidenceDimensions: report.evidenceDimensions, samples,
    groups: report.rows.map(r => ({ id: r.id, category: r.category, action: r.action,
      proposedTargetId: r.proposedTargetId, helperTargetId: reused.get(r.id)?.existingId ?? null,
      candidates: r.candidates.map(c => ({ id: c.id, identityEvidence: c.identityEvidence })),
      titleOnlyEvidence: r.titleOnlyEvidence })),
    caveat: 'Offline proposals only. Current catalog versions do not establish historical rule versions. Numeric-only keys and missing raw provenance remain unverified.' };
}

async function main(args) {
  const details = args.includes('--details');
  const dirs = args.filter(a => a !== '--details');
  if (dirs.length !== 1 || dirs[0].startsWith('--')) throw new Error('Usage: node scripts/organizer-362-key-audit.mjs <pinned backup directory> [--details]');
  let output;
  await runAudit(dirs[0], data => { output = summarizeKeyAudit(data); });
  if (!details) delete output.groups;
  console.log(JSON.stringify(output, null, 2));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => {
    console.error('Key audit failed:', error.message);
    process.exitCode = 1;
  });
}
