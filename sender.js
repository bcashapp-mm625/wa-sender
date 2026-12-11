import makeWASocket, { Browsers, initAuthCreds, BufferJSON, proto } from '@whiskeysockets/baileys'
import Redis from 'ioredis'

const REDIS_URL = process.env.REDIS_URL || ''
if (!REDIS_URL) { console.error('missing REDIS_URL'); process.exit(1) }
const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 3 })

const AUTH = 'auth:'
const write = (data, id) => redis.set(AUTH + id, JSON.stringify(data, BufferJSON.replacer))
const read = async (id) => {
  const raw = await redis.get(AUTH + id)
  return raw ? JSON.parse(raw, BufferJSON.reviver) : null
}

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
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const v = data[category][id]
              tasks.push(v ? write(v, `${category}-${id}`) : redis.del(AUTH + `${category}-${id}`))
            }
          }
          await Promise.all(tasks)
        },
      },
    },
    saveCreds: () => write(creds, 'creds'),
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const GITHUB_TOKEN = process.env.GITHUB_TOKEN || ''
const REPO = process.env.GITHUB_REPO || 'bcashapp-mm625/wa-sender'

// Queue the next sender run so the chain never stops: the successor waits in the
// concurrency group and starts the moment this run ends.
async function dispatchNext(reason) {
  if (!GITHUB_TOKEN) { console.log('no GITHUB_TOKEN, cannot chain'); return }
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/sender.yml/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GITHUB_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'wa-sender',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ref: 'main', inputs: { mode: 'send', phone: '' } }),
    })
    console.log('CHAIN dispatch', reason, r.status)
  } catch (e) {
    console.log('CHAIN failed', e?.message || e)
  }
}

async function sendDue(sock) {
  const ids = await redis.zrangebyscore('wa:due', 0, Date.now(), 'LIMIT', 0, 5)
  for (const id of ids) {
    const raw = await redis.get('wa:msg:' + id)
    if (!raw) { await redis.zrem('wa:due', id); continue }
    const m = JSON.parse(raw)
    try {
      const digits = String(m.phone).replace(/\D/g, '')
      if (m.otp) {
        const lastSent = Number((await redis.get('wa:otpsent:' + digits)) || 0)
        if (lastSent && Date.now() - lastSent < 60000) {
          await finish(m, { status: 'blocked', error: 'كاب: كود واحد كل دقيقة' })
          console.log('BLOCKED cap-minute', digits, id)
          continue
        }
        const hourCount = Number((await redis.get('wa:otpsenth:' + digits)) || 0)
        if (hourCount >= 10) {
          await finish(m, { status: 'blocked', error: 'كاب: ١٠ أكواد في الساعة' })
          console.log('BLOCKED cap-hour', digits, id)
          continue
        }
      }
      const found = await sock.onWhatsApp(digits)
      const hit = Array.isArray(found) ? found.find((r) => r.exists) : null
      if (!hit) {
        await finish(m, { status: 'failed', error: 'الرقم مش مسجل على واتساب' })
        continue
      }
      await sock.sendMessage(hit.jid || `${digits}@s.whatsapp.net`, { text: m.text })
      if (m.otp) {
        await redis.set('wa:otpsent:' + digits, String(Date.now()), 'EX', 3600)
        const c = await redis.incr('wa:otpsenth:' + digits)
        if (c === 1) await redis.expire('wa:otpsenth:' + digits, 3600)
      }
      await finish(m, { status: 'sent', sentAt: Date.now() })
      console.log('SENT', digits, id)
    } catch (e) {
      const attempts = (m.attempts || 0) + 1
      if (attempts >= 3) await finish(m, { status: 'failed', error: e.message, attempts })
      else {
        m.attempts = attempts
        await redis.set('wa:msg:' + id, JSON.stringify(m))
        await redis.zadd('wa:due', Date.now() + 60000, id)
      }
      console.log('FAIL', e.message)
    }
  }
}

async function finish(m, patch) {
  const done = { ...m, ...patch, finishedAt: Date.now() }
  await redis.lpush('wa:history', JSON.stringify(done))
  await redis.ltrim('wa:history', 0, 99)
  await redis.zrem('wa:due', m.id)
  await redis.del('wa:msg:' + m.id)
}

