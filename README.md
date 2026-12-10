# wa-sender

Arabic RTL page that schedules WhatsApp messages and sends them from a linked personal number at the chosen time, without the phone being online.

- Baileys (unofficial WhatsApp Web multi-device protocol) over WebSocket, no browser.
- Session credentials and the message queue live in Redis (Upstash free tier), so a host restart does not need a new QR.
- Express-free plain node:http server, one page, one small API.

Env: `PORT`, `REDIS_URL`, `APP_PASSCODE`.
