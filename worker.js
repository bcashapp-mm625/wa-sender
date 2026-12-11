// Cloudflare Worker: page + API for the scheduled WhatsApp sender.
// Queue and session live in Upstash Redis; the sender runs on GitHub Actions.

async function rcmd(env, cmd) {
  const r = await fetch(env.UPSTASH_URL, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.UPSTASH_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify(cmd),
  })
  const j = await r.json()
  if (j.error) throw new Error(j.error)
  return j.result
}

async function rpipe(env, cmds) {
  const r = await fetch(env.UPSTASH_URL + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.UPSTASH_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify(cmds),
  })
  const j = await r.json()
  return j.map((x) => (x.error ? null : x.result))
}

async function authToken(pass) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('wa-auth:' + pass))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function getCookie(req, name) {
  const raw = req.headers.get('cookie') || ''
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return decodeURIComponent(v.join('='))
  }
  return ''
}

async function logToChat(env, text) {
  const m = { id: crypto.randomUUID(), from: 'user', text: text, ts: Date.now() }
  await rpipe(env, [['LPUSH', 'wa:chat', JSON.stringify(m)], ['LTRIM', 'wa:chat', 0, 199]])
  return m.id
}

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const pass = env.APP_PASSCODE || ''
    const want = pass ? await authToken(pass) : ''
    const authed = !pass || getCookie(request, 'wa_auth') === want

    // Secret link: /k/<ACCESS_KEY> unlocks the browser for a year.
    const key = env.ACCESS_KEY || ''
    if (key && url.pathname === '/k/' + key) {
      return new Response(null, {
        status: 302,
        headers: { location: '/', 'set-cookie': 'wa_auth=' + want + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000' },
      })
    }
    if (key && url.pathname === '/api/hostconfig') {
      if (url.searchParams.get('k') !== key) return json({ error: 'unauthorized' }, 401)
      return json({ redis_url: env.REDIS_URL || '' })
    }

    if (url.pathname === '/login') {
      if (request.method === 'POST') {
        const form = await request.formData()
        const given = String(form.get('passcode') || '')
        if (pass && given === pass) {
          return new Response(null, {
            status: 302,
            headers: {
              location: '/',
              'set-cookie': 'wa_auth=' + want + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000',
            },
          })
        }
        return new Response(LOGIN.replace('__ERR__', 'كلمة السر غلط'), { status: 401, headers: { 'content-type': 'text/html; charset=utf-8' } })
      }
      return new Response(LOGIN.replace('__ERR__', ''), { headers: { 'content-type': 'text/html; charset=utf-8' } })
    }

    if (!authed) {
      if (url.pathname.startsWith('/api/')) return json({ error: 'unauthorized' }, 401)
      return Response.redirect(url.origin + '/login', 302)
    }

    try {
      if (url.pathname === '/') return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })

      if (url.pathname === '/api/status') {
        const [linkedFlag, pairRaw, pending, beatRaw, credsRaw, histRaw] = await rpipe(env, [
          ['GET', 'wa:linked'], ['GET', 'wa:paircode'], ['ZCARD', 'wa:due'],
          ['GET', 'wa:heartbeat'], ['GET', 'auth:creds'], ['LRANGE', 'wa:history', 0, 99],
        ])
        let pair = null
        if (pairRaw) { try { pair = JSON.parse(pairRaw) } catch (e) {} }
        let me = ''
        try { me = (JSON.parse(credsRaw || '{}').me || {}).id || '' } catch (e) {}
        const beat = Number(beatRaw || 0)
        const live = beat > 0 && Date.now() - beat < 120000
        const linked = String(linkedFlag) === '1'
        let sentToday = 0
        const dayStart = Date.now() - 24 * 3600 * 1000
        for (const raw of (histRaw || [])) {
          try { const m = JSON.parse(raw); if (m.status === 'sent' && (m.finishedAt || 0) > dayStart) sentToday++ } catch (e) {}
        }
        return json({
          linked: linked, connected: linked, me: me, live: live,
          beatAgeSec: beat ? Math.round((Date.now() - beat) / 1000) : null,
          pair: pair, code: pair ? pair.code : null, qr: null,
          pending: pending || 0, sentToday: sentToday, dailyCap: 50, redis: true,
        })
      }

      if (url.pathname === '/api/messages') {
        const ids = await rcmd(env, ['ZRANGE', 'wa:due', 0, -1, 'WITHSCORES'])
        const keys = []
        for (let i = 0; i < ids.length; i += 2) keys.push('wa:msg:' + ids[i])
        let rows = []
        if (keys.length) {
          const vals = await rcmd(env, ['MGET'].concat(keys))
          rows = vals.filter(Boolean).map((v) => { try { return JSON.parse(v) } catch (e) { return null } }).filter(Boolean)
        }
        rows.sort((a, b) => a.dueAt - b.dueAt)
        const histRaw = await rcmd(env, ['LRANGE', 'wa:history', 0, 19])
        const history = (histRaw || []).map((v) => { try { return JSON.parse(v) } catch (e) { return null } }).filter(Boolean)
        return json({ pending: rows, history: history })
      }

      if (url.pathname === '/api/schedule' && request.method === 'POST') {
        const b = await request.json()
        const phone = String(b.phone || '').replace(/[^0-9]/g, '')
        const text = String(b.text || '').trim()
        if (phone.length < 8 || phone.length > 15) return json({ error: 'رقم الهاتف مش صح، اكتبه بالكود الدولي من غير + مثال 201012345678' }, 400)
        if (!text) return json({ error: 'اكتب الرسالة الأول' }, 400)
        if (text.length > 4000) return json({ error: 'الرسالة طويلة أوي' }, 400)
        let dueAt
        if (b.mode === 'now') dueAt = Date.now() + 5000
        else {
          const mult = b.unit === 'sec' ? 1000 : b.unit === 'hour' ? 3600000 : 60000
          const v = Number(b.delayValue || 0)
          if (!v || v <= 0) return json({ error: 'اكتب رقم أكبر من صفر' }, 400)
          if (v * mult > 30 * 24 * 3600000) return json({ error: 'أقصى تأخير 30 يوم' }, 400)
          dueAt = Date.now() + v * mult
        }
        const id = crypto.randomUUID()
        await rpipe(env, [
          ['SET', 'wa:msg:' + id, JSON.stringify({ id: id, phone: phone, text: text, dueAt: dueAt, createdAt: Date.now(), status: 'pending' })],
          ['ZADD', 'wa:due', dueAt, id],
        ])
        await logToChat(env, 'ابعت للرقم ' + phone + ': ' + text)
        return json({ id: id, dueAt: dueAt })
      }

      if (url.pathname === '/api/chat') {
        if (request.method === 'POST') {
          const b = await request.json()
          const text = String(b.text || '').trim()
          if (!text) return json({ error: 'اكتب رسالتك الأول' }, 400)
          if (text.length > 2000) return json({ error: 'الرسالة طويلة أوي' }, 400)
          const m = { id: crypto.randomUUID(), from: 'user', text: text, ts: Date.now() }
          await rpipe(env, [['LPUSH', 'wa:chat', JSON.stringify(m)], ['LTRIM', 'wa:chat', 0, 199]])
          return json({ ok: true, id: m.id })
        }
        const raw = await rcmd(env, ['LRANGE', 'wa:chat', 0, 99])
        const msgs = (raw || []).map(function (x) { try { return JSON.parse(x) } catch (e) { return null } }).filter(Boolean)
        msgs.reverse()
        return json({ messages: msgs })
      }

      if (url.pathname === '/api/otp' && request.method === 'POST') {
        const b = await request.json()
        const phone = String(b.phone || '').replace(/[^0-9]/g, '')
        if (phone.length < 8 || phone.length > 15) return json({ error: 'رقم الهاتف مش صح، اكتبه بالكود الدولي من غير +' }, 400)
        const minKey = 'wa:otpmin:' + phone
        const hourKey = 'wa:otpminh:' + phone
        const gate = await rpipe(env, [['GET', minKey], ['GET', hourKey]])
        if (gate[0]) return json({ error: 'استنى شوية: كود واحد كل دقيقة لنفس الرقم' }, 429)
        if (Number(gate[1] || 0) >= 10) return json({ error: 'وصلت الحد: ١٠ أكواد في الساعة لنفس الرقم' }, 429)
        const rnd = new Uint32Array(1)
        crypto.getRandomValues(rnd)
        const code = String(100000 + (rnd[0] % 900000))
        const id = crypto.randomUUID()
        const now = Date.now()
        const text = 'كود التحقق بتاعك: ' + code
        const rec = { id: id, phone: phone, code: code, text: text, createdAt: now, dueAt: now + 5000, status: 'queued' }
        await rpipe(env, [
          ['SET', 'wa:otp:' + id, JSON.stringify(rec), 'EX', 86400],
          ['LPUSH', 'wa:otps', id],
          ['LTRIM', 'wa:otps', 0, 49],
          ['SET', 'wa:otpc:' + phone, JSON.stringify({ id: id, code: code, createdAt: now }), 'EX', 600],
          ['SET', 'wa:msg:' + id, JSON.stringify({ id: id, phone: phone, text: text, dueAt: rec.dueAt, createdAt: now, status: 'pending', otp: true })],
          ['ZADD', 'wa:due', rec.dueAt, id],
          ['SET', minKey, '1', 'EX', 60],
          ['INCR', hourKey],
          ['EXPIRE', hourKey, 3600],
        ])
        await logToChat(env, 'ابعت للرقم ' + phone + ': ' + text)
        return json({ id: id, code: code, phone: phone })
      }

      if (url.pathname === '/api/otps') {
        const ids = await rcmd(env, ['LRANGE', 'wa:otps', 0, 19])
        let rows = []
        if (ids && ids.length) {
          const vals = await rcmd(env, ['MGET'].concat(ids.map(function (i) { return 'wa:otp:' + i })))
          for (const v of (vals || [])) { if (v) { try { rows.push(JSON.parse(v)) } catch (e) {} } }
        }
        const pend = await rcmd(env, ['ZRANGE', 'wa:due', 0, -1])
        const pending = new Set(pend || [])
        const hist = await rcmd(env, ['LRANGE', 'wa:history', 0, 99])
        const sent = new Set()
        for (const h of (hist || [])) {
          try { const m = JSON.parse(h); if (m.status === 'sent') sent.add(m.id) } catch (e) {}
        }
        for (const r of rows) {
          r.queued = pending.has(r.id)
          r.state = sent.has(r.id) ? 'sent' : (r.queued ? 'queued' : 'cancelled')
        }
        return json({ otps: rows })
      }

      if (url.pathname === '/api/otp/verify' && request.method === 'POST') {
        const b = await request.json()
        const phone = String(b.phone || '').replace(/[^0-9]/g, '')
        const code = String(b.code || '').replace(/[^0-9]/g, '')
        if (!phone || !code) return json({ ok: false, reason: 'اكتب الرقم والكود' })
        const raw = await rcmd(env, ['GET', 'wa:otpc:' + phone])
        if (!raw) return json({ ok: false, reason: 'مفيش كود شغال للرقم ده (أو خلص وقته)' })
        const rec = JSON.parse(raw)
        const age = Math.round((Date.now() - rec.createdAt) / 1000)
        if (rec.code !== code) return json({ ok: false, reason: 'الكود غلط', ageSec: age })
        return json({ ok: true, ageSec: age })
      }

      if (url.pathname === '/api/cancel' && request.method === 'POST') {
        const b = await request.json()
        const id = String(b.id || '')
        if (!id) return json({ error: 'missing id' }, 400)
        await rpipe(env, [['ZREM', 'wa:due', id], ['DEL', 'wa:msg:' + id]])
        return json({ ok: true })
      }

      if (url.pathname === '/api/pair' && request.method === 'POST') {
        return json({ error: 'الربط بيتم من عندي. ابعت رسالة على واتساب وأنا أبعتلك الكود.' }, 400)
      }

      return json({ error: 'not found' }, 404)
    } catch (e) {
      return json({ error: e.message }, 500)
    }
  },
}

