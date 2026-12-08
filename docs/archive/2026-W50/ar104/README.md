# AR-10.4 · Воспроизводимость

Продуктовый SHA `17c8e0aba8142832875581031e9c47d0f6b69ebb`; артефакты подготовлены в Work из чистого checkout. Node 24, WebKit 27.2 (Playwright WebKit 2370), профиль iPhone 13. WebKit установлен штатной командой Playwright, системные библиотеки из локального каталога AR-7, глобальные сетевые настройки прежние.

## Loopback HTTP

Собрать по lockfile после npm ci. Использовать такие же фикстуры, как в CI:
```bash
export VITE_SC_ORDINARY_SYNC=true VITE_ACCOUNT_EMAIL_CODES=true VITE_ACCOUNT_DELETION=true
export VITE_SUPABASE_URL=https://account-email-test.supabase.co VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_ci_mock
export GITHUB_SHA="$(git rev-parse HEAD)"
npm run build -- --emptyOutDir --outDir ar92-sc-dist
AR93_SCENARIO=ar101 AR92_RUNS=3 node scripts/ar92-activation-benchmark.mjs
AR93_SCENARIO=linked-history AR92_RUNS=1 AR93_ARCHIVES=2 AR93_EXPIRE_AT_CONSENT=1 node scripts/ar92-activation-benchmark.mjs
AR93_SCENARIO=linked-history AR92_RUNS=1 AR93_ARCHIVES=2 AR93_REPLAY=1 node scripts/ar92-activation-benchmark.mjs
```

[Точный скрипт](https://github.com/MusicMeasurer/shopping-app/blob/17c8e0aba8142832875581031e9c47d0f6b69ebb/scripts/ar92-activation-benchmark.mjs). [Дополнение границ](boundaries.patch) применяется к этому скрипту через `git apply --unidiff-zero boundaries.patch` в отдельном checkout. Затем запустить `AR93_SCENARIO=ar104-boundaries AR92_RUNS=3 node scripts/ar92-activation-benchmark.mjs`. Оно вводит отдельный loopback-порт, удерживает Pull до разрешения редактирования и один A-status до завершения A→B→A, проверяет два UUID по UI и выбранному профилю в IDB. Парольная форма отправляется штатным DOM requestSubmit после проверки её валидности. Это устраняет зависимость барьера от попадания указателем по кнопке при подготовке двух аккаунтов. Задержка ответов 45 мс, WebSocket upgrade учитывается отдельно и отклоняется стендом. Тайминги стенда характеризуют синтетические данные и браузер в Work.

## Локальный WebKit

[Итоги команд](local-tests.txt). Для preview в Work использован явный `--host 127.0.0.1` в копии Playwright-конфигурации. Rail- и viewport-тесты шли на обычной сборке. Email-тесты на сборке с теми же VITE_ACCOUNT_EMAIL_CODES, VITE_ACCOUNT_DELETION, VITE_SUPABASE_URL и ключом фикстуры, с выключенным SC-флагом. Проверка [двух размеров облачной ленты](rail.patch) параметризует штатный e4.spec.ts без изменений продукта. В отдельном checkout применить `git apply --unidiff-zero rail.patch`, затем запустить `AR104_CARD_SIZE=standard npx playwright test tests/e4.spec.ts --grep 'AR-10.3:'` и ту же команду с large. Свежий ввод, фокус и вертикальная позиция проверяются после обычного Pull.
