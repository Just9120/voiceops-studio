# VoiceOps Studio

VoiceOps Studio — PWA для подготовки аудио, транскрибации и работы с результатами. Product scope включает изолированные personal и commercial контуры; отдельный Colab поддерживается в пределах существующих возможностей. Фактические исполняемые поверхности:

1. **Google Colab** — batch-транскрибации в Google Docs и realtime-транскрибация в окне браузера.
2. **VoiceOps Studio PWA** — web-приложение с отдельной подготовкой WAV/FLAC до транскрибации, batch и realtime, авторизацией, Google Drive, Cloudflare R2, worker processing, history, analytics и diagnostics.

Personal Studio PWA работает и развивается. Яндекс Диск входит в согласованные требования. Полные готовые обычные транскрипции не хранятся отдельной постоянной копией в Studio. Live сохраняет текст до ручной очистки, а незавершённая обычная транскрибация — до полного документа, отмены или явного закрытия ошибки; это recovery state. Готовое аудио скачивается или экспортируется через временную сборку из доступных исходников. Colab не получает новые PWA/commercial возможности автоматически.

Единый бренд проекта — **VoiceOps Studio**, canonical repository `Just9120/voiceops-studio`. Colab запускается через `voiceops_batch.py` и `voiceops_realtime.py`. Каталоги, Compose, образы и постоянные тома используют префикс `voiceops-studio`. ElevenLabs доступен как провайдер распознавания.

Публичная информация Studio доступна без входа и API-запросов: [описание приложения](apps/studio/public/about.html), [обработка данных](apps/studio/public/privacy.html), [правила personal использования](apps/studio/public/terms.html). В развернутом Studio это `/about.html`, `/privacy.html`, `/terms.html`; страница входа и основная навигация содержат ссылки на них. Google Branding использует существующий canonical host и эти страницы после подтверждённой поставки.

## Рабочее состояние и восстановление

Требования, критерии и решения хранятся в [Project Spec](docs/project-spec.md), канонические команды — в этом README и [руководстве по проверкам](docs/runbooks/validation.md).

Для `Just9120/voiceops-studio` установлен локальный корень `~/.codex/project-state/github.com/just9120/voiceops-studio/`. Определяй проект по Git remote. `active/<goal-id>.md` содержит план и checkpoint одной текущей Goal, `backlog.md` — задачи и открытые обязательства, `audits/` — источники, отчёты и доказательства. Эти файлы хранятся вне Git и между машинами автоматически не синхронизируются.

В чистом клоне сначала проверь remote, свежий `origin/main` и применимые инструкции. Используй спецификацию, код, PR и первичные CI/CD records для восстановления подтверждённых фактов. Для продолжения незавершённой работы проверь точную базу и состояние её ветки, рабочей копии и PR. При передаче checkpoint убедись, что он доступен следующему исполнителю.

Commercial входит в будущий продуктовый scope. Его требования и границы собраны в [спецификации Commercial](docs/spec/commercial.md).

## Stack и карта кода

- Colab: `voiceops_batch.py`, `voiceops_realtime.py`, thin launchers в `notebooks/`; generated protobuf сохраняет собственные entrypoints/upstream.
- Studio: React 18 / TypeScript 5.6 / Vite 6 в `apps/studio`; Python/FastAPI, SQLAlchemy/Alembic и worker в `apps/studio-api`; PostgreSQL, Redis, FFmpeg; deployment files в `deploy/studio`, операции в `scripts`.
- Windows-клиент Studio: `scripts/voiceops_companion.py`, протокол и обработка в `scripts/local_worker`, упаковка в `deploy/companion`. Клиент выполняет задания на компьютере владельца с Nemotron или Parakeet. Установщик, привязка и ручной запуск описаны в [runbook Windows-клиента](docs/runbooks/local-worker.md).
- Пакеты: npm с `apps/studio/package-lock.json`; engines из `apps/studio/package.json`. Python CI 3.11, `requirements-dev.txt` + `constraints-dev.txt`, API requirements/constraints в `apps/studio-api`. Constraints фиксируют версии и не являются hash-integrity lock. Окружение и setup — [validation](docs/runbooks/validation.md).

## Быстрый старт и validation

Для платной batch-транскрибации Colab один раз создай отдельный пустой Google Doc за пределами папок исходников и результатов. Добавь его ID или ссылку в Colab Secret `COLAB_STT_RESERVATION_DOC_ID` и предоставь доступ к этому секрету во всех batch-ноутбуках, которые используют один манифест. Для всех таких сессий используй один и тот же документ. Журнал хранит технические ключи и состояния резервов. Не редактируй его вручную.

