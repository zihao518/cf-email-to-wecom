/**
 * Cloudflare Email Worker → 企业微信群机器人
 * ------------------------------------------------------------------
 * 单文件 · 零依赖 · 直接粘贴到 Cloudflare Dashboard 的 Workers 编辑器即可
 *
 * 需要配置的变量（Dashboard → Worker → 设置 → 变量和机密）：
 *   WECOM_WEBHOOK_URL  必填，企业微信群机器人 Webhook（整条 URL 或只填 key）
 *   FORWARD_TO         可选，原始邮件转发留档（需已在 Email Routing 验证的邮箱）
 *   FILTER_FROM        可选，只转发发件人包含该关键词的邮件，留空=全部
 *
 * 特性：
 *   - 默认「只发正文」：不输出发件人/主题/时间/附件（开关 SHOW_MAIL_HEADER，见下方第 29 行）
 *   - 完整 MIME 解析（多级 multipart / base64 / quoted-printable / RFC2047 编码主题）
 *   - 字符集支持 UTF-8、GBK/GB2312、Big5 等（自动回退，不再乱码）
 *   - HTML 邮件自动转纯文本（去标签、解实体）
 *   - 按企业微信字节上限自动截断 / 拆多条
 *   - 失败会往群里发一条错误提示，不会静默丢信
 */

/* ========================= 可调参数 ========================= */
const MD_LIMIT = 4096;    // 企业微信 markdown 单条上限（字节）
const TEXT_LIMIT = 2048;  // 企业微信 text 单条上限（字节）
const BODY_CHUNK = 1400;  // 带头信息时的正文分片大小（字节）
// 只发正文时的分片大小，已顶到企业微信上限：
// 2048（text 硬上限）− 14（续篇前缀「（续 5/5）\n」）− 19（截断提示「\n…（已截断）」）= 2015
const TEXT_CHUNK = 2015;
const MAX_CHUNKS = 5;     // 一封邮件最多拆几条
const TIMEZONE = 'Asia/Shanghai';

/* ★ 只发正文开关：true = 保留「发件人/主题/时间/附件」卡片头；false = 只发正文 */
const SHOW_MAIL_HEADER = false;

/* ========================= 字节 / 字符工具 ========================= */
const enc = new TextEncoder();
const byteLen = (s) => enc.encode(s).length;

/** Uint8Array → 「每字节一字符」的二进制字符串，便于做 MIME 结构解析 */
function bytesToBin(buf) {
  let out = '';
  const STEP = 0x8000;
  for (let i = 0; i < buf.length; i += STEP) {
    out += String.fromCharCode.apply(null, buf.subarray(i, i + STEP));
  }
  return out;
}

/** 二进制字符串 → Uint8Array */
function binToBytes(bin) {
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
  return out;
}

const CHARSET_ALIAS = {
  'utf8': 'utf-8', 'utf-8': 'utf-8', 'unicode': 'utf-8',
  'us-ascii': 'utf-8', 'ascii': 'utf-8', 'ansi': 'windows-1252',
  'gb2312': 'gbk', 'gbk': 'gbk', 'gb18030': 'gb18030', 'cp936': 'gbk',
  'big5': 'big5', 'big-5': 'big5', 'cp950': 'big5',
  'latin1': 'windows-1252', 'iso-8859-1': 'windows-1252', 'windows-1252': 'windows-1252',
  'shift-jis': 'shift_jis', 'shift_jis': 'shift_jis', 'sjis': 'shift_jis', 'euc-kr': 'euc-kr',
};

