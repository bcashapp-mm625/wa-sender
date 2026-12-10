import Redis from 'ioredis'

const REDIS_URL = process.env.REDIS_URL || ''
export const usingRedis = Boolean(REDIS_URL)

let redis = null
const mem = new Map()
const memZ = new Map() // id -> score

if (usingRedis) {
  redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 5 })
  redis.on('error', (e) => console.error('[redis]', e.message))
}

export const kv = {
  async get(key) {
    if (redis) return redis.get(key)
    return mem.has(key) ? mem.get(key) : null
  },
  async set(key, val) {
    if (redis) return redis.set(key, val)
    mem.set(key, val)
    return 'OK'
  },
  async del(key) {
    if (redis) return redis.del(key)
    mem.delete(key)
    return 1
  },
  async delPrefix(prefix) {
    if (redis) {
      let cursor = '0'
      do {
        const [next, keys] = await redis.scan(cursor, 'MATCH', prefix + '*', 'COUNT', 200)
        cursor = next
        if (keys.length) await redis.del(...keys)
      } while (cursor !== '0')
      return
    }
    for (const k of [...mem.keys()]) if (k.startsWith(prefix)) mem.delete(k)
  },
}

const ZKEY = 'wa:due'
const HKEY = 'wa:history'
const CAP = 100

export const queue = {
  async add(msg) {
    const id = msg.id
    const body = JSON.stringify(msg)
    if (redis) {
      await redis.set('wa:msg:' + id, body)
      await redis.zadd(ZKEY, msg.dueAt, id)
      return id
    }
    mem.set('wa:msg:' + id, body)
    memZ.set(id, msg.dueAt)
    return id
  },
  async due(now, limit = 3) {
    let ids = []
    if (redis) ids = await redis.zrangebyscore(ZKEY, 0, now, 'LIMIT', 0, limit)
    else ids = [...memZ.entries()].filter(([, s]) => s <= now).sort((a, b) => a[1] - b[1]).slice(0, limit).map(([id]) => id)
    const out = []
    for (const id of ids) {
      const raw = await kv.get('wa:msg:' + id)
      if (!raw) { await this.drop(id); continue }
      out.push(JSON.parse(raw))
    }
    return out
  },
  async reschedule(id, dueAt) {
    if (redis) return redis.zadd(ZKEY, dueAt, id)
    memZ.set(id, dueAt)
  },
  async update(id, patch) {
    const raw = await kv.get('wa:msg:' + id)
    if (!raw) return
    const next = { ...JSON.parse(raw), ...patch }
    await kv.set('wa:msg:' + id, JSON.stringify(next))
  },
  async drop(id) {
    if (redis) {
      await redis.zrem(ZKEY, id)
      await redis.del('wa:msg:' + id)
      return
    }
    memZ.delete(id)
    mem.delete('wa:msg:' + id)
  },
  async finish(id, patch) {
    const raw = await kv.get('wa:msg:' + id)
    const done = { ...(raw ? JSON.parse(raw) : { id }), ...patch, finishedAt: Date.now() }
    if (redis) {
      await redis.lpush(HKEY, JSON.stringify(done))
      await redis.ltrim(HKEY, 0, CAP - 1)
    } else {
      mem.set('wa:hist:0', JSON.stringify([done, ...(JSON.parse(mem.get('wa:hist:0') || '[]'))].slice(0, CAP)))
    }
    await this.drop(id)
  },
  async pending() {
    if (redis) {
      const ids = await redis.zrange(ZKEY, 0, -1, 'WITHSCORES')
      const out = []
      for (let i = 0; i < ids.length; i += 2) {
        const raw = await redis.get('wa:msg:' + ids[i])
        if (raw) out.push(JSON.parse(raw))
      }
      return out
    }
    const out = []
    for (const [id, score] of [...memZ.entries()].sort((a, b) => a[1] - b[1])) {
      const raw = mem.get('wa:msg:' + id)
      if (raw) out.push(JSON.parse(raw))
    }
    return out
  },
  async history() {
    if (redis) {
      const rows = await redis.lrange(HKEY, 0, 19)
      return rows.map((r) => JSON.parse(r))
    }
    return JSON.parse(mem.get('wa:hist:0') || '[]').slice(0, 20)
  },
}

export async function clearAuth() {
  await kv.delPrefix('auth:')
}
