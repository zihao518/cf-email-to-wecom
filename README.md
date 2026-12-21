# Cloudflare Worker：域名邮件 → 企业微信群机器人（纯 Dashboard 部署）

把域名邮箱收到的邮件，几秒内推送到企业微信群。

单文件 `worker.js`、**零依赖、不用 npm**——粘贴到 Cloudflare 控制台的代码编辑器就能跑，不需要服务器，也不需要自建 SMTP 服务。收信后默认只发正文，不带发件人/主题/时间/附件那几行。变量在控制台里加，其中 `WECOM_WEBHOOK_URL` 是必填项。

群里收到的是这样：

```
你好，正文第一行。
第二行：订单号 A123456。
```
- **注：如果要保留「发件人/主题/时间/附件」卡片头，只需worker.js第31行：const SHOW_MAIL_HEADER = false中将false改成true。**

## 特性

- **零依赖单文件**：不用 npm、不用 wrangler，控制台粘贴即部署
- **完整 MIME 解析**：多级 multipart、base64、quoted-printable、`message/rfc822`
- **中文不再乱码**：RFC2047 主题解码（B/Q 编码 + 折行合并），GBK/GB2312/Big5 正文按 charset 解码
- **HTML 邮件兜底**：去 style/script、`<br>` 转换行、解 `&nbsp;` `&#33;` 等实体
- **按字节分片**：text 单条 2048B 硬上限下，正文分片顶到 2015B（≈671 汉字），超长自动续发「（续 2/4）」
- **默认只发正文**：不带发件人/主题/时间/附件，一个开关可恢复卡片头
- **失败不静默**：推送失败会往群里发一条带原因的错误提示
- **可选留档**：`FORWARD_TO` 把原邮件同时转发到指定邮箱
- **可过滤**：`FILTER_FROM` 只转发指定发件人域名的邮件
- **自带测试**：34 项本地自测覆盖 GBK/QP、嵌套 multipart、HTML 转文本、字节上限、无换行硬切

## 适用场景

- 域名邮箱（`notice@yourdomain.com`）收到就进群，不用一直挂着邮箱客户端
- 服务器告警、监控通知、账单/发票通知的群内聚合
- 团队公共邮箱的值班提醒
- 个人自建域名邮箱的「企业微信机器人推送」通道

---

## 关于参考项目 zuishifu/youjian

参考了它的思路（Email Worker 收信 → 清洗 → 推企业微信），但把它的解析层整个重写了，因为它那几个坑在真实邮件里几乎必踩：

| 原项目做法 | 实际问题 | 本版本做法 |
|---|---|---|
| `streamToString` 把整封邮件按 **UTF-8** 解成字符串 | GB2312/GBK 邮件正文直接乱码；附件二进制被破坏 | 按**字节**读入，结构解析在 latin1 二进制串上做，正文按 `charset` 用 `TextDecoder` 解码（UTF-8 / GBK / GB18030 / Big5 / Shift_JIS 都实测可用） |
| `message.headers.get("subject")` 直出 | 中文主题显示成 `=?UTF-8?B?5rWL6K+V...?=` | 实现 RFC2047 解码（B/Q 编码、折行合并），`=?GBK?B?suLK1A==?=` 正确显示「测试」 |
| `body.split("--" + boundary)` | 嵌套 `multipart/alternative` 被切坏；boundary 出现在正文中会误切 | 行级 boundary 匹配 + **递归**解析，最多 8 层 |
| QP 用 `String.fromCharCode(parseInt(hex,16))` | 解码后字节被当 latin1 字符串，中文必乱 | QP → **字节数组**（含软换行）→ 按 charset 解码 |
| base64 用 `decodeURIComponent(escape(atob()))` | `escape` 在新版运行时可能不存在，且非 UTF-8 主题炸 | `atob` → 字节数组 → 按 charset 解码 |
| 正文硬截 `substring(0,4000)` 塞 text 消息 | text 单条上限 2048 字节，超了直接发失败 | markdown 4096B / text 2048B，**按 UTF-8 字节**分片续发（中文 1 字 = 3 字节） |
| 只有 text/plain 优先、没有 HTML 兜底 | 只有 HTML 的邮件（银行、验证码）拿到空正文 | HTML → 纯文本（去 style/script、`<br>` 转换行、解 `&nbsp;` `&#33;` 等实体） |

