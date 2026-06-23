import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { SignJWT, jwtVerify, createRemoteJWKSet } from 'jose'
import pg from 'pg'

// recall 后端：账号走 Logto（Management API 建用户/验密码，与 focus 同一批账号），
// 自签 session JWT 给 app；收录解析走 LLM 网关；数据存平台 Postgres 的 recall 库。
const PORT = Number(process.env.PORT || 3000)
const LOGTO = (process.env.LOGTO_ENDPOINT || 'https://auth.focus.beer').replace(/\/$/, '')
const M2M_ID = process.env.LOGTO_M2M_ID || ''
const M2M_SECRET = process.env.LOGTO_M2M_SECRET || ''
const GATEWAY_URL = (process.env.GATEWAY_URL || 'http://llm-gateway:3000').replace(/\/$/, '')
const GATEWAY_TOKEN = process.env.GATEWAY_TOKEN || ''
const CHAT_MODEL = process.env.CHAT_MODEL || 'deepseek-chat'
const JWT_SECRET = new TextEncoder().encode(process.env.RECALL_JWT_SECRET || 'dev-insecure-change-me')
const TOKEN_TTL = '180d'

// 网页静默 SSO：验证 Logto 签发的 ID token（证明已有 Logto 会话），换发 recall 自己的 session JWT。
const LOGTO_ISSUER = process.env.LOGTO_ISSUER || 'https://auth.focus.beer/oidc'
const RECALL_WEB_APPID = process.env.RECALL_WEB_APPID || '' // ID token 的 audience
const logtoJwks = createRemoteJWKSet(new URL(process.env.LOGTO_JWKS || 'https://auth.focus.beer/oidc/jwks'))

const pool = new pg.Pool({
  host: process.env.PGHOST || 'platform-postgres',
  port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER || 'postgres',
  password: process.env.PGPASSWORD || '',
  database: process.env.PGDATABASE || 'recall',
  max: 6,
})

// ── 工具 ──
function readBody(req, max = 1024 * 1024) {
  return new Promise((resolve) => {
    let n = 0; const c = []
    req.on('data', (x) => { n += x.length; if (n > max) { req.destroy(); resolve(null) } else c.push(x) })
    req.on('end', () => resolve(Buffer.concat(c)))
    req.on('error', () => resolve(null))
  })
}
function send(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, content-type',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  })
  res.end(JSON.stringify(obj))
}

// ── 密码策略（对齐 Logto 默认策略：≥8 位 + 拒绝已泄露 + 拒绝连续/重复）──
// Management API 建号会绕过 Logto 的登录体验密码策略，故在此自行校验，保证与网页注册一致。
async function isPwned(pw) {
  try {
    const sha1 = createHash('sha1').update(pw).digest('hex').toUpperCase()
    const res = await fetch(`https://api.pwnedpasswords.com/range/${sha1.slice(0, 5)}`, { signal: AbortSignal.timeout(5000) })
    if (!res.ok) return false
    const text = await res.text()
    const suffix = sha1.slice(5)
    return text.split('\n').some((l) => l.split(':')[0].trim() === suffix)
  } catch { return false } // 网络异常不阻断注册（fail-open）
}
function isRepetitiveOrSequential(pw) {
  if (/^(.)\1+$/.test(pw)) return true // 全同字符
  const s = pw.toLowerCase()
  for (let i = 0; i + 3 < s.length; i++) {
    let asc = true, desc = true
    for (let j = 0; j < 3; j++) {
      const a = s.charCodeAt(i + j), b = s.charCodeAt(i + j + 1)
      if (b - a !== 1) asc = false
      if (a - b !== 1) desc = false
    }
    if (asc || desc) return true // 连续 4 个顺序/逆序
  }
  return false
}
async function validatePassword(pw) {
  if (!pw || pw.length < 8) return '密码至少 8 位'
  if (isRepetitiveOrSequential(pw)) return '密码太简单（请勿用连续或重复字符）'
  if (await isPwned(pw)) return '该密码已在数据泄露中出现，请换一个'
  return null
}

