import { randomBytes, createHash, randomUUID } from 'node:crypto'
import { jwtVerify, createRemoteJWKSet } from 'jose'

/**
 * Logto「自带 UI」登录：用 Experience API 完成手机验证码登录，拿真实 Logto token。
 *
 * 背景：我们不想在 App 里跳浏览器，但又不能自签 JWT（那会绕开统一账号）。
 * Logto 的登录页本身就是调 /api/experience 这套接口实现的，这里照它的顺序调一遍：
 *
 *   1) GET /oidc/auth?...            → 建交互会话（拿 cookie）+ 303 到 /sign-in
 *   2) PUT /api/experience           → 初始化 experience（interactionEvent=SignIn）
 *   3) POST /verification/verification-code       → 发短信验证码
 *   4) POST /verification/verification-code/verify → 校验验证码
 *   5) POST /api/experience/submit   → 拿到 redirectTo（里面带 code）
 *   6) POST /oidc/token              → code + PKCE 换 access/refresh token
 *
 * 会话（cookie jar + PKCE + state）按 flowId 暂存在内存里，5 分钟过期。
 */

const LOGTO = (process.env.LOGTO_ENDPOINT || 'https://auth.focus.beer').replace(/\/$/, '')
const APP_ID = process.env.LOGTO_APP_ID || ''
const REDIRECT_URI = process.env.LOGTO_REDIRECT_URI || 'recallapp://callback'
const API_RESOURCE = process.env.LOGTO_API_RESOURCE || 'https://recall.focus.beer/api'
const SCOPE = process.env.LOGTO_SCOPE || 'openid profile offline_access'
const OIDC_ISSUER = (process.env.LOGTO_ISSUER || `${LOGTO}/oidc`).replace(/\/$/, '')
const OIDC_JWKS = process.env.LOGTO_JWKS || `${LOGTO}/oidc/jwks`


/** 把 Logto 的英文错误翻译成中文 */
function friendly(message) {
  const text = String(message || '').trim()
  if (!text) return ''
  const s = text.toLowerCase()
  if (s.includes('identifier not found') || s.includes('identifier_not_found')) return '登录信息已失效，请重新获取验证码'
  if (s.includes('incorrect account or password') || s.includes('invalid_credentials')) return '账号或密码不正确'
  if (s.includes('verification code') && (s.includes('expired') || s.includes('invalid'))) return '验证码不正确或已过期'
  if (s.includes('session not found') || s.includes('session_not_found')) return '登录会话已过期，请重新操作'
  if (s.includes('frequency') || s.includes('business_limit') || s.includes('freq')) return '短信发送太频繁，请 1 分钟后再试'
  if (s.includes('connector')) return '短信发送失败，请稍后重试'
  return ''
}

const FLOW_TTL_MS = 5 * 60 * 1000
const flows = new Map() // flowId -> { jar, state, verifier, verificationId, phone, createdAt }

function b64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// ── 极简 cookie jar ──
function newJar() { return new Map() }
function jarHeader(jar) { return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') }
function absorb(jar, res) {
  const raw = res.headers.getSetCookie?.() ?? []
  for (const line of raw) {
    const [pair] = line.split(';')
    const idx = pair.indexOf('=')
    if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim())
  }
}

async function call(jar, url, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(jar.size ? { cookie: jarHeader(jar) } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(20_000),
  })
  absorb(jar, res)
  return res
}

async function readJson(res) {
  const text = await res.text()
  if (!text) return {}
  try { return JSON.parse(text) } catch { return { raw: text } }
}

/** 步骤 1-2：建交互会话 + 初始化 experience，返回 flowId */
async function startFlow(interactionEvent = 'SignIn') {
  const jar = newJar()
  const state = randomUUID()
  const verifier = b64url(randomBytes(32))
  const challenge = b64url(createHash('sha256').update(verifier).digest())

  const authUrl = new URL(`${LOGTO}/oidc/auth`)
  authUrl.searchParams.set('client_id', APP_ID)
  authUrl.searchParams.set('redirect_uri', REDIRECT_URI)
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('scope', SCOPE)
  authUrl.searchParams.set('state', state)
  authUrl.searchParams.set('code_challenge', challenge)
  authUrl.searchParams.set('code_challenge_method', 'S256')
  authUrl.searchParams.set('resource', API_RESOURCE)
  // 必须带 prompt=consent：否则 Logto 会静默剥掉 offline_access，拿不到 refresh_token
  authUrl.searchParams.set('prompt', 'consent')

  const authRes = await call(jar, authUrl.toString())
  if (authRes.status !== 303 && authRes.status !== 302 && authRes.status !== 200) {
    throw new Error(`authorize 失败: ${authRes.status}`)
  }

  const expRes = await call(jar, `${LOGTO}/api/experience?app_id=${encodeURIComponent(APP_ID)}`, {
    method: 'PUT',
    body: { interactionEvent },
    headers: { origin: LOGTO },
  })
  if (!expRes.ok) {
    const e = await readJson(expRes)
    throw new Error(e.message || `experience 初始化失败: ${expRes.status}`)
  }

  const flowId = randomUUID()
  flows.set(flowId, { jar, state, verifier, phone: null, verificationId: null, interactionEvent, createdAt: Date.now() })
  return flowId
}