同时保留了它有用的设计：变量化推送地址、失败不影响收信、可选 AI 摘要（见文末扩展）。

---

## 部署（全程点鼠标，不装任何工具）

### 第 1 步：拿企业微信群机器人 Webhook

企业微信群 → 右上角 `···` → **群机器人** → **添加机器人** → 起名 → 复制地址：

```
https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=693a91f6-xxxx-4bc4-97a0-0ec2sifa5aaa
```

### 第 2 步：建 Worker 并粘贴代码

1. Cloudflare 控制台 → 左侧 **Compute (Workers)** → **Workers & Pages** → **Create**。
2. 选 **Start with Hello World!** → 起名（例如 `email-to-wecom`）→ **Deploy**。
3. 点 **Edit code**（旧界面是 Quick Edit），把编辑器里默认代码**全部删掉**。
4. 打开本目录的 `worker.js`，全选复制，粘贴进去。
5. 右上角 **Deploy**。

> 代码是单文件、无 `import` 外部包，控制台编辑器可以直接跑；不需要 `npm`、不需要 `wrangler`。

### 第 3 步：加变量 `WECOM_WEBHOOK_URL`

Worker 页面 → **Settings**（设置）→ **Variables and Secrets**（变量和机密）→ **Add**：

| 字段 | 填什么 |
|---|---|
| Type | **Secret**（推荐，值不可见）或 Text |
| Variable name | `WECOM_WEBHOOK_URL` |
| Value | 第 1 步复制的整条 Webhook URL（也可以只填 `key=` 后面那串） |

点 **Save / Add**，然后**必须再点一次 Deploy**（变量要重新发布才生效）。

变量含义：

| 变量 | 必填 | 说明 |
|---|---|---|
| `WECOM_WEBHOOK_URL` | ✅ | 企业微信群机器人地址，或只填 key |
| `FORWARD_TO` | ❌ | 原始邮件转发留档到某个邮箱（该邮箱需已在 Email Routing 里验证过） |
| `FILTER_FROM` | ❌ | 只转发「发件人含该关键词」的邮件，如 `@alipay.com`；留空=全部转发 |

> **默认只发正文**，不带「发件人 / 主题 / 时间 / 附件」那几行。想恢复卡片头，把 `worker.js` 第 29 行的 `const SHOW_MAIL_HEADER = false;` 改成 `true` 再 Deploy。


### 第 4 步：给域名开启 Email Routing

控制台 → 选中你的**域名** → 左侧 **Email** → **Email Routing** → **Enable / 启用**：

1. 按向导授权 Cloudflare 自动添加 **MX 记录**（`route1/2/3.mx.cloudflare.net`）和 **SPF TXT**，状态变成 Active。
2. 添加并**验证一个目标邮箱**（点邮件里的确认链接）。即使只把邮件交给 Worker，这一步通常也要过。

### 第 5 步：把路由指向这个 Worker（最关键）

Email Routing → **Routes**（路由）标签：

- **收所有地址**：编辑 **Catch-all address** → Action 选 **Send to a Worker** → 选 `email-to-wecom` → Save。
- **只收某个前缀**：**Custom address** 填 `notice`（即 `notice@你的域名`）→ Action 选 **Send to a Worker** → 选 `email-to-wecom` → Save。

做完这一步，Cloudflare 才会把邮件"投"给 Worker。**Worker 部署成功 ≠ 能收信**，漏了这步就是完全没反应。

---

## 验证

1. 浏览器打开 `https://email-to-wecom.<你的子域>.workers.dev`，返回 `email-to-wecom worker is running ✅` → Worker 活着。
2. 用 QQ / 163 / Gmail 发一封邮件到 `notice@你的域名`，几秒内企业微信群应收到（默认只发正文）：

```
你好，正文第一行。
第二行：订单号 A123456。
```

正文超过 **2015 字节（≈671 个汉字）** 会自动续发「（续 2/4）」，最多 5 段。这个分片值已顶到企业微信 text 消息 2048 字节的硬上限（2048 − 14 字节续篇前缀 − 19 字节截断提示 = 2015）。

