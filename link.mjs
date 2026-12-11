import makeWASocket, { Browsers, initAuthCreds, BufferJSON, proto } from '@whiskeysockets/baileys'
import Redis from 'ioredis'
import fs from 'node:fs'

const REDIS_URL = process.env.REDIS_URL || fs.readFileSync('/tmp/redis_url', 'utf8').trim()
const PHONE = (process.env.PAIR_PHONE || '201108824685').replace(/\D/g, '')
const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 3 })
const AUTH = 'auth:'
const write = (d, id) => redis.set(AUTH + id, JSON.stringify(d, BufferJSON.replacer))
const read = async (id) => {
  const raw = await redis.get(AUTH + id)
  return raw ? JSON.parse(raw, BufferJSON.reviver) : null
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)

async function authState() {
  const creds = (await read('creds')) || initAuthCreds()
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const out = {}
          for (const id of ids) {
            let v = await read(`${type}-${id}`)
            if (type === 'app-state-sync-key' && v) v = proto.Message.AppStateSyncKeyData.fromObject(v)
            out[id] = v
          }
          return out
        },
        set: async (data) => {
          const tasks = []
          for (const cat of Object.keys(data)) for (const id of Object.keys(data[cat])) {
            const v = data[cat][id]
            tasks.push(v ? write(v, `${cat}-${id}`) : redis.del(AUTH + `${cat}-${id}`))
          }
          await Promise.all(tasks)
        },
      },
    },
    saveCreds: () => write(creds, 'creds'),
  }
}

const main = async () => {
  const existing = await read('creds')
  if (existing && !existing.registered) {
    log('clearing unregistered creds')
    await redis.del(AUTH + 'creds')
  }

  const { state, saveCreds } = await authState()
  const registered = Boolean(state.creds.registered)
  log('registered before start:', registered)

  const sock = makeWASocket({
    auth: state,
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
    markOnlineOnConnect: false,
    connectTimeoutMs: 40000,
    keepAliveIntervalMs: 25000,
  })
  sock.ev.on('creds.update', saveCreds)

  let opened = false, closed = false, closedReason = ''
  sock.ev.on('connection.update', (u) => {
    if (u.qr) log('QR received (len ' + String(u.qr).length + ')')
    if (u.connection === 'open') { opened = true; log('OPEN as', sock.user?.id || '') }
    if (u.connection === 'close') {
      closed = true
      closedReason = u.lastDisconnect?.error?.message || String(u.lastDisconnect?.error || '')
      log('CLOSE', closedReason)
    }
  })

  if (!registered) {
    await sleep(4000)
    let code = ''
    for (let i = 0; i < 3 && !code; i++) {
      try {
        code = await sock.requestPairingCode(PHONE)
      } catch (e) {
        log('pair attempt', i + 1, 'failed:', e?.message || e)
        await sleep(4000)
      }
    }
    if (!code) { log('NO_CODE'); process.exit(2) }
    log('PAIRING_CODE ' + code)
    await redis.set('wa:paircode', JSON.stringify({ code, at: Date.now() }), 'EX', 900)
  }

  for (let i = 0; i < 90 && !opened && !closed; i++) await sleep(2000)
  if (!opened) { log('NOT_LINKED', closedReason); await redis.set('wa:linked', '0', 'EX', 600); process.exit(3) }

  log('LINKED')
  await redis.set('wa:linked', '1', 'EX', 3600)
  await sleep(3000)
  try {
    const jid = PHONE + '@s.whatsapp.net'
    await sock.sendMessage(jid, { text: '✅ تم الربط. دي رسالة اختبار من النسخة الجديدة.' })
    log('TEST_SENT ok')
  } catch (e) {
    log('TEST_FAIL', e?.message || e)
  }
  await sleep(2000)
  try { sock.end(undefined) } catch {}
  await sleep(500)
  process.exit(0)
}

main().catch((e) => { console.error('ERR', e?.stack || e); process.exit(1) })
