# recall-api

Recall（留着）的后端：收藏条目存储 + 调 LLM 网关做结构化解析。

- 线上：<https://recall-api.focus.beer>（`GET /healthz`）
- 数据：`platform-postgres` 的 `recall` 库（**旧数据不保留**，从零开始）
- 鉴权：**Logto access token**（JWKS 验签，audience = `https://recall.focus.beer/api`）
- LLM：统一网关 `llm.focus.beer`，按 Logto `sub` **按用户计积分**

## 相比旧版改了什么

| 项 | 旧 | 新 |
|---|---|---|
| 账号 | Management API 建号 + 验密码，自签 **180 天** session JWT | 直接验 Logto access token（OIDC），与 focus/caixin 同一套账号 |
| 登录接口 | `/auth/register`、`/auth/login`、`/auth/sso` | **全部删除**（登录在前端走 Logto PKCE） |
| LLM | 旧的 `llm-gateway` + `X-Gateway-Key` | `focus-llm` + `Authorization` + `X-Focus-User` |
| 部署 | GHCR/ACR + docker-compose + 端口映射 | focus-infra 流水线（`type: docker`,`transport: ssh`） |

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/healthz` | 健康检查 |
| GET | `/clips?q=` | 列出（可按标题/摘要/类型/关键词/原文搜索），最多 500 条 |
| POST | `/clips` | `{text}` → LLM 解析 → 入库 |
| DELETE | `/clips/:id` | 删除自己的条目 |
| GET | `/me` | 当前用户 sub + 条目数 |

全部需要 `Authorization: Bearer <Logto access token>`。

## 数据表

```sql
create table clips (
  id bigserial primary key,
  sub text not null,                 -- Logto 用户
  raw_text text not null,
  parsed jsonb not null,             -- {type,title,summary,keywords}
  created_at timestamptz not null default now()
);
create index clips_sub_created on clips (sub, created_at desc);
```

启动时自动 `create table if not exists`，无需手工迁移。

## 环境变量（服务器 `/srv/stack/recall-api/.env`，600）

| 变量 | 说明 |
|---|---|
| `DATABASE_URL` | `postgresql://recall:***@platform-postgres:5432/recall` |
| `LOGTO_ISSUER` / `LOGTO_JWKS` | `https://auth.focus.beer/oidc` / `.../oidc/jwks` |
| `LOGTO_API_RESOURCE` | `https://recall.focus.beer/api` |
| `GATEWAY_URL` | `http://focus-llm:8080`（同 `data` 网络） |
| `GATEWAY_KEY` | focus-llm 发给 `recall` 项目的虚拟 key |
| `CHAT_MODEL` | `chat-fast` |
| `ALLOWED_ORIGINS` | `https://recall.focus.beer` |

## 计费

每次保存会调用一次 LLM（结构化抽取），**按用户扣积分**：

- 关掉了思考模式（`thinking: {type:'disabled'}`）：输出 token 从 ~790 降到 ~45，**便宜约 17 倍**
- 单次成本约 **0.0003–0.0005 元**（约 0.03–0.05 积分）
- 余额不足时网关返回 402；此时仍会把原文存下来（`parsed` 用兜底值），不丢用户内容

## 本地跑

```bash
npm install
DATABASE_URL=... GATEWAY_KEY=... node index.mjs
```