/** 按字符集解码字节，失败自动回退 utf-8 */
function decodeBytes(bytes, charset) {
  const raw = String(charset || 'utf-8').toLowerCase().replace(/["']/g, '').trim();
  const label = CHARSET_ALIAS[raw] || raw || 'utf-8';
  try {
    return new TextDecoder(label, { fatal: false }).decode(bytes);
  } catch (_) {
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    } catch (e) {
      return bytesToBin(bytes);
    }
  }
}

/** base64 → 字节（忽略换行等噪声，atob 返回 latin1） */
function base64ToBytes(str) {
  const clean = String(str).replace(/[^A-Za-z0-9+/=]/g, '');
  if (!clean) return new Uint8Array(0);
  let bin;
  try {
    bin = atob(clean);
  } catch (_) {
    try {
      bin = atob(clean.replace(/=+$/, ''));
    } catch (e) {
      return new Uint8Array(0);
    }
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** quoted-printable → 字节（含软换行处理） */
function quotedPrintableToBytes(str) {
  const out = [];
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (c === '=') {
      if (str[i + 1] === '\r' && str[i + 2] === '\n') { i += 2; continue; } // 软换行
      if (str[i + 1] === '\n') { i += 1; continue; }
      const hex = str.substr(i + 1, 2);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) { out.push(parseInt(hex, 16)); i += 2; continue; }
      out.push(0x3d);
    } else {
      out.push(c.charCodeAt(0) & 0xff);
    }
  }
  return new Uint8Array(out);
}

/* ========================= HTML → 纯文本 ========================= */
function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (m, h) => safeFromCodePoint(parseInt(h, 16), m))
    .replace(/&#(\d+);/g, (m, d) => safeFromCodePoint(parseInt(d, 10), m))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&hellip;/gi, '…')
    .replace(/&amp;/gi, '&');
}

function safeFromCodePoint(n, fallback) {
  if (!Number.isFinite(n) || n < 0 || n > 0x10ffff) return fallback;
  try { return String.fromCodePoint(n); } catch (_) { return fallback; }
}

