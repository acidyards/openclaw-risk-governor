# openclaw-risk-governor

[English version](README.md)

**Дневной и недельный лимиты убытка и kill-switch стратегии для агентов, которые торгуют или делают ставки, в том числе на бумаге. Лимиты соблюдает код, а не модель.**

| Стоп | Когда срабатывает | Когда снимается |
|---|---|---|
| day | P/L за день ≤ лимита, или N проигрышей подряд за день | сам, в полночь по местному времени |
| week | P/L с понедельника ≤ лимита | вручную |
| kill | за последние N сделок ROI ниже порога, или доля выигрышей ниже безубыточной по коэффициентам за вычетом запаса | вручную |

Пока стоп активен, воркер продолжает работать, но помечает новые сделки как **теневые**. Они не попадают в основной P/L, и видно, сколько стоп сэкономил или стоил. На реальных деньгах сделку лучше просто пропускать. Уведомления уходят в Telegram через `openclaw message send` или через очередь отправки из [openclaw-telegram-triggers](https://github.com/acidyards/openclaw-telegram-triggers), где каждое сообщение отправляется ровно один раз.

```bash
node skills/risk-governor/scripts/risk_governor.mjs evaluate --config governor.json   # каждую минуту
node skills/risk-governor/scripts/risk_governor.mjs check --config governor.json      # 0 = можно, 10 = стоп
node skills/risk-governor/scripts/risk_governor.mjs reset --config governor.json --scope week
```

- Работает с любым журналом сделок: папкой JSON-файлов или одним JSONL-файлом. Поля задаются путями через точку.
- Корректно работает с часовыми поясами: IANA-имена, полночь и начало недели учитывают переход на летнее время.
- Учитываются только сделки, созданные после запуска или после последнего сброса этого стопа.
- Нужен Node 22+, зависимостей нет. Шаблон настроек: [governor.example.json](skills/risk-governor/templates/governor.example.json). Инструкция для агента: [SKILL.md](skills/risk-governor/SKILL.md).

## Другие инструменты для OpenClaw

- [openclaw-telegram-triggers](https://github.com/acidyards/openclaw-telegram-triggers): запуск скриптов по сообщениям Telegram-канала и slash-командам без токенов LLM
- [openclaw-browser-maintenance](https://github.com/acidyards/openclaw-browser-maintenance): плановый перезапуск и очистка браузера OpenClaw без срыва задач
- [openclaw-risk-governor](https://github.com/acidyards/openclaw-risk-governor): дневной и недельный лимиты убытка и kill-switch для торговых агентов и агентов ставок
- [openclaw-token-audit](https://github.com/acidyards/openclaw-token-audit): ищет, на что агент тратит токены, когда простаивает
- [openclaw-mac-mini-server](https://github.com/acidyards/openclaw-mac-mini-server): проверка Mac, на котором OpenClaw работает круглосуточно

## Лицензия

MIT-0