// ── Logto Management API ──
let _mgmt = { token: null, exp: 0 }
async function mgmtToken() {
  if (_mgmt.token && Date.now() < _mgmt.exp - 60000) return _mgmt.token
  const res = await fetch(`${LOGTO}/oidc/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(`${M2M_ID}:${M2M_SECRET}`).toString('base64'),
    },
    body: 'grant_type=client_credentials&resource=https%3A%2F%2Fdefault.logto.app%2Fapi&scope=all',
  })
  if (!res.ok) throw new Error('mgmt token failed: ' + res.status)
  const d = await res.json()
  _mgmt = { token: d.access_token, exp: Date.now() + d.expires_in * 1000 }
  return _mgmt.token
}
async function mgmt(path, opts = {}) {
  const t = await mgmtToken()
  return fetch(`${LOGTO}/api${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  })
}
async function findUserByUsername(username) {
  const r = await mgmt(`/users?search=${encodeURIComponent(username)}&limit=20`)
  if (!r.ok) return null
  const list = await r.json()
  return Array.isArray(list) ? list.find((u) => (u.username || '').toLowerCase() === username.toLowerCase()) || null : null
}

// ── session JWT ──
async function signSession(sub, username) {
  return new SignJWT({ username }).setProtectedHeader({ alg: 'HS256' }).setSubject(sub)
    .setIssuedAt().setExpirationTime(TOKEN_TTL).sign(JWT_SECRET)
}
async function requireUser(req, res) {
  const h = req.headers['authorization'] || ''
  const tok = h.startsWith('Bearer ') ? h.slice(7) : null
  if (!tok) { send(res, 401, { error: '未登录' }); return null }
  try { const { payload } = await jwtVerify(tok, JWT_SECRET); return { sub: payload.sub, username: payload.username } }
  catch { send(res, 401, { error: '登录已过期' }); return null }
}

// ── DeepSeek 解析（经网关）──
const PARSE_PROMPT = (text) => `你是一个内容解析助手。用户会粘贴一段文字，请分析并返回 JSON，格式如下：
{
  "type": "内容类型（如：历史事件、书摘、新闻、食谱、想法等）",
  "title": "简短标题（15字以内）",
  "summary": "内容摘要（50字以内）",
  "keywords": ["关键词1", "关键词2", "...（包含所有人名、地名、时间、事件名等实体，越全越好）"],
  "extra": { }
}
只返回 JSON，不要有任何其他文字。

用户内容：
${text}`

async function parseClip(text, sub) {
  const res = await fetch(`${GATEWAY_URL}/v1/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Gateway-Key': GATEWAY_TOKEN, 'X-User-Sub': sub, 'X-App': 'recall' },
    body: JSON.stringify({ model: CHAT_MODEL, messages: [{ role: 'user', content: PARSE_PROMPT(text) }], temperature: 0.3 }),
  })
  const data = await res.json()
  if (!res.ok) throw new Error('LLM 网关错误: ' + (data.error || res.status))
  const raw = (data.choices?.[0]?.message?.content || '').trim()
  const cleaned = raw.replace(/^```json\n?/, '').replace(/^```\n?/, '').replace(/\n?```$/, '')
  return JSON.parse(cleaned)
}

// ── 路由 ──
async function handleRegister(req, res) {
  const b = await readBody(req); if (!b) return send(res, 400, { error: 'bad body' })
  let p; try { p = JSON.parse(b) } catch { return send(res, 400, { error: 'bad json' }) }
  const username = (p.username || '').trim(); const password = p.password || ''
  if (username.length < 1) return send(res, 400, { error: '请输入用户名' })
  const pwErr = await validatePassword(password)
  if (pwErr) return send(res, 400, { error: pwErr })
  if (await findUserByUsername(username)) return send(res, 409, { error: '用户名已存在' })
  const r = await mgmt('/users', { method: 'POST', body: JSON.stringify({ username, password }) })
  if (!r.ok) { const e = await r.json().catch(() => ({})); return send(res, 400, { error: e.message || '注册失败' }) }
  const u = await r.json()
  send(res, 200, { token: await signSession(u.id, username), username })
}
async function handleLogin(req, res) {
  const b = await readBody(req); if (!b) return send(res, 400, { error: 'bad body' })
  let p; try { p = JSON.parse(b) } catch { return send(res, 400, { error: 'bad json' }) }
  const username = (p.username || '').trim(); const password = p.password || ''
  const u = await findUserByUsername(username)
  if (!u) return send(res, 401, { error: '用户名或密码有误' })
  const vr = await mgmt(`/users/${u.id}/password/verify`, { method: 'POST', body: JSON.stringify({ password }) })
  if (vr.status !== 204 && vr.status !== 200) return send(res, 401, { error: '用户名或密码有误' })
  send(res, 200, { token: await signSession(u.id, u.username), username: u.username })
}
// 静默 SSO 换 token：验证 Logto ID token → 换发 recall session JWT（账号天然同一批）。
async function handleSso(req, res) {
  const b = await readBody(req); if (!b) return send(res, 400, { error: 'bad body' })
  let p; try { p = JSON.parse(b) } catch { return send(res, 400, { error: 'bad json' }) }
  const idToken = p.idToken || ''
  if (!idToken) return send(res, 400, { error: 'missing idToken' })
  try {
    const { payload } = await jwtVerify(idToken, logtoJwks, { issuer: LOGTO_ISSUER, audience: RECALL_WEB_APPID })
    const sub = String(payload.sub || '')
    const username = payload.username || payload.name || sub
    if (!sub) return send(res, 401, { error: 'invalid token' })
    send(res, 200, { token: await signSession(sub, username), username })
  } catch (e) {
    send(res, 401, { error: 'SSO 校验失败: ' + e.message })
  }
}

