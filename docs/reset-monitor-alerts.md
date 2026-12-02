# 额度事件邮件与 Telegram

读者可在本站额度监控页申请邮件订阅，也可打开对应的 Telegram 频道。确认邮件使用站点名称和本站确认链接。令牌有效期 30 分钟，邮箱只在用户点击确认后加入现有 Segment 并订阅所选 Topic。其他 Topic 和全局退订保持原值，退订及偏好由 Resend 托管。

## 服务端配置

| 用途 | 运行变量 |
| --- | --- |
| 邮件开关与凭据 | `RESEND_PUSH_ENABLED`、`RESEND_API_KEY`、`RESEND_FROM`、`RESEND_SEGMENT_ID` |
| 站点地址与订阅确认 | `SITE_URL` 用于校验订阅来源和生成通知链接。`NOTIFICATION_LINK_SECRET` 至少 32 字符 |
| 邮件平台主题 | `RESEND_TOPIC_<平台>`，沿用既有 Topic，默认 Opt-out |
| Telegram | `TELEGRAM_PUSH_ENABLED`、`TELEGRAM_BOT_TOKEN`、`TELEGRAM_CHANNEL_<平台>`、`TELEGRAM_URL_<平台>`、可选 `TELEGRAM_PROXY_URL` |

平台后缀为 `CODEX`、`CLAUDE`、`GROK`、`GEMINI`。开关只接受 `true`。缺少平台 Topic 时，邮件广播跳过该平台。Telegram 仅使用已有频道，Bot 需要发帖权限。

公开配置 `GET /api/reset-alerts/config` 只返回可用渠道及频道链接。申请 `POST /api/reset-alerts/email` 接受 `{email,platforms:[平台]}`，确认 `POST /api/reset-alerts/email/confirm` 接受 `{token}`。两个 POST 接口都要求请求的 `Origin` 与 `SITE_URL` 的来源一致。同一邮箱十分钟限一次，站点每分钟限十次、滚动二十四小时限一百次。失败尝试计入限额，邮箱限流仅保存 HMAC 和时间。确认邮件和邮件广播分别走付费回执和预算。

## Telegram 出网

生产服务器直连 Telegram Bot API 不通时，在生产私有环境配置中设置 `TELEGRAM_PROXY_URL`。它接受可从 worker 容器访问的 HTTP 或 HTTPS CONNECT 代理，可带代理认证。代理须能连到 Telegram API 和用于域名解析的 Cloudflare DNS。代理只用于 `https://api.telegram.org`。未填写时沿用原有出网路径，Resend 和采集继续使用原有配置。代理异常时，单次发送按现有失败规则记录。

统一部署时，从 worker 所在网络通过代理核对四个频道的机器人发帖权限，再用标明「测试」的消息核验真实投递。恢复自动发送后按现有规则处理新事件，历史投递状态保留。

## 事件发送

首次公开、有效更新、撤回和恢复沿用 v2 的事件投影。首发等待文案可用，历史及单纯翻译或概述变化只更新基线。生成通知与业务修改在同一事务提交。独立分钟任务 `cron.reset-alerts.deliver` 按渠道、平台和事件版本去重。发送失败或结果未知只记状态，不自动重发。停用或调整目的地会跳过旧待发，终态投递摘要保留七天，业务基线和付费回执继续保留。

事件邮件和 Telegram 消息链接指向 `SITE_URL` 下各平台的本站监控页。升级后，按旧站点地址登记的待发记录会按目的地变更跳过。

## 从 Webhook 切换

1. 记录现有 Segment、Topic、发件人及 Telegram 频道。关闭旧 Webhook 与新 Resend、Telegram 发送。已发邮件的退订链接继续由 Resend 托管。
2. 生产发布按[部署手册](../deploy/news-hot/README.md#更新和失败处理)执行。候选有待执行的 0162–0164 时，发布计划标记 `needsAlertCutover`，私有 `alert-cutover-plan.json` 记录旧状态和投递摘要。迁移审批包含这次切换。停止旧 Worker 后检查发送开关与在途投递和队列，有未核清的发送结果就中止。
3. 手动切换时停下所有写入者并备份完整数据库。运行 `node --env-file=.env modules/reset-monitor/scripts/alert-cutover.ts --check` 核对状态。获准后运行 `node --env-file=.env modules/reset-monitor/scripts/alert-cutover.ts --apply --worker-stopped --backup <备份路径>`。脚本实际恢复备份进行验证，然后在同一事务保留事件通知版本、清理旧状态、清空旧表、移除两个旧队列和调度。源库账号没有建库权限时可加 `--verification-database-env <变量名>` 使用单独的恢复验证库。再运行数据库迁移，由 0162–0164 顺序删除已经清空的旧表。历史投递和待发回调保存在备份中。
4. 新版 news-hot API 在开始监听前初始化通知基线。验收本站公开读取、订阅确认和通知链接。切换发布保留 Worker 停止状态。核对生产渠道映射和权限后，按运营授权恢复 Worker 和发送。切换时未确认的旧邮件可从本站重新申请。

生产库修改、真实发送、凭据变动和发布各自需要明确授权。自动化使用合成账号、Topic 和频道。
