import { createServer } from 'node:http'
import { jwtVerify, createRemoteJWKSet } from 'jose'
import pg from 'pg'
import { sendSmsCode, verifySmsCode, refreshTokens, describeIdToken, loginWithPassword } from './logto-flow.mjs'

/**
 * recall 后端（新标准）
 *
 * 与旧版的区别：
 * - 账号：不再用 Management API 建号/验密码，也不自签 180 天 session JWT。
 *   改为**直接校验 Logto 签发的 access token**（JWKS + audience = API resource），
 *   与 focus.beer / caixin 完全同一套账号体系。
 * - 收录解析：改走统一 LLM 网关 llm.focus.beer，按 Logto sub **按用户计积分**。
 * - 数据：platform-postgres 的 recall 库（旧数据不保留）。
 */
const PORT = Number(process.env.PORT || 3000)
const DATABASE_URL = process.env.DATABASE_URL || ''

// Logto
const LOGTO_ISSUER = (process.env.LOGTO_ISSUER || 'https://auth.focus.beer/oidc').replace(/\/$/, '')
const LOGTO_JWKS = process.env.LOGTO_JWKS || 'https://auth.focus.beer/oidc/jwks'
const API_RESOURCE = process.env.LOGTO_API_RESOURCE || 'https://recall.focus.beer/api'

// LLM 网关
const GATEWAY_URL = (process.env.GATEWAY_URL || 'http://focus-llm:8080').replace(/\/$/, '')
const GATEWAY_KEY = process.env.GATEWAY_KEY || ''
const CHAT_MODEL = process.env.CHAT_MODEL || 'chat-fast'

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://recall.focus.beer,http://localhost:5173')
  .split(',').map((s) => s.trim()).filter(Boolean)

const jwks = createRemoteJWKSet(new URL(LOGTO_JWKS))
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 6 })