function pickFlow(flowId) {
  const f = flows.get(flowId)
  if (!f) throw new Error('登录会话已过期，请重新获取验证码')
  if (Date.now() - f.createdAt > FLOW_TTL_MS) {
    flows.delete(flowId)
    throw new Error('登录会话已过期，请重新获取验证码')
  }
  return f
}

/** 手机号规整：这个 Logto 租户只接受**裸号码**（CN 就是 11 位，不带 +86，带 + 会被正则拒） */
export function normalizePhone(input) {
  const s = String(input || '').replace(/[\s-]/g, '')
  // 两个坑（实测）：
  //  - 带 `+` 会被 Logto 的 Zod 正则拒掉（guard.invalid_input）
  //  - Logto 里 primary_phone 存的是 `86` + 11 位，用裸 11 位发码虽 200，但 submit 报"识别不到账号"
  const cn = s.match(/^\+?86(1\d{10})$/)
  if (cn) return `86${cn[1]}`
  if (/^1\d{10}$/.test(s)) return `86${s}`
  if (/^\+\d{6,15}$/.test(s)) return s.slice(1)
  if (/^\d{6,15}$/.test(s)) return s
  throw new Error('手机号格式不正确')
}

/** 步骤 3：发送短信验证码 */
export async function sendSmsCode(phoneInput) {
  const phone = normalizePhone(phoneInput)
  const flowId = await startFlow('SignIn')
  const f = pickFlow(flowId)
  f.phone = phone

  const identifier = { type: 'phone', value: phone }
  const sendCode = (flow, event) =>
    call(flow.jar, `${LOGTO}/api/experience/verification/verification-code`, {
      method: 'POST',
      body: { identifier, interactionEvent: event },
      headers: { origin: LOGTO },
    })

  let res = await sendCode(f, 'SignIn')
  let data = await readJson(res)

  // 未注册手机号：Logto 拒绝 SignIn 时改用 Register 流程（注册后自动登录）
  if (!res.ok) {
    const msg = String(data.message || '')
    const needsRegister = /not.?exist|not.?found|user_not_exist/i.test(msg) || data?.code === 'user.user_not_exist'
    if (!needsRegister) {
      flows.delete(flowId)
      throw new Error(msg || `发送验证码失败: ${res.status}`)
    }
    flows.delete(flowId)
    const regFlowId = await startFlow('Register')
    const rf = pickFlow(regFlowId)
    rf.phone = phone
    res = await sendCode(rf, 'Register')
    data = await readJson(res)
    if (!res.ok) {
      flows.delete(regFlowId)
      throw new Error(data.message || `发送验证码失败: ${res.status}`)
    }
    rf.verificationId = data.verificationId || data.id
    if (!rf.verificationId) {
      flows.delete(regFlowId)
      throw new Error('验证码发送成功但未拿到 verificationId')
    }
    return { flowId: regFlowId, phone, isNewUser: true }
  }
  f.verificationId = data.verificationId || data.id
  f.needsIdentification = true
  if (!f.verificationId) {
    flows.delete(flowId)
    throw new Error('验证码发送成功但未拿到 verificationId')
  }
  return { flowId, phone }
}

/** 步骤 4-6：校验验证码 → submit → 换 token */
export async function verifySmsCode(flowId, code) {
  const f = pickFlow(flowId)
  if (!f.verificationId) throw new Error('请先获取验证码')
  const identifier = { type: 'phone', value: f.phone }

  const vres = await call(f.jar, `${LOGTO}/api/experience/verification/verification-code/verify`, {
    method: 'POST',
    body: { identifier, verificationId: f.verificationId, code: String(code || '').trim() },
    headers: { origin: LOGTO },
  })
  if (!vres.ok) {
    const e = await readJson(vres)
    throw new Error(e.message || '验证码不正确或已过期')
  }

  const result = await submitAndExchange(f)
  flows.delete(flowId)
  return result
}

/** 跟随 Logto 的重定向链拿 authorization code（可能经过 /consent） */
async function resolveCode(f, redirectTo) {
  let current = redirectTo
  for (let i = 0; i < 8; i++) {
    const res = await call(f.jar, current, { method: 'GET' })
    const location = res.headers.get('location') || ''
    if (!location) return null
    const code = new URL(location, LOGTO).searchParams.get('code')
    if (code) return code
    if (location.includes('/consent')) {
      const consentRes = await call(f.jar, `${LOGTO}/api/interaction/consent`, {
        method: 'POST',
        body: {},
        headers: { origin: LOGTO },
      })
      if (!consentRes.ok) throw new Error((await readJson(consentRes)).message || '授权确认失败')
      current = (await readJson(consentRes)).redirectTo
      if (!current) return null
      continue
    }
    current = location.startsWith('http') ? location : `${LOGTO}${location}`
  }
  return null
}

