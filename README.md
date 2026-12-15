<p align="center">
  <img src="https://raw.githubusercontent.com/zhaomaota97/focus-infra/main/docs/assets/banner-recall-api.png" alt="recall-api" width="100%" />
</p>

# recall-api

<p align="center">
  <b>剪藏与稍后读的后端：一条文本进，结构化卡片出</b><br/>
  <sub>Node.js 22 · jose（JWKS）· pg · Logto OIDC · PostgreSQL · Docker</sub>
</p>

<p align="center">
  <a href="https://github.com/zhaomaota97/recall-api/actions/workflows/deploy.yml"><img alt="ci" src="https://github.com/zhaomaota97/recall-api/actions/workflows/deploy.yml/badge.svg?branch=main" /></a>
  <a href="https://github.com/zhaomaota97/recall-api/commits/main"><img alt="last commit" src="https://img.shields.io/github/last-commit/zhaomaota97/recall-api?color=3da639" /></a>
  <img alt="stack" src="https://img.shields.io/badge/stack-Node.js-1f3a5f" />
  <img alt="license" src="https://img.shields.io/badge/license-MIT-3da639" />
  <img alt="deploy" src="https://img.shields.io/badge/deploy-ACR%20%2B%20Traefik-2496ed" />
  <a href="https://github.com/zhaomaota97/focus-infra/blob/main/docs/ECOSYSTEM.md"><img alt="ecosystem" src="https://img.shields.io/badge/eco-Focus%20Suite-6f42c1" /></a>
  <a href="https://github.com/zhaomaota97/recall-api/stargazers"><img alt="stars" src="https://img.shields.io/github/stars/zhaomaota97/recall-api?style=social" /></a>
</p>

