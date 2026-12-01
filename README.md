# zot-chrome-connect

Репозиторий объединяет две вещи:

- zot-расширение со slash-командой `/chrome`;
- локальный мост между Chrome side panel и `zot continuous`.

`/chrome` запускает мост, если он ещё не работает, и отправляет модели
инструкцию использовать `browser_action` для управления Chrome.

## Структура

```text
zot-chrome-connect/
  extension.json       zot-расширение
  connect.js           slash-команда /chrome
  bridge/
    bridge.js          мост side panel <-> continuous host
    package.json
    package-lock.json
    node_modules/      не в git
```

## Установка

### 1. Зависимости моста

```bash
cd path/to/zot-chrome-connect/bridge
npm install
```

### 2. Shim для запуска моста

```bash
mkdir -p ~/.local/bin
cat > ~/.local/bin/zot-continuous-bridge <<'EOF'
#!/bin/sh
exec node path/to/zot-chrome-connect/bridge/bridge.js "$@"
EOF
chmod +x ~/.local/bin/zot-continuous-bridge
```

### 3. Расширение

Вариант A — симлинк на этот репозиторий (правки подхватываются сразу):

```bash
ln -s path/to/zot-chrome-connect "$ZOT_HOME/extensions/zot-chrome-connect"
```

Вариант B — копия через zot:

```bash
zot ext install path/to/zot-chrome-connect
```

После установки в TUI набери `/reload-ext` или перезапусти сессию.

## Требования

- В Chrome установлен unpacked extension `zot-chrome-operator` и открыт
  side panel (клик по иконке). Без подключённого side panel `browser_action`
  вернёт «Chrome extension not connected». См.
  [Install the Chrome extension](https://github.com/patriceckhart/zot-chrome-operator#install-the-chrome-extension).
- В `PATH` должна быть команда `zot-continuous-bridge` (shim на мост).
- Tool `browser_action` должен быть доступен в сессии:
  - в attached-режиме его даёт continuous host через
    `--ext "$ZOT_HOME/extensions/zot-chrome-operator/server"`;
  - в обычной TUI запускай `zot --ext "$ZOT_HOME/extensions/zot-chrome-operator/server"`.

## Переменные окружения

| Переменная | Значение |
|---|---|
| `ZOT_CHROME_BRIDGE` | команда запуска моста (default `zot-continuous-bridge`) |
| `ZOT_CONTINUOUS_SOCKET` | путь к `host.sock` (default `~/continuous-store/host.sock`) |
| `PORT` | порт моста (default 9224) |