Если запуск прервался и исход распознавания неизвестен, при попытке повтора Colab покажет код резерва. В разделе «Восстановление после неизвестного результата» укажи этот код и ссылку на готовый Google Doc, если он есть. Если документа нет, сначала останови другие запуски этой записи и проверь папку результата, затем закрой резерв вручную. Закрытие не запускает распознавание. Следующий запуск при отсутствии документа может снова списать оплату.

### Проверки обычного PR

До push проверь совокупный diff, AC и затронутые зависимости. Выбери тесты по риску. Команды ниже помогают проверить формат diff и контракт репозитория. В GitHub Actions `selection` запускает лёгкие проверки на каждом изменении.

```bash
python scripts/ci_checks.py
git diff --check
```

Например, для изменения селектора CI в корне можно выполнить `python -m pytest -q tests/test_ci_validation.py`. Для изменения API-клиента Studio из `apps/studio/` — `node node_modules/vitest/vitest.mjs run src/apiClient.test.ts`. [Руководство по проверкам](docs/runbooks/validation.md#проверки-pr-до-push) описывает окружения, обязательные проверки и ограничения portable Python на Windows.

Обычный PR проходит обязательный CI в GitHub Actions. [Полная регрессия](docs/runbooks/validation.md#полная-регрессия-по-отдельному-поручению) запускается по отдельному запросу на конкретный SHA ветки.

### Запуск Studio

Установи зависимости и запусти Web из `apps/studio/`.

```bash
npm ci
npm run dev
```

Команды lint, build и интеграционных сценариев описаны в [руководстве по проверкам](docs/runbooks/validation.md#repository-checks).

Для локального API нужны отдельные тестовые PostgreSQL/Redis, migrations и synthetic configuration. Подготовка окружения и запуск `uvicorn studio_api.main:app` описаны в [validation runbook](docs/runbooks/validation.md).

Colab batch запускается вручную через `notebooks/voiceops_batch_colab.ipynb`. Оба thin launchers закрепляют проверенный полный commit SHA и проверяют SHA-256 скачанных runtime файлов до install/exec. Обновление launcher требует review новой revision и одновременной смены `GITHUB_REF` и expected hashes; скачивание с подвижной ветки не используется. Он поддерживает Drive/local file intake, bounded local-folder intake, `ru`/`en`/auto language modes, speaker diarization, Google Docs output и duplicate-protection manifest; destructive manifest clear вынесен в dry-run-first flow с backup и точным подтверждением. Realtime Colab проверяется по отдельному runbook. Обычные проверки и поставка выполняются по [AGENTS](AGENTS.md), [validation](docs/runbooks/validation.md) и [Studio operations](docs/runbooks/studio-platform-ops.md).

## Canonical и operational документы

| Документ | Назначение |
|---|---|
| [Источники требований](docs/project-spec.md#1-назначение-источники-и-область) | Согласованные источники, версии и трассировка; сами требования не разрешают implementation. |
| [AGENTS.md](AGENTS.md) | Правила работы, границы поручения и восстановление Goal. |
| [docs/project-spec.md](docs/project-spec.md) | Canonical product contract и индекс эпиков; формулировки AC — в docs/spec/*.md. |
| [docs/ci-cd-rules.md](docs/ci-cd-rules.md) | Профили CI/CD, merge gates, доверенные входы и восстановление. |
| [docs/architecture.md](docs/architecture.md) | Logical/runtime architecture, data flow и state ownership. |
| [docs/studio-processing-contract.md](docs/studio-processing-contract.md) | Детальные Studio processing invariants. |
| [SECURITY.md](SECURITY.md) | Security reporting, safe research boundaries и authority routing. |
| [docs/runbooks/validation.md](docs/runbooks/validation.md) | Repository и component validation commands. |
| [docs/runbooks/studio-platform-ops.md](docs/runbooks/studio-platform-ops.md) | Studio rollout и production operations. |
| [docs/runbooks/realtime-colab.md](docs/runbooks/realtime-colab.md) | Realtime Colab prototype, диагностика и ограничения runtime-проверок. |
| [docs/runbooks/local-worker.md](docs/runbooks/local-worker.md) | Windows-клиент personal: установка, привязка, локальные модели и восстановление. |

## Границы статусов

- Source presence не равна production LIVE.
- CI success не равен deployment success.
- Готовность проекта — READY / все актуальные продуктовые и технические AC проверенного origin/main; READY подтверждают код и подходящие автоматические проверки. Результат поставки восстанавливается по первичным records.
- Постоянный режим — Ad-hoc: пользователь использует проект и сообщает о багах, агент выполняет доступные проверки и исправления в разрешённой задаче. Плановой программы ручных тестов и отчётов пользователя по функциям нет.
- Текущая готовность не копируется из archive — она пересчитывается по соответствию кода актуальным требованиям. Известный дефект возвращает затронутый AC в работу.
