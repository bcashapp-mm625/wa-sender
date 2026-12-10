import { queue } from './store.js'
import { wa } from './wa.js'

export const DAILY_CAP = 50

export async function sentToday() {
  const h = await queue.history()
  const start = new Date()
  start.setHours(0, 0, 0, 0)
  return h.filter((m) => m.status === 'sent' && (m.sentAt || 0) >= start.getTime()).length
}

export async function tick() {
  if (!wa.connected || !wa.sock) return
  let due = []
  try { due = await queue.due(Date.now(), 3) } catch (e) { console.error('[tick]', e.message); return }
  for (const m of due) {
    try {
      if ((await sentToday()) >= DAILY_CAP) {
        await queue.reschedule(m.id, Date.now() + 60 * 60 * 1000)
        continue
      }
      const digits = String(m.phone).replace(/\D/g, '')
      const found = await wa.sock.onWhatsApp(digits)
      const hit = Array.isArray(found) ? found.find((r) => r.exists) : null
      if (!hit) {
        await queue.finish(m.id, { status: 'failed', error: 'الرقم مش مسجل على واتساب' })
        continue
      }
      await wa.sock.sendMessage(hit.jid || `${digits}@s.whatsapp.net`, { text: m.text })
      await queue.finish(m.id, { status: 'sent', sentAt: Date.now() })
      console.log('[sent]', digits, m.id)
    } catch (e) {
      const attempts = (m.attempts || 0) + 1
      if (attempts >= 3) await queue.finish(m.id, { status: 'failed', error: e.message, attempts })
      else {
        await queue.update(m.id, { attempts, error: e.message })
        await queue.reschedule(m.id, Date.now() + 60 * 1000)
      }
      console.error('[send-fail]', e.message)
    }
  }
}

export function startScheduler(intervalMs = 10000) {
  setInterval(() => { tick().catch((e) => console.error('[tick]', e.message)) }, intervalMs)
  tick().catch(() => {})
}