// ── 工具 ──
function readBody(req, max = 1024 * 1024) {
  return new Promise((resolve) => {
    let n = 0
    const chunks = []
    req.on('data', (x) => {
      n += x.length
      if (n > max) { req.destroy(); resolve(null) } else chunks.push(x)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', () => resolve(null))
  })
}

function corsHeaders(origin) {
  const ok = origin && ALLOWED_ORIGINS.includes(origin)
  return {
    'Access-Control-Allow-Origin': ok ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Headers': 'authorization, content-type',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  }
}

function send(req, res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...corsHeaders(req.headers.origin),
  })
  res.end(JSON.stringify(obj))
}

// ── 鉴权：Logto access token → sub ──
// 不透明 token（Experience API 登录拿到的那种）用 Logto 的 userinfo 校验，结果缓存 5 分钟
const opaqueCache = new Map()

async function verifyOpaque(tok) {
  const hit = opaqueCache.get(tok)
  if (hit && hit.exp > Date.now()) return hit.claims
  const res = await fetch(`${LOGTO_ISSUER.replace(/\/oidc$/, '')}/oidc/me`, {
    headers: { Authorization: `Bearer ${tok}` },
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error('token 已失效')
  const info = await res.json()
  const claims = { sub: String(info.sub || ''), username: info.username || info.preferred_username }
  if (opaqueCache.size > 500) opaqueCache.clear()
  opaqueCache.set(tok, { claims, exp: Date.now() + 300_000 })
  return claims
}

async function requireUser(req, res) {
  const h = req.headers['authorization'] || ''
  const tok = h.startsWith('Bearer ') ? h.slice(7) : ''
  if (!tok) { send(req, res, 401, { error: '未登录' }); return null }
  try {
    if (tok.split('.').length !== 3) {
      const claims = await verifyOpaque(tok)
      if (!claims.sub) { send(req, res, 401, { error: 'token 缺少 sub' }); return null }
      return claims
    }
    const { payload } = await jwtVerify(tok, jwks, { issuer: LOGTO_ISSUER, audience: API_RESOURCE })
    const sub = String(payload.sub || '')
    if (!sub) { send(req, res, 401, { error: 'token 缺少 sub' }); return null }
    return { sub }
  } catch (e) {
    send(req, res, 401, { error: '登录已过期或无效：' + e.message })
    return null
  }
}

// ── LLM 解析 ──
const PARSE_PROMPT = (text) => `你是内容解析助手。分析用户粘贴的内容，只返回 JSON：
{"type":"内容类型（历史事件/书摘/新闻/食谱/想法等）","title":"15字以内标题","summary":"50字以内摘要","keywords":["人名","地名","时间","事件名等实体，越全越好"]}
用户内容：
${text}`

const FALLBACK = (text) => ({
  type: '未解析',
  title: text.replace(/\s+/g, ' ').slice(0, 15),
  summary: '',
  keywords: [],
})

async function parseClip(text, sub) {
  if (!GATEWAY_KEY) throw new Error('GATEWAY_KEY 未配置')
  const res = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${GATEWAY_KEY}`,
      // 计费主体：Logto 用户，跨项目共享积分
      'X-Focus-User': sub,
    },
    body: JSON.stringify({
      model: CHAT_MODEL,
      messages: [{ role: 'user', content: PARSE_PROMPT(text.slice(0, 6000)) }],
      response_format: { type: 'json_object' },
      // 结构化抽取不需要推理链：关掉思考模式，输出 token 从 ~790 降到 ~45（便宜约 17 倍）
      thinking: { type: 'disabled' },
      temperature: 0.3,
      max_tokens: 800,
    }),
    signal: AbortSignal.timeout(120_000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error?.message || `网关 ${res.status}`)
  const raw = (data.choices?.[0]?.message?.content || '').trim()
  const cleaned = raw.replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```\s*$/, '')
  const parsed = JSON.parse(cleaned)
  return {
    type: String(parsed.type || ''),
    title: String(parsed.title || '').slice(0, 60),
    summary: String(parsed.summary || '').slice(0, 200),
    keywords: Array.isArray(parsed.keywords) ? parsed.keywords.map(String).slice(0, 40) : [],
  }
}

// ── 业务 ──
async function handleSave(req, res, user) {
  const b = await readBody(req)
  if (!b) return send(req, res, 400, { error: '请求体过大或为空' })
  let p
  try { p = JSON.parse(b) } catch { return send(req, res, 400, { error: 'bad json' }) }
  const text = String(p.text || '')
  if (!text.trim()) return send(req, res, 400, { error: 'text 不能为空' })

  let parsed
  let parseError = null
  try {
    parsed = await parseClip(text, user.sub)
  } catch (e) {
    // 解析失败也把原文存下来，别让用户丢内容
    parsed = FALLBACK(text)
    parseError = e.message
  }

  try {
    const r = await pool.query(
      `INSERT INTO clips (sub, raw_text, parsed) VALUES ($1,$2,$3)
       RETURNING id, raw_text, parsed, created_at`,
      [user.sub, text, parsed],
    )
    send(req, res, 200, { clip: r.rows[0], ...(parseError ? { parse_error: parseError } : {}) })
  } catch (e) {
    send(req, res, 500, { error: '数据库写入失败: ' + e.message })
  }
}

async function handleList(req, res, user, url) {
  const q = (url.searchParams.get('q') || '').trim()
  try {
    const rows = q
      ? (await pool.query(
          `SELECT id, raw_text, parsed, created_at FROM clips
            WHERE sub=$1 AND (
              raw_text ILIKE $2
              OR parsed->>'title' ILIKE $2
              OR parsed->>'summary' ILIKE $2
              OR parsed->>'type' ILIKE $2
              OR parsed->>'keywords' ILIKE $2
            )
            ORDER BY created_at DESC LIMIT 500`,
          [user.sub, `%${q}%`],
        )).rows
      : (await pool.query(
          `SELECT id, raw_text, parsed, created_at FROM clips
            WHERE sub=$1 ORDER BY created_at DESC LIMIT 500`,
          [user.sub],
        )).rows
    send(req, res, 200, { clips: rows })
  } catch (e) {
    send(req, res, 500, { error: e.message })
  }
}

async function handleDelete(req, res, user, id) {
  if (!/^\d+$/.test(id)) return send(req, res, 400, { error: 'bad id' })
  try {
    await pool.query('DELETE FROM clips WHERE id=$1 AND sub=$2', [id, user.sub])
    send(req, res, 200, { ok: true })
  } catch (e) {
    send(req, res, 500, { error: e.message })
  }
}

async function handleMe(req, res, user) {
  const r = await pool.query('SELECT count(*)::int AS n FROM clips WHERE sub=$1', [user.sub]).catch(() => ({ rows: [{ n: 0 }] }))
  send(req, res, 200, { sub: user.sub, clips: r.rows[0].n })
}

// ── 启动 ──
async function ensureSchema() {
  await pool.query(`
    create table if not exists clips (
      id bigserial primary key,
      sub text not null,
      raw_text text not null,
      parsed jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now()
    );
    create index if not exists clips_sub_created on clips (sub, created_at desc);
  `)
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  const path = url.pathname

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req.headers.origin))
    return res.end()
  }
  if (path === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain', ...corsHeaders(req.headers.origin) })
    return res.end('ok')
  }
  // ── 手机验证码登录（App 自带 UI，后端走 Logto Experience API）──
  if (path === '/auth/sms/send' && req.method === 'POST') {
    const b = await readBody(req)
    let p = {}
    try { p = JSON.parse(b || '{}') } catch { return send(req, res, 400, { error: 'bad json' }) }
    try {
      const r = await sendSmsCode(p.phone)
      return send(req, res, 200, { flowId: r.flowId, phone: r.phone })
    } catch (e) {
      return send(req, res, 400, { error: e.message })
    }
  }
  if (path === '/auth/sms/verify' && req.method === 'POST') {
    const b = await readBody(req)
    let p = {}
    try { p = JSON.parse(b || '{}') } catch { return send(req, res, 400, { error: 'bad json' }) }
    try {
      const tokens = await verifySmsCode(p.flowId, p.code)
      const username = await describeIdToken(tokens.id_token || '')
      return send(req, res, 200, {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || null,
        expiresIn: tokens.expires_in || 3600,
        username: username || p.phone || '',
      })
    } catch (e) {
      return send(req, res, 401, { error: e.message })
    }
  }

  // ── 账号密码登录 ──
  if (path === '/auth/password/login' && req.method === 'POST') {
    const b = await readBody(req)
    let p = {}
    try { p = JSON.parse(b || '{}') } catch { return send(req, res, 400, { error: 'bad json' }) }
    try {
      const tokens = await loginWithPassword(p.identifier, p.password, p.identifierType || 'username')
      const username = await describeIdToken(tokens.id_token || '')
      return send(req, res, 200, {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || null,
        expiresIn: tokens.expires_in || 3600,
        username: username || p.identifier || '',
      })
    } catch (e) {
      return send(req, res, 401, { error: e.message })
    }
  }
  if (path === '/auth/refresh' && req.method === 'POST') {
    const b = await readBody(req)
    let p = {}
    try { p = JSON.parse(b || '{}') } catch { return send(req, res, 400, { error: 'bad json' }) }
    if (!p.refreshToken) return send(req, res, 400, { error: 'missing refreshToken' })
    try {
      const tokens = await refreshTokens(p.refreshToken)
      return send(req, res, 200, {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || p.refreshToken,
        expiresIn: tokens.expires_in || 3600,
      })
    } catch (e) {
      return send(req, res, 401, { error: e.message })
    }
  }

  if (path === '/me' && req.method === 'GET') {
    const u = await requireUser(req, res)
    if (u) return handleMe(req, res, u)
    return
  }
  if (path === '/clips' && req.method === 'GET') {
    const u = await requireUser(req, res)
    if (u) return handleList(req, res, u, url)
    return
  }
  if (path === '/clips' && req.method === 'POST') {
    const u = await requireUser(req, res)
    if (u) return handleSave(req, res, u)
    return
  }
  const del = path.match(/^\/clips\/([^/]+)$/)
  if (del && req.method === 'DELETE') {
    const u = await requireUser(req, res)
    if (u) return handleDelete(req, res, u, del[1])
    return
  }
  send(req, res, 404, { error: 'not found' })
})

ensureSchema()
  .then(() => server.listen(PORT, () => console.log(`recall-api on :${PORT}`)))
  .catch((e) => {
    console.error('启动失败:', e.message)
    process.exit(1)
  })
