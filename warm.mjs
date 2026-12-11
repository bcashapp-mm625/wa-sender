// Daily warm-up: open the saved session and close it. Sends nothing.
import makeWASocket, { Browsers, initAuthCreds, BufferJSON, proto } from '@whiskeysockets/baileys'
import Redis from 'ioredis'
import fs from 'node:fs'

const REDIS_URL = process.env.REDIS_URL || fs.readFileSync('/tmp/redis_url', 'utf8').trim()
const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 3 })
const AUTH = 'auth:'
const write = (d, id) => redis.set(AUTH + id, JSON.stringify(d, BufferJSON.replacer))
const read = async (id) => {
  const raw = await redis.get(AUTH + id)
  return raw ? JSON.parse(raw, BufferJSON.reviver) : null
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)

const creds0 = await read('creds')
if (!creds0 || !creds0.registered) { log('WARM_FAIL no session'); process.exit(3) }

const state = {
  creds: creds0,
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
      for (const cat of Object.keys(data)) for (const id of Object.keys(data[cat])) {
        const v = data[cat][id]
        if (v) await write(v, `${cat}-${id}`)
      }
    },
  },
}
const sock = makeWASocket({
  auth: { creds: state.creds, keys: state.keys },
  browser: Browsers.ubuntu('Chrome'),
  syncFullHistory: false,
  markOnlineOnConnect: false,
  connectTimeoutMs: 40000,
  keepAliveIntervalMs: 25000,
})
sock.ev.on('creds.update', () => write(state.creds, 'creds'))

let opened = false, reason = ''
sock.ev.on('connection.update', (u) => {
  if (u.connection === 'open') opened = true
  if (u.connection === 'close') reason = u.lastDisconnect?.error?.message || 'closed'
})

for (let i = 0; i < 20 && !opened; i++) await sleep(2000)
if (opened) {
  log('WARM_OK', sock.user?.id || '')
  await redis.set('wa:linked', '1', 'EX', 7 * 86400)
  await redis.set('wa:heartbeat', String(Date.now()), 'EX', 120)
  await sleep(1500)
} else {
  log('WARM_FAIL', reason || 'timeout')
}
try { sock.end(undefined) } catch {}
await sleep(500)
process.exit(opened ? 0 : 2)
