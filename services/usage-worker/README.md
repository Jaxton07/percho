# 匿名使用统计接收端

Percho 正式版与 Beta 版每天最多发送一次心跳到 `https://stats.percho.org/hb`，本 Worker 校验后写入
Workers Analytics Engine 数据集 `percho_usage`。全部运行在 Cloudflare 上，不需要自有服务器。

上报字段与客户端规则以桌面端 `packages/desktop/src/main/usage-stats.ts` 为准；本 Worker 只接受
`id`（UUID v4）、`version`、`channel`（stable/beta）、`platform`（darwin/win32/linux）、`arch`（arm64/x64），
多余字段丢弃。国家取自 `request.cf.country`，不读取 IP、User-Agent 或其他请求头。

| 列 | 内容 |
|---|---|
| `index1` | 安装标识 |
| `blob1`..`blob5` | 版本、通道、平台、架构、国家 |

数据保留 3 个月。免费额度：每天 10 万次请求与写入、1 万次查询。

## 部署

账户首次使用需在后台开启 Analytics Engine（Workers → Analytics Engine）。`percho.org` 托管在同一账户，
`wrangler.toml` 中的自定义域名会在部署时自动创建 DNS 与证书。

```bash
cd services/usage-worker
wrangler deploy
```

部署后用固定测试标识验证（统计时排除此标识）：

```bash
curl -i -X POST https://stats.percho.org/hb -H 'content-type: application/json' \
  -d '{"id":"00000000-0000-4000-8000-000000000000","version":"0.0.0","channel":"stable","platform":"darwin","arch":"arm64"}'
```

返回 `204` 即写入成功。

## 测试

```bash
node --test services/usage-worker/*.test.mjs
```
