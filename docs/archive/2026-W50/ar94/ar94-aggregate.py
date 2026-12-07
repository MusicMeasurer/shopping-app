"""Summarize loopback traces, preserving unmeasured columns and timing ranges."""
from collections import Counter, defaultdict
from pathlib import Path
from statistics import median
import csv
import json

root = Path(__file__).parent
revisions = ['base', 'ar84', 'ar92', 'ar93']
sha = dict(zip(revisions, [
    '463e9f12662c52f463f8db449f11cb414c962360',
    'c08099a8b8cd2d2180f464eeff7bfc178d001e9a',
    'd00facf9a507a4f9e22572d1d7c666d352b5876f',
    '7f97171a80251ec2cd926b99553714c871f674d1',
]))
measurements = defaultdict(list)

def add(path, revision=None):
    for line in path.read_text().splitlines():
        row = json.loads(line)
        if row.get('error'):
            raise ValueError(f"{path.name}: {row['name']} {row['error']}")
        rev = revision or row['revision']
        assert len(row['trace']) == row['http'], row
        measurements[path.name.split('__')[0],row['name'],rev].append(row)

for file in sorted(root.glob('*__*.jsonl')):
    _, suffix = file.stem.split('__', 1)
    add(file, suffix if suffix in sha else None)

def category(request):
    p = request['path']
    if p == '/auth/v1/user':
        return 'Auth GET user'
    if p == '/auth/v1/token':
        return {'password':'Password','refresh_token':'Refresh'}.get(request.get('grant'),'Other HTTP')
    if p == '/auth/v1/logout':
        return 'Logout'
    if '/pull_' in p:
        return 'Pull'
    if '/snapshot_' in p:
        return 'Snapshot'
    if '/push_' in p:
        return 'Push'
    if '/import_sc_archive_' in p:
        return 'Archive import'
    if '/e4_archive_' in p:
        return 'Archive read'
    if p.endswith('/register_account_deletion_installation'):
        return 'Installation registration'
    if p.endswith('/account_deletion_installation_status'):
        return 'Deletion status'
    return 'Other HTTP'

keys = ('HTTP','Auth GET user','Password','Refresh','Logout','Pull','Snapshot','Push',
        'Archive read','Archive import','Deletion status','Installation registration','Other HTTP',
        'WebSocket upgrade','UI ms','Done ms','Last HTTP ms')

def metrics(row):
    counts = Counter(category(req) for req in row['trace'])
    finishes = [req['at']+req['ms'] for req in row['trace'] if req['ms'] is not None]
    ui = row['uiMs']
    if ui is None and row['name'] in ('cloud-local','local-archive-1','local-archive-2'):
        ui = row['doneMs'] if row['name']=='cloud-local' else None
    return dict(counts, **{'HTTP':row['http'],'WebSocket upgrade':row['ws'],'UI ms':ui,
        'Done ms':row['doneMs'],'Last HTTP ms':max(finishes,default=None)})

summary = {}
for group, name, revision in measurements:
    samples = measurements[group,name,revision]
    assert sorted(row['iteration'] for row in samples) == [1,2,3], (group,name,revision)
    rows = [metrics(row) for row in samples]
    for metric in keys:
        values = [row.get(metric,0) for row in rows]
        if all(v is not None for v in values):
            summary[group,name,metric,revision] = median(values),min(values),max(values)

pairs = [('base','ar84'),('ar84','ar92'),('ar92','ar93'),('ar84','ar93'),('base','ar93')]
scenarios = sorted({(group,name) for group,name,_ in measurements})
for group in ('original','activation','operations'):
    count=sum(g==group for g,_ in scenarios)
    assert count == {'original':11,'activation':6,'operations':11}[group],(group,count)
    for g,name in scenarios:
        if g != group: continue
        required= revisions if g=='original' else ['ar84','ar92','ar93'] if g=='activation' else ['ar92','ar93']
        assert all((g,name,r) in measurements for r in required),(g,name)

def delta(before,after):
    if before is None or after is None:
        return None,None
    return after-before, (after-before)*100/before if before else None

with (root/'metrics.csv').open('w',newline='') as f:
    writer=csv.writer(f,lineterminator='\n')
    writer.writerow(['Suite','Scenario','Metric',*(f'{r} {x}' for r in revisions for x in ('median','min','max')),
                     *(f'{a} → {b} {x}' for a,b in pairs for x in ('absolute','percent'))])
    for g,name in scenarios:
        for metric in keys:
            cells = {r:summary.get((g,name,metric,r),(None,)*3) for r in revisions}
            writer.writerow([g,name,metric,*(n for r in revisions for n in cells[r]),
                            *(n for a,b in pairs for n in delta(cells[a][0],cells[b][0]))])
print('| Набор | Сценарий | HTTP до AR / AR-8.4 / AR-9.2 / итог | GET user | Результат, мс |')
print('|---|---|---:|---:|---:|')
def line(g,name,metric):
    return ' / '.join(str(x[0]) if (x:=summary.get((g,name,metric,r))) else '—' for r in revisions)
for g,name in scenarios:
    print(f"| {g} | {name} | {line(g,name,'HTTP')} | {line(g,name,'Auth GET user')} | {line(g,name,'Done ms')} |")

for name, http, users in [('cold-cloud',7,3),('local-cloud',7,3),('cold-local',0,0),('first-local',0,0)]:
    for row in measurements['original',name,'ar93']:
        m=metrics(row)
        assert m['HTTP']==http and m.get('Auth GET user',0)==users,(name,m)
        if http: assert m.get('Pull',0)==1 and m.get('Snapshot',0)==0
        else: assert not m['WebSocket upgrade']
for row in measurements['activation','linked-refresh','ar93']:
    m=metrics(row)
    assert m['HTTP']==8 and m['Auth GET user']==3 and m['Pull']==1 and m['Refresh']==1
for row in measurements['original','reconnect-queued','ar93']:
    assert metrics(row)['Push']==1 and row['status']=='synced'
for row in measurements['original','reconnect-empty','ar93']:
    assert metrics(row).get('Push',0)==0 and row['status']=='synced'
for name in ('local-archive-1','local-archive-2'):
    for row in measurements['operations',name,'ar93']:
        m=metrics(row)
        assert not any(m.get(key,0) for key in ('Push','Pull','Snapshot','WebSocket upgrade','Deletion status','Installation registration'))