const LOGIN = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>دخول</title>
<style>body{background:#0e1412;color:#eaf2ee;font-family:system-ui,Tahoma,Arial,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
form{background:#151d1a;border:1px solid #26332e;border-radius:16px;padding:22px;width:300px}h1{font-size:18px;margin:0 0 14px}
input{width:100%;padding:12px;border-radius:12px;border:1px solid #26332e;background:#1b2521;color:#eaf2ee;font:inherit;box-sizing:border-box}
button{margin-top:12px;width:100%;padding:13px;border:0;border-radius:12px;background:#25d366;color:#06210f;font-weight:700;font:inherit}
p{color:#ff6b6b;font-size:13px;margin:10px 0 0;min-height:16px}</style></head>
<body><form method="post" action="/login"><h1>كلمة السر</h1><input name="passcode" type="password" autocomplete="current-password" autofocus>
<button type="submit">دخول</button><p>__ERR__</p></form></body></html>`

const PAGE = `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>واتساب مجدول</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#0b120f;color:#e8f1ec;font-family:system-ui,Tahoma,Arial,sans-serif;padding:18px;line-height:1.6}
.wrap{max-width:520px;margin:0 auto}
h1{font-size:20px;margin:0 0 4px}
.sub{color:#8fa39a;font-size:13px;margin-bottom:16px}
.card{background:#131c18;border:1px solid #23302a;border-radius:16px;padding:16px;margin-bottom:14px}
label{display:block;font-size:13px;color:#9fb3a9;margin:12px 0 6px}
input,textarea,select{width:100%;padding:12px;border-radius:12px;border:1px solid #26332e;background:#1a2420;color:#e8f1ec;font:inherit}
textarea{min-height:92px;resize:vertical}
.row{display:flex;gap:8px}
.row>*{flex:1}
button{border:0;border-radius:12px;padding:14px;font:inherit;font-weight:700;cursor:pointer}
.primary{background:#25d366;color:#05220f;width:100%;margin-top:14px}
.ghost{background:#1d2a24;color:#cfe0d7}
.small{font-size:12px;color:#8fa39a;margin-top:8px}
.pill{display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:700}
.ok{background:#12351f;color:#5ee08e}
.bad{background:#3a1a1a;color:#ff8f8f}
.item{border-top:1px solid #23302a;padding:10px 0;font-size:14px}
.item:first-child{border-top:0}
.when{color:#8fa39a;font-size:12px}
.err{color:#ff8f8f;font-size:13px;min-height:18px;margin-top:10px}
.mono{font-family:ui-monospace,Menlo,monospace;font-size:22px;letter-spacing:3px;color:#5ee08e;text-align:center;padding:8px 0}
</style></head>
<body><div class="wrap">
<h1>إرسال واتساب في معاد</h1>
<div class="sub">الرسالة بتتبعت من رقمك، والتليفون ممكن يكون مقفول.</div>

<div class="card">
  <div style="display:flex;justify-content:space-between;align-items:center">
    <strong style="font-size:14px">حالة الربط</strong>
    <span id="linkPill" class="pill bad">بيفحص...</span>
  </div>
  <div class="small" id="linkSub"></div>
  <div id="pairBox" style="display:none;margin-top:12px">
    <div class="small">كود الربط الحالي (اكتبه في واتساب: الإعدادات ← الأجهزة المرتبطة ← الربط برقم الهاتف):</div>
    <div class="mono" id="pairCode"></div>
    <div class="small">الكود بيخلص بسرعة. لو انتهى اطلب واحد جديد.</div>
  </div>
  <button class="ghost" id="pairBtn" style="width:100%;margin-top:12px">محتاج ربط؟ كلم المساعد</button>
  <div class="err" id="pairErr"></div>
</div>

<div class="card">
  <strong style="font-size:14px">كلم المساعد</strong>
  <div class="small">اكتب طلبك هنا. الرد بيرجع على دور المساعد — حوالي ٥ دقايق، مش فوري.</div>
  <div id="chatBox" style="max-height:260px;overflow-y:auto;margin:10px 0;padding:6px;border:1px solid #23302a;border-radius:12px;min-height:70px"></div>
  <div class="row">
    <textarea id="chatInput" placeholder="اكتب رسالتك" style="min-height:60px"></textarea>
  </div>
  <button class="primary" id="chatSend">ابعت للمساعد</button>
  <div class="small" id="chatMsg"></div>
</div>

<div class="card">
  <strong style="font-size:14px">كود تحقق (OTP)</strong>
  <label>رقم العميل (بالكود الدولي، من غير +)</label>
  <input id="otpPhone" inputmode="numeric" placeholder="201012345678">
  <button class="primary" id="otpSend">ابعت كود جديد</button>
  <div class="small" id="otpMsg"></div>
  <div class="small" id="otpList" style="margin-top:10px"></div>
  <div style="border-top:1px solid #23302a;margin-top:12px;padding-top:10px">
    <label>تحقق من كود اتبعت</label>
    <div class="row">
      <input id="vPhone" inputmode="numeric" placeholder="رقم العميل">
      <input id="vCode" inputmode="numeric" placeholder="123456">
    </div>
    <button class="ghost" id="vBtn" style="width:100%;margin-top:8px">تحقق</button>
    <div class="small" id="vMsg"></div>
  </div>
</div>

<div class="card">
  <strong style="font-size:14px">رسالة جديدة</strong>
  <label>رقم المستلم (بالكود الدولي، من غير +)</label>
  <input id="phone" inputmode="numeric" placeholder="201012345678" value="201108824685">
  <label>الرسالة</label>
  <textarea id="text" placeholder="اكتب الرسالة هنا"></textarea>
  <label>وقت الإرسال</label>
  <div class="row">
    <select id="mode"><option value="delay">بعد</option><option value="now">دلوقتي</option></select>
    <input id="delayValue" inputmode="numeric" placeholder="10">
    <select id="unit"><option value="sec">ثانية</option><option value="min" selected>دقيقة</option><option value="hour">ساعة</option></select>
  </div>
  <button class="primary" id="send">حطها في الطابور</button>
  <div class="small">الزرار بيحط الرسالة في الطابور. الرسالة بتطلع أول ما المساعد يشتغل — مش في نفس اللحظة.</div>
  <div class="err" id="err"></div>
</div>

<div class="card">
  <strong style="font-size:14px">المجدول</strong>
  <div id="pending" class="small">بيحمّل...</div>
</div>

<div class="card">
  <strong style="font-size:14px">آخر اللي اتبعت</strong>
  <div id="history" class="small">بيحمّل...</div>
</div>
</div>
<script>
const $ = (id) => document.getElementById(id);
let lastStatus = null;
const fmt = (ms) => new Date(ms).toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'short' });

async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  return await r.json();
}

async function refresh() {
  try {
    const s = await api('/api/status');
    lastStatus = s;
    const pill = $('linkPill');
    pill.textContent = s.linked ? 'متربط' : 'مش متربط';
    pill.className = 'pill ' + (s.linked ? 'ok' : 'bad');
    $('linkSub').textContent = s.linked ? (s.live ? 'المساعد شغال دلوقتي — الرسايل بتطلع في ثواني' : 'مفيش اتصال شغال دلوقتي — الرسايل بتستنى لحد ما المساعد يشتغل') : 'الربط بيتم من عندي، ابعت رسالة على واتساب.';
    if (s.pair && s.pair.code) {
      $('pairBox').style.display = 'block';
      $('pairCode').textContent = s.pair.code;
    } else {
      $('pairBox').style.display = 'none';
    }
    const m = await api('/api/messages');
    $('pending').innerHTML = m.pending.length
      ? m.pending.map((x) => '<div class="item"><div class="when">' + fmt(x.dueAt) + ' ← ' + x.phone + '</div><div>' + escapeHtml(x.text) + '</div><div class="small"><a href="#" data-cancel="' + x.id + '" style="color:#ff8f8f">إلغاء</a></div></div>').join('')
      : 'مفيش رسايل مستنية';
    $('history').innerHTML = m.history.length
      ? m.history.map((x) => '<div class="item"><div class="when">' + fmt(x.sentAt || x.dueAt) + ' ← ' + x.phone + (x.status === 'sent' ? '' : ' (فشل)') + '</div><div>' + escapeHtml(x.text || '') + '</div></div>').join('')
      : 'لسه مفيش حاجة اتبعتت';
    paintOtps();
    document.querySelectorAll('[data-cancel]').forEach((a) => {
      a.onclick = async (e) => { e.preventDefault(); await api('/api/cancel', { id: a.dataset.cancel }); refresh(); };
    });
  } catch (e) { $('pending').textContent = 'مش قادر أقرأ الحالة'; }
}
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

let chatSeen = '';

async function paintChat() {
  try {
    const d = await api('/api/chat');
    const msgs = d.messages || [];
    const last = msgs.length ? msgs[msgs.length - 1].id : '';
    if (last === chatSeen) return;
    chatSeen = last;
    const box = $('chatBox');
    box.innerHTML = msgs.length ? msgs.map(function (m) {
      const mine = m.from === 'user';
      const t = new Date(m.ts).toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'short' });
      return '<div style="margin:6px 0;display:flex;justify-content:' + (mine ? 'flex-start' : 'flex-end') + '">'
        + '<div style="max-width:82%;padding:8px 10px;border-radius:12px;font-size:14px;'
        + (mine ? 'background:#1b2521;border:1px solid #2a3a33' : 'background:#12351f;color:#d6ffe4')
        + '"><div>' + escapeHtml(m.text) + '</div><div class="small" style="margin-top:4px">' + (mine ? 'أنت' : 'المساعد') + ' · ' + t + '</div></div></div>';
    }).join('') : '<div class="small">مفيش رسايل لسه.</div>';
    box.scrollTop = box.scrollHeight;
  } catch (e) {}
}

$('chatSend').onclick = async () => {
  const text = $('chatInput').value.trim();
  $('chatMsg').textContent = '';
  if (!text) return;
  $('chatSend').disabled = true;
  try {
    const r = await api('/api/chat', { text: text });
    if (r.error) { $('chatMsg').textContent = r.error; return }
    $('chatInput').value = '';
    $('chatMsg').textContent = 'وصلت. الرد هيظهر هنا لما المساعد يشتغل — حوالي ٥ دقايق.';
    chatSeen = '';
    await paintChat();
  } catch (e) { $('chatMsg').textContent = 'حصلت مشكلة' }
  $('chatSend').disabled = false;
};

async function paintOtps() {
  try {
    const d = await api('/api/otps');
    const rows = d.otps || [];
    if (!rows.length) { $('otpList').innerHTML = 'لسه مفيش أكواد اتبعتت.'; return }
    $('otpList').innerHTML = '<div style="margin-bottom:4px">آخر الأكواد:</div>' + rows.map(function (r) {
      const t = new Date(r.createdAt).toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'short' });
      const st = r.state === 'sent' ? 'اتبعت' : (r.state === 'queued' ? 'في الطابور' : 'اتلغى');
      return '<div class="item"><div class="when">' + t + ' ← ' + r.phone + ' · ' + st + '</div><div style="font-size:18px;letter-spacing:2px">' + r.code + '</div></div>';
    }).join('');
  } catch (e) { $('otpList').textContent = 'مش قادر أقرأ الأكواد'; }
}

$('otpSend').onclick = async () => {
  const phone = $('otpPhone').value.trim();
  $('otpMsg').textContent = '';
  if (!phone) { $('otpMsg').textContent = 'اكتب رقم العميل'; return }
  $('otpSend').disabled = true;
  try {
    const res = await api('/api/otp', { phone: phone });
    if (res.error) { $('otpMsg').textContent = res.error; return }
    $('otpMsg').textContent = 'الكود اللي اتبعت: ' + res.code + (lastStatus && lastStatus.live
      ? ' — في الطابور والاتصال شغال، المفروض يوصل في ثواني.'
      : ' — في الطابور، هيطلع أول ما المساعد يشتغل.');
    await paintOtps();
    chatSeen = '';
    await paintChat();
    refresh();
  } catch (e) { $('otpMsg').textContent = 'حصلت مشكلة' }
  $('otpSend').disabled = false;
};

$('vBtn').onclick = async () => {
  const phone = $('vPhone').value.trim();
  const code = $('vCode').value.trim();
  $('vMsg').textContent = '';
  if (!phone || !code) { $('vMsg').textContent = 'اكتب الرقم والكود'; return }
  const r = await api('/api/otp/verify', { phone: phone, code: code });
  $('vMsg').textContent = r.ok ? ('الكود صح، اتبعت قبل ' + r.ageSec + ' ثانية.') : (r.reason || 'مش مطابق');
};

$('send').onclick = async () => {
  $('err').textContent = '';
  const res = await api('/api/schedule', {
    phone: $('phone').value, text: $('text').value, mode: $('mode').value,
    delayValue: $('delayValue').value, unit: $('unit').value,
  });
  if (res.error) { $('err').textContent = res.error; return; }
  $('text').value = '';
  chatSeen = '';
  paintChat();
  refresh();
};
$('pairBtn').onclick = async () => {
  $('pairErr').textContent = '';
  const res = await api('/api/pair', { phone: $('phone').value });
  $('pairErr').textContent = res.error || 'الكود بيظهر تحت في خلال دقيقة';
  setTimeout(refresh, 8000);
};
refresh();
paintChat();
setInterval(refresh, 20000);
setInterval(paintChat, 8000);
</script></body></html>`