export function htmlToText(html) {
  if (!html) return '';
  let s = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(style|script|head|title)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<hr[^>]*>/gi, '\n')
    .replace(/<\/(td|th)>/gi, ' ')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote|section|article|ul|ol)>/gi, '\n')
    .replace(/<(p|div|tr|li|h[1-6]|table|blockquote|section|article|ul|ol)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  return s
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 清洗纯文本：去多余空行、行尾空白 */
export function normalizeText(s) {
  return String(s || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u00a0]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* ========================= RFC2047 头解码 ========================= */
/** 主题、发件人名里的 =?UTF-8?B?xxx?= / =?GBK?Q?xxx?= 解码 */
export function decodeWords(value) {
  if (!value) return '';
  const collapsed = String(value).replace(/(\?=)\s+(=\?)/g, '$1$2'); // 相邻编码词之间的空白要吃掉
  return collapsed.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (whole, charset, encType, text) => {
    try {
      const bytes = encType.toUpperCase() === 'B'
        ? base64ToBytes(text)
        : quotedPrintableToBytes(text.replace(/_/g, ' '));
      const s = decodeBytes(bytes, charset);
      return s || whole;
    } catch (_) {
      return whole;
    }
  });
}

/* ========================= MIME 结构解析 ========================= */
function splitHeadersBody(bin) {
  let idx = bin.indexOf('\r\n\r\n');
  if (idx !== -1) return { head: bin.slice(0, idx), body: bin.slice(idx + 4) };
  idx = bin.indexOf('\n\n');
  if (idx !== -1) return { head: bin.slice(0, idx), body: bin.slice(idx + 2) };
  return { head: '', body: bin };
}

function parseHeaders(head) {
  const map = Object.create(null);
  let last = null;
  for (const line of head.split(/\r?\n/)) {
    if (line === '' ) continue;
    if (/^[ \t]/.test(line) && last) {
      map[last] += ' ' + line.trim();     // 折行续接
      continue;
    }
    const idx = line.indexOf(':');
    if (idx < 1) continue;
    last = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    map[last] = map[last] ? map[last] + ' ' + val : val;
  }
  return map;
}

function splitParams(v) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (c === '"' && v[i - 1] !== '\\') quoted = !quoted;
    if (c === ';' && !quoted) { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

/** 解析 Content-Type / Content-Disposition 这类带参数的头 */
function parseParamHeader(value) {
  if (!value) return { value: '', params: {} };
  const segs = splitParams(String(value));
  const main = (segs.shift() || '').trim().toLowerCase();
  const params = {};
  for (const seg of segs) {
    const eq = seg.indexOf('=');
    if (eq < 0) continue;
    const k = seg.slice(0, eq).trim().toLowerCase();
    let val = seg.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length > 1) {
      val = val.slice(1, -1).replace(/\\(.)/g, '$1');
    }
    // RFC2231: filename*=UTF-8''%E4%B8%AD.pdf
    if (k.endsWith('*')) {
      const m = val.match(/^([^']*)'[^']*'(.*)$/);
      if (m) {
        const decoded = safeDecodeURIComponent(m[2]);
        params[k.slice(0, -1)] = decodeBytes(stringToBytes(decoded), m[1] || 'utf-8');
      } else {
        params[k] = safeDecodeURIComponent(val);
      }
    } else if (!(k in params)) {
      params[k] = val;
    }
  }
  return { value: main, params };
}

function safeDecodeURIComponent(s) {
  try { return decodeURIComponent(s); } catch (_) { return s; }
}

function stringToBytes(s) {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
  return b;
}

/** 按 boundary 切子部件，返回各子部件原始二进制字符串 */
function splitMultipart(body, boundary) {
  const delim = '--' + boundary;
  const endDelim = delim + '--';
  const parts = [];
  let cur = null;
  for (const line of body.split(/\r?\n/)) {
    const t = line.replace(/[ \t]+$/, '');
    if (t === delim) {
      if (cur) parts.push(cur.join('\n'));
      cur = [];
    } else if (t === endDelim) {
      if (cur) parts.push(cur.join('\n'));
      cur = null;
      break;
    } else if (cur) {
      cur.push(line);
    }
  }
  if (cur) parts.push(cur.join('\n'));
  return parts.filter((p) => p.trim() !== '');
}

/** 递归解析一个 MIME 实体 */
function parseEntity(bin, depth = 0) {
  const { head, body } = splitHeadersBody(bin);
  const headers = parseHeaders(head);
  const ct = parseParamHeader(headers['content-type'] || 'text/plain');
  const cd = parseParamHeader(headers['content-disposition'] || '');

  const node = {
    headers,
    type: ct.value || 'text/plain',
    params: ct.params,
    disposition: cd.value,
    filename: cd.params.filename || '',
    encoding: String(headers['content-transfer-encoding'] || '').toLowerCase().trim(),
    body,
    children: [],
  };

  if (depth < 8) {
    if (node.type.startsWith('multipart/') && node.params.boundary) {
      const rawParts = splitMultipart(body, node.params.boundary);
      node.children = rawParts.map((p) => parseEntity(p, depth + 1));
    } else if (node.type === 'message/rfc822') {
      node.children = [parseEntity(body, depth + 1)];
    }
  }
  return node;
}

/** 收集叶子节点里的正文与附件 */
function collect(node, acc) {
  if (node.children && node.children.length) {
    for (const child of node.children) collect(child, acc);
    return;
  }
  const isAttachment =
    node.disposition === 'attachment' ||
    (!!node.filename && !node.type.startsWith('text/'));
  if (node.filename) {
    acc.attachments.push({ filename: decodeWords(node.filename), type: node.type });
  }
  if (isAttachment) return;
  if (node.type === 'text/plain') acc.plain.push(node);
  else if (node.type === 'text/html') acc.html.push(node);
}

function decodePart(node) {
  const charset = node.params.charset || 'utf-8';
  const encoding = node.encoding;
  let bytes;
  if (encoding === 'base64') bytes = base64ToBytes(node.body);
  else if (encoding === 'quoted-printable') bytes = quotedPrintableToBytes(node.body);
  else bytes = binToBytes(node.body);
  const text = decodeBytes(bytes, charset);
  return node.type === 'text/html' ? htmlToText(text) : text;
}

/**
 * 解析整封邮件
 * @param {Uint8Array} bytes
 * @returns {{subject:string, from:string, to:string, date:string, text:string, attachments:Array}}
 */
export function parseEmail(bytes) {
  const bin = bytesToBin(bytes);
  const root = parseEntity(bin, 0);
  const acc = { plain: [], html: [], attachments: [] };
  collect(root, acc);

  const headerOf = (k) => decodeWords(root.headers[k] || '');
  // 去掉 "张三" <a@b.com> 里包住显示名的引号
  const unquote = (v) => v.replace(/^"([^"]*)"\s*(<)/, '$1 $2').trim();

  let text = '';
  const plainTexts = acc.plain.map(decodePart).filter((s) => s && s.trim());
  if (plainTexts.length) {
    text = plainTexts.join('\n\n');
  } else {
    const htmlTexts = acc.html.map(decodePart).filter((s) => s && s.trim());
    text = htmlTexts.length ? htmlTexts[0] : '';
  }

  return {
    subject: headerOf('subject').trim() || '(无主题)',
    from: unquote(headerOf('from')),
    to: unquote(headerOf('to')),
    date: headerOf('date').trim(),
    text: normalizeText(text),
    attachments: acc.attachments,
  };
}

/* ========================= 企业微信报文组装 ========================= */
const enc2 = new TextEncoder();

function cutBytes(s, maxBytes, tail = '') {
  if (byteLen(s) <= maxBytes) return s;
  const budget = Math.max(0, maxBytes - byteLen(tail));
  let out = '';
  let used = 0;
  for (const ch of s) {
    const b = enc2.encode(ch).length;
    if (used + b > budget) break;
    out += ch;
    used += b;
  }
  return out.replace(/\s+$/, '') + tail;
}

function splitByBytes(text, maxBytes) {
  const chunks = [];
  let cur = '';
  for (const rawLine of String(text).split('\n')) {
    let line = rawLine;
    while (byteLen(line) > maxBytes) {
      if (cur) { chunks.push(cur); cur = ''; }
      let head = '';
      let used = 0;
      for (const ch of line) {
        const b = enc2.encode(ch).length;
        if (used + b > maxBytes) break;
        head += ch;
        used += b;
      }
      chunks.push(head);
      line = line.slice(head.length);
    }
    const cand = cur ? cur + '\n' + line : line;
    if (byteLen(cand) > maxBytes) {
      if (cur) chunks.push(cur);
      cur = line;
    } else {
      cur = cand;
    }
  }
  if (cur) chunks.push(cur);
  return chunks.length ? chunks : ['(无正文)'];
}

function fmtTime(date = new Date()) {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: TIMEZONE, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).format(date).replace(/\//g, '-');
  } catch (_) {
    return date.toISOString().replace('T', ' ').slice(0, 19);
  }
}

/**
 * 生成要发往企业微信的报文数组
 * @param {object} mail parseEmail 的结果
 * @param {Date} receivedAt 收信时间
 * @param {{showHeader?: boolean}} [opts] showHeader 覆盖顶部开关，默认跟随 SHOW_MAIL_HEADER
 */
export function buildPayloads(mail, receivedAt = new Date(), opts = {}) {
  const showHeader = opts.showHeader === undefined ? SHOW_MAIL_HEADER : !!opts.showHeader;
  const body = (mail.text || '').trim() || '(无正文内容)';

  /* ---------- 模式 A：只发正文（纯 text，不带任何头部信息） ---------- */
  if (!showHeader) {
    const all = splitByBytes(body, TEXT_CHUNK);
    const chunks = all.slice(0, MAX_CHUNKS);
    const restCut = all.length > chunks.length;
    return chunks.map((chunk, i) => {
      const prefix = i === 0 ? '' : `（续 ${i + 1}/${chunks.length}）\n`;
      const isLast = i === chunks.length - 1;
      const tail = isLast && restCut
        ? `\n…（共 ${all.length} 段，仅发送前 ${chunks.length} 段）`
        : (restCut ? '' : '\n…（已截断）');
      return {
        msgtype: 'text',
        text: { content: cutBytes(prefix + chunk, TEXT_LIMIT, tail) },
      };
    });
  }

  /* ---------- 模式 B：带卡片头（markdown）+ 正文 ---------- */
  const atts = mail.attachments || [];
  const attLine = atts.length
    ? `> **附　件：** ${atts.length} 个（${atts.slice(0, 8).map((a) => a.filename).join('、')}${atts.length > 8 ? ' 等' : ''}）`
    : '';

  const header = [
    '## 📧 收到新邮件',
    `> **发件人：** ${mail.from || '(未知)'}`,
    mail.to ? `> **收件人：** ${mail.to}` : '',
    `> **主　题：** ${mail.subject || '(无主题)'}`,
    `> **时　间：** ${fmtTime(receivedAt)}`,
    attLine,
  ].filter(Boolean).join('\n');

  const allChunks = splitByBytes(body, BODY_CHUNK);
  const chunks = allChunks.slice(0, MAX_CHUNKS);
  const restCut = allChunks.length > chunks.length;

  const payloads = [];
  const firstTail = restCut
    ? `\n\n…（内容过长，共 ${allChunks.length} 段，仅发送前 ${chunks.length} 段）`
    : '\n\n…（内容过长，已截断）';
  payloads.push({
    msgtype: 'markdown',
    markdown: { content: cutBytes(`${header}\n\n${chunks[0]}`, MD_LIMIT, firstTail) },
  });

  for (let i = 1; i < chunks.length; i++) {
    payloads.push({
      msgtype: 'text',
      text: {
        content: cutBytes(`（续 ${i + 1}/${chunks.length}）\n${chunks[i]}`, TEXT_LIMIT, '\n…（已截断）'),
      },
    });
  }
  return payloads;
}


/* ========================= 发送 ========================= */
function resolveWebhook(env) {
  const raw = String(env.WECOM_WEBHOOK_URL || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  return `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${raw}`;
}

export async function sendWecom(env, payload, retries = 2) {
  const url = resolveWebhook(env);
  if (!url) return { errcode: -100, errmsg: '未配置 WECOM_WEBHOOK_URL' };
  let last = null;
  for (let i = 0; i <= retries; i++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    last = await res.json().catch(() => ({ errcode: -1, errmsg: `HTTP ${res.status}` }));
    if (last && last.errcode === 0) return last;
    if (last && last.errcode === 45009 && i < retries) {  // 20 条/分钟限流，退避重试
      await new Promise((r) => setTimeout(r, 3000 * (i + 1)));
      continue;
    }
    break;
  }
  return last;
}

/* ========================= 入口 ========================= */
export default {
  async email(message, env, ctx) {
    try {
      const filter = String(env.FILTER_FROM || '').trim().toLowerCase();
      if (filter && !String(message.from || '').toLowerCase().includes(filter)) {
        console.log(`[skip] 发件人不匹配 FILTER_FROM: ${message.from}`);
        return;
      }

      const bytes = new Uint8Array(await new Response(message.raw).arrayBuffer());
      const mail = parseEmail(bytes);

      // 头信息缺失时用 Cloudflare 提供的信封字段兜底
      if (!mail.from) mail.from = message.from || '';
      if (!mail.to) mail.to = message.to || '';

      // 可选：原邮件转发留档（失败不影响推送）
      if (env.FORWARD_TO) {
        ctx.waitUntil(
          message.forward(String(env.FORWARD_TO).trim())
            .catch((e) => console.error('[forward] 失败:', e && e.message)),
        );
      }

      const payloads = buildPayloads(mail);
      for (let i = 0; i < payloads.length; i++) {
        const r = await sendWecom(env, payloads[i]);
        if (!r || r.errcode !== 0) {
          console.error(`[wecom] 第 ${i + 1} 条发送失败:`, JSON.stringify(r));
          if (i === 0) throw new Error(`企业微信发送失败: ${JSON.stringify(r)}`);
          break;
        }
      }
      console.log(`[ok] 已推送「${mail.subject}」 from=${mail.from} 段数=${payloads.length}`);
    } catch (err) {
      console.error('[error]', err && err.stack ? err.stack : err);
      try {
        await sendWecom(env, {
          msgtype: 'text',
          text: {
            content: cutBytes(
              `⚠️ 邮件转发失败\n发件人：${message.from}\n收件人：${message.to}\n原因：${(err && err.message) || err}`,
              TEXT_LIMIT, '…',
            ),
          },
        }, 0);
      } catch (_) { /* 忽略 */ }
    }
  },

  // 浏览器访问 Worker 域名看到这句话，说明部署成功
  async fetch() {
    return new Response('email-to-wecom worker is running ✅', {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  },
};
