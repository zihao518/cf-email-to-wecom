// 本地自测：直接调用 worker.js 里的导出函数，覆盖各种真实邮件形态
import { parseEmail, buildPayloads, htmlToText, decodeWords } from '../worker.js';

const enc = new TextEncoder();
const toBytes = (s) => enc.encode(s);
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const b64bytes = (arr) => Buffer.from(arr).toString('base64');
const CRLF = '\r\n';

let pass = 0;
const ok = (cond, msg) => {
  if (!cond) { console.error('❌ ' + msg); process.exitCode = 1; } else { pass++; console.log('✅ ' + msg); }
};

/* ---------- 样本 1：multipart/mixed > alternative + PDF 附件，UTF-8 base64 ---------- */
const s1 = [
  'From: =?UTF-8?B?5byg5LiJ?= <zhangsan@example.com>',
  'To: notice@mydomain.com',
  'Subject: =?UTF-8?B?5rWL6K+V6YKu5Lu25Li76aKY?=',
  'Date: Mon, 21 Dec 2026 10:00:00 +0800',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="OUT"',
  '',
  '--OUT',
  'Content-Type: multipart/alternative; boundary="IN"',
  '',
  '--IN',
  'Content-Type: text/plain; charset="UTF-8"',
  'Content-Transfer-Encoding: base64',
  '',
  b64('你好，正文第一行。\n第二行：订单号 A123456。\n'),
  '--IN',
  'Content-Type: text/html; charset="UTF-8"',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  '<div>HTML =E7=89=88=E6=9C=AC</div>',
  '--IN--',
  '',
  '--OUT',
  'Content-Type: application/pdf; name="invoice.pdf"',
  'Content-Disposition: attachment; filename="invoice.pdf"',
  'Content-Transfer-Encoding: base64',
  '',
  b64bytes(Buffer.from('%PDF-1.4 fake')),
  '--OUT--',
  '',
].join(CRLF);

const m1 = parseEmail(toBytes(s1));
ok(m1.subject === '测试邮件主题', `样本1 主题 RFC2047 解码: ${m1.subject}`);
ok(m1.from === '张三 <zhangsan@example.com>', `样本1 发件人: ${m1.from}`);
ok(m1.text.includes('订单号 A123456'), '样本1 取到 text/plain 正文（而非 HTML）');
ok(!m1.text.includes('HTML 版本'), '样本1 没有把 HTML 分支混进正文');
ok(m1.attachments.length === 1 && m1.attachments[0].filename === 'invoice.pdf', '样本1 附件清单');

/* ---------- 样本 2：GBK + quoted-printable（老式中文邮件） ---------- */
// 「测试」= B2E2 CAD4，「你好」= C4E3 BAC3
const s2 = [
  'From: "=?GBK?B?1cXI/Q==?=" <old@example.cn>',
  'To: notice@mydomain.com',
  'Subject: =?gb2312?B?suLK1A==?=',
  'MIME-Version: 1.0',
  'Content-Type: text/plain; charset=gb2312',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  '=B2=E2=CA=D4=D6=D0=CE=C4',
  '=C4=E3=BA=C3=',
  '',
].join(CRLF);

const m2 = parseEmail(toBytes(s2));
ok(m2.text.startsWith('测试中文'), `样本2 GBK QP 正文不乱码: ${JSON.stringify(m2.text)}`);
ok(m2.text.includes('你好'), `样本2 QP 软换行拼接: ${JSON.stringify(m2.text)}`);
ok(m2.subject === '测试', `样本2 GBK 主题: ${m2.subject}`);

/* ---------- 样本 3：GBK base64 正文 + 折行主题 ---------- */
const gbkBytes = [0xb2, 0xe2, 0xca, 0xd4, 0xd6, 0xd0, 0xce, 0xc4]; // 测试中文
const s3 = [
  'From: a@b.com',
  'To: notice@mydomain.com',
  'Subject: =?UTF-8?B?5L2g5aW9?=',
  ' =?UTF-8?B?5LiW55WM?=',
  'Content-Type: text/plain; charset=gbk',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from(gbkBytes).toString('base64'),
  '',
].join(CRLF);
const m3 = parseEmail(toBytes(s3));
ok(m3.text === '测试中文', `样本3 GBK base64 正文: ${m3.text}`);
ok(m3.subject === '你好世界', `样本3 折行主题拼接: ${m3.subject}`);

