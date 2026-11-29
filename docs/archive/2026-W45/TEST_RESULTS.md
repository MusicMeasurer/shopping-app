# 2026-W45 · Результаты испытаний

[Оглавление архива](../INDEX.md) · [Актуальная точка входа](../../START_HERE.md)

<a name="log-041"></a>


<a name="log-041-h1"></a>

## 2026-11-05 · E2 — найден архив фактических CI-отчётов
- В `feature/cloud-schema-draft:.github/workflows/supabase-invitation-audit.yml` найден ранее настроенный механизм: push в ветку запускает disposable PostgreSQL audit; job `report` публикует `GITHUB_STEP_SUMMARY` и комментарий в PR #1 с исходом тестов и URL запуска. Механизм **не означает** возможность вручную dispatch через текущий GitHub-коннектор.
- Через GitHub API прочитаны комментарии PR #1; найдено 28 отчётов `Invitation 017 — disposable CI report`. Последний найденный успешный отчёт: commit `4696aac94e9804425edcb160df2b0df3193707a0`, run `41302559910`, URL https://github.com/MusicMeasurer/shopping-app/actions/runs/41302559910 ; все перечисленные в отчёте проверки success, включая upgrade preserves existing data и pre/post snapshot rehearsal.
- Этот workflow включает `Apply baseline 001-016` перед 017; успешный результат job `audit` доказывает выполнение этого шага **для указанного коммита на disposable PostgreSQL с Auth shim**. Это не доказывает самостоятельное выполнение `sql-postgres-lab.yml` для текущего HEAD и не является hosted Supabase HTTP/JWT проверкой.
- Вывод: повторный ручной запуск ради подтверждения существования работоспособной базовой установки 001–016 **не требуется**. Остаток E2 — зафиксировать проверенную ревизию и проверить воспроизводимость/ACL в целевой Supabase-конфигурации до E3.



