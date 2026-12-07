import collections
import csv
import json
import statistics
import sys
from pathlib import Path

revisions = ('baseline', 'ar7', 'ar83')
names = {
    'first-local': 'Первый локальный запуск',
    'cold-local': 'Холодное открытие выбранного локального профиля',
    'cold-cloud': 'Холодный облачный запуск',
    'resume': 'Быстрый возврат в здоровый облачный профиль',
    'reconnect-empty': 'Возврат сети, пустая очередь',
    'reconnect-queued': 'Возврат сети, одна покупка в очереди',
    'repeated': 'Серия сигналов во время Pull',
    'temporary-failure': 'HTTP 503 Auth и автоматическое восстановление',
    'manual': 'Ручной повтор после отказа Pull',
    'cloud-local': 'Облако → локальный профиль',
    'local-cloud': 'Локальный → облачный профиль',
}
groups = collections.defaultdict(list)
for line in Path('ar84-measurements.jsonl').read_text().splitlines():
    row = json.loads(line)
    assert not row.get('error'), row
    if row['name'] == 'cloud-local':
        row['uiMs'] = row['doneMs']  # Both end at enabled local purchase input.
    assert row['uiAvailable'], row
    assert row['http'] == len(row['trace'])
    assert row['ws'] == len(row['wsTrace'])
    counts = collections.Counter()
    for request in row['trace']:
        path = request['path']
        if path.startswith('/auth/'):
            group = 'Auth'
        elif '/pull_' in path or '/snapshot_' in path:
            group = 'Pull'
        elif '/push_' in path:
            group = 'Push'
        elif '/e4_archive_' in path:
            group = 'Archive'
        elif path.endswith('account_deletion_installation_status'):
            group = 'Статус удаления'
        elif path.endswith('register_account_deletion_installation'):
            group = 'Регистрация установки'
        else:
            group = 'Прочие HTTP'
        counts[group] += 1
    row['counts'] = counts
    finishes = [call['at'] + call['ms'] for call in row['trace'] if call['ms'] is not None]
    row['lastHttpMs'] = max(finishes, default=None)
    groups[row['name'], row['revision']].append(row)

assert set(groups) == {(name, rev) for name in names for rev in revisions}
for key, group in groups.items():
    assert sorted(row['iteration'] for row in group) == [1, 2, 3], key

metrics = [('HTTP', 'http'), ('Auth', None), ('Pull', None), ('Push', None), ('Archive', None),
           ('Статус удаления', None), ('Регистрация установки', None), ('Прочие HTTP', None), ('WebSocket', 'ws'),
           ('Готовность UI, мс', 'uiMs'), ('Наблюдаемый результат, мс', 'doneMs'), ('Последний ответ HTTP, мс', 'lastHttpMs')]
pairs = [(0, 1), (1, 2), (0, 2)]

def delta(a, b):
    return (None, None) if a is None or b is None else (b-a, (b-a)*100/a if a else None)

def fmt(value):
    return '—' if value is None else str(value)

def fmt_delta(a, b):
    diff, pct = delta(a, b)
    return '—' if diff is None else f'{diff:+} ({fmt(None) if pct is None else f"{pct:+.1f}%"})'

with Path('ar84-metrics.csv').open('w', newline='') as csv_file:
    writer = csv.writer(csv_file, lineterminator="\n")
    writer.writerow(['scenario','metric',*revisions, 'abs_base_ar7','pct_base_ar7','abs_ar7_ar83','pct_ar7_ar83','abs_base_ar83','pct_base_ar83'])
    for name, title in names.items():
        print(f'\n#### {title}\n')
        print('| Показатель | База | AR-7 | AR-8.3 | Δ база → AR-7 | Δ AR-7 → AR-8.3 | Δ база → AR-8.3 |')
        print('|---|---:|---:|---:|---:|---:|---:|')
        for label, key in metrics:
            values = []
            for revision in revisions:
                samples = [row[key] if key else row['counts'][label] for row in groups[name,revision]]
                values.append(statistics.median(samples) if all(value is not None for value in samples) else None)
            writer.writerow([name,label,*values,*(v for a,b in pairs for v in delta(values[a], values[b]))])
            print('| '+' | '.join([label,*map(fmt,values),*(fmt_delta(values[a],values[b]) for a,b in pairs)])+' |')