async function main() {
  const mode = process.argv[2] || 'send'
  const phone = process.argv[3] || ''
  const loopSeconds = Number(process.env.LOOP_SECONDS || 0)

  // A half-finished pairing leaves unusable credentials behind; start clean.
  if (mode === 'auto') {
    const existing = await read('creds')
    if (existing && !existing.registered) {
      console.log('بنمسح بيانات ربط قديمة مكسورة')
      await redis.del(AUTH + 'creds')
    }
  }

  const { state, saveCreds } = await authState()
  let registered = Boolean(state.creds.registered)
  const sock = makeWASocket({
    auth: state,
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
    markOnlineOnConnect: false,
    connectTimeoutMs: 40000,
    keepAliveIntervalMs: 25000,
  })
  sock.ev.on('creds.update', saveCreds)

  let opened = false
  let closed = false
  sock.ev.on('connection.update', (u) => {
    if (u.connection === 'open') { opened = true; console.log('OPEN as', sock.user?.id || '') }
    if (u.connection === 'close') { closed = true; console.log('CLOSE', u.lastDisconnect?.error?.message || '') }
  })

  if (mode === 'auto' && !registered) {
    await sleep(5000)
    const phone = String(process.env.PAIR_PHONE || '').replace(/\D/g, '')
    if (!phone) { console.log('PAIR_PHONE missing'); process.exit(1) }
    const code = await sock.requestPairingCode(phone)
    console.log('')
    console.log('=========================================')
    console.log('   كود الربط:  ' + code)
    console.log('=========================================')
    console.log('')
    for (let i = 0; i < 300 && !opened && !closed; i++) await sleep(2000)
    if (!opened) { console.log('لم يتم الربط، شغل السكربت تاني'); process.exit(1) }
    registered = true
    console.log('تم الربط بنجاح')
  }

  if (mode === 'pair') {
    if (!phone) { console.log('missing phone'); process.exit(1) }
    await sleep(5000)
    const code = await sock.requestPairingCode(String(phone).replace(/\D/g, ''))
    await redis.set('wa:paircode', JSON.stringify({ code, at: Date.now() }), 'EX', 900)
    console.log('PAIRING_CODE', code)
    for (let i = 0; i < 150 && !opened; i++) await sleep(4000)
    await redis.set('wa:linked', opened ? '1' : '0', 'EX', 3600)
    console.log(opened ? 'LINKED' : 'NOT_LINKED')
    process.exit(opened ? 0 : 1)
  }

  if (!registered) { console.log('no session yet: run pair mode first'); process.exit(0) }

  if (mode === 'once') {
    for (let i = 0; i < 15 && !opened && !closed; i++) await sleep(2000)
    if (!opened) {
      console.log('ONCE_FAIL', closed ? 'connection closed' : 'connect timeout')
      try { sock.end(undefined) } catch {}
      await sleep(500)
      process.exit(2)
    }
    await redis.set('wa:heartbeat', String(Date.now()), 'EX', 300)
    const before = await redis.zcard('wa:due')
    await sendDue(sock)
    const after = await redis.zcard('wa:due')
    console.log('ONCE_OK due_before=' + before + ' due_after=' + after)
    try { sock.end(undefined) } catch {}
    await sleep(800)
    await redis.quit()
    process.exit(0)
  }

  for (let i = 0; i < 20 && !opened && !closed; i++) await sleep(2000)
  if (!opened) { console.log('could not open session'); process.exit(0) }

  await redis.set('wa:heartbeat', String(Date.now()), 'EX', 300)
  await dispatchNext('at-start')

  const until = loopSeconds > 0 ? Date.now() + loopSeconds * 1000 : Infinity
  do {
    await redis.set('wa:heartbeat', String(Date.now()), 'EX', 300)
    await sendDue(sock)
    if (Date.now() >= until) break
    await sleep(5000)
  } while (!closed)

  console.log('done, closing')
  try { sock.end(undefined) } catch {}
  await sleep(1000)
  await redis.quit()
  process.exit(0)
}

main().catch(async (e) => { console.error('ERR', e?.message || e); process.exit(1) })
