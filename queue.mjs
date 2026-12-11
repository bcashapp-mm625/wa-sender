// Queue one WhatsApp message for the next run.
// usage: node queue.mjs <phone> <text>
import Redis from 'ioredis'
import fs from 'node:fs'
import crypto from 'node:crypto'

const REDIS_URL = process.env.REDIS_URL || fs.readFileSync('/tmp/redis_url', 'utf8').trim()
const [phone, ...rest] = process.argv.slice(2)
const text = rest.join(' ')
if (!phone || !text) { console.error('usage: node queue.mjs <phone> <text>'); process.exit(1) }

const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 3 })
const id = 'q' + crypto.randomBytes(6).toString('hex')
const msg = { id, phone: String(phone).replace(/\D/g, ''), text, createdAt: Date.now() }
await redis.set('wa:msg:' + id, JSON.stringify(msg))
await redis.zadd('wa:due', Date.now(), id)
console.log('QUEUED', id, msg.phone, JSON.stringify(text.slice(0, 60)))
await redis.quit()
