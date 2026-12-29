"""Measure local SQLite VM work and plans; never opens the backup for writing."""
import hashlib
import json
import pathlib
import sqlite3
import sys
import time

request = json.load(sys.stdin)
log = sys.stderr if request.get('exportDatabase') else sys.stdout
dump = pathlib.Path(request['dump']).read_bytes()
db = sqlite3.connect(':memory:')
db.execute('PRAGMA temp_store=MEMORY')
db.executescript(dump.decode('utf-8-sig'))
print(json.dumps({'engine': 'local SQLite', 'version': sqlite3.sqlite_version,
                  'dumpSha256': hashlib.sha256(dump).hexdigest(),
                  'series': db.execute('SELECT count(*) FROM article_organizer_series').fetchone()[0],
                  'records': db.execute('SELECT count(*) FROM article_organizer_records').fetchone()[0],
                  'snapshots': db.execute('SELECT count(*) FROM article_organizer_evidence_snapshots').fetchone()[0],
                  'operations': dict(db.execute('SELECT state,count(*) FROM article_organizer_closure_operations GROUP BY state'))}), file=log)

def measure(sql):
    plan = [r[3] for r in db.execute('EXPLAIN QUERY PLAN ' + sql)]
    ticks = 0
    def progress():
        nonlocal ticks
        ticks += 1
        return 0
    db.set_progress_handler(progress, 1000)
    start = time.perf_counter()
    try:
        rows = sorted(tuple(row) for row in db.execute(sql))
    finally:
        db.set_progress_handler(None, 0)
    return rows, {'vmStepsLowerBound': ticks * 1000, 'vmStepsUpperBound': (ticks + 1) * 1000,
                  'ms': round((time.perf_counter() - start) * 1000), 'plan': plan}

baseline, old = measure(request['baseline'])
optimized, new = measure(request['optimized'])
if not request.get('fullPlan'):
    for metrics in (old, new):
        metrics['plan'] = [p for p in metrics['plan'] if p.startswith(('SCAN o', 'SCAN op', 'MATERIALIZE', 'SEARCH j USING'))]
print(json.dumps({'baseline': old, 'optimized': new, 'sameRows': baseline == optimized,
                  'hiddenCount': len(optimized), 'localOnly': True}, ensure_ascii=False), file=log)
if request.get('exportDatabase'):
    sys.stdout.buffer.write(db.serialize())
db.close()
if baseline != optimized:
    sys.exit('Closure visibility differs')