/** submit 拿 code，再换 token；新用户会自动走注册 */
async function submitAndExchange(f) {
  // 密码登录：submit 前要先把 verificationId 交给 identification
  // submit 前必须把 verificationId 交给 identification（验证码和密码两条路都需要）
  const identRes = await call(f.jar, `${LOGTO}/api/experience/identification`, {
    method: 'POST',
    body: { verificationId: f.verificationId },
    headers: { origin: LOGTO },
  })
  if (!identRes.ok && identRes.status !== 409) {
    throw new Error(friendly((await readJson(identRes)).message) || '识别账号失败')
  }

  const doSubmit = async () =>
    call(f.jar, `${LOGTO}/api/experience/submit`, {
      method: 'POST',
      body: {},
      headers: { origin: LOGTO },
    })

  let res = await doSubmit()
  let data = await readJson(res)

  // 新手机号：Logto 要求先注册（补一个 username），再 submit
  if (!res.ok || !data.redirectTo) {
    const needsRegister =
      data?.code === 'user.user_not_exist' ||
      (Array.isArray(data?.interactions) && data.interactions.includes('Register'))
    if (needsRegister) {
      const ev = await call(f.jar, `${LOGTO}/api/experience/interaction-event`, {
        method: 'PUT',
        body: { interactionEvent: 'Register' },
        headers: { origin: LOGTO },
      })
      if (!ev.ok) throw new Error((await readJson(ev)).message || '注册流程初始化失败')

      const profile = await call(f.jar, `${LOGTO}/api/experience/profile`, {
        method: 'POST',
        body: { username: f.phone },
        headers: { origin: LOGTO },
      })
      if (!profile.ok) throw new Error((await readJson(profile)).message || '创建账号失败')

      res = await doSubmit()
      data = await readJson(res)
    }
  }

  if (!res.ok || !data.redirectTo) {
    throw new Error(data.message || '登录未完成（submit 失败）')
  }

  const code = await resolveCode(f, data.redirectTo)
  if (!code) throw new Error('未拿到授权码')

  const tokenRes = await fetch(`${LOGTO}/oidc/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: APP_ID,
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: f.verifier,
    }),
    signal: AbortSignal.timeout(20_000),
  })
  const tokens = await readJson(tokenRes)
  if (!tokenRes.ok || !tokens.access_token) {
    throw new Error(tokens.error_description || tokens.error || '换取 token 失败')
  }
  return tokens
}

/** 用 refresh token 续期 */
export async function refreshTokens(refreshToken) {
  const res = await fetch(`${LOGTO}/oidc/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: APP_ID,
      refresh_token: refreshToken,
      resource: API_RESOURCE,
    }),
    signal: AbortSignal.timeout(20_000),
  })
  const data = await readJson(res)
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || '续期失败')
  }
  return data
}

/** 从 id_token 里取展示名（昵称/手机号） */
const jwks = createRemoteJWKSet(new URL(OIDC_JWKS))

/** 从 id_token 里取展示名（昵称/用户名/手机号） */
export async function describeIdToken(idToken) {
  try {
    const { payload } = await jwtVerify(idToken, jwks, { issuer: OIDC_ISSUER })
    return payload.name || payload.username || payload.phone || payload.sub || ''
  } catch {
    return ''
  }
}

/** 步骤 3（密码版）：账号密码校验 */
export async function loginWithPassword(identifierValue, password, identifierType = 'username') {
  const value = String(identifierValue || '').trim()
  if (!value) throw new Error('请输入账号')
  if (!password) throw new Error('请输入密码')

  const flowId = await startFlow('SignIn')
  const f = pickFlow(flowId)
  const identifier = { type: identifierType, value }
  f.phone = value

  const res = await call(f.jar, `${LOGTO}/api/experience/verification/password`, {
    method: 'POST',
    body: { identifier, password },
    headers: { origin: LOGTO },
  })
  const data = await readJson(res)
  if (!res.ok) {
    flows.delete(flowId)
    const msg = String(data.message || '')
    if (/invalid|incorrect|wrong|not.?match/i.test(msg)) throw new Error('账号或密码不正确')
    throw new Error(msg || `登录失败: ${res.status}`)
  }
  f.verificationId = data.verificationId || data.id
  f.needsIdentification = true
  if (!f.verificationId) {
    flows.delete(flowId)
    throw new Error('校验通过但未拿到 verificationId')
  }
  const tokens = await submitAndExchange(f)
  flows.delete(flowId)
  return tokens
}