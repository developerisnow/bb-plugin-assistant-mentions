# Assistant Mentions — быстрый старт (RU)

Зовите внешних AI-ассистентов (**Claude Code, Codex, агентов Multica, Duet, Dots, Grok** или своего бота) через `@` прямо в треде [GetBB](https://github.com/get-bb/bb) — ответ приходит в тот же тред без копипаста и без бесконечных эхо-петель.

## Кого можно подключить

| Ассистент | Как подключается | Статус |
|---|---|---|
| **Claude Code** | Встроенный локальный CLI-мост (`assistant-mentions-setup` / `service.mjs --agent claude`, `claude -p --tools ""`) | **Проверено** (живой ответ, macOS) |
| **Codex** | Встроенный локальный CLI-мост (`assistant-mentions-setup` / `service.mjs --agent codex`, `codex exec -s read-only`) | **Проверено** (живой ответ, Linux и macOS) |
| **Агенты Multica** (`OMPi-1`, `agy-3` и др.) | Встроенный опциональный провайдер (`multicaEnabled: false` по умолчанию; `direct` или брокерский `bridge`, только разрешённые флэты/треды) | **Проверено** (живой ответ из треда Multica обратно в GetBB) |
| **Duet** | Внешний HTTP-мост: `GET /claims` → `GET /thread` → `POST /reply` с токеном `x-bb-plugin-token` | **Проверено** (живой ответ через внешний HTTP-мост) |
| **Dots** | Внешний HTTP-мост через HTTP API плагина или `BRIDGE_WEBHOOK_URL` | Через HTTP API, **не проверено нами** |
| **Grok** | Внешний HTTP-мост через HTTP API плагина, `BRIDGE_WEBHOOK_URL` или `BRIDGE_AGENT=command` | Через HTTP API, **не проверено нами** |
| **Свой бот / webhook** | `BRIDGE_WEBHOOK_URL` (`POST` JSON → `{ "text": "..." }`) или прямой HTTP API плагина | **Проверено** (автотесты и чистый демо-стенд) |

## Честно до установки

- **Трата токенов и лимит повторов:** каждый ответ внешнего ассистента запускает ход агента в треде (`bb.sdk.threads.send`) и тратит токены. Если зовёте локальный `claude` или `codex`, он тоже тратит свои токены/квоту. При сбое CLI мост делает до 3 попыток с паузой (`BRIDGE_MAX_ATTEMPTS`) и останавливается по этой заявке — причина видна в `service.mjs status`.
- **Только `localhost`:** встроенный мост работает только с локальным GetBB (`127.0.0.1`), наружу порты не открывает. Голосовой ассистент пока не входит (ему нужен доступ снаружи).
- **Хранение секретов (`0600`):** токен плагина не печатается в тред — мастер сохраняет его в `~/.bb-assistant-mentions/<id>.token` (`0600`). Если при установке моста для `claude` в окружении задан `CLAUDE_CODE_OAUTH_TOKEN`, он тоже сохраняется в `~/.bb-assistant-mentions/<id>.env` (`0600`, без попадания в `launchd` plist и логи).
- **Доступ CLI к диску:** `claude` запускается с `--tools ""` (инструменты отключены); `codex` запускается из пустой временной папки с `-s read-only` (запись закрыта, но файлы на диске, доступные вашему пользователю ОС, `codex` может читать).
- **Платформы:** Linux и macOS проверены. Windows — **не проверено**.

## Установка одним сообщением (Claude Code / Codex)

Отправьте своему агенту в GetBB **одно сообщение**:

```text
Установи плагин командой bb plugin install git:https://github.com/developerisnow/bb-plugin-assistant-mentions@v0.7.5 --yes, открой его скилл assistant-mentions-setup (путь есть в bb plugin list --json) и проведи меня до первого ответа ассистента в этом треде.
```

Агент поставит плагин по тегу `v0.7.5`, задаст **один вопрос** (кого звать — по умолчанию второй уже установленный локальный CLI), настроит плагин (не затирая `publicUrl`, `mentionLabel` и других ассистентов), запустит локальный мост как службу (`systemd --user` / `launchd`), проверит живой ответ `[From: ...]` в треде и выдаст команды остановки и удаления.

Для внешних ассистентов по HTTP API (**Duet**, а также свой мост для **Dots** / **Grok**) добавьте запись в `assistants` и подключайтесь к `/api/v1/plugins/assistant-mentions/http/claims`, `/thread` и `POST /reply` с заголовком `x-bb-plugin-token` (короткие рецепты — в [корневом README](../../README.md)).

## Как это выглядит

![Автодополнение @ в поле ввода GetBB: Duet, Dots, Grok, Claude Code, Codex](../../screenshots/mention-autocomplete.png)

![Ответы двух разных ассистентов (Codex и Duet) в одном треде](../../screenshots/thread-reply.png)

> *На скриншотах показан чистый локальный стенд GetBB: меню `@` с пятью ассистентами и ответы двух разных ассистентов (`Codex` и `Duet`) в одном треде.*

## Остановка, запуск и удаление одной командой

Подставьте `<PLUGIN_ROOT>` из `bb plugin list --json` и `id` ассистента (`claude`, `codex` или `reviewer`):

```bash
# Остановить мост и отключить автозапуск после перезагрузки (настройки сохраняются)
node "<PLUGIN_ROOT>/examples/minimal-bridge/service.mjs" stop --assistant "<id>"

# Снова запустить остановленный мост (включает автозапуск обратно)
node "<PLUGIN_ROOT>/examples/minimal-bridge/service.mjs" start --assistant "<id>"

# Удалить службу моста, локальные токен/env/стейт и выключить плагин
node "<PLUGIN_ROOT>/examples/minimal-bridge/service.mjs" uninstall --assistant "<id>" --disable-plugin
```

> Полное удаление плагина `bb plugin remove assistant-mentions` стирает его настройки и базу `claims` в `.bb` — при необходимости сделайте копию `.bb` заранее.