async function handleSaveClip(req, res, user) {
  const b = await readBody(req); if (!b) return send(res, 400, { error: 'bad body' })
  let p; try { p = JSON.parse(b) } catch { return send(res, 400, { error: 'bad json' }) }
  const text = (p.text || '').toString()
  if (!text.trim()) return send(res, 400, { error: 'text 不能为空' })
  let parsed
  try { parsed = await parseClip(text, user.sub) } catch (e) { return send(res, 500, { error: 'DeepSeek 解析失败: ' + e.message }) }
  try {
    const r = await pool.query(
      'INSERT INTO clips (sub, raw_text, parsed) VALUES ($1,$2,$3) RETURNING id, raw_text, parsed, created_at',
      [user.sub, text, parsed],
    )
    send(res, 200, { clip: r.rows[0] })
  } catch (e) { send(res, 500, { error: '数据库写入失败: ' + e.message }) }
}
async function handleListClips(req, res, user, url) {
  const q = (url.searchParams.get('q') || '').trim()
  try {
    let rows
    if (q) {
      const kw = `%${q}%`
      rows = (await pool.query(
        `SELECT id, raw_text, parsed, created_at FROM clips
         WHERE sub=$1 AND (raw_text ILIKE $2 OR parsed->>'title' ILIKE $2 OR parsed->>'summary' ILIKE $2 OR parsed->>'keywords' ILIKE $2)
         ORDER BY created_at DESC`, [user.sub, kw])).rows
    } else {
      rows = (await pool.query(
        'SELECT id, raw_text, parsed, created_at FROM clips WHERE sub=$1 ORDER BY created_at DESC', [user.sub])).rows
    }
    send(res, 200, { clips: rows })
  } catch (e) { send(res, 500, { error: e.message }) }
}
async function handleDeleteClip(req, res, user, id) {
  try { await pool.query('DELETE FROM clips WHERE id=$1 AND sub=$2', [id, user.sub]); send(res, 200, { ok: true }) }
  catch (e) { send(res, 500, { error: e.message }) }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  const path = url.pathname
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, content-type', 'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS' }); return res.end() }
  if (path === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok') }
  if (path === '/auth/register' && req.method === 'POST') return handleRegister(req, res)
  if (path === '/auth/login' && req.method === 'POST') return handleLogin(req, res)
  if (path === '/auth/sso' && req.method === 'POST') return handleSso(req, res)

  // 以下需登录
  if (path === '/clips' && req.method === 'GET') { const u = await requireUser(req, res); if (u) return handleListClips(req, res, u, url) ; return }
  if (path === '/clips' && req.method === 'POST') { const u = await requireUser(req, res); if (u) return handleSaveClip(req, res, u) ; return }
  const del = path.match(/^\/clips\/([^/]+)$/)
  if (del && req.method === 'DELETE') { const u = await requireUser(req, res); if (u) return handleDeleteClip(req, res, u, del[1]) ; return }

  send(res, 404, { error: 'not found' })
})
server.listen(PORT, () => console.log(`recall-api on :${PORT}`))