<details>
<summary>把 `SHOW_MAIL_HEADER` 改成 <code>true</code> 时的样子（点开）</summary>

```
📧 收到新邮件
发件人： 张三 <zhangsan@example.com>
收件人： notice@yourdomain.com
主　题： 测试邮件主题
时　间： 2026-12-21 22:59:45
附　件： 1 个（invoice.pdf）

你好，正文第一行。
第二行：订单号 A123456。
```
</details>


3. 看不到结果就看日志：Worker 页面 → **Logs**（实时日志）→ Begin log stream，再发一封。

---

## 常见问题

**发信后完全没动静**
按顺序查：域名 MX 是否生效（`nslookup -type=mx 你的域名` 应看到 `mx.cloudflare.net`）→ Routes 里 catch-all/custom 是否**已启用**且指向本 Worker → Worker Logs 里有没有请求进来。

**日志报「邮件转发失败 / 未配置 WECOM_WEBHOOK_URL」**
变量名拼错，或者加完变量忘了重新 Deploy。

**errcode 93000 / 93001**
Webhook key 错，或机器人已被踢出群。重新复制。

**errcode 45009**
机器人限 20 条/分钟，代码已做 3s/6s 退避重试。邮件量大时仍可能丢，建议合并发送或改用企业微信"应用消息"接口。

**附件收不到**
群机器人只支持 text / markdown / image / news，**不能传文件**，代码只列出附件名和数量。要真文件：① 用 R2 存附件再把下载链接拼进消息；② 换企业微信"应用消息 + 素材上传"（需要 corpsecret，不是机器人 key）。

**正文还是乱码**
极少数邮件用了非标准 charset 名。检查日志里的原始 `Content-Type`，把 charset 名字加到 `worker.js` 顶部的 `CHARSET_ALIAS` 里即可。

**能收到但内容被截断**
`BODY_CHUNK`（1400，带头信息时）、`TEXT_CHUNK`（**2015**，只发正文时，已顶到 2048 上限，别再调大）、`MAX_CHUNKS`（5）、`MD_LIMIT`（4096）、`TEXT_LIMIT`（2048）都在文件开头，按需调。

**安全**
`WECOM_WEBHOOK_URL` 建议用 Secret 类型；泄露等于任何人都能往你群里发消息。别把它写死在代码里。

---

## 可选扩展

**① AI 摘要（参考项目的玩法，需要 Workers AI）**
Worker → Settings → **Bindings / 集成** → 添加 **Workers AI** 绑定，变量名 `AI`，然后在 `email()` 里 `console.log` 那一行之前插入：

```js
if (env.AI) {
  const r = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
    messages: [
      { role: 'system', content: '用简体中文，两句话摘要这封邮件，并单独列出验证码/金额/截止日期。' },
      { role: 'user', content: mail.text.slice(0, 3000) },
    ],
  });
  mail.text = `【AI 摘要】${r.response}\n\n—— 原文 ——\n${mail.text}`;
}
```

**② 同一封邮件推多个群**
把 `WECOM_WEBHOOK_URL` 改成逗号分隔，`resolveWebhook` 里 `split(',')` 后循环 `sendWecom`。

**③ 附件存 R2**
加 R2 绑定（变量名 `BUCKET`），在 `parseEmail` 之后遍历 `mail.attachments` 的原始字节 `put` 进去，把链接拼到 `mail.text` 末尾。需要把 `collect()` 里保留附件节点的 body。

---

## 文件说明

| 文件 | 作用 |
|---|---|
| `worker.js` | **唯一需要部署的东西**，粘贴到控制台即可 |
| `test/parse.test.mjs` | 本地自测（`node test/parse.test.mjs`），34 项检查：多级 multipart、GBK/QP、base64、RFC2047 折行主题、HTML 转文本、只发正文 / 带头信息两种输出、字节上限分片、无换行硬切 |
| `test/sample.eml` | 测试用原始邮件样本 |

---

## 许可

[MIT License](LICENSE) © 2026 zihao518

欢迎提 Issue / PR，也欢迎直接 Fork 改成自己的推送渠道（Telegram、钉钉、飞书都只要换 `sendWecom` 那一段）。