> **本仓库是 [Focus 生态](https://github.com/zhaomaota97/focus-infra/blob/main/docs/ECOSYSTEM.md) 的一部分**：
> 统一账号（focus-auth）· 统一部署（focus-infra）· 统一分发（OSS + CDN）· 统一 AI 能力（focus-llm）。
>
> 📚 生态总览 → [ECOSYSTEM.md](https://github.com/zhaomaota97/focus-infra/blob/main/docs/ECOSYSTEM.md)

---

## 它解决什么问题

「看到一段东西想留着，但不想整理」是这类工具真正的使用场景。Recall 的产品假设是：**整理交给模型，人只负责丢进来**。

所以后端的职责被压到三件事：

1. 收下一段纯文本（剪贴板、分享内容、手动输入都折算成文本）；
2. 调一次统一 LLM 网关，把它压成 `{type, title, summary, keywords}`；
3. 按 Logto 用户 `sub` 归档，之后可按任意字段搜索。

没有账号系统、没有密码表、没有自签 session —— 身份完全交给 focus-auth（Logto），AI 能力完全交给 focus-llm。本仓库只保留「业务 + 数据」这一层。

---

## 特性

- **只验 Logto token，不自建账号** JWT 走 `createRemoteJWKSet` 验签（校验 `iss` / `aud` / `exp`）；Logto Experience API 签发的不透明 token 走 `/oidc/me` 校验，结果进程内缓存 5 分钟（上限 500 条，超限整体清空）。
- **两种登录方式都由 App 原生 UI 驱动**短信验证码、账号密码都不跳浏览器：后端用 Logto Experience API 的调用顺序跑一遍，拿到真实的 Logto `access_token` / `refresh_token`，App 只负责画表单。
- **新手机号自动注册**首次用未注册手机号登录时，自动从 `SignIn` 切到 `Register` 流程并补一个 `username`，注册后直接登录。
- **解析失败不丢内容**网关超时、额度不足（402）、返回非 JSON 都只记 `parse_error`，原文照旧入库，`parsed` 用兜底值（类型「未解析」），用户至少没白存。
- **按用户计积分**请求头带 `X-Focus-User: <Logto sub>`，积分在 focus-llm 侧跨项目共享记账；关掉思考模式后单次输出 token 从 ~790 降到 ~45。
- **启动即建表** `ensureSchema()` 用 `create table if not exists` 幂等建表，没有迁移工具也没有迁移状态机。

---

## 🧭 生态位

整套系统长这样（本仓库用 **粗体** 标出）：

```mermaid
flowchart LR
    C["客户端<br/>Recall Web / App"] --> T["Traefik<br/>focus-infra"]
    T --> S["<b>recall-api</b>"]
    T --> A["focus-auth<br/>统一账号"]
    T --> U["focus-updates<br/>OTA"]
    T --> L["focus-llm<br/>AI 网关"]
    S --> D["focus-db<br/>PostgreSQL"]
    S --> O["OSS + CDN"]
```

| 仓库 | 职责 | 与本仓库的关系 |
|---|---|---|
| [focus-auth](https://github.com/zhaomaota97/focus-auth) | 统一账号（Logto + 短信桥） | **依赖**：验它签发的 access token；登录流程走它的 Experience API |
| [focus-db](https://github.com/zhaomaota97/focus-db) | 共享 PostgreSQL | **写入** `platform-postgres` 的 `recall` 库 |
| [focus-infra](https://github.com/zhaomaota97/focus-infra) | Traefik 边缘 + 可复用部署流水线 | **被部署**：`deploy-app.yml` 构建镜像、下发路由、健康检查 |
| [focus-updates](https://github.com/zhaomaota97/focus-updates) | 自建 OTA 更新服务 | 无直接依赖（Recall App 只更新自己的 JS 包） |
| [focus-llm](https://github.com/zhaomaota97/focus-llm) | 统一 LLM 网关 + 积分计费 | **依赖**：`/v1/chat/completions` 做结构化解析并扣积分 |
| [caixin-app](https://github.com/zhaomaota97/caixin-app) | 看财新 App 阅读器 | 无直接依赖（共用账号与部署体系） |
| [caixin-web](https://github.com/zhaomaota97/caixin-web) | 看财新 Web 阅读器 + API | 无直接依赖（共用账号与部署体系） |
| [recall-api](https://github.com/zhaomaota97/recall-api) | Recall 后端 | **本仓库** |
| [recall-web](https://github.com/zhaomaota97/recall-web) | Recall 网页端 | **被依赖**：它用 PKCE 拿 token 后调本仓库 |
| [recall-app](https://github.com/zhaomaota97/recall-app) | Recall App | **被依赖**：它的登录代理与业务请求都指向本仓库 |
| [voucherledger](https://github.com/zhaomaota97/voucherledger) | 账账包（代账工作台） | 无直接依赖 |
| [focus-website](https://github.com/zhaomaota97/focus-website) | 官网 / 导航 / 下载页 | 无直接依赖（下载页引用 APK，不调本仓库） |

> 完整架构图、四条主线（账号 / 部署 / 分发 / AI）见 [ECOSYSTEM.md](https://github.com/zhaomaota97/focus-infra/blob/main/docs/ECOSYSTEM.md)。

---

## 架构

### 一次「存一条」的完整链路

```mermaid
sequenceDiagram
    participant C as Recall Web / App
    participant R as recall-api
    participant A as focus-auth (Logto)
    participant L as focus-llm
    participant D as PostgreSQL

    C->>A: PKCE 或 Experience API 登录
    A-->>C: access_token / refresh_token
    C->>R: POST /clips (Bearer token)
    R->>R: 有 3 段？→ JWKS 验签；否则 → /oidc/me（缓存 5 分钟）
    R->>L: POST /v1/chat/completions（X-Focus-User=sub）
    L->>D: 冻结额度 → 调用上游 → 结算
    L-->>R: JSON {type,title,summary,keywords}
    R->>D: INSERT INTO clips(sub, raw_text, parsed)
    R-->>C: { clip: {...} }
```

解析失败时第 6 步整体降级为兜底 `parsed`，第 7 步照常执行，响应里多一个 `parse_error` 字段。

### 登录代理的两条路径

```mermaid
flowchart TB
    A["App 登录页"] --> B{"验证码 / 账号密码"}
    B -->|验证码| C["POST /auth/sms/send"]
    B -->|账号密码| D["POST /auth/password/login"]

    C --> E["/oidc/auth?prompt=consent<br/>建交互会话 + cookie"]
    E --> F["PUT /api/experience"]
    F --> G["verification-code 发码"]
    G --> H{"手机号已注册？"}
    H -->|否| I["切 Register 流程"]
    H -->|是| J["返回 flowId（内存，5 分钟过期）"]
    I --> J

    D --> K["verification/password"]
    K --> J

    J --> L["verify 验证码 / 不需要"]
    L --> M["identification 提交 verificationId"]
    M --> N["submit → redirectTo"]
    N --> O["跟随重定向；遇 /consent 自动同意"]
    O --> P["拿 code + PKCE verifier 换 token"]
    P --> Q["返回 App：accessToken / refreshToken / expiresIn"]
```

要点（都是实测踩出来的）：

- **必须带 `prompt=consent`**，否则 Logto 会静默剥掉 `offline_access`，只发 access token、不发 refresh token，一小时后必掉登录；
- 手机号要规整成 **`86` + 11 位**：直接传 11 位发码能成功，但 `submit` 时会报「识别不到账号」；带 `+` 会被 Logto 的正则拒；
- 会话状态（cookie jar / state / PKCE verifier / verificationId）按 `flowId` 存在**进程内存**里，所以服务多副本时不能做无粘性负载均衡，5 分钟过期也是这个原因；
- 密码登录与验证码登录最终都汇到同一个 `submitAndExchange()`。

---

## 技术栈

| 层 | 选型 | 说明 |
|---|---|---|
| 运行时 | Node.js 22（ESM，`type: module`） | 单进程，`node:http` 手写路由 |
| HTTP | 内置 `createServer` | 没有 Express/Fastify，路由是 `if (path === ...)` |
| 鉴权 | `jose` 5 | `createRemoteJWKSet` + `jwtVerify`；不透明 token 走 `/oidc/me` |
| 数据库 | `pg` 8 + PostgreSQL 16 | 连接池 `max: 6`，`bytea`/`jsonb` 直接用 |
| AI | focus-llm（OpenAI 兼容） | `chat-fast` 模型，`response_format: json_object` |
| 部署 | Docker（node:22-alpine） | 镜像由 focus-infra 流水线构建并推 ACR |

---

## 目录结构

```
recall-api/
├── index.mjs                 # 全部 HTTP 路由、鉴权、业务、建表
├── logto-flow.mjs            # Logto Experience API 登录代理（验证码 / 密码 / 续期）
├── Dockerfile                # node:22-alpine，npm install --omit=dev
├── docker-compose.yml        # 服务器侧 compose（端口只绑 127.0.0.1）
├── .github/workflows/
│   └── deploy.yml            # 调用 focus-infra 的可复用部署流水线
```

两个 `.mjs` 加起来约 730 行，`index.mjs` 里没有分层、没有 controller/service 拆分 —— 这是有意的，业务只有一张表。

---

## 快速开始

前置：Node.js ≥ 22、一个可用的 PostgreSQL、一个 Logto 租户（可用 focus-auth 起）。

```bash
# 1) 依赖
npm install

# 2) 最小配置（不要提交到仓库）
export DATABASE_URL='postgresql://recall:***@127.0.0.1:5432/recall'
export LOGTO_ENDPOINT='https://auth.example.com'
export LOGTO_APP_ID='<Logto 里创建的 Native 应用 ID>'
export LOGTO_JWKS='https://auth.example.com/oidc/jwks'
export LOGTO_API_RESOURCE='https://recall-api.example.com/api'
export GATEWAY_KEY='<focus-llm 签发的项目 key>'

# 3) 启动（启动时自动建表）
node index.mjs
# → recall-api on :3000

# 4) 自检
curl -s localhost:3000/healthz     # ok
```

暂时没有 LLM 网关时也能跑：`GATEWAY_KEY` 留空会让 `parseClip` 直接抛错，随后走「兜底解析 + 原文入库」，功能可以端到端验证，只是没有摘要与关键词。

```bash
# 带 token 的业务调用
TOKEN='<Logto access token>'

curl -s -X POST localhost:3000/clips \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"text":"今天读到一段关于城市排水系统历史的材料……"}'

curl -s 'localhost:3000/clips?q=排水' -H "Authorization: Bearer $TOKEN"
curl -s -X DELETE localhost:3000/clips/1 -H "Authorization: Bearer $TOKEN"
```

---

## 环境变量

服务器上放在 `/srv/stack/recall-api/.env`（权限 600），仓库里只有这份说明。

| 名称 | 必填 | 说明 | 默认值 |
|---|---|---|---|
| `PORT` | 否 | 容器内监听端口 | `3000` |
| `DATABASE_URL` | **是** | PostgreSQL 连接串（`recall` 库、独立账号） | 空（连不上直接启动失败） |
| `LOGTO_ISSUER` | 否 | OIDC issuer，用于校验 `iss` | `https://auth.focus.beer/oidc` |
| `LOGTO_JWKS` | 否 | JWKS 地址 | `…/oidc/jwks` |
| `LOGTO_API_RESOURCE` | 否 | audience，须与前端请求的 resource 一致 | `https://recall.focus.beer/api` |
| `LOGTO_ENDPOINT` | 否 | Logto 根地址（Experience API 用） | `https://auth.focus.beer` |
| `LOGTO_APP_ID` | 登录必填 | Logto Native 应用 ID（公共客户端，无 secret） | 空 |
| `LOGTO_REDIRECT_URI` | 否 | 授权码回调（App 自定义 scheme） | `recallapp://callback` |
| `LOGTO_SCOPE` | 否 | 授权 scope | `openid profile offline_access` |
| `GATEWAY_URL` | 否 | focus-llm 地址（同 `data` 网络用容器名） | `http://focus-llm:8080` |
| `GATEWAY_KEY` | 解析必填 | focus-llm 发给 `recall` 项目的虚拟 key | 空（为空则跳过解析） |
| `CHAT_MODEL` | 否 | 网关模型别名 | `chat-fast` |
| `ALLOWED_ORIGINS` | 否 | CORS 白名单，英文逗号分隔 | `https://recall.focus.beer,http://localhost:5173` |

> `ALLOWED_ORIGINS` 未命中时不会报错，而是回落到列表第一项 —— 浏览器侧表现为> 「请求发出去了但读不到响应」，排障时先看这里。

---

## 接口一览

除 `GET /healthz` 与 `/auth/*` 外，全部需要 `Authorization: Bearer <Logto access token>`。

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/healthz` | 否 | 健康检查，纯文本 `ok`（供 Traefik / 流水线探活） |
| POST | `/auth/sms/send` | 否 | `{phone}` → `{flowId, phone}`；未注册手机号会切注册流程 |
| POST | `/auth/sms/verify` | 否 | `{flowId, code}` → `{accessToken, refreshToken, expiresIn, username}` |
| POST | `/auth/password/login` | 否 | `{identifier, password, identifierType?}` → 同上 |
| POST | `/auth/refresh` | 否 | `{refreshToken}` → `{accessToken, refreshToken, expiresIn}` |
| GET | `/me` | 是 | `{sub, clips}` —— 当前用户与条目数 |
| GET | `/clips?q=` | 是 | 列表，按下标字段 + 原文模糊匹配（`ILIKE`），倒序最多 500 条 |
| POST | `/clips` | 是 | `{text}` → 解析 + 入库 → `{clip, parse_error?}` |
| DELETE | `/clips/:id` | 是 | 删除自己的条目（`id` 必须是纯数字，且 `sub` 必须匹配） |

### 搜索字段

`q` 会同时匹配 `raw_text`、`parsed->>'title'`、`parsed->>'summary'`、`parsed->>'type'`、`parsed->>'keywords'`（`jsonb` 转文本后 `ILIKE`）。这是子串匹配，没有分词、没有 `pg_trgm` 索引，数据量大之后会退化 —— 见 [路线图](#路线图未实现)。

### 错误码

| 状态 | 触发条件 | 响应体 |
|---|---|---|
| `400` | 请求体过大（> 1 MB）或为空、JSON 解析失败、`text` 为空、`id` 非数字、缺 `refreshToken` | `{"error": "..."}` |
| `401` | 无 `Bearer`、验签失败、token 过期、token 缺 `sub`、Logto 侧登录失败 | `{"error": "登录已过期或无效：..."}` |
| `500` | 数据库写入/查询失败（会带原始 `message`） | `{"error": "..."}` |
| `404` | 路由不存在 | `{"error": "not found"}` |

网关侧失败不会变成 5xx：`parseClip` 抛错被 `catch` 吃掉，响应里追加`"parse_error": "..."`，HTTP 仍是 200 —— 客户端可以据此提示「已保存，但没解析成功」。

---

## 数据表

```sql
-- 启动时 ensureSchema() 幂等创建
create table if not exists clips (
  id          bigserial primary key,
  sub         text        not null,                    -- Logto 用户 subject
  raw_text    text        not null,                    -- 用户原文
  parsed      jsonb       not null default '{}'::jsonb,-- {type,title,summary,keywords}
  created_at  timestamptz not null default now()
);

-- 列表与详情的主查询路径
create index if not exists clips_sub_created on clips (sub, created_at desc);
```

`parsed` 的字段与截断上限（写死在代码里，防止模型输出过长撑爆行）：

| 字段 | 类型 | 上限 | 由谁产生 |
|---|---|---|---|
| `type` | string | 不截断 | 模型（如「历史事件」「书摘」「食谱」） |
| `title` | string | 60 字符 | 模型，提示词要求 15 字以内 |
| `summary` | string | 200 字符 | 模型，提示词要求 50 字以内 |
| `keywords` | string[] | 40 个 | 模型，实体抽取（人名/地名/时间/事件） |

输入文本送给模型前截断到 **6000 字符**；模型要求 `response_format: json_object`，返回后还会剥掉可能出现的 ```json 围栏再 `JSON.parse`。

---

## 计费：一次剪藏花多少

调用方式在 `parseClip()` 里，几个数字值得单独说：

```js
body: JSON.stringify({
  model: CHAT_MODEL,                 // 默认 chat-fast
  messages: [{ role: 'user', content: PARSE_PROMPT(text.slice(0, 6000)) }],
  response_format: { type: 'json_object' },
  thinking: { type: 'disabled' },    // 结构化抽取不需要推理链
  temperature: 0.3,
  max_tokens: 800,
})
```

- **关掉思考模式**：输出 token 从 ~790 降到 ~45，单次便宜约 17 倍；
- 单次成本量级 **0.0003 ~ 0.0005 元**（约 0.03 ~ 0.05 积分，1 积分 = 0.01 元）；
- 计费主体是 `X-Focus-User: sub`，因此**同一个 Logto 用户在 caixin 与 recall 用的是同一份积分余额**；
- 余额不足时网关返回 **402**，本仓库按解析失败处理 → 原文照存、`parse_error` 说明原因。

---

## 部署

部署完全交给 [focus-infra](https://github.com/zhaomaota97/focus-infra) 的可复用流水线，本仓库只有一份 20 行的 `deploy.yml`：

```yaml
jobs:
  deploy:
    uses: zhaomaota97/focus-infra/.github/workflows/deploy-app.yml@v2
    with:
      app: recall-api
      type: docker
      domain: recall-api.focus.beer
      port: 3000
      health_path: /healthz
      memory_limit: 128m
      transport: ssh
      use_env_file: true
      data_network: true
    secrets: inherit
```

| 输入 | 值 | 为什么 |
|---|---|---|
| `type: docker` | 用仓库自带 `Dockerfile` | 构建 → ACR → 服务器拉取 |
| `transport: ssh` | SSH 直传 | 小镜像不必过 ACR，省一次推送 |
| `use_env_file: true` | 读 `/srv/stack/recall-api/.env` | 密钥只在服务器上 |
| `data_network: true` | 接入共享 `data` 网络 | 能按容器名连 `platform-postgres` 与 `focus-llm` |
| `health_path: /healthz` | 探活 | 失败自动回滚 |
| `memory_limit: 128m` | 内存上限 | 实测常驻远低于此，留足余量 |

服务器侧 `docker-compose.yml` 的端口刻意只绑回环，外部流量只能经 Traefik：

```yaml
ports:
  - "127.0.0.1:8086:3000"
networks:
  - platform-net          # external，Traefik 与 platform-postgres 都在这张网上
```

镜像 `CMD` 是 `node index.mjs`，没有 shell 包装、没有预迁移步骤 —— 建表在应用启动时完成。

---

## 排障 FAQ

<details>
<summary><b>登录一小时后就掉线，refresh token 拿不到</b></summary>

授权 URL 必须带 `prompt=consent`。Logto 在缺少 consent 时会把 `offline_access` 静默剥离，表现为 `/auth/sms/verify` 返回的 `refreshToken` 是 `null`。见 `logto-flow.mjs` 的 `authUrl.searchParams.set('prompt', 'consent')`。
</details>

<details>
<summary><b>短信验证码发送成功，但 verify 时提示「识别不到账号」</b></summary>

手机号格式问题。本租户的 `primary_phone` 存的是 `86` + 11 位，发码时传裸 11 位也能 200，但 `submit` 阶段对不上。`normalizePhone()` 统一做：`+86xxxxxxxxxxx` / `xxxxxxxxxxx` → `86xxxxxxxxxxx`；带 `+` 一律去掉。
</details>

<details>
<summary><b>Web 端登录正常，但所有 /clips 请求 401</b></summary>

两种 token 形态走的校验不一样：

- **3 段 JWT**（Web PKCE 拿到）：`jwtVerify` + JWKS，校验 `LOGTO_ISSUER` 与 `LOGTO_API_RESOURCE`；
- **不透明 token**（Experience API 拿到）：`GET {issuer}/oidc/me`，结果缓存 5 分钟。

如果 `LOGTO_API_RESOURCE` 与前端请求的 resource 不一致，audience 校验必挂，且错误信息统一是「登录已过期或无效」，容易被误判成过期。
</details>

<details>
<summary><b>保存成功但没有标题/摘要/关键词</b></summary>

响应里看 `parse_error`。常见原因：`GATEWAY_KEY` 未配置、网关 402（积分不足）、网关 120 秒超时、模型返回不是合法 JSON（被 ```json 围栏包裹的情况已处理）。无论哪种，原文都已经入库，修好后重新提交即可。
</details>

<details>
<summary><b>数据库连不上，容器起来就退出</b></summary>

`ensureSchema()` 失败会 `process.exit(1)`，由 compose 的 `restart: unless-stopped` 不断重试。按顺序查：`DATABASE_URL` 是否正确、容器是否在 `data`（或 `platform-net`）网络上、库与账号是否已由 focus-db 的 init 脚本建好。
</details>

### 路线图（未实现）

- **幂等去重**：客户端已透传 `idempotencyKey`，服务端尚未读取；断网重发可能产生重复条目；
- **搜索性能**：`ILIKE` 全表子串匹配，计划引入 `pg_trgm` 与 GIN 索引；
- **回收站**：`DELETE /clips/:id` 是硬删除，没有软删除与恢复；
- **限流**：当前只靠网关与 Traefik，应用内无 per-user 限流。

---

## 许可与声明

- 代码以 MIT 许可发布，可自由参考与二次开发。
- 仓库内**不含**任何真实密钥、数据库口令或服务器地址；所有敏感配置通过服务器 `.env`（600）或 GitHub Secrets 注入。
- 示例域名、手机号、条目内容均为占位或脱敏数据。
- 本项目为个人自托管实践，非商业产品；第三方服务（Logto、PostgreSQL、模型供应商）的可用性与条款以各自为准。

---

## 🔗 生态导航

<table>
  <tr>
    <td align="center" width="25%"><b>账号</b><br/><a href="https://github.com/zhaomaota97/focus-auth">focus-auth</a></td>
    <td align="center" width="25%"><b>数据</b><br/><a href="https://github.com/zhaomaota97/focus-db">focus-db</a></td>
    <td align="center" width="25%"><b>部署</b><br/><a href="https://github.com/zhaomaota97/focus-infra">focus-infra</a></td>
    <td align="center" width="25%"><b>OTA</b><br/><a href="https://github.com/zhaomaota97/focus-updates">focus-updates</a></td>
  </tr>
  <tr>
    <td align="center"><b>AI 网关</b><br/><a href="https://github.com/zhaomaota97/focus-llm">focus-llm</a></td>
    <td align="center"><b>阅读器 App</b><br/><a href="https://github.com/zhaomaota97/caixin-app">caixin-app</a></td>
    <td align="center"><b>阅读器 Web</b><br/><a href="https://github.com/zhaomaota97/caixin-web">caixin-web</a></td>
    <td align="center"><b>官网</b><br/><a href="https://github.com/zhaomaota97/focus-website">focus-website</a></td>
  </tr>
  <tr>
    <td align="center"><b>Recall API</b><br/><a href="https://github.com/zhaomaota97/recall-api">recall-api</a></td>
    <td align="center"><b>Recall Web</b><br/><a href="https://github.com/zhaomaota97/recall-web">recall-web</a></td>
    <td align="center"><b>Recall App</b><br/><a href="https://github.com/zhaomaota97/recall-app">recall-app</a></td>
    <td align="center"><b>账账包</b><br/><a href="https://github.com/zhaomaota97/voucherledger">voucherledger</a></td>
  </tr>
</table>

<p align="center"><sub>Focus Suite · 自托管 · 统一账号 · 统一部署</sub></p>
