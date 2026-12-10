import makeWASocket, { DisconnectReason, Browsers, fetchLatestBaileysVersion, initAuthCreds, BufferJSON, proto } from '@whiskeysockets/baileys'
import QRCode from 'qrcode'
import { kv, clearAuth } from './store.js'

const AUTH_PREFIX = 'auth:'

export const wa = {
  sock: null,
  connected: false,
  qrDataUrl: null,
  pairingCode: null,
  lastError: null,
  me: null,
  pairPhone: null,
  reconnects: 0,
  startedAt: Date.now(),
  lastOpenAt: null,
}

export async function useRedisAuthState() {
  const write = (data, id) => kv.set(AUTH_PREFIX + id, JSON.stringify(data, BufferJSON.replacer))
  const read = async (id) => {
    const raw = await kv.get(AUTH_PREFIX + id)
    return raw ? JSON.parse(raw, BufferJSON.reviver) : null
  }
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
              tasks.push(v ? write(v, `${category}-${id}`) : kv.del(AUTH_PREFIX + `${category}-${id}`))
            }
          }
          await Promise.all(tasks)
        },
      },
    },
    saveCreds: () => write(creds, 'creds'),
  }
}

export async function startWhatsApp() {
  const { state, saveCreds } = await useRedisAuthState()
  let version
  try { ({ version } = await fetchLatestBaileysVersion()) } catch { /* use default */ }
  const sock = makeWASocket({
    auth: state,
    version,
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
    markOnlineOnConnect: false,
    connectTimeoutMs: 30000,
    keepAliveIntervalMs: 25000,
  })
  wa.sock = sock
  sock.ev.on('creds.update', saveCreds)
  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u
    if (qr) {
      wa.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 340 })
      if (wa.pairPhone && !wa.pairingCode) {
        try { await requestPairingCode(wa.pairPhone) } catch (e) { console.error('[pair]', e.message) }
      }
    }
    if (connection === 'open') {
      wa.connected = true
      wa.qrDataUrl = null
      wa.pairingCode = null
      wa.lastError = null
      wa.reconnects = 0
      wa.me = sock.user?.id || null
      wa.lastOpenAt = Date.now()
      console.log('[wa] open as', wa.me)
    }
    if (connection === 'close') {
      wa.connected = false
      const code = lastDisconnect?.error?.output?.statusCode
      const loggedOut = code === DisconnectReason.loggedOut
      wa.lastError = (lastDisconnect?.error?.message || 'connection closed') + (loggedOut ? ' | logged out' : '')
      console.log('[wa] close', code, wa.lastError)
      if (loggedOut) {
        wa.pairingCode = null
        wa.qrDataUrl = null
        await clearAuth()
        await startWhatsApp()
      } else {
        wa.reconnects += 1
        setTimeout(() => startWhatsApp().catch((e) => console.error('[reconnect]', e.message)), Math.min(30000, 2000 * wa.reconnects))
      }
    }
  })
  return sock
}

export async function requestPairingCode(phone) {
  if (!wa.sock) throw new Error('socket not ready yet')
  const digits = String(phone).replace(/\D/g, '')
  if (digits.length < 8) throw new Error('phone number too short')
  wa.pairPhone = digits
  const code = await wa.sock.requestPairingCode(digits)
  wa.pairingCode = code
  return code
}

export async function unlink() {
  try { if (wa.sock) await wa.sock.logout() } catch (e) { console.error('[unlink]', e.message) }
  await clearAuth()
  wa.connected = false
  wa.me = null
  wa.pairingCode = null
  wa.pairPhone = null
  await startWhatsApp()
}
