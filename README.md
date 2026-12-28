# JD Cookie Sync for Stash

自动抓取京东 APP 的 Cookie 并同步到青龙面板，实现京东 Cookie 的自动化管理。**仅支持 Stash**。

> 个人自用项目 `Hurpods/jd_cookie_sync`，不处理 Issue / Pull Request。
> 2.0 起移除了 Surge / Quantumult X 支持，仓库与覆写地址同步更名为 `jd_cookie_sync`。

## ✨ 功能特性

- 🚀 **自动抓取** - 打开京东 APP 自动抓取最新 Cookie
- 🔄 **智能同步** - 自动同步到青龙面板环境变量，并调用启用接口确保变量处于启用状态
- 🧠 **按需同步** - Cookie 未变化时只打日志，不访问青龙；变化才写入并启用
- 👥 **多账号支持** - 自动识别并管理多个京东账号
- 🐢 **慢面板友好** - 单次青龙请求允许 30 秒超时
- 🔐 **安全可靠** - Cookie 本地缓存，敏感信息仅保存在你的设备和青龙面板中

## 📋 前置要求

- iOS 设备已安装 [Stash](https://stash.wiki/)
- 已部署 [青龙面板](https://github.com/whyour/qinglong)
- Stash 已配置并信任 MITM 证书

## 🚀 安装步骤

### 1. 安装覆写

Stash → 配置 → 覆写 → 添加覆写，填入：

```
https://raw.githubusercontent.com/Hurpods/jd_cookie_sync/main/jd_cookie_sync.stoverride
```

安装时 Stash 会弹出参数表单，直接填写青龙地址、Client ID、Client Secret 即可，无需手动执行脚本写存储。

### 2. 配置青龙面板信息

安装后可在 **Stash → 配置 → 覆写 → JD Cookie Sync to Qinglong → 参数** 中随时修改：

| 参数 | 说明 |
|---|---|
| `ql_url` | 青龙面板地址（如 `http://192.168.1.100:5700` 或 `https://ql.example.com`）|
| `ql_client_id` | 青龙应用的 Client ID |
| `ql_client_secret` | 青龙应用的 Client Secret |
| `strip_app_open` | 是否去掉 `pt_key` 的 `app_open` 前缀，默认关闭 |

主脚本每次抓到京东请求都会把覆写参数镜像到 `$persistentStore`；`$argument` 缺失或解析失败时回落到这份镜像。

### 3. 获取 Cookie

打开京东 APP，随意浏览商品或进入"我的"页面，脚本会自动抓取 Cookie 并同步到青龙面板。

首次同步成功后会收到通知：

```
✅ 同步成功
账号: your_jd_account
已同步到青龙面板
```

## 🔑 获取青龙应用凭证

1. 登录青龙面板
2. 进入 **"系统设置"** → **"应用设置"**
3. 点击 **"新建应用"**
4. 输入应用名称（如：`Stash`），选择权限（需要 **环境变量** 权限）
5. 保存后获得 `Client ID` 和 `Client Secret`

## ⚙️ 可选配置

### 去掉 pt_key 的 app_open 前缀

2026-09 起京东给 `pt_key` 加了 `app_open` 渠道前缀（`pt_key=app_openAAJqskN7...`）。

**默认不做任何处理**——抓到的原值就是京东服务器刚刚接受过的完整凭证，直接同步过去最稳妥。

如果你的签到脚本只认 `AAJ` 开头的经典格式，把覆写参数里的 `strip_app_open` 开关打开即可。

### 清除配置

删除或停用对应覆写即可。覆写仍启用时，参数会持续覆盖持久化存储中的旧值。

## ⏱️ 超时说明

| 项目 | 取值 | 位置 |
|---|---|---|
| 单次青龙 HTTP 请求 | 30 秒 | 脚本内 `QINGLONG_TIMEOUT_SECONDS`，显式传给 `$httpClient` 的 `timeout`（Stash 默认只有 5 秒）|
| JS 侧兜底计时器 | 35 秒 | 防止 Stash 回调丢失，脚本内 `REQUEST_TIMEOUT_GRACE_SECONDS` |
| 脚本执行超时 | 120 秒 | 覆写 `http.script[].timeout` |
| 同步锁 TTL | 180 秒 | 脚本内 `SYNC_LOCK_TTL`，需大于脚本执行超时 |

一轮完整同步最多 5 次串行请求（token → 查询 → 新增 → 启用 → 删除），极端情况下可能超过 120 秒被 Stash 终止。此时青龙侧保持"先加后删"的一致状态，缓存不会更新，下次抓取会自动重试。

## 🔍 常见问题

### 为什么没有同步？

按顺序排查：

1. **规则有没有命中** —— Stash 没有命中计数，直接看 **日志 → 脚本日志** 里有没有 `->` 开头的输出。完全没有输出说明脚本没被触发。
2. **改写脚本能不能下载下来** —— 本仓库的脚本通过 `raw.githubusercontent.com` 远程加载。网络不通或该域名不可达时，规则会静默失效且没有任何报错。
3. **Cookie 是否真的变化了** —— 脚本只在 Cookie 值变化时同步；没变化时只打一行 `-> Cookie 未变化`，不会访问青龙。这是正常行为。如果青龙里的值被手动删除或修改，重新登录京东、或等 Cookie 自然变化后才会再次写入。
4. **配置是否写进了覆写参数** —— 脚本优先读覆写参数（`$argument`），并把它镜像到 `$persistentStore`。覆写参数为空时才会回落到存储里的旧值。
5. 确认已启用 MITM 并信任证书，否则 `api.m.jd.com` 的 HTTPS 请求不会被解密拦截。覆写已自动添加 `http.mitm`。
6. 查看 Stash 日志中是否有错误信息。

### Cookie 多久更新一次？

没有固定周期。京东 App 发来的 Cookie 值一旦变化，下一次匹配请求就会立即同步；值没变化时脚本只打日志，不会重复写入青龙。

### 为什么青龙里的 Cookie 会提示过期？

京东 App 启动时会连续发多个 `startup` 请求，并可能轮换 `pt_key`，较早的 token 可能很快失效。脚本会把短时间内的捕获合并，等待约 1.5 秒后同步**最新**的那份，而不是先到的旧 token。

如果下游脚本只认 `AAJ` 开头的经典格式，可在覆写参数中打开 `strip_app_open`，去掉 `app_open` 前缀再试。

### 什么时候会收到「同步成功」通知？

只有脚本真正向青龙新增了一条 `JD_COOKIE` 并启用成功时才会发送通知（首次同步，或 Cookie 发生变化）。以下情况不会发送"同步成功"：

- Cookie 与上次成功同步的值相同（脚本直接跳过）
- 青龙里已存在完全相同的 Cookie 值（无需更新）
- 新增或启用失败时会发送「同步失败」通知

### 支持多账号吗？

支持。脚本会自动识别不同的京东账号（`pt_pin`），并分别管理。注意青龙面板中所有账号统一写入 `JD_COOKIE`，脚本按 `pt_pin` 区分账号、清理重复行。

### 如何查看同步日志？

每个请求只输出一行结果，例如 `-> Cookie 未变化`、`-> Cookie 同步成功`。

**Stash** → **日志** → **脚本日志**，搜索 `->`。

## 🛡️ 隐私与安全

- Cookie 仅存储在 Stash 的持久化存储（`$persistentStore`）和您的青龙面板中
- 不会上传到任何第三方服务器
- 建议使用 HTTPS 连接青龙面板
- 定期确认 Cookie 仍然有效

## 📄 License

MIT License

## 🙏 致谢

感谢所有为京东自动化脚本做出贡献的开发者。

---

个人自用项目，不处理 Issue / Pull Request。
