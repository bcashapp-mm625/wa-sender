import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { queue, usingRedis } from './store.js'
import { wa, startWhatsApp, requestPairingCode, unlink } from './wa.js'
import { startScheduler, sentToday, DAILY_CAP } from './scheduler.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PAGE = path.join(__dirname, 'index.html')
const PORT = process.env.PORT || 3000

const json = (res, code, obj) => {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (c) => {
      data += c
      if (data.length > 200000) reject(new Error('too large'))
    })
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}) } catch { reject(new Error('bad json')) }
    })
    req.on('error', reject)
  })

function statusPayload() {
  return {
    connected: wa.connected,
    needsLink: !wa.connected,
    qr: wa.connected ? null : wa.qrDataUrl,
    code: wa.connected ? null : wa.pairingCode,
    me: wa.me,
    error: wa.lastError,
    redis: usingRedis,
    dailyCap: DAILY_CAP,
  }
}

function parseTarget(body) {
  const phone = String(body.phone || '').replace(/\D/g, '')
  const text = String(body.text || '').trim()
  if (phone.length < 8 || phone.length > 15) return { error: 'رقم الهاتف مش صح، اكتبه بالكود الدولي من غير + مثال 201012345678' }
  if (!text) return { error: 'اكتب الرسالة الأول' }
  if (text.length > 4000) return { error: 'الرسالة طويلة أوي' }
  if (body.mode === 'now') return { phone, text, dueAt: Date.now() + 1500 }
  const value = Number(body.delayValue || 0)
  const unit = String(body.unit || 'min')
  const mult = unit === 'sec' ? 1000 : unit === 'hour' ? 3600000 : unit === 'min' ? 60000 : 0
  if (!mult) return { error: 'اختار الوحدة' }
  if (!Number.isFinite(value) || value <= 0) return { error: 'اكتب رقم أكبر من صفر' }
  const ms = value * mult
  if (ms > 30 * 24 * 3600000) return { error: 'أقصى تأخير 30 يوم' }
  return { phone, text, dueAt: Date.now() + ms }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = fs.readFileSync(PAGE)
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(html)
    }
    if (url.pathname === '/health') { res.writeHead(200); return res.end('ok') }
    if (url.pathname === '/api/status') {
      return json(res, 200, { ...statusPayload(), pending: (await queue.pending()).length, sentToday: await sentToday() })
    }
    if (url.pathname === '/api/messages') {
      return json(res, 200, { pending: await queue.pending(), history: await queue.history() })
    }
    if (req.method === 'POST' && url.pathname === '/api/pair') {
      const body = await readBody(req)
      const digits = String(body.phone || '').replace(/\D/g, '')
      if (digits.length < 8) return json(res, 400, { error: 'اكتب رقمك بالكود الدولي' })
      const code = await requestPairingCode(digits)
      return json(res, 200, { code })
    }
    if (req.method === 'POST' && url.pathname === '/api/schedule') {
      const body = await readBody(req)
      if (!wa.connected) return json(res, 409, { error: 'اربط واتساب الأول' })
      const t = parseTarget(body)
      if (t.error) return json(res, 400, { error: t.error })
      const id = crypto.randomUUID()
      await queue.add({ id, phone: t.phone, text: t.text, dueAt: t.dueAt, createdAt: Date.now(), status: 'pending' })
      return json(res, 200, { id, dueAt: t.dueAt })
    }
    if (req.method === 'POST' && url.pathname === '/api/cancel') {
      const body = await readBody(req)
      if (!body.id) return json(res, 400, { error: 'missing id' })
      await queue.drop(String(body.id))
      return json(res, 200, { ok: true })
    }
    if (req.method === 'POST' && url.pathname === '/api/unlink') {
      await unlink()
      return json(res, 200, { ok: true })
    }
    return json(res, 404, { error: 'not found' })
  } catch (e) {
    return json(res, 500, { error: e.message })
  }
})

server.listen(PORT, () => console.log('[server] listening on', PORT, 'redis=' + usingRedis))
startWhatsApp().catch((e) => console.error('[wa-start]', e.message))
startScheduler(10000)