/* ---------- 样本 4：只有 HTML ---------- */
const s4 = [
  'From: a@b.com',
  'To: notice@mydomain.com',
  'Subject: html only',
  'Content-Type: text/html; charset=utf-8',
  'Content-Transfer-Encoding: 8bit',
  '',
  '<style>.x{color:red}</style><p>尊敬的用户&nbsp;您好，</p><p>验证码：<b>8321</b>&#33;</p>',
  '',
].join(CRLF);
const m4 = parseEmail(toBytes(s4));
ok(m4.text.includes('验证码') && m4.text.includes('8321'), '样本4 HTML 转纯文本');
ok(!m4.text.includes('color:red') && !m4.text.includes('<'), '样本4 去掉 style/标签');
ok(m4.text.includes('尊敬的用户 您好'), '样本4 解 &nbsp; 实体');
ok(m4.text.includes('8321!'), '样本4 解数字实体');

/* ---------- 样本 5：长正文分片 ---------- */
const longBody = Array.from({ length: 400 }, (_, i) => `第 ${i + 1} 行：这是一段用于测试分片的中文内容，长度足够触发拆条逻辑。`).join('\n');
const s5 = [
  'From: a@b.com',
  'To: notice@mydomain.com',
  'Subject: long',
  'Content-Type: text/plain; charset=utf-8',
  '',
  longBody,
  '',
].join(CRLF);
const m5 = parseEmail(toBytes(s5));
// 默认模式：只发正文（不带发件人/主题/时间/附件）
const bare = buildPayloads(m5, new Date('2026-12-21T14:50:56+08:00'));
ok(bare.length > 1, `样本5 只发正文分片 ${bare.length} 条`);
for (const [i, p] of bare.entries()) {
  const content = p.text.content;
  ok(enc.encode(content).length <= 2048, `样本5 [正文模式] 第 ${i + 1} 条 ${enc.encode(content).length}B ≤ 2048B`);
}
ok(bare.every((p) => p.msgtype === 'text'), '样本5 [正文模式] 全部是 text 类型');
ok(!/收到新邮件|发件人|收件人|主　题|时　间|附　件/.test(bare.map((p) => p.text.content).join('')), '样本5 [正文模式] 不含任何头部信息');
ok(bare[0].text.content.startsWith('第 1 行'), '样本5 [正文模式] 第一条直接是正文开头');
ok(/^（续 2\//.test(bare[1].text.content), '样本5 [正文模式] 续篇仍有（续 n/m）标记');

// 模式 B：保留卡片头
const payloads = buildPayloads(m5, new Date('2026-12-21T14:50:56+08:00'), { showHeader: true });
ok(payloads.length > 1, `样本5 带头信息分片 ${payloads.length} 条`);
for (const [i, p] of payloads.entries()) {
  const content = p.markdown?.content ?? p.text?.content;
  const limit = p.msgtype === 'markdown' ? 4096 : 2048;
  ok(enc.encode(content).length <= limit, `样本5 第 ${i + 1} 条 ${enc.encode(content).length}B ≤ ${limit}B`);
}
ok(payloads[0].msgtype === 'markdown' && payloads[0].markdown.content.includes('收到新邮件'), '样本5 首条是 markdown 卡片头');
ok(payloads[0].markdown.content.includes('2026-12-21 14:50:56'), '样本5 时间按东八区格式化');
ok(payloads.slice(1).every((p) => p.msgtype === 'text' && /^（续 \d+\/\d+）/.test(p.text.content)), '样本5 续篇格式正确');

/* ---------- 样本 6：极端情况，超长单行无换行（硬切分支） ---------- */
const hard = buildPayloads({ text: '测'.repeat(5000), subject: 's', from: 'a@b.c', to: 'd@e.f', attachments: [] });
let hardMax = 0;
for (const p of hard) hardMax = Math.max(hardMax, enc.encode(p.text.content).length);
ok(hardMax <= 2048, `样本6 无换行硬切最大 ${hardMax}B ≤ 2048B`);

console.log(`\n通过 ${pass} 项检查` + (process.exitCode ? '，存在失败' : '，全部通过'));
