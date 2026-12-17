# Bonfire

Свой голосовой чат для компании друзей: голосовые комнаты, текстовые каналы с картинками и историей,
демонстрация экрана, личные чаты, кто в сети и во что играет. Вход только по личному ключу, открытой регистрации нет.

* **Приложение** (`app/`): Tauri 2 (Rust) + обычный HTML/JS. Rust отвечает за клавишу «нажми и говори»
  поверх игр (клавиша не перехватывается, игра её тоже видит), открытие ссылок и обновления.
* **Сервер** (`worker/`): Cloudflare Worker + один Durable Object (пользователи, каналы, история, кто где)
  + R2 для картинок. Голос и экран идут через Cloudflare Realtime (SFU), сервер только выдаёт сессии,
  поэтому секрет Realtime в приложение не попадает.

Всё укладывается в бесплатные тарифы Cloudflare для небольшой компании.

## Ключи

Ключи выдаёт владелец в меню `fotw-publish.exe` (двойной щелчок → пункт **8 «Ключи Bonfire»**):
выдать, отозвать, список. Ключ вида `bf-…` показывается один раз, имя в чате привязано к ключу,
а «админ» может добавлять и удалять каналы и чужие сообщения в общих каналах.
Ключи лежат в бакете игры `fotw-builds` в `_admin/bonfire-keys.json` (только SHA-256).
Отозванный ключ отключается из чата в течение минуты. Все, у кого есть ключ, сразу видят друг друга,
искать и добавлять друзей не нужно. Личные чаты видят только двое.

## Настройка сервера (один раз)

1. **R2**: создать бакет `bonfire-media` для картинок (приватный, без публичного доступа).
2. **Realtime**: в панели Cloudflare → Realtime → Serverless SFU → Create. Понадобятся **App ID** и **App Secret (token)**.
3. **Worker**: вписать `REALTIME_APP_ID` в `worker/wrangler.toml`, затем `cd worker && npm i && npx wrangler deploy`.
   Воркер читает ключи из бакета `fotw-builds` (привязка `KEYS`).
4. **Секрет** `REALTIME_APP_SECRET` (панель Cloudflare → Workers → bonfire → Settings → Variables, тип Secret).
5. Адрес воркера вписать в `app/src-tauri/server.txt` (он вшивается в приложение при сборке).
6. Проверка: `https://bonfire.<поддомен>.workers.dev/health` показывает `"realtime": true`.

Секреты и ключи в репозиторий не класть.

## Сборка

GitHub → Actions → **build** → Run workflow. В релизе появится `Bonfire-Setup.exe`
(прямая ссылка: `https://github.com/ramizdad28-jpg/bonfire/releases/latest/download/Bonfire-Setup.exe`).
Перед новой сборкой поднять версию в `app/src-tauri/tauri.conf.json` и `Cargo.toml`.
Приложение само находит новый релиз и предлагает обновиться.

## Разработка

* Сервер локально: `cd worker && npx wrangler dev`.
* Ключ для теста: положить свой `bonfire-keys.json` в локальный R2:
  `npx wrangler r2 object put fotw-builds/_admin/bonfire-keys.json --file keys.json --local`.
* Интерфейс в браузере: `cd app/ui && python -m http.server 5500`, открыть `http://127.0.0.1:5500`,
  в поле ключа вставить `http://127.0.0.1:8787 bf-…`.
