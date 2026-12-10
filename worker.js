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

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const pass = env.APP_PASSCODE || ''
    const want = pass ? await authToken(pass) : ''
    const authed = !pass || getCookie(request, 'wa_auth') === want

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
        const [creds, pairRaw, pending] = await rpipe(env, [['EXISTS', 'auth:creds'], ['GET', 'wa:paircode'], ['ZCARD', 'wa:due']])
        let pair = null
        if (pairRaw) { try { pair = JSON.parse(pairRaw) } catch (e) {} }
        return json({ linked: creds === 1, pair: pair, pending: pending || 0 })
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
        return json({ id: id, dueAt: dueAt })
      }

      if (url.pathname === '/api/cancel' && request.method === 'POST') {
        const b = await request.json()
        const id = String(b.id || '')
        if (!id) return json({ error: 'missing id' }, 400)
        await rpipe(env, [['ZREM', 'wa:due', id], ['DEL', 'wa:msg:' + id]])
        return json({ ok: true })
      }

      if (url.pathname === '/api/pair' && request.method === 'POST') {
        if (!env.GITHUB_PAT) return json({ error: 'الربط مش متاح من هنا دلوقتي' }, 400)
        const b = await request.json()
        const phone = String(b.phone || '').replace(/[^0-9]/g, '')
        if (phone.length < 8) return json({ error: 'اكتب رقمك بالكود الدولي' }, 400)
        const r = await fetch('https://api.github.com/repos/' + env.GITHUB_REPO + '/actions/workflows/sender.yml/dispatches', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + env.GITHUB_PAT, Accept: 'application/vnd.github+json', 'User-Agent': 'wa-sender', 'content-type': 'application/json' },
          body: JSON.stringify({ ref: 'main', inputs: { mode: 'pair', phone: phone } }),
        })
        if (!r.ok) return json({ error: 'مش قادر أطلب كود ربط دلوقتي (' + r.status + ')' }, 500)
        await rcmd(env, ['DEL', 'wa:paircode'])
        return json({ started: true })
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
  <div id="pairBox" style="display:none;margin-top:12px">
    <div class="small">كود الربط الحالي (اكتبه في واتساب: الإعدادات ← الأجهزة المرتبطة ← الربط برقم الهاتف):</div>
    <div class="mono" id="pairCode"></div>
    <div class="small">الكود بيخلص بسرعة. لو انتهى اطلب واحد جديد.</div>
  </div>
  <button class="ghost" id="pairBtn" style="width:100%;margin-top:12px">اطلب كود ربط جديد</button>
  <div class="err" id="pairErr"></div>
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
  <button class="primary" id="send">جدول الرسالة</button>
  <div class="small">التسليم ممكن يتأخر لحد ربع ساعة، لأن الإرسال بيشتغل على دورات كل ١٥ دقيقة.</div>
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
const fmt = (ms) => new Date(ms).toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'short' });

async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  return await r.json();
}

async function refresh() {
  try {
    const s = await api('/api/status');
    const pill = $('linkPill');
    pill.textContent = s.linked ? 'متربط' : 'مش متربط';
    pill.className = 'pill ' + (s.linked ? 'ok' : 'bad');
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
      ? m.history.map((x) => '<div class="item"><div class="when">' + fmt(x.sentAt || x.dueAt) + ' ← ' + x.phone + (x.ok ? '' : ' (فشل)') + '</div><div>' + escapeHtml(x.text || '') + '</div></div>').join('')
      : 'لسه مفيش حاجة اتبعتت';
    document.querySelectorAll('[data-cancel]').forEach((a) => {
      a.onclick = async (e) => { e.preventDefault(); await api('/api/cancel', { id: a.dataset.cancel }); refresh(); };
    });
  } catch (e) { $('pending').textContent = 'مش قادر أقرأ الحالة'; }
}
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

$('send').onclick = async () => {
  $('err').textContent = '';
  const res = await api('/api/schedule', {
    phone: $('phone').value, text: $('text').value, mode: $('mode').value,
    delayValue: $('delayValue').value, unit: $('unit').value,
  });
  if (res.error) { $('err').textContent = res.error; return; }
  $('text').value = '';
  refresh();
};
$('pairBtn').onclick = async () => {
  $('pairErr').textContent = 'باطلب كود...';
  const res = await api('/api/pair', { phone: $('phone').value });
  $('pairErr').textContent = res.error || 'الكود بيظهر تحت في خلال دقيقة';
  setTimeout(refresh, 8000);
};
refresh();
setInterval(refresh, 20000);
</script></body></html>`
