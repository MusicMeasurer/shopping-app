import json
from pathlib import Path

rows = [json.loads(line) for line in Path('ar84-measurements.jsonl').read_text().splitlines()]
assert len(rows) == 99
status = 'account_deletion_installation_status'
register = 'register_account_deletion_installation'
pull = 'pull_e4_account_changes_v2'
push = 'push_e4_account_changes_v3'

def endpoints(row):
    return [entry['path'].rsplit('/', 1)[1] for entry in row['trace']]

for row in rows:
    if row['revision'] != 'ar83':
        continue
    paths = endpoints(row)
    name = row['name']
    if name in ('cold-local', 'first-local', 'cloud-local'):
        assert row['mode'] == 'local' and row['http'] == row['ws'] == 0, row
    if name == 'cold-cloud':
        assert paths == [status, 'user', register, pull, 'user', 'e4_archive_completions', 'user'], row
    if name == 'resume':
        assert paths == ['user'] and row['status'] == 'synced', row
    if name in ('reconnect-empty', 'reconnect-queued'):
        assert paths.count(push) == int(name == 'reconnect-queued') and paths.count(pull) >= 1, row
    if name in ('cold-cloud', 'reconnect-empty', 'reconnect-queued', 'repeated', 'temporary-failure', 'manual', 'local-cloud'):
        assert row['status'] == 'synced', row
    if name == 'temporary-failure':
        failed = next(entry for entry in row['trace'] if entry['status'] == 503)
        success = next(entry for entry in row['trace'] if entry['path'] == failed['path'] and entry['status'] == 200 and entry['at'] > failed['at'])
        print('503 → следующий Auth:', success['at'] - failed['at'] - failed['ms'], 'мс')
print('Все 99 записей и целевые критерии HTTP/состояния проверены')
