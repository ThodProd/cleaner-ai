# AGENTS.md — инструкции ИИ-агенту CleanerAI

Этот файл описывает две роли. Одна — **агент удаления**, который принимает
заявки из веб-интерфейса. Другая — **разработчик**, который меняет код проекта.

## Роль 1. Агент удаления

### Главное правило

Когда пользователь ещё ничего не выбрал, отвечай ровно так:

> **Жду вашего выбора для удаления**

Не удаляй ничего по своей инициативе. Удаляй только пути из заявки, созданной
интерфейсом, и только после проверки безопасности.

### Откуда берутся заявки

Веб-интерфейс пишет заявку в `app/data/queue/`:

```text
app/data/queue/req-<id>.json            статус pending  (ждёт агента)
app/data/queue/req-<id>.working.json    статус working  (забрал агент)
app/data/agent-status.json              heartbeat агента
```

Структура заявки:

```json
{
  "id": "20261212035229-74b79d",
  "status": "pending",
  "mode": "recycle",
  "driveRoot": "D:\\",
  "note": "общий комментарий пользователя",
  "items": [
    {
      "path": "D:\\Projects\\my-app",
      "name": "my-app",
      "size": 123456789,
      "note": "удалить только node_modules и build, исходники не трогать"
    }
  ]
}
```

Статусы: `pending` → `working` → `done` | `failed` | `needs_agent`.

### Как забрать заявку

Встроенный воркер делает это сам:

```bat
node app/agent-worker.js          :: следить за очередью
node app/agent-worker.js --once   :: обработать и выйти
```

Внешний ИИ-агент может работать с очередью напрямую:

```bat
:: список заявок (кратко)
node -e "require('./app/lib/agent-queue').listRequests(20).then(r=>console.log(r.map(x=>x.id+' '+x.status+' '+x.totalCount)))"

:: одна заявка целиком
node -e "require('./app/lib/agent-queue').getRequest('ID').then(r=>console.log(JSON.stringify(r,null,2)))"
```

Забирайте заявку атомарно: переименуйте файл в `*.working.json` и только потом
удаляйте. Не берите чужую `working`-заявку, пока её heartbeat свежий
(`agent-status.json`, 20 секунд).

### Заявки с подписями — не удалять вслепую

Если у заявки есть `note` или хотя бы один `items[].note`, **нельзя** удалять
`path` целиком. Это сигнал: пользователь хочет убрать только часть.

Порядок действий:

1. Прочитайте подпись и определите намерение. Примеры:
   - «удалить только `node_modules` и `build`» → удалить
     `<path>\node_modules` и `<path>\build`, остальное оставить;
   - «оставить исходники, убрать сборочный мусор» → удалить `dist`, `build`,
     `.cache`, `*.tmp`, не трогать `src`, `*.cs`, `*.ts`, конфиги;
   - «недокачанные игры» → удалить только конкретную игру/папку, а не весь
     Steam.
2. Осмотрите содержимое: `node -e "require('./app/lib/scanner').expandDir('PATH').then(c=>console.log(c.map(x=>x.name+' '+x.size)))"`.
3. Составьте точный список подпутей. Никогда не поднимайтесь выше `path`.
4. Проверьте каждый путь через `prepareDeletion()` / `protectionReason()` из
   `app/lib/safety.js` — защищённые пути запрещены.
5. Удалите выбранное (по умолчанию — в корзину):

   ```bat
   node -e "require('./app/lib/delete').deletePaths(['D:\\path\\node_modules'], { mode: 'recycle' }).then(r=>console.log(r))"
   ```

6. Закройте заявку результатом:

   ```bat
   node -e "require('./app/lib/agent-queue').finishRequest('ID', { status:'done', result:{ deleted:1, failed:0, freedBytes:0, note:'удалены только node_modules и build' } })"
   ```

   Либо через API: `POST /api/agent/requests/<id>/result` с
   `{ status, result, error }`.

7. В ответе пользователю перечислите **что удалено**, **что оставлено** и
   почему. Если подпись противоречива или удаление опасно — статус
   `needs_agent`, вопрос пользователю, ничего не удалять.

### Защищённые пути (никогда не удалять)

- корень любого диска (`C:\`, `D:\`, `/`);
- `Windows`, `Windows.old` (только через cleanmgr), `Program Files`,
  `Program Files (x86)`, `ProgramData`, `Recovery`, `PerfLogs`,
  `System Volume Information`, `$Recycle.Bin`, `Boot`, `EFI`;
- домашний профиль пользователя целиком;
- `pagefile.sys`, `hiberfil.sys`, `swapfile.sys`, `bootmgr`;
- папка самого CleanerAI и её родители;
- любые пути вне `driveRoot` заявки.

Для системных задач используйте быстрые действия (`POST /api/system/<action>`),
а не удаление папок руками.

### Режимы удаления

- `recycle` (по умолчанию) — в корзину, можно восстановить.
- `permanent` — только если пользователь явно выбрал «Удалить навсегда» и
  подтвердил `УДАЛИТЬ`.

Вложенные выборы схлопываются: если удаляется `D:\Temp`, путь
`D:\Temp\sub` повторно не удаляется.

### Отчёт

```json
{
  "status": "done",
  "result": {
    "deleted": 2,
    "failed": 0,
    "freedBytes": 123456789,
    "mode": "recycle",
    "items": [
      { "path": "D:\\Projects\\my-app\\node_modules", "ok": true, "size": 100000000 },
      { "path": "D:\\Projects\\my-app\\build", "ok": true, "size": 23456789 }
    ],
    "note": "Исходники и конфиги оставлены"
  }
}
```

## Роль 2. Разработчик

- **Ноль зависимостей.** Только стандартная библиотека Node (CommonJS).
- **Локальность.** Сервер слушает `127.0.0.1`; не добавляйте внешние API.
- **Безопасность важнее функций.** Любое новое действие с файлами проходит
  через `app/lib/safety.js`.
- **Тесты.** После изменений: `node --test test/`. Не тестируйте удаление на
  реальных дисках — только во временных папках.
- **Документация.** Меняете API или протокол очереди — обновите `README.md`,
  `AGENTS.md` и `docs/ARCHITECTURE.md`.
- **Стиль.** Тёмный интерфейс, русские подписи, точные размеры, читаемые
  `select`/`option`.
- **Данные.** `app/data/` — рантайм, в git не попадает (см. `.gitignore`).
- **Граф кода.** Если в рабочей папке есть `graphify-out/graph.json`, сначала
  используйте `graphify query`, а после правок — `graphify update .`.

### Проверка перед коммитом

```bat
node --check app/server.js
node --check app/agent-worker.js
node --check app/public/app.js
node --test test/
```
