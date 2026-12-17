# Bonfire

Свой голосовой чат для компании друзей: голосовые комнаты, текстовые каналы с картинками и историей,
демонстрация экрана, кто в сети и во что играет. Вход только по приглашению.

* **Приложение** (`app/`): Tauri 2 (Rust) + обычный HTML/JS. Rust отвечает за клавишу «нажми и говори»
  поверх игр (клавиша не перехватывается, игра её тоже видит), открытие ссылок и обновления.
* **Сервер** (`worker/`): Cloudflare Worker + один Durable Object (пользователи, каналы, история, кто где)
  + R2 для картинок. Голос и экран идут через Cloudflare Realtime (SFU), сервер только выдаёт сессии,
  поэтому секрет Realtime в приложение не попадает.

Всё укладывается в бесплатные тарифы Cloudflare для небольшой компании.

## Настройка сервера (один раз)

1. **R2**: создать бакет `bonfire-media` (приватный, без публичного доступа).
2. **Realtime**: в панели Cloudflare → Realtime → Serverless SFU → Create. Понадобятся **App ID** и **App Secret (token)**.
3. **Worker**: `cd worker && npm i && npx wrangler deploy` (или выложить через коннектор Cloudflare).
   В `wrangler.toml` вписать `REALTIME_APP_ID`.
4. **Секреты** (панель Cloudflare → Workers → bonfire → Settings → Variables, тип Secret):
   * `REALTIME_APP_SECRET` — токен приложения Realtime;
   * `OWNER_SETUP_CODE` — любой длинный пароль, им владелец входит в первый раз.
5. Проверка: `https://bonfire.<ваш-поддомен>.workers.dev/health` показывает `"realtime": true`.

Секреты в репозиторий не класть.

## Первый вход

* Владелец: в окне входа вставить `https://bonfire.<поддомен>.workers.dev код: <OWNER_SETUP_CODE>` и своё имя.
  Код владельца работает, только пока на сервере нет ни одного пользователя.
* Друзья: владелец жмёт «Пригласить друга», копирует строку и отправляет. Код одноразовый,
  после входа у друга свой ключ. Удалить друга можно, нажав на него в списке.

## Сборка

GitHub → Actions → **build** → Run workflow. В релизе появится `Bonfire-Setup.exe`
(прямая ссылка: `https://github.com/ramizdad28-jpg/bonfire/releases/latest/download/Bonfire-Setup.exe`).
Перед новой сборкой поднять версию в `app/src-tauri/tauri.conf.json` и `Cargo.toml`.
Приложение само находит новый релиз и предлагает обновиться.

## Разработка

* Сервер локально: `cd worker && echo OWNER_SETUP_CODE=test > .dev.vars && npx wrangler dev`.
* Интерфейс в браузере: `cd app/ui && python -m http.server 5500`, открыть `http://127.0.0.1:5500`,
  в приглашении указать `http://127.0.0.1:8787 код: test`. Голос в таком режиме работает, если на сервере настроен Realtime.
