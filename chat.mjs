// Read or write the page chat thread.
//   node chat.mjs read [n]        last n messages, oldest first
//   node chat.mjs reply "text"    append an assistant message
import Redis from 'ioredis'
import fs from 'node:fs'
import crypto from 'node:crypto'

const REDIS_URL = process.env.REDIS_URL || fs.readFileSync('/tmp/redis_url', 'utf8').trim()
const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 3 })
const cmd = process.argv[2] || 'read'

if (cmd === 'reply') {
  const text = process.argv.slice(3).join(' ')
  if (!text) { console.error('usage: node chat.mjs reply "text"'); process.exit(1) }
  const m = { id: crypto.randomUUID(), from: 'agent', text, ts: Date.now() }
  await redis.lpush('wa:chat', JSON.stringify(m))
  await redis.ltrim('wa:chat', 0, 199)
  console.log('REPLIED', m.id)
} else {
  const n = Number(process.argv[3] || 20)
  const raw = await redis.lrange('wa:chat', 0, n - 1)
  const msgs = raw.map((x) => { try { return JSON.parse(x) } catch (e) { return null } }).filter(Boolean).reverse()
  for (const m of msgs) {
    const t = new Date(m.ts).toISOString().slice(5, 16).replace('T', ' ')
    console.log(t, m.from === 'user' ? 'USER ' : 'AGENT', m.text)
  }
  if (!msgs.length) console.log('(empty)')
}
await redis.quit()
