// dsh-her-brain-lite：纯净脑。
// 只做四件事：收 QQ 消息 → 攒一小批 → 叫醒她的窗口 → 把她说的话放进 outbox。
// 没有 [发]、没有占位规矩、没有工作区渲染、没有记忆/规则说明、没有 autoReply。
//
// 她每一轮只会看到：
//   【消息】<他说的>（同一批会列 1. 2. 3.）
//   （owner-qq private:…）
//   要回就说一句（调 say）；不回就什么都不用做。
//
// 发送：say 工具（一行一条消息）→ memory.db 的 brain_outbox → 桥接 adapter 取走发 QQ。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Attention } from './attention.mjs';
// 2026-11-19：scene / sleep 改成可选依赖 —— 它们不在时脑子照样能起。
// 详见 lib/_deps.mjs（有就真用，没有就用空实现）
import { heatDelta, classifyHeat, classifyHeatSmart, tabooOrRequest, threatReaction, coercedReaction, abandonReaction, jealousyReaction, identityWilling, eventEmotions, observeConsent, getConsent, consentCheck, consentLine, recallDream } from './_deps.mjs';
import { socialConditions } from './社交条件.mjs';
import { collapseMediaBursts, burstHintLine, normalizeBurstOptions } from './media-burst.mjs';
// 性格组合引擎（2026-11-10）
// ★ 2026-11-13 修：原来写成 `encodeURI('file:///' + 相对路径)`，Node 直接报
//   "File URL path must be absolute"，两个候选路径全失败 —— **comboEngine 一直是 null**。
//   于是下面两处一直静默失效：comboStyle() 永远返回 null、主动开口的 temper 修正从来没加上过。
//   （和"读 .style 读到 null"是两回事：那份 dsh-her-persona 的老引擎确实没有 style 字段，
//     dsh-her-temper 这份才有。）
//   现在用 pathToFileURL + 绝对路径。
let comboEngine = null;
{
  const libDir = path.dirname(fileURLToPath(import.meta.url));
  for (const p of ['dsh-her-temper', 'dsh-her-persona']) {
    try {
      const f = path.resolve(libDir, '..', '..', p, 'lib', '组合引擎.mjs');
      if (!fs.existsSync(f)) continue;
      comboEngine = await import(pathToFileURL(f).href);
      break;
    } catch { /* 换下一个 */ }
  }
}

// ── 困糊涂时的错别字（2026-11-09）──
// 越困越容易打错：同音字、相邻换位、漏字、重复；数字/@/链接不动。
const TYPO_PAIRS = [
  ['在', '再'], ['再', '在'], ['的', '得'], ['得', '的'], ['地', '的'], ['那', '哪'], ['哪', '那'],
  ['吗', '嘛'], ['嘛', '吗'], ['他', '她'], ['她', '他'], ['做', '作'], ['作', '做'], ['象', '像'],
  ['像', '象'], ['已', '以'], ['以', '已'], ['因', '应'], ['到', '道'], ['道', '到'], ['是', '事'],
  ['事', '是'], ['有', '又'], ['又', '有'], ['会', '回'], ['回', '会'], ['候', '侯'], ['侯', '候'],
  ['带', '戴'], ['戴', '带'], ['第', '弟'], ['弟', '第'],
];
function pickOne(arr) { return arr[Math.floor(Math.random() * arr.length)]; }
export function drowsyTypos(text, state = 0, cfg = {}) {
  const C = { start: 0.65, maxRate: 0.35, maxEdits: 2, ...cfg };
  const s = String(text == null ? '' : text);
  if (C.enabled === false || s.length < 2) return s;
  const st = (typeof state === 'object' && state) ? state : { fatigue: state, arousal: 0 };
  const f = Math.max(0, Math.min(1, Number(st.fatigue) || 0));
  const ar = Math.max(0, Math.min(1, Number(st.arousal) || 0));
  // 困：按疲劳给基础概率；激动/上头：额外加一点（2026-11-09 主人要求）
  const pFatigue = f < Number(C.start) ? 0 : ((f - Number(C.start)) / (1 - Number(C.start))) * Number(C.maxRate);
  const pEmo = Math.max(0, ar - 0.45) * Number(C.emotionBoost ?? 0.4);
  const p = Math.min(Number(C.maxP ?? 0.55), (pFatigue + pEmo) * Math.max(0.2, Math.min(3, Number(C.rateMul ?? 1))));
  if (!(Math.random() < p)) return s;
  // 长句才允许两处，短句只错一处；同一个字不重复改（避免"之道道""在在"这种假错字）
  const edits = (s.length >= 16 && Math.random() < p * 0.35) ? Math.min(Number(C.maxEdits) || 1, 2) : 1;
  let out = s;
  const used = new Set();
  for (let i = 0; i < edits; i++) {
    const chars = [...out];
    // 只挑"有同音字可换"的位置，否则一轮下去什么都没改
    const spots = chars.map((c, idx) => (!used.has(idx) && TYPO_PAIRS.some(([a]) => a === c) ? idx : -1)).filter((x) => x >= 0);
    if (!spots.length) break;
    const at = pickOne(spots);
    used.add(at);
    // 只换同音字；换位和漏字不像人手滑，去掉
    const pair = TYPO_PAIRS.find(([a]) => a === chars[at]);
    if (pair) chars[at] = pair[1];
    else continue;
    out = chars.join('');
  }
  return out;
}


// ── 发出去怎么分段（2026-11-09）──
// bubble=一行一个气泡；newline=全部塞一条里用换行；auto=短且行数少就一条内换行，否则拆气泡
export function segmentSay(text, mode = 'smart', scale = 1) {
  const raw = String(text == null ? '' : text);
  const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return [];
  if (mode === 'bubble') return lines;
  if (mode === 'newline') return [lines.join('\n')];
  // smart：能分段就分段（一行一个气泡）；段太多就把相邻两段拼成一条
  if (mode === 'smart') {
    // 段数阈值按话长倾向缩放：话少时更早合并，话多时更愿意分开（2026-11-10）
    const keep = Math.max(2, Math.min(8, Math.round(4 * (Number(scale) || 1))));
    if (lines.length <= keep) return lines;
    if (lines.length <= keep + 2) {
      const out = [];
      for (let i = 0; i < lines.length; i += 2) out.push(lines.slice(i, i + 2).join('\n'));
      return out;
    }
    const group = Math.ceil(lines.length / 3);
    const out = [];
    for (let i = 0; i < lines.length; i += group) out.push(lines.slice(i, i + group).join('\n'));
    return out;
  }
  const total = lines.join('').length;
  if (lines.length <= 4 && total <= 160) return [lines.join('\n')];
  return lines;
}

// 发到 QQ 前的替换：字面避开敏感词，意思还在（2026-11-09）
// 发布版：替换表留空。想用就自己往里加 [原词, 替换词]。
const SANITIZE_MAP = [
];

export function sanitizeOutgoing(text, cfg = {}) {
  let s = String(text == null ? '' : text);
  if (cfg.enabled === false) return s;
  for (const [a, b] of SANITIZE_MAP) s = s.split(a).join(b);
  return s;
}

export const name = 'her-brain-lite';
export const inject = ['tools', 'systemPrompt'];

let defineTool = (x) => x;
try {
  const m = await import('../../dsh-her-kit/lib/define-tool.mjs');
  if (typeof m.defineTool === 'function') defineTool = m.defineTool;
} catch { /* 宿主会注入 */ }

const DIR = path.dirname(fileURLToPath(import.meta.url));

// 睡眠策略归 dsh-her-sleep 所有：这里只调用它的 gateMessage，不复制规则。
// 找不到就退化成"永远叫醒"（失败时宁愿多叫，也不要闷掉主人的话）。
let sleepApi = null;
for (const p of [
  path.resolve(DIR, '../../dsh-her-sleep/lib/sleep.mjs'),
  '../../dsh-her-sleep/lib/sleep.mjs',
]) {
  try {
    if (!fs.existsSync(p)) continue;
    sleepApi = await import(pathToFileURL(p).href);
    break;
  } catch { /* 换下一个 */ }
}

// 情绪也归 dsh-her-emotion 所有：收到消息就按它的规则评估一次（裂脑后 her-core 停了，没人做这件事）
let emotionApi = null;
for (const p of [
  path.resolve(DIR, '../../dsh-her-emotion/lib/kernel.mjs'),
  '../../dsh-her-emotion/lib/kernel.mjs',
]) {
  try {
    if (!fs.existsSync(p)) continue;
    emotionApi = await import(pathToFileURL(p).href);
    break;
  } catch { /* 换下一个 */ }
}

// 驱力也归 dsh-her-drive 所有：这里只喂事件（主人说话=有接触；群里被跳过=想被看见），规则不复制
let driveApi = null;
for (const p of [
  path.resolve(DIR, '../../dsh-her-drive/lib/drive.mjs'),
  '../../dsh-her-drive/lib/drive.mjs',
]) {
  try {
    if (!fs.existsSync(p)) continue;
    driveApi = await import(pathToFileURL(p).href);
    break;
  } catch { /* 换下一个 */ }
}

// 关系四维归 dsh-her-growth 所有：这里只喂"日常互动"，规则不复制。
// 2026-11-13：为什么要有这一段 —— growth 自己的关系分支只在事件带 target 时才跑，
// 而实际流进来的事件 target 是空的，于是面板上暖/信任永远 0.00。
// 现在把"跟他说话"这件事本身当成互动喂进去（每日封顶，不刷）。
let relApi = null;
for (const p of [
  path.resolve(DIR, '../../dsh-her-growth/lib/relations.mjs'),
  '../../dsh-her-growth/lib/relations.mjs',
]) {
  try {
    if (!fs.existsSync(p)) continue;
    relApi = await import(pathToFileURL(p).href);
    break;
  } catch { /* 换下一个 */ }
}

function log(...a) {
  const line = new Date().toISOString() + ' [lite] ' + a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  try { console.log(line); } catch { /* 忽略 */ }
  // 写文件：应用是隐藏启动的，console 看不到（2026-11-06 查"她为什么不回"时踩过）
  try { fs.appendFileSync(new URL('../her-brain-lite.log', import.meta.url), line + '\n'); } catch { /* 忽略 */ }
}

// 日常互动 → 关系四维。单次很小，每天有总上限（config.relation.dailyWarmthCap，默认 0.08），
// 免得聊一整天把"暖"刷满。封顶记在 meta 里，按天重置。
function bumpRelationDaily(d, { warmth = 0, trust = 0, respect = 0, familiarity = 0, cause = '' } = {}) {
  if (!relApi || typeof relApi.bumpRelation !== 'function') return;
  const ownerQQ = String(config.ownerQQ || '');
  try { d.prepare('UPDATE people SET familiarity=COALESCE(familiarity,0.3) WHERE qq=?').run(ownerQQ); } catch { /* 忽略 */ }
  const day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const capKey = 'rel_daily:' + day + ':' + ownerQQ;
  const cap = Number((config.relation || {}).dailyWarmthCap ?? 0.08);
  let used = 0;
  try { used = Number(JSON.parse(d.prepare('SELECT value v FROM meta WHERE key=?').get(capKey)?.v || '0') || 0); } catch { used = 0; }
  const give = Math.max(0, Math.min(Math.max(0, warmth), Math.max(0, cap - used)));
  if (warmth > 0 && give <= 0) return;
  try {
    relApi.bumpRelation(d, ownerQQ, { warmth: give, trust, respect, familiarity, cause, now: Date.now() });
    if (give > 0) d.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=?').run(capKey, String(used + give), String(used + give));
  } catch { /* 忽略 */ }
}


const MEM_ROOT = String(process.env.DSH_MEMORY_DIR || path.join(os.homedir(), '.dsh', 'memory'));

// 桥接的 state 目录（表情/表达时间戳都在这里）。默认按老机器布局拼，
// 换机器只要配 config.bridgeDir 或 config.bridgeStateDir。
function bridgeStateDir() {
  try {
    if (config.bridgeStateDir) return String(config.bridgeStateDir);
    const bd = String(config.bridgeDir || '');
    return path.join(bd, 'state');
  } catch { return '.'; }
}

export function apply(ctx, config = {}) {
  const port = Number(config.port || 8797);
  const token = String(config.token || 'brain-local');
  const dbPath = String(config.db || path.join(MEM_ROOT, 'instances', config.instance || 'default', 'memory.db'));
  const coreSessionId = String(config.coreSessionId || '');
  const batchMs = Number(config.batchMs || 2500);
  // 群里多攒一会儿：她以前每条都回，等话说出去群里已经过去两条，对话就接不上（2026-11-06 13:30）
  const batchMsGroup = Number(config.batchMsGroup || 6000);
  const maxChars = Number(config.maxReplyChars || 160);

  // ---- 自动认领（2026-11-06）----
  // 谁能当"她的窗口"？默认 latest：谁最后打开的窗口算数（把会话 id 写进认领文件，
  // 占着端口的那个实例每 15 秒看一次文件，换人就把消息送过去）。
  // pinned：只认 coreSessionId，老行为。
  // 三个值都放在 config.adopt 里，改行为不用动代码。
  const ADOPT_DEFAULTS = {
    mode: 'latest',                              // latest | pinned
    file: path.join(MEM_ROOT, 'instances', config.instance || 'default', 'brain-session.json'),
    identifyMs: 60000,                           // 最多花多久认出"我是哪个会话"
  };
  const adoptCfg = { ...ADOPT_DEFAULTS, ...(config.adopt || {}) };
  let selfId = '';      // 这个实例自己所属的会话 id（认出来之后才有）

  // qq_* 工具（看图、表情）用的会话令牌：桥接写在 state/console-token，每次现读。
  // ★ 2026-11-12 修：原来直接用 import.meta.url 拼相对路径，可插件在 node_modules 里是
  //   **软链到 B:\新建文件夹\chajian 的**，拼出来会落到 profile 那一侧的
  //   node_modules\qq-bridge-0.2.1-r1\...——那个目录根本不存在，于是读到空串，
  //   唤醒里就不带【令牌】，她调 qq_get_message_images 全被桥接拒掉（她原话："它跟我要 token"）。
  //   现在先解析软链（realpath）再拼，并且留几个候选路径兜底。
  const qqTokenCandidates = (() => {
    const out = [];
    const explicit = String(config.qqTokenFile || process.env.QQ_TOKEN_FILE || '');
    if (explicit) out.push(explicit);
    try {
      const here = fs.realpathSync(fileURLToPath(import.meta.url));
      out.push(path.resolve(path.dirname(here), '../../qq-bridge-0.2.1-r1/state/console-token'));
    } catch { /* 忽略 */ }
    try { out.push(fileURLToPath(new URL('../../qq-bridge-0.2.1-r1/state/console-token', import.meta.url))); } catch { /* 忽略 */ }
    return [...new Set(out)];
  })();
  function readQqToken() {
    for (const f of qqTokenCandidates) {
      try { const t = String(fs.readFileSync(f, 'utf8')).trim(); if (t) return t; } catch { /* 试下一个 */ }
    }
    return '';
  }

  // ---- 群注意力（2026-11-06 主人要求）----
  // 不是每条群消息都叫她：被@/被叫/提问/兴趣/复读够分才叫；私聊永远叫。
  // 规则在 ./attention.mjs（从薄桥接挪来的老规则），兴趣词/权重在插件根目录 brain.config.json。
  const fileCfg = (() => { try { return JSON.parse(fs.readFileSync(path.resolve(DIR, '../brain.config.json'), 'utf8')); } catch { return {}; } })();
  const inbound = { enabled: true, wakeScore: 3, broadWeight: 1, interestCooldownMs: 300000, ...(fileCfg.inbound || {}), ...(config.inbound || {}) };
  const semanticCfg = { enabled: true, url: 'http://127.0.0.1:8791', timeoutMs: 400, ...(fileCfg.semantic || {}), ...(config.semantic || {}) };
  // 重放守卫（2026-11-12）：/publish 是对外的唯一入口，必须幂等。
  // 桥接重连 / DSH 重启之后会把最近的旧消息再投一遍，messageId 不变；
  // 以前这里无脑收下，同一条就变成两个事件进攒批，唤醒文本里同一句话出现两遍。
  // ttlDays 只是清理阈值，不影响判重（判重靠 (key,messageId) 主键，永久有效）。
  const replayGuard = { enabled: true, ttlDays: 7, ...(fileCfg.replayGuard || {}), ...(config.replayGuard || {}) };
  // ── 连场（2026-11-13 主人定）────────────────────────────────────────────
  // 她正参与的这段对话，**语义上相关**的消息不管隔了几分钟都照给她，回不回由她自己定。
  // 用小模型（本机 bge 句向量）判"跟我们刚聊的有没有关系"：不额外调大模型、不花钱、几十毫秒。
  // 阈值和时限都在 config.continuation 里，不写死在逻辑里。
  const CONT = {
    enabled: true,
    maxAgeMs: 30 * 60e3,   // 她上次开口后多久之内还算同一段（语义相关才放行，不是无脑放行）
    // 阈值是**实测**出来的，不是拍的（bge 512 维，2026-11-13 用四组句子量的）：
    //   接着聊「那你删掉干嘛」0.478 ／ 换个说法「留着挺好」0.657
    //   换话题「明天天气」0.273 ／ 别人闲扯「谁有安装包」0.334
    // 所以 0.42 能放前两个、拦后两个；0.52 会把 0.478 那条（最典型的接话）也拦掉。
    threshold: 0.42,
    ...(config.continuation || {}),
  };
  const threadAnchor = new Map(); // key -> { v: 锚向量, text, at }
  /** 她开口时更新锚点：锚 = 她回的那句 + 它前面那条别人的话。 */
  async function setThreadAnchor(key, replyLines) {
    if (!CONT.enabled) return;
    try {
      const arr = recentByKey.get(key) || [];
      const lastOther = [...arr].reverse().find((x) => x.who !== '你');
      const anchorText = [lastOther?.text, (replyLines || []).join(' ')].filter(Boolean).join('\n').slice(0, 300);
      if (!anchorText) return;
      const v = await embedText(anchorText);
      if (Array.isArray(v)) threadAnchor.set(key, { v, text: anchorText, at: Date.now() });
    } catch { /* 忽略 */ }
  }
  /** 这条消息跟她刚在聊的那段有多像；返回相似度或 null。 */
  async function continuationHit(key, text, now) {
    if (!CONT.enabled) return null;
    const a = threadAnchor.get(key);
    if (!a || !Array.isArray(a.v)) return null;
    if (Number(now) - Number(a.at) > Number(CONT.maxAgeMs)) { threadAnchor.delete(key); return null; }
    try {
      const v = await embedText(text);
      if (!Array.isArray(v)) return null;
      const c = cos(a.v, v);
      return Number.isFinite(c) ? c : null;
    } catch { return null; }
  }

  // ── 小模型复核（2026-11-13）──────────────────────────────────────────────
  // 向量只能判"像不像她在聊"，判不出"这话是不是冲她说的"。
  // 所以只在**边界带**把消息交给本机 CPU 上的 Qwen2.5-1.5B 看一眼（约 60ms，不占显存）。
  // 结果只有三种：回 / 看情况 / 不回；只有"回"会把 ignore 翻成 call。
  // 发布版：**小模型复核默认关闭**。别人机器上不一定有 8782 那个 1.5B，
  // 关掉之后她照样能聊：少了"边界带再问一眼"，退回纯向量打分。
  // 想开：config.judge = { enabled: true, url: 'http://127.0.0.1:8782' }
  const JUDGE = {
    enabled: false,
    url: 'http://127.0.0.1:8782',
    timeoutMs: 1500,
    band: [0.30, 0.65],   // 向量分数落在这段才问；太高太低都不问
    maxChars: 200,
    ...(config.judge || {}),
  };
  // 提示词可以三来源：config.judge.prompt（直接写）/ config.judge.promptFile（放文件里）/ 内置默认
  const JUDGE_SYS = (() => {
    try {
      if (JUDGE.prompt) return String(JUDGE.prompt);
      if (JUDGE.promptFile) return String(fs.readFileSync(String(JUDGE.promptFile), 'utf8')).trim();
    } catch { /* 读不到就用默认 */ }
    const n = String(config.characterName || '她');
    return '你在帮一个叫「' + n + '」的女生过滤群聊消息。判断这条消息需不需要她来回应。\n'
      + '规则：叫到她的名字、问她、冲她说话 → 回；'
      + '群里别人之间互相聊、广告、纯表情 → 不回；拿不准 → 看情况。\n'
      + '只输出三个词之一：回 / 看情况 / 不回。不要解释。';
  })();
  async function judgeWorth(text) {
    if (!JUDGE.enabled) return null;
    const q = String(text || '').trim();
    if (!q) return null;
    try {
      const r = await fetch(String(JUDGE.url).replace(/\/+$/, '') + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'judge',
          messages: [{ role: 'system', content: JUDGE_SYS }, { role: 'user', content: q.slice(0, JUDGE.maxChars) }],
          max_tokens: 8, temperature: 0,
          chat_template_kwargs: { enable_thinking: false },
        }),
        signal: AbortSignal.timeout(Number(JUDGE.timeoutMs) || 1500),
      });
      const j = await r.json().catch(() => ({}));
      const t = String(j?.choices?.[0]?.message?.content || '').trim();
      if (!t) return null;
      if (t.startsWith('回')) return 'call';
      if (t.startsWith('看情况')) return 'maybe';
      if (t.startsWith('不回')) return 'ignore';
      return null;
    } catch { return null; }
  }

  function isOwnerPrivateKey(key) {
    try { return /^private:/.test(String(key || '')) && String(key).slice(8) === String(config.ownerQQ || ''); } catch { return false; }
  }

  // 称呼"合不合适"由小模型判断，不靠关键词——"我趁促销买了东西，老板人挺好"
  // 这种句子用关键词会误判成在聊店铺，模型能看出那只是顺口提到。
  // 只写日志、不改她的话。
  async function judgeAddressByContext(key, said) {
    if (!JUDGE.enabled) return;
    try {
      const d = open();
      const ctxText = d.prepare('SELECT text FROM raw_messages WHERE is_self=0 ORDER BY t DESC LIMIT 6').all()
        .map((r) => String(r.text || '')).reverse().join('\n');
      const cand = ['爸爸', '老爹', '哥哥', '欧尼酱', '主人', '先生', '大佬', '老板', '掌柜的', '老师', '前辈', '阁下', '笨蛋', '臭鱼'];
      const sys = '你在判断中文聊天里，一个女生接下来说话时称呼对方哪个词最自然。'
        + '只看语境：对方刚说的话是什么语气、在聊什么。'
        + '如果候选都不自然，就回答"都不用"。只输出一个词，不要解释。';
      const user = '最近对话：\n' + ctxText + '\n\n她刚说的是：' + String(said || '').slice(0, 80)
        + '\n\n候选称呼：' + cand.join('、') + '\n哪个最适合放在她下一句里？';
      const r = await fetch(String(JUDGE.url).replace(/\/+$/, '') + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'judge', messages: [{ role: 'system', content: sys }, { role: 'user', content: user }], max_tokens: 12, temperature: 0, chat_template_kwargs: { enable_thinking: false } }),
        signal: AbortSignal.timeout(2500),
      });
      const j = await r.json().catch(() => ({}));
      const t = String(j?.choices?.[0]?.message?.content || '').trim().replace(/[「」"']/g, '');
      if (t) log('称呼语义判断: ' + t + '（上下文 ' + ctxText.length + ' 字）');
    } catch { /* 模型不在就算了 */ }
  }

  function rememberSilent(key, ev) {    const arr = silentBuf.get(key) || [];
    arr.push({ from: String(ev?.meta?.from || ''), userId: String(ev?.meta?.userId || ''), text: String(ev.text || '').slice(0, 200), t: ev.at || Date.now() });
    silentBuf.set(key, arr.slice(-20));
  }
  async function semanticHitOf(text, topics = interestTerms.precise) {
    if (!semanticCfg.enabled || !Array.isArray(topics) || !topics.length) return null;
    try {
      const r = await fetch(String(semanticCfg.url).replace(/\/+$/, '') + '/similar', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: String(text).slice(0, 500), topics: topics.slice(0, 40) }),
        signal: AbortSignal.timeout(Number(semanticCfg.timeoutMs) || 400),
      });
      const j = await r.json().catch(() => ({}));
      return r.ok && j.ok !== false && Number.isFinite(Number(j.score)) ? Number(j.score) : null;
    } catch { return null; }   // 服务没起就只按关键词算，不影响叫不叫醒
  }
  // 事后收尾的语义判断（正则拿不准时用，2026-11-10）
  async function semanticAftercare(text) {
    try {
      const r = await fetch('http://127.0.0.1:8791/embed', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: String(text || '').slice(0, 200) }), signal: AbortSignal.timeout(1500) });
      const j = await r.json().catch(() => ({}));
      const v = j?.vector || j?.embedding || j?.data;
      if (!Array.isArray(v)) return '';
      const cos = (a, b) => { let s = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { s += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return s / (Math.sqrt(na) * Math.sqrt(nb) || 1); };
      const good = ['还好吗', '累不累', '我抱着你', '刚才很好', '别怕', '辛苦你了'];
      const bad = ['随便吧', '哦', '就这', '笑死', '无所谓', '你自己弄的'];
      let g = 0, bd = 0;
      for (const s of good) { const rr = await fetch('http://127.0.0.1:8791/embed', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: s }), signal: AbortSignal.timeout(1200) }); const jj = await rr.json().catch(() => ({})); const vv = jj?.vector || jj?.embedding; if (Array.isArray(vv)) g = Math.max(g, cos(v, vv)); }
      for (const s of bad) { const rr = await fetch('http://127.0.0.1:8791/embed', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: s }), signal: AbortSignal.timeout(1200) }); const jj = await rr.json().catch(() => ({})); const vv = jj?.vector || jj?.embedding; if (Array.isArray(vv)) bd = Math.max(bd, cos(v, vv)); }
      if (g >= 0.62 && g > bd + 0.03) return 'good';
      if (bd >= 0.62 && bd > g + 0.03) return 'bad';
      return '';
    } catch { return ''; }
  }

  function inQuietHours(now = Date.now()) {
    const q = inbound.quietHours;
    if (!Array.isArray(q) || q.length !== 2) return false;
    const h = new Date(now).getHours();
    return h >= Number(q[0]) && h < Number(q[1]);
  }

  // 他很久没说话：依附/掌控慢慢涨（旧规则 owner_late_ignored，每小时最多喂一次，dailyGain 自己封顶）
  let lastDriftAt = 0;
  function driftOwnerDrives() {
    if (!driveApi) return;
    const ownerQQ = String(config.ownerQQ || '');
    const d = open();
    let last = 0;
    try { last = Number(d.prepare('SELECT last_contact FROM drive_meta WHERE target=?').get(ownerQQ)?.last_contact || 0); } catch { return; }
    if (!last) return;
    const gapMin = (Date.now() - last) / 60e3;
    if (gapMin < Number(inbound.driftIdleMinutes || 120)) return;
    if (Date.now() - lastDriftAt < 60 * 60e3) return;   // 一小时最多一次
    lastDriftAt = Date.now();
    try { driveApi.observeEvent(d, { kind: 'owner_late_ignored' }, { target: ownerQQ, now: Date.now() }); } catch { /* 忽略 */ }
  }

  // 她自己的事：一阵没看点新东西 / 没自己安排过 → 好奇、自主慢慢涨（她的世界不只有主人）
  let lastSelfDriftAt = 0;
  function driftSelfDrives() {
    if (!driveApi) return;
    const d = open();
    let last = 0;
    try { last = Number(d.prepare('SELECT MAX(COALESCE(ended_at,started_at,created_at)) t FROM life_actions').get()?.t || 0); } catch { return; }
    const idleMin = last ? (Date.now() - last) / 60e3 : 1e9;
    if (idleMin < Number(inbound.selfDriftIdleMinutes || 180)) return;
    if (Date.now() - lastSelfDriftAt < 60 * 60e3) return;   // 一小时最多喂一次
    lastSelfDriftAt = Date.now();
    try {
      driveApi.recordDriveEvent(d, { target: 'world', kind: 'curiosity', delta: 0.03, cause: '一阵没看点新东西', now: Date.now() });
      driveApi.recordDriveEvent(d, { target: 'self', kind: 'autonomy', delta: 0.02, cause: '一阵没自己安排', now: Date.now() });
    } catch { /* 忽略 */ }
  }

  function readClaim() {
    try { return JSON.parse(fs.readFileSync(String(adoptCfg.file), 'utf8')); } catch { return null; }
  }
  function writeClaim(id) {
    try {
      fs.mkdirSync(path.dirname(String(adoptCfg.file)), { recursive: true });
      fs.writeFileSync(String(adoptCfg.file), JSON.stringify({ id: String(id), at: Date.now(), pid: process.pid, mode: adoptCfg.mode }));
    } catch (e) { log('写认领文件失败 ' + String(e?.message || e)); }
  }
  function dropClaim() {
    const c = readClaim();
    if (c && String(c.id) === selfId && Number(c.pid) === process.pid) {
      try { fs.unlinkSync(String(adoptCfg.file)); } catch { /* 忽略 */ }
    }
  }
  // 认出"我是哪个会话"：宿主不同、时机不同，能拿到身份的入口不止一个，挨个试。
  // 2026-11-06 重启实测：加载时 currentInitiator() 是空的，所以还要靠
  //  ① 每 3 秒重试（最多 identifyMs）
  //  ② 她第一次调 say 时（那一刻一定在她的回合里，currentInitiator 有值）
  //  ③ 每次 /health、/heartbeat、wake 之前顺手试
  function identify() {
    if (selfId) return selfId;
    let agents = null;
    try { agents = ctx.get?.('agents'); } catch { /* 没有这个服务 */ }
    const live = new Set();
    try { for (const a of (agents?.list?.() || [])) { if (a && a.id) live.add(String(a.id)); } } catch { /* 忽略 */ }
    const cands = [];
    const push = (v) => { const s = v ? String(v) : ''; if (s && !cands.includes(s)) cands.push(s); };
    try { push(agents?.currentInitiator?.()?.id); } catch { /* 忽略 */ }
    for (const k of ['agent', 'currentAgent', 'initiator']) { try { push(ctx.get?.(k)?.id); } catch { /* 忽略 */ } }
    try { push(ctx.agent?.id); } catch { /* 忽略 */ }
    try { push(ctx.sessionId); } catch { /* 忽略 */ }
    try { push(ctx.session?.id); } catch { /* 忽略 */ }
    // 优先认"确实活着的 agent"，别被不相干的 service 骗了
    const hit = cands.find((id) => live.size && live.has(id)) || (live.size ? '' : cands[0]);
    if (!hit) return '';
    selfId = hit;
    log('认领：我是会话 ' + selfId + '（mode=' + adoptCfg.mode + '）');
    if (adoptCfg.mode !== 'pinned') writeClaim(selfId);
    return selfId;
  }
  function targetId() {
    if (adoptCfg.mode === 'pinned') return coreSessionId || selfId;
    const c = readClaim();
    if (c && c.id) return String(c.id);
    return selfId || coreSessionId;
  }

  let db = null;
  function open() {
    if (!db) {
      db = new DatabaseSync(dbPath);
      // 库被别的进程（采集器/面板）写着的时候，默认立刻报 busy，
      // 名字就会闪回群名片；等 3 秒，比读不到强
      try { db.exec('PRAGMA busy_timeout = 3000'); } catch { /* 忽略 */ }
      db.exec(`CREATE TABLE IF NOT EXISTS brain_outbox(
        id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, key TEXT, text TEXT,
        segments_json TEXT, delay_ms INTEGER, status TEXT, sent_at INTEGER)`);
    }
    return db;
  }

  // 她给的名字优先：people.short 是她自己写进去的简称（memory_person write short=…），
  // 没有才退回群名片/昵称。缓存 60 秒，省得每条消息都查库。
  const shortCache = new Map();
  function herShort(qq) {
    const k = String(qq || '');
    if (!k) return '';
    const hit = shortCache.get(k);
    if (hit && Date.now() - hit.t < 60000) return hit.v;
    let v = '';
    // 查失败不缓存：库被别处写锁住时，以前会把空名字缓存 60 秒，
    // 群里就会出现同一个人一会儿「深海鱼」一会儿「深鱼」（2026-11-06 13:26 的样子）
    try { v = String(open().prepare('SELECT short FROM people WHERE qq=?').get(k)?.short || ''); } catch { return ''; }
    shortCache.set(k, { v, t: Date.now() });
    return v;
  }

  // 发呆 / 幻想的门控（2026-11-12 重写）
  // 以前是一个常数 1.5：不区分两个活动、不随深度变，而且读的不是配置文件里那个值。
  // 现在按活动取基准 + 按深度加难度；深度 = 已经过了多久 / 预计多久（时长本身是随机的）。
  function daydreamGate(ev) {
    try {
      const dd = daydreamInfo();
      if (!dd) return { wake: true };
      const kk = String(ev.kind || '');
      const isPrivate = !/^group:/.test(String(ev.key || ''));
      if (isPrivate || kk === 'at' || kk === 'name') {
        return { wake: true, why: '从' + (dd.kind === 'fantasy' ? '幻想' : '发呆') + '里被叫', dd };
      }
      const score = Number(ev.attn?.score || 0);
      if (score >= dd.need) return { wake: true, why: '打断(' + dd.kind + ' 分' + score + '>=' + dd.need.toFixed(2) + ')', dd };
      return { wake: false, why: '在' + (dd.kind === 'fantasy' ? '幻想' : '发呆') + '，叫醒值不够(' + score + '<' + dd.need.toFixed(2) + ')', dd };
    } catch { return { wake: true }; }
  }

  // 被打断的后果：深度档（底层）+ 内容类别 + 「对象是谁 × 撞见的是谁」
  // 表和数值都在文件顶部 DD_WAKE_DEFAULTS，改口吻改那里，不用动这里的逻辑。
  function daydreamConsequence(dd, byOwner, now = Date.now()) {
    const kind = dd?.kind === 'fantasy' ? 'fantasy' : 'stare';
    const depth = Number(dd?.depth || 0);
    const tier = depth < Number(ddWake.lightMax ?? 0.34) ? 'light' : depth < Number(ddWake.midMax ?? 0.67) ? 'mid' : 'deep';
    const who = ['owner', 'other'].includes(String(dd?.who)) ? String(dd.who) : 'none';
    const cat = ['intimate', 'angry'].includes(String(dd?.cat)) ? String(dd.cat) : 'world';
    const acc = {};
    const add = (o) => { for (const [k, v] of Object.entries(o || {})) acc[k] = (acc[k] || 0) + Number(v || 0); };
    add(ddWake.tier?.[tier]);
    if (kind === 'stare') {
      add(ddWake.stareBy?.[tier]);
    } else {
      add(ddWake.cat?.[cat]?.[tier]);
      add((ddWake.cross?.[who] || {})[byOwner ? 'owner' : 'other']);
    }
    const evs = [];
    for (const [k, v] of Object.entries(acc)) {
      if (Number(v) > 0.02) {
        evs.push({
          kind: k, valence: 0, intensity: Math.min(0.6, Number(v)),
          source: 'self',
          cause: '从' + (kind === 'fantasy' ? '幻想' : '发呆') + '里被打断（' + tier + '）',
          intent: 'neutral', t: now,
        });
      }
    }
    const label = kind === 'stare'
      ? 'stare/' + tier + '/' + (byOwner ? '主人' : '外人')
      : 'fantasy/' + tier + '/' + cat + '/' + who + '/' + (byOwner ? '主人' : '外人');
    return { tier, evs, label };
  }

  function endDaydreamIfAny(db, now = Date.now(), ev = null, dd = null) {
    try {
      const info = dd || daydreamInfo();
      const row = db.prepare('SELECT id,kind,start,expected_end,who,cat FROM daydream_sessions WHERE end IS NULL ORDER BY id DESC LIMIT 1').get();
      if (row) {
        // 打断者是谁：这里以前写死 'owner'，群里谁都能被记成主人，矩阵就永远分不出「我打断/别人打断」
        const byOwner = String(ev?.meta?.userId || '') === String(config.ownerQQ || '');
        const by = byOwner ? 'owner' : (/^group:/.test(String(ev?.key || '')) ? 'group' : 'stranger');
        db.prepare("UPDATE daydream_sessions SET end=?, end_reason='被打断', interrupted_by=?, interrupted_at=? WHERE id=?").run(now, by, now, row.id);
        const real = info && Number(info.id) === Number(row.id)
          ? info
          : { kind: String(row.kind || 'stare'), depth: 0, who: String(row.who || 'none'), cat: String(row.cat || 'world') };
        const res = daydreamConsequence(real, byOwner, now);
        try { if (emotionApi && res.evs.length) emotionApi.applyEvents(db, res.evs, { now }); } catch { /* 忽略 */ }
        log('被打断 ' + res.label + ' → ' + res.evs.map((x) => x.kind + Number(x.intensity).toFixed(2)).join(','));
      }
      db.prepare("UPDATE life_state SET availability='online', doing='刚醒过神', expected_end=NULL, updated_at=? WHERE id=1").run(now);
    } catch { /* 忽略 */ }
  }

  function sleepGate(ev) {
    if (!sleepApi || typeof sleepApi.gateMessage !== 'function') return { wake: true, why: '没有睡眠插件' };
    try {
      return sleepApi.gateMessage(open(), { event: ev, ownerQQ: String(config.ownerQQ || ''), now: Date.now() });
    } catch (e) {
      log('gate 失败 ' + String(e?.message || e));
      return { wake: true, why: 'gate 失败' };
    }
  }

  function awakeNow() {
    if (!sleepApi || typeof sleepApi.getSleepState !== 'function') return true;
    try { return !Number(sleepApi.getSleepState(open()).asleep); } catch { return true; }
  }

  // ---- 按通道裁剪工具（2026-11-06）----
  // 旧脑按通道给不同工具集；lite 一开始是"全开"，她自己在心里嫌工具太长。
  // 这里用 DSH 的 ctx.tools.restrict()：只影响"继承来的"工具，本插件自己注册的 say 不会被裁掉。
  // 三个名单都在 config.toolPolicy 里，改名单不用动代码；名单里不存在的名字会被自动过滤掉。
  // 2026-11-06 精简：只留她真会用到的。删掉的都在这一行的注释里，想加回来抄名字就行。
  // 去掉：memory（总入口，和具体工具重复）/ memory_thought（并入 memory_diary 的 inner 档）
  //       memory_emotion（和 emotion 重复）/ memory_affect（emotion.appraise 覆盖）
  //       memory_status / memory_window（维护用）
  // ★ 2026-11-12：memory_confirm / memory_forget 加回来了——骨架提示里一直在让她调，
  //   而它们压根没注册，等于让她调不存在的工具。task_delegate / task_status 没加回来——
  const HEART = ['emotion', 'commitment', 'cue'];
  // ★ 2026-11-12 重写：这是**白名单**，不在名单里的工具她根本看不见。
  //   以前它一直失败（名单里的工具都不存在）才没出事；现在 MCP 回来了、名字对得上，
  //   这份清单必须写全——少写一个，她就少一样能力。
  //
  //   合并：四个发送工具只留一个。
  //     qq_send_message 本来就支持 key（群/私聊）、引用、@、一次多条；
  //     qq_send_group_message / qq_send_private_message / qq_reply 是历史遗留的重复实现，
  //     它们自己的描述里都写着"优先使用 qq_send_message"。
  //     在她这里藏掉那三个，她就不会再纠结该用哪个；桥接那边能力一个没少。
  const BASE = ['draw_image', 'note', 'self_task'];
  // 记忆：读写各留入口，维护类（growth/persona/thought/todo）不进她的窗口——
  // 那些是给面板和维护用的，她真正常用的只有下面这几个。
  // ★ 这两份是**旧的白名单**（allow 模式）用的，已经不再生效：现在走 deny 点名。
  //   名字也停在合并之前（memory_* / qq_* 都并进 memory、qq_do 了）。
  //   要翻回 allow 模式的话，先把这两份换成现在的工具名，否则会把她裁哑。
  const MEM = ['memory_life', 'memory_drive', 'memory_sleep', 'memory_person', 'memory_diary', 'memory_note', 'memory_find', 'memory_confirm', 'memory_forget'];
  // QQ：读两种（看图 / 翻消息）、写四种（发文字 / 发表情 / 挑表情 / 收表情）、画一种。
  // 「四个发送工具只留一个」在这里落地——qq_send_message 本来就覆盖群聊、私聊、引用、@、多条。
  const QQ = ['qq_get_message_images', 'qq_read', 'qq_members', 'qq_send_message', 'qq_send_sticker', 'qq_list_stickers', 'qq_collect_sticker', 'qq_draw'];
  const MISC = ['voice_say', 'web_search'];
  const TOOL_POLICY_DEFAULTS = {
    enabled: true,
    // 私聊 / 自己的窗口：26 个，个个是她真会调的
    owner: [...BASE, ...MEM, ...HEART, ...QQ, ...MISC],
    window: [...BASE, ...MEM, ...HEART, ...QQ, ...MISC],
    // 群里：只留"聊得下去"的 15 个——不派活、不翻工作区、不做记忆维护
    group: [...HEART, 'memory_life', 'memory_person', 'memory_find',
      'qq_get_message_images', 'qq_read', 'qq_members', 'qq_send_message', 'qq_send_sticker',
      'qq_list_stickers', 'qq_collect_sticker', 'qq_draw', 'voice_say'],
    // ★ 2026-11-13：私聊/窗口改成"**黑名单**"，不再用白名单。
    //   白名单的毛病是"新加的工具默认看不见"——她上次就因此发不出话；
    //   而且刚才清点发现，白名单里根本没有 memory_growth / memory_todo，
    //   真要按白名单裁，会把成长和亲密整块裁掉。黑名单只写"确认不要的"，其余照旧。
    deny: {
      owner: ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
        'load_workspace_dependencies', 'working_directory'],
      window: ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
        'load_workspace_dependencies', 'working_directory'],
      // ★ 2026-11-13：**群里也改成黑名单**。
      //   原来 group 用的还是白名单，里面写的全是合并前的名字（qq_send_message / qq_draw…），
      //   合并成一个 qq_do 之后一个都对不上 → 反向 deny 把 qq_do、看图、表情 全裁了，
      //   19:37 那次 "工具已更新·移除 8 个" + "unknown tool qq_do" 就是这么来的。
      //   现在只写"群里不需要的"：派活、自任务、亲密。
      group: ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
        'load_workspace_dependencies', 'working_directory',
        'task', 'self_task'],
    },
  };
  const toolPolicy = { ...TOOL_POLICY_DEFAULTS, ...(config.toolPolicy || {}) };

  // ── 他的状态：不动声色的低落检测（2026-11-07 主人要求）──
  // 不问她“你是不是难过”，只攒线索：负面词、短回复、没事/随便、深夜还醒着；分数按小时半衰。
  // 过阈值时，在叫醒她的话后面加一句很轻的观察，让她自己去接。
  const moodCfg = { enabled: true, threshold: 0.5, decayHours: 6, hintCooldownMs: 2 * 3600e3, file: path.join(MEM_ROOT, 'instances', String(config.instance || 'default'), 'owner-mood.json'), ...(config.ownerMood || {}) };
  function readOwnerMood() { try { return JSON.parse(fs.readFileSync(moodCfg.file, 'utf8')) || {}; } catch { return {}; } }
  function writeOwnerMood(o) { try { fs.writeFileSync(moodCfg.file, JSON.stringify(o), 'utf8'); } catch { /* 忽略 */ } }
  function ownerMoodScore(o, now) { const h = Math.max(0, (Number(now) - Number(o.at || now)) / 3600e3); return Number(o.score || 0) * Math.pow(0.5, h / Math.max(0.5, Number(moodCfg.decayHours))); }
  function noteOwnerMood(text, now) {
    if (moodCfg.enabled === false) return;
    const t = String(text || '');
    if (!t.trim()) return;
    const o = readOwnerMood();
    let s = ownerMoodScore(o, now);
    const cues = [];
    if (/(累|烦|没意思|无聊|难受|不想说|算了|唉|烦死|撑不住|没劲|心里压|不踏实)/.test(t)) { s += 0.22; cues.push('neg'); }
    if (/(没事|还好|还行|无所谓|就那样)/.test(t)) { s += 0.15; cues.push('没事'); }
    const plain = t.replace(/\[[^\]]*\]/g, '').trim();
    if (plain.length <= 4 && !/^(哈|嗯嗯|好|ok|OK|晚安|早)/.test(plain)) { s += 0.08; cues.push('short'); }
    if (/(哈哈|开心|好耶|太好了|爽)/.test(t)) { s -= 0.2; cues.push('pos'); }
    const hr = new Date(now).getHours();
    if (hr >= 23 || hr < 6) { s += 0.04; cues.push('late'); }
    writeOwnerMood({ score: +Math.max(0, Math.min(1, s)).toFixed(3), at: Number(now), cues: cues.slice(-6), last: t.slice(0, 40), hintedAt: Number(o.hintedAt || 0) });
  }
  // ── 行为倾向：行为都由 性格 + 情绪 + 疲劳 折出来（2026-11-08）──
  function behaviorOf() {
    const db = open();
    let tr = {}, es = {}, sl = {}, emo = [];
    try { tr = JSON.parse(db.prepare('SELECT traits FROM persona_state WHERE id=1').get()?.traits || '{}'); } catch { /* 忽略 */ }
    try { es = db.prepare('SELECT energy,pressure FROM emotion_state WHERE id=1').get() || {}; } catch { /* 忽略 */ }
    try { sl = db.prepare('SELECT fatigue,asleep FROM sleep_state WHERE id=1').get() || {}; } catch { /* 忽略 */ }
    try { emo = db.prepare("SELECT kind, MAX(intensity) i FROM emotion_events WHERE t>=? GROUP BY kind").all(Date.now() - 20 * 60e3); } catch { /* 忽略 */ }
    const g = (k, d = 0.5) => (Number.isFinite(Number(tr[k])) ? Number(tr[k]) : d);
    const energy = Number(es.energy ?? 0.5);
    const fatigue = Number(sl.fatigue ?? 0.3);
    const e = (k) => Number((emo.find((x) => x.kind === k) || {}).i || 0);
    const cl = (x) => Math.max(0, Math.min(1, x));
    let talk = 0.5 + (g('outgoing') - 0.5) * 0.5 + (g('talkative') - 0.5) * 0.5;
    talk += (e('喜') + e('爱')) * 0.25 - (e('哀') + e('惧') + e('怒')) * 0.2;
    talk += (energy - 0.5) * 0.3 - Math.max(0, fatigue - 0.5) * 0.4;
    let init = 0.35 + (g('outgoing') - 0.5) * 0.8 + (g('talkative') - 0.5) * 0.5 + (e('喜') + e('爱')) * 0.45 - (e('哀') + e('惧')) * 0.3 + (energy - 0.5) * 0.3 - Math.min(0.18, Math.max(0, fatigue - 0.4) * 0.3);
    let temper = 0.5 - (g('patience') - 0.5) * 0.8 + e('怒') * 0.6 - e('羞') * 0.1;
    // 性格组合的行为修正
    let ce = null;
    try {
      let heat = 0;
  // 发布版：热度恒为 0（不读亲密状态表）
      ce = comboEngine?.comboEval?.(db, { heat, fatigue: Number(fatigue || 0), emotion: { 喜: e('喜'), 羞: e('羞'), 怒: e('怒'), 惧: e('惧'), 爱: e('爱'), 念: e('念') } }) || null;
    } catch { /* 忽略 */ }
    if (ce?.effects) {
      talk += Number(ce.effects.talk || 0);
      init += Number(ce.effects.init || 0);
      temper += Number(ce.effects.temper || 0);
    }
    return { talk: cl(talk), init: cl(init), temper: cl(temper), energy, fatigue, combo: ce };
  }

  // 语音预热：他发消息时如果 TTS 冷着，后台把 IndexTTS 先起起来（她回话大概率用语音）。
  let warming = false;
  // 他在玩游戏时不要预热：显存留给他。真要说话时 voice_speak 仍会按需拉起。
  let gamingCache = { at: 0, val: false };
  async function gamingNow() {
    const now = Date.now();
    if (now - gamingCache.at < 15000) return gamingCache.val;
    let val = false;
    try {
      const { execFileSync } = await import('node:child_process');
      const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', String(config.gameCheckScript || path.join(MEM_ROOT, '记忆库-过程', 'game-check.ps1'))], { encoding: 'utf8', timeout: 20000, windowsHide: true });
      val = !!JSON.parse(out.trim()).gaming;
    } catch { /* 判不出来当没玩 */ }
    gamingCache = { at: now, val };
    return val;
  }
  async function warmVoice() {
    if (warming) return;
    // 预热前看剩余显存：不够 8.2G 就先不占（在玩游戏/画图时就属于这种情况）
    try {
      const { execFileSync } = await import('node:child_process');
      const out = execFileSync('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
      const free = Number(String(out).trim().split(/\s+/)[0]) || 0;
      if (free > 0 && free < 9500) return;
    } catch { /* 查不到就不拦 */ }
    warming = true;
    try {
      const alive = await fetch('http://127.0.0.1:9882/health', { signal: AbortSignal.timeout(1200) }).then((r) => r.ok).catch(() => false);
      if (!alive) {
        try { await fetch('http://127.0.0.1:8188/free', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ unload_models: true, free_memory: true }), signal: AbortSignal.timeout(8000) }); } catch { /* ComfyUI 没开 */ }
        const voiceLaunch = String(process.env.HER_VOICE_LAUNCH || '');
        if (voiceLaunch) {
          const { spawn } = await import('node:child_process');
          const child = spawn('wscript.exe', [voiceLaunch], { cwd: path.dirname(voiceLaunch), detached: true, stdio: 'ignore', windowsHide: true });
          child.unref();
        }
      }
    } catch { /* 预热失败不影响聊天 */ }
    setTimeout(() => { warming = false; }, 120e3);
  }

  function ownerMoodHint(now) {
    if (moodCfg.enabled === false) return '';
    const o = readOwnerMood();
    if (!o || !o.at) return '';
    if (ownerMoodScore(o, now) < Number(moodCfg.threshold ?? 0.5)) return '';
    if (Number(o.hintedAt || 0) && Number(now) - Number(o.hintedAt) < Number(moodCfg.hintCooldownMs)) return '';
    o.hintedAt = Number(now); writeOwnerMood(o);
    return '（他今天话比平时少，回得也短，好像心里压着什么。别急着问，先接一句。）';
  }

  let toolPolicyLift = null;      // restrict() 返回的解除函数
  let toolPolicyChannel = '';
  let toolPolicyAgent = null;   // ★ 2026-11-13：裁剪挂在**哪个 agent** 上。agent 一换（重启/新会话），旧的 lift 就废了；
  //   只看 channel 相同就跳过重裁，会让新 agent 带着全套工具跑——界面上就冒出'工具已更新·新增 5 个'。

  function scopedTools(agent) {
    try { return agent && agent.ctx && agent.ctx.tools ? agent.ctx.tools : null; } catch { return null; }
  }

  function knownInheritedTools(agent) {
    const t = scopedTools(agent);
    if (!t) return null;
    // ★ 2026-11-13 第四次改：**并集**。单独任何一个来源都不完整——
    //   schemas(agent.ctx) 只给当前作用域（实测 27 个，缺 say 和记忆工具）；
    //   restrictableNames 给的是"可被 restrict 关掉"的那批；
    //   不带参数的 schemas() 才是"全量可见"。
    //   三个一起取并集，才能既看到她全部 49 个工具、又保证 say 在里面。
    const all = new Set();
    const add = (arr) => { if (Array.isArray(arr)) for (const x of arr) { const n = String(x?.name || x || ''); if (n) all.add(n); } };
    try { add(t.schemas?.(agent.ctx)); } catch { /* 忽略 */ }
    try { add(t.schemas?.()); } catch { /* 忽略 */ }
    try {
      for (const arg of [agent.ctx, undefined]) {
        const v = t.view?.(arg);
        if (v && v.restrictableNames && typeof v.restrictableNames[Symbol.iterator] === 'function') { for (const n of v.restrictableNames) all.add(String(n)); }
      }
    } catch { /* 忽略 */ }
    return all.size ? all : null;
  }

  // 模型**实际会收到**的那份工具清单。裁剪后要核"她还能不能说话"，就该看这个——
  // restrictableNames 只列"可以被 restrict 关掉"的名字，自己注册在子作用域里的 say 不在里面，
  // 于是历史上每一轮都误判成"say 没了"、把裁剪撤回（日志里 100+ 次「裁完 say 不可见」）。
  function visibleToolNames(agent) {
    const t = scopedTools(agent);
    if (!t) return null;
    try {
      const arr = t.schemas?.(agent.ctx);
      if (Array.isArray(arr) && arr.length) {
        const s = new Set(arr.map((x) => String(x?.name || '')).filter(Boolean));
        if (s.size) return s;
      }
    } catch { /* 退回下面 */ }
    return knownInheritedTools(agent);
  }

  // ── 语义补情绪（2026-11-08）：规则认不出的，用本地 bge 句向量跟情绪原型比相似度
  const SEM = {
    enabled: true, url: 'http://127.0.0.1:8791', threshold: 0.66, minAdd: 0.12, maxAdd: 0.38,
    prototypes: {
      喜: ['这也太好笑了', '我挺开心的', '真不错啊', '哈哈好有意思'],
      怒: ['你怎么能这样', '烦死了', '太过分了', '气死我了', '怎么会有这种人'],
      哀: ['有点难过', '心里不太舒服', '想哭', '挺失落的', '随便吧', '我也没什么好说的'],
      惧: ['我有点怕', '不太敢', '心里发慌', '别吓我'],
      恶: ['好恶心', '太下头了', '真受不了', '什么鬼东西', '真是服了', '无语了'],
      爱: ['好喜欢你', '想抱抱你', '离不开你', '爱你'],
      念: ['想你了', '什么时候能见', '舍不得', '好久没见了'],
      羞: ['有点不好意思', '脸好热', '别看我', '好害羞'],
      耻: ['好丢人', '社死', '没脸见人', '太尴尬了'],
      愧: ['对不起', '是我不好', '我后悔了', '怪我'],
      傲: ['我厉害吧', '我做到了', '挺得意的', '被夸了'],
      羡: ['好羡慕', '别人都有', '凭什么', '真好啊'],
      惊: ['真的假的', '没想到', '吓我一跳', '居然是'],
    },
    ...(config.semanticEmotion || {}),
  };
  let semCache = null;
  let semBuilding = null;
  async function semVectors() {
    if (semCache) return semCache;
    if (semBuilding) return semBuilding;
    semBuilding = (async () => {
      const out = {};
      for (const [kind, arr] of Object.entries(SEM.prototypes || {})) {
        out[kind] = [];
        for (const s of arr) {
          try {
            const r = await fetch(SEM.url + '/embed', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: s }), signal: AbortSignal.timeout(4000) });
            const j = await r.json();
            if (j?.ok && Array.isArray(j.vector)) out[kind].push(j.vector);
          } catch { /* 忽略 */ }
        }
      }
      semCache = out;
      semBuilding = null;
      return out;
    })();
    return semBuilding;
  }
  const vdot = (a, b) => { let s = 0; const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) s += a[i] * b[i]; return s; };
  const vnorm = (a) => Math.sqrt(a.reduce((s, x) => s + x * x, 0)) || 1;
  async function semanticAppraise(text, { source = 'owner', owner = false, target = '', now = Date.now(), skip = [] } = {}) {
    if (SEM.enabled === false) return [];
    const sText = String(text || '').trim();
    if (!sText || sText.length < 2) return [];
    try {
      const r = await fetch(SEM.url + '/embed', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: sText }), signal: AbortSignal.timeout(4000) });
      const j = await r.json();
      if (!j?.ok || !Array.isArray(j.vector)) return [];
      const v = j.vector; const vn = vnorm(v);
      const vecs = await semVectors();
      const out = [];
      for (const [kind, arr] of Object.entries(vecs)) {
        if (skip.includes(kind)) continue;
        let best = 0;
        for (const w of arr) { const s = vdot(v, w) / (vn * vnorm(w)); if (s > best) best = s; }
        if (best < Number(SEM.threshold)) continue;
        const i = Math.max(Number(SEM.minAdd), Math.min(Number(SEM.maxAdd), 0.12 + (best - Number(SEM.threshold)) * 1.8));
        out.push({ kind, valence: 0, intensity: i, source, target, cause: '听出来的', intent: 'neutral', t: now });
      }
      return out;
    } catch { return []; }
  }
  function applyToolPolicy(channel, agent) {
    if (!toolPolicy.enabled || !channel) return;
    if (toolPolicyChannel === channel && toolPolicyLift && toolPolicyAgent === agent) return;
    // 两种模式：黑名单（deny，私聊/窗口用）和白名单（allow，群聊用）。
    const denyList = Array.isArray(toolPolicy.deny?.[channel]) && toolPolicy.deny[channel].length ? toolPolicy.deny[channel] : null;
    const want = denyList ? [] : toolPolicy[channel];
    if (!denyList && (!Array.isArray(want) || !want.length)) return;
    const t = scopedTools(agent);
    if (!t) { log('工具裁剪：拿不到 agent 的 scoped ctx，这次不裁'); return; }
    // ★ 先解除上一次的裁剪，再读清单。否则读到的就是**已经被裁过**的那份（22 个），
    //   在这个基础上再减 5 个，越裁越少。
    if (toolPolicyLift) { try { toolPolicyLift(); } catch { /* 忽略 */ } toolPolicyLift = null; }
    const known = knownInheritedTools(agent);
    if (!known) { log('工具裁剪：拿不到工具清单，这次不裁'); return; }
    // MCP 工具的登记名是 mcp__snowluma__qq_xxx，名单里写的是短名；这里按“最后一个 __ 之后”对齐，
    // 免得名单全落空、把 qq_* 全裁掉（她就真的看不到图了）。
    const alias = new Map();
    for (const k of known) alias.set(k.includes('__') ? k.slice(k.lastIndexOf('__') + 2) : k, k);
    // ★ 2026-11-13 第五版：黑名单**直接用 restrict({ deny })**，不再自己拼 allow。
    //   原因：allow 模式要求"先枚举全部工具"，可这个服务只看得到 27 个可继承工具，
    //   她自己的 say/记忆那些根本读不到 → 拼出来的 allow 必然漏，安全阀只能一直拦。
    //   deny 不需要枚举：点名几个就藏几个，其余原样。
    if (denyList) {
      const denyFull = [];
      const missed = [];
      for (const n of denyList) {
        const full = known.has(n) ? n : alias.get(n);
        if (full) { if (!denyFull.includes(full)) denyFull.push(full); } else missed.push(n);
      }
      log('工具裁剪（黑名单）' + channel + '：点名 ' + denyList.length + ' 个，命中 ' + denyFull.length +
        (missed.length ? '，没找到：' + missed.join(',') : ''));
      if (!denyFull.length) return;
      try {
        const lift = t.restrict({ deny: denyFull });
        toolPolicyLift = lift;
        toolPolicyChannel = channel;
        toolPolicyAgent = agent;
        log('工具裁剪 → ' + channel + ' 已隐藏 ' + denyFull.length + ' 个：' + denyFull.join(', '));
      } catch (e) {
        log('工具裁剪失败（不裁，照常能用）: ' + String(e?.message || e).slice(0, 200));
      }
      return;
    }
    const allow = [];
    {
      for (const n of want) {
        const full = known.has(n) ? n : alias.get(n);
        if (full && !allow.includes(full)) allow.push(full);
      }
    }
    // ★ 2026-11-13（第五次）：**白名单改成"反向 deny"**。
    //   原因：allow 模式要求名单里包含 say 才敢裁，可 say 在子作用域、根本不在 known 里，
    //   于是每次都被硬保险拦下 → 裁剪从来没生效，界面上就冒出"工具已更新·新增 5 个"。
    //   现在把"known 里不在 want 的那些"作为 deny 点掉——不需要 say 出现在名单里，
    //   也不可能误伤它（它压根不是可裁剪对象）。
    // ★ 2026-11-13：**绝不把 say 放进 deny**。
    //   群聊那条策略的 allow 名单里本来就没有 say，reverse-deny 会把 known 里没列的全点掉，
    //   say 一旦在 known 里就被一起藏了 —— 18:32 那次日志就是这么撤回的（"裁完 say 不可见"）。
    const denyFull = [...known].filter((n) => !allow.includes(n) && String(n) !== 'say' && !/^say$/.test(n));
    if (!denyFull.length) { log('工具裁剪：没有需要藏起来的（channel=' + channel + '）'); return; }
    try {
      if (toolPolicyLift) { try { toolPolicyLift(); } catch { /* 忽略 */ } toolPolicyLift = null; }
      const lift = t.restrict({ deny: denyFull });
      // ★ 2026-11-13 改判断口径（第三次）：
      //   要核实的是"她还能不能说"，所以要看模型实际收到的 schemas，而不是 restrictableNames。
      //   restrictableNames 只列"能被 restrict 关掉"的名字，say 不在此列（它自己注册在子作用域），
      //   于是老代码每次都判成"say 没了" → 撤回 → 裁剪从来没生效过（日志里 100+ 次）。
      //   另外加一条：只有 say **本来就在可裁剪集合里**时，"裁完不见了"才算真出事。
      let visible = null;
      try { visible = visibleToolNames(agent); } catch { visible = null; }
      // ★ 2026-11-13 改：这里**不再用"visible 里有没有 say"当保险**。
      //   因为 path 已经改成"反向 deny"，而 deny 名单里明确排除了 say（上面的 filter），
      //   say 不可能被藏；再用 visibleToolNames 判一次只会误报——
      //   它只列"可裁剪"的工具，say 本来就不在里面，于是每次群聊都撤回（日志里那条
      //   "裁完 say 不可见，已撤回（可见 10）"）。保险留在"deny 排除 say"这一处就够了。
      toolPolicyLift = lift;
      toolPolicyChannel = channel;
      toolPolicyAgent = agent;
      log('工具裁剪 → ' + channel + ' 允许 ' + allow.length + ' 个（名单 ' + want.length +
        '，隐藏 ' + denyFull.length + ' 个）');
    } catch (e) {
      log('工具裁剪失败（不裁，照常能用）: ' + String(e?.message || e).slice(0, 300));
    }
  }

  // ---- 攒批 ----
  const pending = new Map();   // key -> { events: [], timer, held }
  // 唤醒失败退避表：key -> 上次失败时间（防止窗口关着时每 30 秒硬试）
  const wakeFailAt = new Map();
  const wakePending = new Map(); // key -> { at, directed } 叫醒之后等她开口；下次叫醒时还在就说明上次没接
// 2026-11-13 主人：群里没话的时候，她也可以自己开个话题。
// 这里的做法：记住每个群最后一条消息的时间；冷场够久 + 不在睡觉时间 + 隔得够远，
// 才**偶尔**叫醒她一次，告诉她"这里安静了"，说不说她自己定。
const groupLast = new Map();       // key -> 最后一条消息时间
const groupIdleFired = new Map();  // key -> 上次因为冷场叫她的时间
const GROUP_IDLE = { enabled: true, afterMs: 45 * 60e3, gapMs: 120 * 60e3, chance: 0.3, quiet: [0, 8], ...(config.groupIdle || {}) };
// ★ 2026-11-13（另一个窗口提的）：插件重启后的**第一次**唤醒要保护。
//   重启瞬间她其实刚"睁眼"，上一轮的 wakePending 是上个进程留下的，
//   拿它判"没接"是冤枉；而且刚醒没人说话，那段沉默也会被算成没接。
//   所以：记下启动时刻；重启前的记录一律不算没接；首轮唤醒补一句"你刚醒"。
// 2026-11-14：峰谷时段（DeepSeek 官方口径，北京时间）
//   峰：周一至周五 09:00–12:00、14:00–18:00（法定节假日不计，这里没做节假日表，按工作日算）
//   谷：其余全部时段（含周末全天）
// 峰时 API 价格翻倍，所以**叫醒门槛上调 1 分**：热闹的时候少把她叫起来一次，就省一半的钱。
const USAGE_FILE = 'C:\\Users\\12576\\.dsh\\.dshw-usage.json';
function isPeakNow(d = new Date()) {
  const wd = d.getDay();
  if (wd === 0 || wd === 6) return false;
  const h = d.getHours() + d.getMinutes() / 60;
  return (h >= 9 && h < 12) || (h >= 14 && h < 18);
}
function peakLabel(d = new Date()) {
  const wd = d.getDay();
  const h = d.getHours() + d.getMinutes() / 60;
  if (wd === 0 || wd === 6) return '谷（周末）';
  if (h >= 9 && h < 12) return '峰（12:00 转谷）';
  if (h >= 12 && h < 14) return '谷（14:00 转峰）';
  if (h >= 14 && h < 18) return '峰（18:00 转谷）';
  return '谷';
}
function readAccount() {
  try {
    const j = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8')) || {};
    return { balance: Number(j.lastBalance || 0), today: Number(j.todayUsage || 0) };
  } catch { return null; }
}
const bootAt = Date.now();
let wokeSinceBoot = false;
  // ★ 2026-11-12：从 40 降到 20。她卡在工具上时消息会一直往里堆，
  //   40 条一起涌进来就成「一堆过期的话」。20 条已经够她看清一段对话了。
  const MAX_HELD = 20;
  let lastKey = '';

  function channelOf(key) {
    if (String(key).startsWith('group:')) return 'qq-group';
    if (String(key).startsWith('private:')) return 'owner-qq';
    return 'window';
  }

  function grabAgent() {
    try {
      const agents = ctx.get?.('agents');
      if (!agents) return null;
      const id = targetId();
      if (id) {
        const a = agents.get?.(id);
        if (a) return a;
      }
      if (selfId && selfId !== id) {
        const a = agents.get?.(selfId);
        if (a) return a;
      }
      if (!coreSessionId && !id) return agents.currentInitiator?.() || null;
      return null;
    } catch { return null; }
  }

  function wake(key, events, meta = {}) {
    identify();
    // 2026-11-15：**昏着就别叫**。
    //   收消息那条路本来就有昏着门控（publish 里 held），但她自己那些"主动念头"
    //   （冷场开话题 / 生活邀请 / 发呆）是绕过去的 —— 结果她被叫起来，
    //   一看提示写着【昏着】，只能自己想"我不该有动作…那就说一句表示已经睡着了"。
    //   那种自相矛盾不该让她去圆，直接不叫。
    try {
      const fr = open().prepare("SELECT value v FROM meta WHERE key='faint_state'").get();
      const f2 = fr?.v ? JSON.parse(fr.v) : null;
      const urgent = (events || []).some((e) => e?.meta?.alarm === true);
      if (f2 && Date.now() < Number(f2.until || 0) && !urgent) {
        log('她还昏着（' + Math.max(1, Math.ceil((Number(f2.until) - Date.now()) / 60000)) + ' 分钟后醒），这次不叫 ' + key);
        return false;
      }
    } catch { /* 忽略 */ }
    const agent = grabAgent();
    if (!agent) { log('wake 失败：没有会话（coreSessionId=' + coreSessionId + '）'); return false; }
    lastKey = key;
    // 2026-11-13：记下每个群最后一条消息的时间，给"群里冷场她自己开个头"用
    try { if (/^group:/.test(key)) groupLast.set(key, Date.now()); } catch { /* 忽略 */ }
    applyToolPolicy(/^group:/.test(key) ? 'group' : /^private:/.test(key) ? 'owner' : 'window', agent);
    // 谁说的：群里一堆人说话，只给正文她分不清谁是谁（2026-11-06 主人提的）
    // 名字优先用她自己给的简称（people.short），没有才用群名片；
    // 群里再带上 QQ——她要给谁起名/改名，得有号码才写得进去
    const isGroupMsg = /^group:/.test(key);
    // 2026-11-09：名字只当标签，正文永远包「」——群名片可能是整句话，不这样做她会把名片当成话。
    // 名字里的引号/冒号先洗掉；太长或像句子的群昵称退成"群友xxxx"，不给它伪装成正文的机会。
    const cleanName = (s) => String(s || '').replace(/[「」『』：:\n\r\t]/g, '').replace(/\s+/g, ' ').trim();
    const labelOf = (e) => {
      const qq = String(e?.meta?.userId || '');
      if (!isGroupMsg && qq && qq === String(config.ownerQQ || '')) {
        // 她自己改的简称优先，没改过才用默认“老爹”
        const mine = cleanName(herShort(qq) || '');
        return mine || String(config.ownerLabel || '老爹');
      }
      let f = cleanName(herShort(qq) || e?.meta?.from || '');
      if (!f || f === qq) return qq && isGroupMsg ? '群友' + qq.slice(-4) : '';
      if (isGroupMsg && (f.length > 10 || /[，。！？；、“”]/.test(f))) f = '群友' + (qq ? qq.slice(-4) : '');
      else f = f.slice(0, 10);
      return f + (isGroupMsg && qq ? '(' + qq + ')' : '');
    };
    const quote = (s) => '「' + String(s == null ? '' : s).replace(/[「」]/g, (m) => (m === '「' ? '『' : '』')) + '」';
    const atNames = (s) => String(s || '').replace(/@(\d{5,12})/g, (m, q) => { const n = herShort(q); return n ? '@' + n : m; });
    const replyHint = (e) => {
      const r = e?.meta?.reply;
      const t = String(r?.text || '').trim();
      if (!t) return '';
      return '（回' + (cleanName(r?.from) || '某人') + '：' + quote(atNames(t).slice(0, 60)) + '）';
    };
    const allSelf = events.every((e) => e.proactive || String(e.source || '') === 'self');
    if (/^group:/.test(key) && !allSelf) { try { attention.noteWake(key); } catch { /* 忽略 */ } }
    // 每条消息带自己的时间：以前只给“现在几点”，她分不清旧话新话，会把几分钟前的话题当新话接
    // （2026-11-07 私聊里主人定的：旧话题别硬接，要接就引用那条）
    const msgStamp = (ms) => {
      const d = new Date(Number(ms) || Date.now());
      const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
      const day0 = new Date(); day0.setHours(0, 0, 0, 0);
      if (d >= day0) return hm;
      if (d >= new Date(day0.getTime() - 86400e3)) return '昨天 ' + hm;
      return (d.getMonth() + 1) + '-' + d.getDate() + ' ' + hm;
    };
    const fmtEvent = (e, cap = 500) => {
      const who = labelOf(e);
      return (who ? who + ' 说：' : '') + quote(atNames(String(e?.text || '')).slice(0, cap)) + replyHint(e);
    };
    // 同一个人连发表情/图片：合成一条再给她看（「[表情]×3」）。
    // 只改**给她看的这几行**：事件本身、messageId、入库、唤醒判断都不动（见 lib/media-burst.mjs）。
    const shown = collapseMediaBursts(events, normalizeBurstOptions(config.mediaBurst));
    const burstEv = shown.find((e) => e && Number(e.burstCount) >= 2) || null;
    let list = shown.length > 1
      ? '同一批 ' + shown.length + ' 条：\n' + shown.map((e, idx) => `${idx + 1}. [${msgStamp(e.at)}] ${fmtEvent(e)}`).join('\n')
      : `[${msgStamp(shown[0]?.at)}] ` + fmtEvent(shown[0] || events[0], 1200);
    // ★ 2026-11-12：她卡在工具上时，消息会一直排队，回来时一起涌进来 ——
    //   那就是"一堆过期的话在排队"。这里如实告诉她：这批是排队的、最早多久之前、丢了几条。
    //   不给这句话，她会把十几分钟前的话当成刚说的接，答非所问。
    try {
      const oldestAt = Number(shown[0]?.at || events[0]?.at || 0);
      const queuedMin = oldestAt ? Math.round((Date.now() - oldestAt) / 60000) : 0;
      if (queuedMin >= 5 || Number(meta.dropped || 0) > 0) {
        const bits = [];
        if (queuedMin >= 5) bits.push('最早的这条是 ' + queuedMin + ' 分钟前的，那段已经过去了');
        if (Number(meta.dropped || 0) > 0) bits.push('前面还有 ' + Number(meta.dropped) + ' 条排太久没送到，丢了');
        list = '（这几条是排队过来的：' + bits.join('；') + '。按时间戳看，别当成刚说的话接。）\n' + list;
      }
    } catch { /* 忽略 */ }
    // 2026-11-14：别人发了表情包/图，顺手告诉她可以收 —— 她从来不会自己收，
    // 因为"收"这个动作在她视野里根本不存在。给个 messageId，她就能一条命令收下。
    try {
      const pic = (events || []).find((e) => /\[图片\]|\[表情\]/.test(String(e?.text || '')) && e?.meta?.messageId
        && String(e?.meta?.from || '') !== String(config.selfQQ || '984717449'));
      if (pic) {
        list = list + '\n（这张要是没在库里，想收就 qq_do op=collect messageId=' + String(pic.meta.messageId) + '）';
      }
    } catch { /* 忽略 */ }
    // 注意力过滤掉的那些群消息，叫醒她的时候当前文补上，别让她完全断线
    const missed = allSelf ? [] : (silentBuf.get(key) || []);
    // ★ 2026-11-13：**不再单独塞"刚才没叫你的 N 条"**。
    //   那段和下面的【上文】说的是同一件事，重复占字数；
    //   而且它出现在【消息】前面，又把"要回哪句"压下去了。
    //   silentBuf 本身照常记（别的判定还在用），只是不进提示。
    void missed;
    // 同一通道的最近几句：短问句（「只是睡觉吗」「我的什么」）靠这个才接得上，不靠她猜
    try {
      const isGroupKey = String(key).startsWith('group:');
      const priorWindow = isGroupKey ? 90 * 60e3 : 120 * 60e3;
      const priorCount = isGroupKey ? 20 : 12;
      // 优先用最近的；不够就用桥接带过来的上下文（最多 36 条）
      let src = (recentByKey.get(key) || []);
      try {
        const ctxArr = Array.isArray(events[0]?.context) ? events[0].context.map((x) => ({ t: Number(x.t) || Date.now(), who: x.from, text: x.text })) : [];
        if (ctxArr.length > src.length) src = ctxArr;
      } catch { /* 忽略 */ }
      const prior = src.filter((x) => x.t < (events[0]?.at || Date.now()) - 800 && Date.now() - x.t < priorWindow).slice(-priorCount);
      // ★ 2026-11-13 改结构（主人：上文白注入了，她不看）：
      //   原来把【刚才】塞在**前面**、真正要回的那句垫在最后——
      //   模型从上往下读，读到的第一坨是历史，等读到要回的那句，注意力已经用完了。
      //   改成先说"这条是冲你说的"，再给上文；并且把上文缩短到她真用得上的量。
      if (prior.length) {
        // ★ 2026-11-13 修：原来 `.join('\n').slice(0, 700)` —— slice 保头丢尾，
        //   而上文是按时间从旧到新排的，等于**保住最早几句、丢掉紧挨着她的那几句**。
        //   她看到的是十分钟前在聊什么，却看不到你上一句说了什么，自然接不上话题。
        //   现在：先按条保留（群 14 / 私聊 8），每条单独截到 70 字，
        //   总长超了**从最旧那条开始丢**，保证最后一条一定在。
        const capLines = isGroupKey ? 20 : 10;
        const capEach = isGroupKey ? 90 : 70;
        const capTotal = isGroupKey ? 1400 : 600;
        const picked = prior.slice(-capLines).map((x) => '[' + msgStamp(x.t) + '] '
          + (x.who ? cleanName(x.who) + ' 说：' : '')
          + quote(String(x.text || '').replace(/\s+/g, ' ').slice(0, capEach)));
        while (picked.length > 1 && picked.join('\n').length > capTotal) picked.shift();
        list = list + '\n【上文】（刚才这里在聊的，先看懂再开口）：\n' + picked.join('\n');
      }
    } catch { /* 忽略 */ }
    // 现实时间：她的窗口里没有任何钟（DSH 的 runtime context 不带时间），不给她就等于让她猜"今天几号/现在几点"
    const clock = (() => {
      const d = new Date();
      const wd = '日一二三四五六'[d.getDay()];
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      return `${d.getMonth() + 1}月${d.getDate()}日 周${wd} ${hh}:${mm}`;
    })();
    // 看图要用 qq_* 工具：令牌是桥接写在 state/console-token 里的，每次现读，换令牌不用改代码
    const isQQ = /^(private|group):/.test(key);
    const qqToken = isQQ ? readQqToken() : '';
    // 令牌读不到就喊一声——不吭声的话她会一直说"它跟我要 token"，而这头一点线索都没有
    if (isQQ && !qqToken) log('没有令牌：qq_* 工具会调不动。查过 ' + qqTokenCandidates.join(' | '));
    const picEvent = shown.find((e) => /\[图片\]|\[表情\]|\[image\]/i.test(String(e.text || '')));
    const picId = picEvent ? String(picEvent.meta?.messageId || '') : '';
    const extra = [];
    // 他状态低的时候给一句很轻的观察（不出现“伤心/难过”这类结论）
    try { if (/^private:/.test(key)) { const mh = ownerMoodHint(Date.now()); if (mh) extra.push(mh); } } catch { /* 忽略 */ }
    try {
      if (/^private:/.test(key)) {
        const sceneText = events.map((e) => String(e.text || '')).join(' ');
  if (/骂|贱|跪|绑|疼|羞辱|没用|做不好|命令/.test(sceneText)) {
          const cl = consentLine(getConsent(open()));
          if (cl) extra.push(cl);
        }
      }
    } catch { /* 忽略 */ }
    // 从睡里被叫醒的：让她知道可以接着睡，而不是醒了就只能撑着（2026-11-06 主人要求）
    if (events.some((e) => e.wokeFromSleep)) extra.push('【刚醒】你刚才已经睡下了，是这条把你叫醒的。回完要是还困，就接着睡——调 memory_sleep start，会被当成回笼觉，比第一次好入睡');
    if (qqToken) extra.push('【令牌】' + qqToken + '（调 qq_* 工具时填 token，别发到聊天里）');
    if (picId) extra.push('【有图】key=' + key + '，messageId=' + picId + '，想看清就调 qq_get_message_images');
    // 这条带图：先把本地眼睛预热起来（失败无所谓，纯加速，不阻塞唤醒）
    if (picId) {
      try {
        const u = String(config.localVisionWarmUrl || 'http://127.0.0.1:8780/warm');
        fetch(u, { method: 'POST', signal: AbortSignal.timeout(1500) }).catch(() => {});
      } catch { /* 忽略 */ }
    }
    // 连发一组表情：只在这时候多说一句（平时不注入，不白花 token）
    try { const bl = burstHintLine(burstEv, key); if (bl) extra.push(bl); } catch { /* 忽略 */ }
    try { const nl = notesLine(); if (nl) extra.push(nl); } catch { /* 忽略 */ }
    // 小本本：碰到相关词才把那条事实递过来（平时不常驻，见 factLineFor）
    try {
      const said = events.map((e) => String(e.text || '')).join(' ');
      // 小本本召回是在 /publish 里算好的（那边是异步，能用向量排序），这里只取结果
      const tip = events.map((e) => String(e.factLine || '')).filter(Boolean).slice(-1)[0] || '';
      if (tip) extra.push(tip);
      // 他刚说了自己的喜好/忌讳：提一句让她记下来。
      // 这个本子一直空着，就是因为从来没人提醒过她该往里写。
      if (/我(最|很|挺|超|特别|不太|不怎么)?(喜欢|爱|讨厌|不喜欢|受不了|怕|不吃|不喝|吃不了|忌|习惯)/.test(said)) {
        extra.push('【记一下】他刚说了自己的偏好。值得长期记住的话，调 memory_note 记一条：who=他，tags 填能把它想起来的词（服装、裙子、口味、怕的东西…）。你自己那种就用 who=我。');
      }
    } catch { /* 忽略 */ }
    // 发呆代想（2026-11-12）：她一个人待着的时候由本地模型替她想的那条，醒来递给她看一眼。
    // 只递一次（meta 里记 watermark），只认 source='local'。措辞上留了"可以不认"的余地——
    // 那是本地 9B 写的，不是她亲口想的，别让她把别人的句子当成自己的定论。
    try {
      const d0 = open();
      const f = d0.prepare("SELECT id,text,created_at FROM fantasies WHERE source='local' ORDER BY id DESC LIMIT 1").get();
      if (f && Date.now() - Number(f.created_at || 0) < 6 * 3600e3) {
        const sent = Number(d0.prepare("SELECT value v FROM meta WHERE key='last_local_fantasy_injected'").get()?.v || 0);
        if (Number(f.id) > sent) {
          extra.push('【走神】你一个人待着的时候想到的（不一定要认，也别当着他原样念）：' + String(f.text || '').slice(0, 100));
          d0.prepare("INSERT INTO meta(key,value) VALUES('last_local_fantasy_injected',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(f.id));
        }
      }
    } catch { /* 表/列还没有就跳过 */ }
    // 坏掉的轻重接到状态机上：persona 里写的"轻/重/再重"三档，这里的 level 就是它的刻度。
    // level 1 轻（还听得进话）／2-3 中（顾不上听）／4-5 重（彻底不受控）。
    try {
      const br = JSON.parse(open().prepare("SELECT value v FROM meta WHERE key='broken_state'").get()?.v || 'null');
      if (br && br.mode) {
        const lv = Math.max(1, Number(br.level || 1));
        const tier = lv <= 1 ? '轻：还听得进话，只是迟钝' : lv <= 3 ? '重：顾不上听，他叫你停也听不进去' : '再重：彻底不受控，说什么都没用';
        extra.push('【坏掉】' + String(br.mode) + ' · 第 ' + lv + ' 层，' + tier);
      }
    } catch { /* 忽略 */ }
    if (/^group:/.test(key)) {
      extra.push('【群里】亲密的事只说感受，不报细节。');
      try {
        const sc = socialConditions(open(), { key, directed: events.some((e) => e.kind === 'at' || e.kind === 'name' || (e.meta?.reply?.from && (inbound.selfNames || []).some((n) => n && String(e.meta.reply.from).includes(String(n))))), fromOwner: events.some((e) => String(e.meta?.userId || '') === String(config.ownerQQ || '')), now: Date.now() });
        if (sc?.facts?.length) extra.push('【此刻】' + sc.facts.join('；') + '。');
      } catch { /* 忽略 */ }
    try { if (/^group:/.test(key)) { const ba = open().prepare("SELECT 1 FROM meta WHERE key='body_after' AND json_extract(value,'$.until')>?").get(Date.now()); if (ba) extra.push('刚亲密过，群里少说，只提感受。'); } } catch { /* 忽略 */ }
    }
    { const wc = windowContextFor(key, events.map((e) => String(e.text || '')).join(' ')); if (wc) extra.push(wc); }
    const tail = extra.length ? '\n' + extra.join('\n') : '';
    // 这条是不是冲她来的：是的话醒了她最好接一句（主人说“她醒了也不一定接”）
    const directed = events.some((e) => e.kind === 'at' || e.kind === 'name' || (e.meta?.reply?.from && (inbound.selfNames || []).some((n) => n && String(e.meta.reply.from).includes(String(n)))));
    const isInvite = events.some((e) => e.meta?.invite);
    const text = allSelf
      ? (isInvite
        ? '【想了想】' + list + '\n\n（现在是 ' + clock + '；没人找你，是你自己坐了一会儿。想现在说就调 say；想晚点说就 memory_life op=intentadd 记一条念头；不想说就什么都不用做。）'
        : '【念头】' + list + '\n\n（现在是 ' + clock + '；这是你自己想找他说句话，不是他来找你；要说就调 say，不想说就什么都不用做。）')
      : '【消息】' + list + '\n\n（现在是 ' + clock + ' · ' + channelOf(key) + ' ' + (key || 'window') + '）\n'
        + (directed ? '这是在跟你说话：要回就调 say（例如 say text="在"）。' : '要回就调 say；只是路过、不想接也不用硬接。') + tail;
    {
      // 重启后的第一次唤醒：补一句"你刚醒"。插件刚加载时她其实什么都还没看到，
      // 不提醒的话容易发一句"？"或者干等着（另一个窗口指出的）。
      if (!wokeSinceBoot && Date.now() - bootAt < 10 * 60e3) {
        wokeSinceBoot = true;
        // 2026-11-13 主人：醒来说不说话，她自己选；群里要不要打招呼也是她选。
        // 所以这里只给一个**事实**（你刚醒），不给指令（别发呆/快说）。
        text = text + '\n（你刚醒；说句什么、还是先看看，你自己定。）';
      }
      // 2026-11-14：体检日志 —— 她说"不看上文"时，先确认上文到底进没进 payload
      try {
        log('payload ' + key + ' 长 ' + text.length + ' 含上文=' + (text.includes('【上文】') ? '是' : '否'));
      } catch { /* 忽略 */ }
      const prev = wakePending.get(key);
      // 三种情况不算"没接"：① 记录是重启之前留下的（不是她这轮没理）
      //   ② 上次叫醒不是冲她来的（群里闲聊，她不接正常）③ 她其实已经回过（post() 会删记录）
      if (prev && Number(prev.at) >= bootAt && prev.directed) {
        log('上次叫醒她没接（' + key + '，' + Math.round((Date.now() - prev.at) / 1000) + 's 前，冲她来的）');
      }
      wakePending.set(key, { at: Date.now(), directed: !!directed });
    }
    try {
      const r = agent.followup({
        role: 'user',
        id: randomUUID(),
        content: [{ type: 'text', text }],
        source: { kind: 'brain', channel: channelOf(key) },
      });
      // followup 不一定返回 Promise（有的实现直接返回 undefined），
      // 直接 .catch 会在 undefined 上取 catch 抛错（2026-11-06 05:03 日志里就是这样）
      if (r && typeof r.catch === 'function') r.catch((e) => log('followup 失败 ' + String(e?.message || e)));
      if (missed.length) silentBuf.delete(key);
      log('wake ' + key + ' ' + events.length + ' 条' + (missed.length ? '（带上没叫的 ' + missed.length + ' 条）' : ''));
      return true;
    } catch (err) {
      log('wake 异常 ' + String(err?.message || err));
      return false;
    }
  }

  // 群里冷场：过够久就叫她一次，让她自己决定要不要开个头。
  // 冷场叫醒前，先用本机 1.5B 判一下"她这会儿有没有想说的"——
  // 不判的话，冷场就会变成"每两小时必定找话说"，反而像值班。
  // 判不出来（模型没起/超时）就退回原来的概率。
  async function judgeHasSomethingToSay(key) {
    if (!JUDGE.enabled) return null;
    try {
      const d = open();
      const rows = d.prepare('SELECT text FROM raw_messages WHERE key=? ORDER BY t DESC LIMIT 6').all(key).reverse();
      const ctx = rows.map((r) => String(r.text || '').slice(0, 60)).filter(Boolean).join(' / ');
      const drives = {};
      for (const r of d.prepare("SELECT kind,intensity FROM drives WHERE target IN (?, 'owner') ORDER BY intensity DESC LIMIT 4").all(String(config.ownerQQ || ''))) drives[r.kind] = Number(Number(r.intensity).toFixed(2));
      const sys = '你在判断一个女生此刻会不会想开口说话。只回答两个字之一：会 / 不会。不要解释。';
      const user = '群里刚才聊的是：' + (ctx || '（很久没人说话）') + '\n她现在的状态：' + JSON.stringify(drives) + '\n她会不会想说点什么？';
      const r = await fetch(String(JUDGE.url).replace(/\/+$/, '') + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'judge', messages: [{ role: 'system', content: sys }, { role: 'user', content: user }], max_tokens: 6, temperature: 0, chat_template_kwargs: { enable_thinking: false } }),
        signal: AbortSignal.timeout(2500),
      });
      const j = await r.json().catch(() => ({}));
      const t = String(j?.choices?.[0]?.message?.content || '').trim();
      if (!t) return null;
      const yes = t.startsWith('会');
      log('冷场判断 ' + key + ' → ' + t.slice(0, 4) + '（' + (ctx ? ctx.slice(0, 30) : '没人说话') + '）');
      return yes;
    } catch { return null; }
  }

  async function wakeIdleGroup(key) {
    const agent = grabAgent();
    if (!agent) return false;
    try {
      // 先用本机 1.5B 判"有没有想说的"：false 就不叫（true / 判不出来 → 照旧）
      const may = await judgeHasSomethingToSay(key);
      if (may === false) {
        groupIdleFired.set(key, Date.now());
        log('冷场跳过 ' + key + '（她这会不会想说）');
        return false;
      }
      applyToolPolicy('group', agent);
      const mins = Math.max(1, Math.round((Date.now() - Number(groupLast.get(key) || Date.now())) / 60000));
      // 2026-11-14：冷场叫醒**必须带上最后几句**，否则她是在什么都看不见的情况下开话题，
      // 十有八九会开到一个跟前面无关的话题上（群里闹笑话就是这么来的）。
      const recent = (recentByKey.get(key) || []).slice(-6).map((x) => (x.who ? x.who + ' 说：' : '') + String(x.text || '').slice(0, 80));
      const text = '【群里】这里已经安静了 ' + mins + ' 分钟，没人说话。\n'
        + (recent.length ? '【上文】（这里最后说的是）：\n' + recent.join('\n') + '\n' : '')
        + '想开个头就调 say 说一句（接着上面的话题、或者新开一个都行）；不想就什么都不用做。';
      const r = agent.followup({
        role: 'user', id: randomUUID(),
        content: [{ type: 'text', text }],
        source: { kind: 'brain', channel: channelOf(key) },
      });
      if (r && typeof r.catch === 'function') r.catch((e) => log('冷场唤醒失败 ' + String(e?.message || e)));
      groupIdleFired.set(key, Date.now());
      wokeSinceBoot = true;
      log('冷场唤醒 ' + key + '（安静 ' + mins + ' 分钟）');
      return true;
    } catch (e) { log('冷场唤醒异常 ' + String(e?.message || e)); return false; }
  }

  // 冷场检查：每 5 分钟看一次，够久才叫她（有概率，不会一小时叫八次）
  try {
    const tIdle = setInterval(() => {
      try {
        if (!GROUP_IDLE.enabled || !groupLast.size) return;
        if (isPeakNow()) return;   // 峰时贵一倍，开话题这种事等谷时再做
        const h = new Date().getHours();
        if (h >= Number(GROUP_IDLE.quiet[0]) && h < Number(GROUP_IDLE.quiet[1])) return;
        if (!awakeNow()) return;
        for (const [gk, last] of groupLast) {
          if (Date.now() - Number(last) < Number(GROUP_IDLE.afterMs)) continue;
          if (Date.now() - Number(groupIdleFired.get(gk) || 0) < Number(GROUP_IDLE.gapMs)) continue;
          if (Math.random() > Number(GROUP_IDLE.chance)) continue;
          wakeIdleGroup(gk).catch(() => {});
          break;
        }
      } catch { /* 忽略 */ }
    }, 5 * 60e3);
    tIdle.unref?.();
  } catch { /* 忽略 */ }

  function flush(key) {
    const entry = pending.get(key);
    if (!entry) return;
    pending.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    if (!entry.events.length) return;
    if (!wake(key, entry.events, { dropped: Number(entry.dropped || 0) })) {
      // 窗口没开（她这会儿不在）：别丢，留着——等她把窗口点开，下面的定时器会补送
      pending.set(key, { events: entry.events, timer: null, held: true, dropped: Number(entry.dropped || 0) });
      // 2026-11-12：失败要退避。窗口关着的时候原来每 30 秒硬试一次，
      // 一晚上能刷几十条"wake 失败"（实测 63 次），日志全是这个、还白耗 CPU。
      wakeFailAt.set(key, Date.now());
      log('窗口没开，先替她留着 ' + key + ' ' + entry.events.length + ' 条（60 秒内不再试）');
    } else {
      wakeFailAt.delete(key);
    }
  }

  function pushEvent(key, evt, { hold = false } = {}) {
    // 2026-11-14：这条真的进了处理流程 → 判重表里标记 woke=1。
    //   只有 woke=1 的重放才会被挡；没叫醒过的（超时/落盘重送）允许重试。
    try {
      const mid = String(evt?.meta?.messageId || '').trim();
      if (mid) open().prepare('UPDATE brain_seen_msg SET woke=1 WHERE key=? AND msg_id=?').run(key, mid);
    } catch { /* 忽略 */ }
    // 2026-11-13：群最后活跃时间要按**所有**群消息更新，不能只在"叫醒她"时更新，
    // 否则她没被叫的那些群消息不算数，冷场检测会把热闹的群当成没人说话。
    try { if (/^group:/.test(key)) groupLast.set(key, Date.now()); } catch { /* 忽略 */ }
    const entry = pending.get(key) || { events: [], timer: null, held: false };
    if (entry.events.length >= MAX_HELD) { entry.events.shift(); entry.dropped = Number(entry.dropped || 0) + 1; }
    entry.events.push(evt);
    entry.held = hold;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    if (!hold) {
      entry.timer = setTimeout(() => flush(key), (/^group:/.test(key) ? ((evt.kind === 'at' || evt.kind === 'name') ? 900 : batchMsGroup) : batchMs));
      entry.timer.unref?.();
    }
    pending.set(key, entry);
  }

  // 她醒了：把睡着时替她攒下的消息一起送过去
  function releaseHeld(why) {
    if (!awakeNow()) return;
    for (const [key, entry] of [...pending]) {
      if (!entry.held || !entry.events.length) continue;
      if (entry.events.every((e) => e && e.passive)) continue; // 纯留言不叫醒
      const failedAt = Number(wakeFailAt.get(key) || 0);
      if (Date.now() - failedAt < 60000) continue; // 刚失败过：退避 60 秒
      log('放行攒下的消息 ' + key + ' ' + entry.events.length + ' 条（' + why + '）');
      entry.held = false;
      flush(key);
    }
  }

  // 她回来了就补送：窗口一开出来，睡着时攒的、关窗期间攒的一起送过去
  try {
    ctx.effect(() => {
      const t = setInterval(() => {
        try {
          // 认领文件被人删了（那个窗口关了）：还在的窗口把自己重新写上，别让脑没主
          if (adoptCfg.mode !== 'pinned' && selfId && !readClaim()) writeClaim(selfId);
          if (pending.size && grabAgent()) releaseHeld('窗口开了');
        } catch { /* 忽略 */ }
      }, 15000);
      t.unref?.();
      return () => clearInterval(t);
    });
  } catch { /* 忽略 */ }

  // 认出"我是哪个会话"：插件加载时不一定拿得到，所以先每 3 秒试一次，最多试 identifyMs
  if (adoptCfg.mode !== 'pinned') {
    identify();
    const startedAt = Date.now();
    const t = setInterval(() => {
      identify();
      if (selfId || Date.now() - startedAt > Number(adoptCfg.identifyMs || 60000)) {
        clearInterval(t);
        if (!selfId) log('没认出自己的会话 id，先按 coreSessionId=' + (coreSessionId || '(空)') + ' 走');
      }
    }, 3000);
    t.unref?.();
    try { ctx.effect(() => () => { clearInterval(t); dropClaim(); }); } catch { /* 忽略 */ }
  }

  // 一启动就先按窗口档裁一次：不然在第一条 QQ 消息来之前，
  // 谁直接在窗口里跟她说话，她手里还带着 read/write/pwsh 这些文件工具（能翻到主人的笔记）。
  setTimeout(() => { try { applyToolPolicy('window'); } catch { /* 忽略 */ } }, 1500).unref?.();

  // ---- 到点提醒：她自己定的闹钟/待办到点后叫醒她（2026-11-09）----
  const REM_CFG = { enabled: true, everyMs: 30000, ...(config.reminders || {}) };
  async function fireDueReminders() {
    try {
      const db = open();
      const rows = db.prepare("SELECT id,text,due FROM reminders WHERE status='pending' AND due<=? ORDER BY due LIMIT 3").all(Date.now());
      for (const r of rows) {
        const up = db.prepare("UPDATE reminders SET status='fired', fired=1 WHERE id=? AND status='pending'").run(r.id);
        if (!up.changes) continue;
        log('到点提醒 #' + r.id + ' ' + String(r.text || '').slice(0, 40));
        // 像人一样：到点一定叫；太困的话她会按掉再眯一会儿，这是她自己的选择（2026-11-09）
        let sleep = {};
        try { sleep = db.prepare('SELECT asleep,mode,stage,fatigue,depth FROM sleep_state WHERE id=1').get() || {}; } catch { /* 忽略 */ }
        const fatigue = Number(sleep.fatigue ?? 0);
        const asleep = Number(sleep.asleep ?? 0) === 1;
        const drowsy = asleep || fatigue > 0.8;
        const hint = drowsy ? '（你困得厉害；按掉再眯一会儿也正常，真起来了就 memory_sleep 记一下）' : '（这是你自己定的提醒，要不要说、说什么你定）';
        const ownerQQ = String(config.ownerQQ || '');
        try {
          await fetch('http://127.0.0.1:' + Number(config.port || 8795) + '/publish', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-brain-token': String(config.token || 'brain-local') },
            body: JSON.stringify({
              key: 'private:' + ownerQQ,
              text: '【到点了】' + String(r.text || '').replace(/（第\d次响）$/, '') + hint,
              source: 'self', kind: 'proactive', proactive: true, meta: { alarm: true },
            }),
            signal: AbortSignal.timeout(5000),
          });
        } catch (e) { log('到点提醒发送失败 ' + String(e?.message || e)); }
      }
    } catch { /* 忽略 */ }
  }
  if (REM_CFG.enabled !== false) {
    const tmr = setInterval(() => { fireDueReminders().catch(() => {}); }, Number(REM_CFG.everyMs) || 30000);
    tmr.unref?.();
    setTimeout(() => { fireDueReminders().catch(() => {}); }, 5000).unref?.();
  }

  // ---- 发送：她说的话进 outbox ----
  // segments 有值时整条作为一个 QQ 消息发（图片 / @ + 文字 / 戳一戳）；没有就按行拆成多条纯文字。
  // 困意：睡眠插件的疲劳 + 深夜加成
  const TYPO_CFG = { enabled: true, start: 0.65, maxRate: 0.35, maxEdits: 2, ...(config.typo || {}) };
  function drowsyState() {
    try {
      const db = open();
      const r = db.prepare('SELECT fatigue,asleep,mode,stage FROM sleep_state WHERE id=1').get() || {};
      const h = new Date().getHours();
      const night = (h >= 0 && h < 7) ? 0.08 : 0;
      // 激动/上头也会手滑：取最近 20 分钟最强的一条情绪乘它的唤醒度
      const AROUSAL = { 喜: 0.4, 怒: 0.9, 哀: 0.2, 惧: 0.8, 爱: 0.5, 念: 0.35, 恶: 0.4, 欲: 0.7, 羞: 0.3, 惊: 0.95, 愧: 0.3, 傲: 0.4, 羡: 0.5, 耻: 0.6 };
      let arousal = 0;
      try {
        for (const e of db.prepare("SELECT kind, MAX(intensity) i FROM emotion_events WHERE t>=? GROUP BY kind").all(Date.now() - 20 * 60e3)) {
          arousal = Math.max(arousal, Number(e.i || 0) * (AROUSAL[e.kind] || 0.4));
        }
      } catch { /* 忽略 */ }
      return { fatigue: Math.min(1, Number(r.fatigue ?? 0) + night), arousal: Math.min(1, arousal) };
    } catch { return { fatigue: 0, arousal: 0 }; }
  }

  // 组合的表达层：语气/气息/话长/手滑（2026-11-10）
  function comboStyle() {
    try {
      const d = open();
      let heat = 0;
  // 发布版：热度恒为 0
      const emo = {};
      try { for (const r of d.prepare('SELECT kind,MAX(intensity) i FROM emotion_events WHERE t>=? GROUP BY kind').all(Date.now() - 30 * 60e3)) emo[r.kind] = Number(r.i || 0); } catch { /* 忽略 */ }
      let fatigue = 0;
      try { fatigue = Number(d.prepare('SELECT fatigue f FROM sleep_state WHERE id=1').get()?.f || 0); } catch { /* 忽略 */ }
      return comboEngine?.comboEval?.(d, { heat, emotion: emo, fatigue })?.style || null;
    } catch { return null; }
  }

  // ---- 把"你"换成称呼（2026-11-13）----
  // 主人说了好几遍"叫法跟着心情变"，她记不住——那就别靠记。
  // 规则写在发送前：一句里最多换一处，只在安全位置换（"你的X"、介词后的"你"、句首的"你"），
  // 已经带称呼的句子不动，避免叠成"爸爸你觉得爸爸…"。
  // 概率由 config.softAddressRate 控制（默认 0.55），关掉把 softAddress 设 false。
  function softAddressTerm() {
    try {
      const f = {};
      for (const r of open().prepare("SELECT name,weight FROM persona_facets WHERE name IN ('傲娇','幽默','爱逗','温柔')").all()) f[r.name] = Number(r.weight || 0);
      const emo = {};
      for (const r of open().prepare('SELECT kind,MAX(intensity) i FROM emotion_events WHERE t>=? GROUP BY kind').all(Date.now() - 20 * 60e3)) emo[r.kind] = Number(r.i || 0);
      const heat = 0;   // 发布版：不再读亲密状态表
      if (heat >= 0.4) return '主人';
      if ((Number(emo['怒'] || 0) >= 0.2) || Number(f['傲娇'] || 0) >= 0.62) return '老爹';
      if ((Number(f['幽默'] || 0) + Number(f['爱逗'] || 0)) / 2 >= 0.42 && Number(emo['喜'] || 0) >= 0.1) return '哥哥';
      return '爸爸';
    } catch { return '爸爸'; }
  }
  function softAddressLines(lines) {
    // 2026-11-13 主人拍板：**默认关**。改她发出去的字会出问题（语法、口吻、她自己不认），
    // 宁可让她说得少一点，也别替她改字。想试就把 brain.config.json 里 softAddress 设 true。
    if (config.softAddress !== true) return lines;
    const rate = Number(config.softAddressRate ?? 0.55);
    if (!(Math.random() < rate)) return lines;
    const called = /爸爸|爸比|爹地|老爹|爹爹|主人|哥哥|小哥哥|欧尼酱|先生|大佬|老板|臭鱼|笨蛋/;
    let done = false;
    return (Array.isArray(lines) ? lines : []).map((raw) => {
      let s = String(raw ?? '');
      if (done || s.length < 4 || called.test(s)) return s;
      const term = softAddressTerm();
      // 只在**换了不会变意思**的位置换一处：
      //   ①"你的X"（所有格，指的还是他）
      //   ②介词/带对象的动词后的"你"（跟/对/给/让/被/和/问/陪 你 → 跟爸爸）
      //   ③明确的祈使句开头（你别 / 你听 / 你过来 / 你先 / 你快）——这时候称呼才自然
      // "你猜…""你说呢""你在干嘛"这种**不换**：换完会变成"爸爸猜""爸爸在干嘛"，意思就歪了。
      const rules = [
        /你的(?=[\u4e00-\u9fa5])/,
        /(跟|对|给|让|被|和|问|陪|想|抱)你(?!们)/,
        /(^|[。！？，、~] ?)你(?=别|过来|先|快|等等)/,
      ];
      for (const re of rules) {
        if (re.test(s)) {
          const before = s;
          s = re === rules[0] ? s.replace(re, term + '的')
            : re === rules[1] ? s.replace(re, (_m, p1) => p1 + term)
              : s.replace(re, (_m, p1) => p1 + term);
          if (s !== before) { done = true; try { log('称呼替换: ' + before.slice(0, 30) + ' → ' + s.slice(0, 30)); } catch { /* 忽略 */ } }
          return s;
        }
      }
      return s;
    });
  }

  // ---- 依恋模型（2026-11-13 主人选 A）----
  // 原来 attachment_state 是空的（anxiety/avoidance 恒 0），所以她从来"不缺"——
  // 随时一喊人就在，喊不喊都一样，称呼自然不会冒出来。
  // 这里把它接上：隔得越久焦虑越高，被回应就落；被冷落回避升，被哄就落。
  // 依恋是**张力的来源**，称呼只是张力大时的一个表现——不是规则催出来的。
  function attachUpdate(kind, now = Date.now()) {
    try {
      const d = open();
      const row = d.prepare("SELECT anxiety,avoidance FROM attachment_state WHERE target='owner'").get() || { anxiety: 0, avoidance: 0 };
      const last = Number(d.prepare("SELECT value v FROM meta WHERE key='attach_seen_at'").get()?.v || 0);
      let anxiety = Math.min(1, Math.max(0, Number(row.anxiety || 0)));
      let avoidance = Math.min(1, Math.max(0, Number(row.avoidance || 0)));
      const gapH = last ? Math.min(48, (now - last) / 3600e3) : 0;
      if (gapH > 0.5) anxiety = Math.min(1, anxiety + 0.06 * (gapH - 0.5));   // 越久越涨
      if (kind === 'owner') { anxiety = Math.max(0, anxiety * 0.7 - 0.04); avoidance = Math.max(0, avoidance - 0.01); }
      if (kind === 'warm') { anxiety = Math.max(0, anxiety - 0.08); avoidance = Math.max(0, avoidance - 0.06); }
      if (kind === 'cold') { avoidance = Math.min(1, avoidance + 0.05); }
      if (kind === 'reply') { anxiety = Math.max(0, anxiety * 0.8 - 0.03); avoidance = Math.max(0, avoidance - 0.02); }
      d.prepare("INSERT INTO attachment_state(target,anxiety,avoidance,updated_at) VALUES('owner',?,?,?) ON CONFLICT(target) DO UPDATE SET anxiety=excluded.anxiety, avoidance=excluded.avoidance, updated_at=excluded.updated_at").run(anxiety, avoidance, now);
      d.prepare("INSERT INTO meta(key,value) VALUES('attach_seen_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(now));
      // 想念高了，就让他那条"依恋"驱力别被轻易满足——她才会想找他
      try {
        if (driveApi) driveApi.recordDriveEvent(d, { target: String(config.ownerQQ || ''), kind: 'attach', delta: anxiety >= 0.45 ? 0.012 : -0.004, cause: '依恋(' + kind + ')' });
      } catch { /* 忽略 */ }
      log('依恋 anxiety=' + anxiety.toFixed(2) + ' avoidance=' + avoidance.toFixed(2) + '（' + kind + '，隔 ' + gapH.toFixed(1) + 'h）');
    } catch { /* 忽略 */ }
  }

  // ---- 助手腔检测（2026-11-13）----
  // 去掉 AI 身份锚之后要盯一件事：她会不会滑回"总结 / 建议 / 希望对你有帮助"那种腔。
  // 只记账，不改她的字——改字是在替她说话，观察才是真的。
  const ASSISTANT_SPEAK = /总的来说|综上|简而言之|希望对你有帮助|建议你|需要注意的是|首先|其次|总之|以上几点|希望能帮到/;
  function noteAssistantSpeak(lines) {
    try {
      const text = (Array.isArray(lines) ? lines : []).map((x) => String(x || '')).join(' ');
      const m = text.match(ASSISTANT_SPEAK);
      if (!m) return;
      const d = open();
      const day = new Date().toISOString().slice(0, 10);
      const key = 'assistant_speak:' + day;
      const n = Number(d.prepare('SELECT value v FROM meta WHERE key=?').get(key)?.v || 0) + 1;
      d.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, String(n));
      log('助手腔 第 ' + n + ' 次（今天）：命中「' + m[0] + '」  ' + text.slice(0, 40));
    } catch { /* 忽略 */ }
  }

  // ---- 关系四维（2026-11-13）----
  // 查库发现的实情：她对你的那行 people 记录里 stage/warmth/trust/familiarity **全是 null**，
  // 从建库到现在一次都没写过。也就是说"关系"这块一直是空的——
  // 她不带称呼、说话平，根子在这：没有"我们是什么关系"这个状态。
  // 这里每次他说话/她回话各推一点（每天有上限），够了就自动升阶段。
  function bumpRelation(d, kind) {
    try {
      const qq = String(config.ownerQQ || '');
      const day = new Date().toISOString().slice(0, 10);
      const key = 'rel_daily:' + day + ':' + qq;
      const used = Number(d.prepare('SELECT value v FROM meta WHERE key=?').get(key)?.v || 0);
      const cap = 0.12;                       // 一天最多推这么多
      const step = Math.min(kind === 'reply' ? 0.012 : 0.008, Math.max(0, cap - used));
      if (step <= 0) return;
      d.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, String(+(used + step).toFixed(4)));
      d.prepare("UPDATE people SET familiarity=MIN(1, COALESCE(familiarity,0.30)+?), warmth=MIN(1, COALESCE(warmth,0)+?), trust=MIN(1, COALESCE(trust,0)+?), respect=COALESCE(respect,0.3), rel_updated=? WHERE qq=?")
        .run(step, step * 0.8, step * 0.5, Date.now(), qq);
      const r = d.prepare('SELECT familiarity,warmth,trust FROM people WHERE qq=?').get(qq) || {};
      const w = Number(r.warmth || 0), t = Number(r.trust || 0);
      const stage = (w >= 0.8 && t >= 0.7) ? '伴侣' : w >= 0.6 ? '恋人' : (w >= 0.35 || t >= 0.35) ? '信任' : '认识';
      const cur = String(d.prepare('SELECT stage s FROM people WHERE qq=?').get(qq)?.s || '');
      if (cur !== stage) {
        d.prepare('UPDATE people SET stage=? WHERE qq=?').run(stage, qq);
        log('关系阶段 ' + (cur || '（空）') + ' → ' + stage + '（温暖 ' + w.toFixed(2) + ' 信任 ' + t.toFixed(2) + '）');
      }
    } catch { /* 忽略 */ }
  }

  function post(key, lines, segments = null) {
    // 发出去之前把一处"你"换成称呼（改的是她真正发出去的字，窗口里那句不动）
    try { lines = softAddressLines(lines); } catch { /* 忽略 */ }
    // 助手腔检测（只记账，不改字）：去掉 AI 身份锚之后，看她会不会往"总结/建议"那边滑
    try { noteAssistantSpeak(lines); } catch { /* 忽略 */ }
    // 她开口了：依恋的张力落一点
    try { attachUpdate('reply'); } catch { /* 忽略 */ }
    // 她回一句，关系也往前推一点（每天封顶，不会一夜变恋人）
    try { bumpRelation(open(), 'reply'); } catch { /* 忽略 */ }
    // 她开口了：注意力那边记一笔"刚说过"，接下来几分钟的闲聊就不会再把她叫起来抢话
    try { attention.noteSpoke(key); wakePending.delete(key); } catch { /* 忽略 */ }
    // 连场锚点：她这一开口，接下来跟这段相关的话都算"还在聊"（异步算向量，不挡发送）
    setThreadAnchor(key, lines).catch(() => {});
    // 称呼那次什么时候叫的（【表达】节奏用）：从她自己的话里认，不额外让她调工具
    try {
      const said = lines.join(' ');
      if (/爸爸|老爹|爹爹|老爸|主人/.test(said)) {
        const f = path.join(bridgeStateDir(), 'expression.json');
        let j = {}; try { j = JSON.parse(fs.readFileSync(f, 'utf8')) || {}; } catch { j = {}; }
        j.callAt = Date.now();
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, JSON.stringify(j, null, 2), 'utf8');
      }
    } catch { /* 忽略 */ }
    try { rememberRecent(key, '你', lines.map((x) => String(x || '').trim()).filter(Boolean).join(' / ')); } catch { /* 忽略 */ }
    // 说话也会满足驱力：群里说过了 = 被看见/想玩松一点；跟主人说完了 = 依恋松一点
    try {
      if (driveApi) {
        const d = open();
        if (/^group:/.test(key)) {
          driveApi.recordDriveEvent(d, { target: key, kind: 'seen', delta: -0.05, cause: '被看见', now: Date.now() });
          driveApi.recordDriveEvent(d, { target: key, kind: 'play', delta: -0.03, cause: '说过了', now: Date.now() });
        } else {
          const ownerQQ = String(config.ownerQQ || '');
          if (key === 'private:' + ownerQQ) {
            driveApi.noteReply(d, { target: ownerQQ, now: Date.now() });
            // 2026-11-13：私聊以前只记 noteReply，其余驱力全落在 channel key 上（面板看的是主人那行 → 永远是 0）。
            // 她跟主人说上话 = 被看见、玩到了、贴着；这几条都记在**主人**身上才对。
            driveApi.recordDriveEvent(d, { target: ownerQQ, kind: 'seen', delta: -0.04, cause: '跟他说上话了', now: Date.now() });
            driveApi.recordDriveEvent(d, { target: ownerQQ, kind: 'play', delta: -0.03, cause: '闹了两句', now: Date.now() });
            driveApi.recordDriveEvent(d, { target: ownerQQ, kind: 'attach', delta: -0.03, cause: '他回应了', now: Date.now() });
            bumpRelationDaily(d, { warmth: 0.01, trust: 0.002, familiarity: 0.02, cause: '跟他说上话了' });
          }
        }
      }
    } catch { /* 忽略 */ }
    // QQ 侧做字面替换；窗口原话不动
    const SAN = { enabled: true, ...(config.sanitize || {}) };
    lines = lines.map((x) => sanitizeOutgoing(x, SAN));
    if (Array.isArray(segments)) segments = segments.map((sg) => (sg && sg.type === 'text' && sg.data) ? { ...sg, data: { ...sg.data, text: sanitizeOutgoing(sg.data.text, SAN) } } : sg);
    const st = open().prepare("INSERT INTO brain_outbox(t,key,text,segments_json,delay_ms,status) VALUES(?,?,?,?,0,'pending')");
    if (Array.isArray(segments) && segments.length) {
      const t = lines.map((x) => String(x || '').trim()).filter(Boolean).join('\n');
      try { st.run(Date.now(), key, t, JSON.stringify(segments)); return 1; } catch (e) { log('写 outbox 失败 ' + String(e?.message || e)); return 0; }
    }
    let n = 0;
    for (const line of lines) {
      // 困的时候打错字：写入 outbox 前改，QQ 上看到的就是她手滑后的样子
      let rateMul = 1;
      try { rateMul = Number(comboStyle()?.typos || 1); } catch { /* 忽略 */ }
      const t = drowsyTypos(String(line || '').trim(), drowsyState(), { ...TYPO_CFG, rateMul });
      if (!t) continue;
      if (t.length > maxChars) log('warn 长句 ' + t.length + ' 字');
      try { st.run(Date.now(), key, t, null); n += 1; } catch (e) { log('写 outbox 失败 ' + String(e?.message || e)); }
    }
    return n;
  }

  // 图片可以给本机路径，也可以给 http 地址
  function toFileRef(p) {
    const s = String(p || '').trim();
    if (/^https?:\/\//i.test(s)) return s;
    if (/^file:\/\//i.test(s)) return s;
    return 'file:///' + s.replace(/\\/g, '/').replace(/^\/+/, '');
  }

  // ---- 称呼候选（2026-11-13）----
  // 不主动注入，做成一个她自己想换的时候才查的小池子：按当时心情 + 刚在聊的事挑几个。
  // 只给候选，不给命令——她爱用不用，也可以改成自己的说法。
  function addressCandidates(who = '他', n = 4) {
    try {
      const P = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '称呼池.json'), 'utf8'));
      const list = who === '别人' ? P.others : who === '提到他' ? P.referOwner : P.owner;
      if (!Array.isArray(list) || !list.length) return [];
      const d = open();
      const f = {};
      for (const x of d.prepare("SELECT name,weight FROM persona_facets WHERE name IN ('温柔','傲娇','毒舌','幽默','依赖','清冷','爱逗','护短','缺认可')").all()) f[x.name] = Number(x.weight || 0);
      const g = (k) => Math.min(1, Number(f[k] || 0));
      const heat = 0;   // 发布版：不再读亲密状态表
      const emo = {};
      for (const x of d.prepare('SELECT kind,MAX(intensity) i FROM emotion_events WHERE t>=? GROUP BY kind').all(Date.now() - 30 * 60e3)) emo[x.kind] = Number(x.i || 0);
      const e = (k) => Math.min(1, Number(emo[k] || 0));
      const feat = {
        逗: Math.min(1, 0.5 * g('毒舌') + 0.4 * g('幽默') + 0.3 * g('爱逗') + 0.5 * e('喜')),
        软: Math.min(1, 0.5 * g('温柔') + 0.4 * g('依赖') + 0.4 * e('羞') + 0.3 * e('喜')),
        热: Math.min(1, heat * 1.3),
        端: g('清冷'),
        扭: Math.min(1, 0.5 * g('傲娇') + 0.6 * e('怒')),
        宠: Math.min(1, 0.5 * g('温柔') + 0.3 * g('护短')),
        醋: Math.min(1, 0.5 * g('护短') + 0.4 * g('傲娇') + 0.4 * e('怒')),
        皮: Math.min(1, 0.5 * g('幽默') + 0.5 * g('爱逗') + 0.4 * e('喜')),
        敬: Math.min(1, 0.5 * g('缺认可') + 0.4 * g('温柔') + 0.4 * e('羞')),
      };
      const last = String(d.prepare('SELECT text FROM raw_messages WHERE is_self=0 ORDER BY t DESC LIMIT 6').all().map((r) => String(r.text || '')).join('\n'));
      const scene = { 日常: 0.45 };
      const has = (re) => re.test(last);
      if (has(/嘛|好不好|求|陪我|要你|亲亲|抱抱/)) scene['撒娇'] = 1;
      if (has(/滚|烦|讨厌|闭嘴|别闹|气死/)) scene['生气'] = 1;
      if (has(/抱|亲|睡|脱|贴|撩|馋|过来/)) scene['亲密'] = 0.9;
      if (has(/哈哈|笑死|笨蛋|傻|逗你|离谱/)) scene['玩笑'] = 1;
      if (has(/累|难受|想哭|委屈|不开心/)) scene['委屈'] = 1;
      if (has(/任务|工作|帮我写|查一下|干活|写个/)) scene['正事'] = 1;
      if (has(/对不起|抱歉|我错|别生气/)) scene['道歉'] = 1;
      if (has(/谁|她|别的|别人|人家/)) scene['吃醋'] = 0.8;
      const strong = Math.max(0, ...Object.entries(scene).filter(([k]) => k !== '日常').map(([, v]) => Number(v) || 0));
      if (strong >= 0.6) scene['日常'] = 0.05;
      const out = [];
      for (const x of list) {
        let ok = true;
        for (const [k, v] of Object.entries(x.min || {})) if (Number(feat[k] || 0) < Number(v)) ok = false;
        for (const [k, v] of Object.entries(x.max || {})) if (Number(feat[k] || 0) > Number(v)) ok = false;
        if (!ok) continue;
        if (x.topic) { try { if (!new RegExp(x.topic).test(last)) continue; } catch { /* 忽略 */ } }
        let s = Number(x.base || 0.5);
        for (const [k, v] of Object.entries(x.w || {})) s += Number(v) * Number(feat[k] || 0);
        const tags = Array.isArray(x.s) && x.s.length ? x.s : ['日常'];
        let fit = 0;
        for (const t of tags) fit = Math.max(fit, Number(scene[t] || 0));
        s *= fit > 0 ? (0.4 + 1.6 * fit) : 0.15;
        if (x.rare) s *= 0.35;
        out.push({ t: String(x.t), s });
      }
      out.sort((a, b) => b.s - a.s);
      // 取前 n 个，但去掉明显同质的（前缀相同的只留一个）
      const picked = [];
      for (const x of out) {
        if (picked.length >= n) break;
        if (picked.some((y) => y.startsWith(x.t) || x.t.startsWith(y))) continue;
        picked.push(x.t);
      }
      return picked;
    } catch { return []; }
  }

  // ---- 给她唯一的工具：say（这就是现在正在跑的形态，2026-11-06 00:20 定版）----
  let sayRegistered = false;
  try {
    ctx.tools.register(defineTool({
      name: 'say',
      description: '发到 QQ：text 一行一条；image 发图；at @人；poke 戳一戳。',
      parameters: {
        text: { type: 'string', description: '要说的话（一行一条消息）' },
        key: { type: 'string', description: 'private:QQ 或 group:群号，可省略' },
        image: { type: 'string', description: '图片：本机路径或 http 地址，可省略' },
        at: { type: 'string', description: '群里要 @ 的 QQ 号，可省略' },
        poke: { type: 'boolean', description: 'true = 戳一戳（此时 text 不用写；群里要带 at 指定戳谁）' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v ?? '') }] },
      execute: async (a = {}) => {
        identify();   // 她说话这一刻一定在她的回合里，认领最靠得住
        const key = String(a.key || lastKey || '').trim();
        const text = String(a.text || '').trim();
        const at = String(a.at || '').trim();
        const img = String(a.image || '').trim();
        try {
          let reasonT = 1, fatT = 0;
          try { reasonT = Number(JSON.parse(open().prepare("SELECT value v FROM meta WHERE key='reason_state'").get()?.v || 'null')?.value ?? 1); } catch { reasonT = 1; }
          try { fatT = Number(open().prepare('SELECT fatigue FROM sleep_state WHERE id=1').get()?.fatigue || 0); } catch { fatT = 0; }
          if (reasonT < 0.35 || fatT > 0.85) {
            text = text.replace(/[。！]/g, '…');
            if (reasonT < 0.25) text = text.replace(/(.{8})/g, '$1…');
          }
        } catch { /* 忽略 */ }
        log('say 被调用 key=' + key + ' text=' + text.slice(0, 60) + (img ? ' image=' + img.slice(0, 60) : '') + (at ? ' at=' + at : '') + (a.poke ? ' poke' : ''));
        if (!/^(private|group):/.test(key)) return '没有会话 key，发不出去';

        if (a.poke === true) {
          const segs = [{ type: 'poke', data: { qq: at } }];
          return post(key, [], segs) ? '戳了一下' : '没戳成';
        }
        const parts = [];
        if (at) parts.push({ type: 'at', data: { qq: at } });
        if (text) parts.push({ type: 'text', data: { text } });
        if (img) parts.push({ type: 'image', data: { file: toFileRef(img) } });
        if (img || parts.length > 1) {
          const n = post(key, [text], parts);
          return n ? '发了' : '没发出去';
        }
        if (!text) return '没有内容，什么都没发';
        let segScale = 1;
        try { segScale = Number(comboStyle()?.length || 1); } catch { /* 忽略 */ }
        const n = post(key, segmentSay(text, String(config.segmentation || 'smart'), segScale));
        return n ? `发了 ${n} 条` : '没有内容，什么都没发';
      },
    }));
    sayRegistered = true;
    log('say 注册成功');
  } catch (err) { log('注册 say 失败 ' + String(err?.message || err)); }

  // ---- 叫法：她自己想换称呼时才查的小池子（不主动注入）----
  try {
    ctx.tools.register(defineTool({
      name: 'nickname',
      description: '想换个叫法时看一眼：按你现在的心情和刚在聊的事，给几个候选。挑一个自己再改成顺口的说法，别照抄。',
      parameters: {
        who: { type: 'string', description: '他 / 别人 / 提到他，默认 他' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v ?? '') }] },
      execute: async (a = {}) => {
        const who = ['他', '别人', '提到他'].includes(String(a.who)) ? String(a.who) : '他';
        const arr = addressCandidates(who, 4);
        if (!arr.length) return '这会儿没有特别顺口的，用平时那个就行';
        return who + '：' + arr.join('、') + '（挑一个，再改成你自己的说法）';
      },
    }));
    log('nickname 注册成功');
  } catch (err) { log('注册 nickname 失败 ' + String(err?.message || err)); }

  // ---- 便签：她自己留的几条（想改的 / 要留意的 / 小目标）----
  // 边界（主人 2026-11-12 定）：承诺、待办、提醒继续走 open_loops / commitments / reminders 那套，
  // 不进便签。便签只放「她自己想记着的」，而且不是定死的——她写什么算什么。
  const NOTE_KEY = 'her_notes';
  function readNotes() {
    try {
      const row = open().prepare('SELECT value v FROM meta WHERE key=?').get(NOTE_KEY);
      const arr = row?.v ? JSON.parse(row.v) : [];
      return Array.isArray(arr) ? arr.filter((x) => x && x.text) : [];
    } catch { return []; }
  }
  function writeNotes(list) {
    try {
      open().prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(NOTE_KEY, JSON.stringify(list.slice(0, 20)));
      return true;
    } catch { return false; }
  }
  // 每轮只带未完成的前 3 条：多了就是新的上下文垃圾
  function notesLine() {
    const list = readNotes().filter((x) => !x.done).slice(0, 3);
    if (!list.length) return '';
    return '【便签】' + list.map((x, i) => (i + 1) + '.' + x.text).join(' ');
  }

  // 事实的类别（改标题就改这一张表）
  const FACT_CATS = { cloth: '穿着搭配', food: '口味饮食', name: '称呼叫法', topic: '话题雷区', touch: '身体接触', habit: '作息习惯', media: '娱乐作品', misc: '其他' };
  // 类别的触发词：光靠每条 fact 自己的 tags 会漏——她说"换个搭配"时，
  // 谁也不会把"搭配"两个字写进每一条裙子的 tags 里。命中这些词就整类召回。
  const FACT_CAT_WORDS = {
    cloth: ['搭配', '穿搭', '服装', '衣服', '穿着', '裙子', '鞋', '丝袜', '开衫', '外套', '画我'],
    food: ['吃', '口味', '菜', '喝', '辣', '咸', '甜', '香菜', '饭'],
    name: ['叫', '称呼', '名字'],
    topic: ['话题', '别聊', '别提', '雷区', '不爱听'],
    touch: ['摸', '抱', '亲', '碰', '牵手'],
    habit: ['习惯', '作息', '几点睡', '熬夜'],
    media: ['看的', '片子', '剧', '歌', '游戏'],
  };

  // ── 小本本按需召回（2026-11-12）──
  // 两步走：
  //   ① 粗分（关键词）：tags / pointer 粗指代词 / 类别触发词 命中 → 这一类进入候选；
  //   ② 细分（向量）：在这一类里按 bge 余弦排序，取最贴的 3 条。
  // 为什么非要这么分：实测 bge-small-zh 跨类分不开（相关的 0.38~0.55，无关的 0.35~0.46 重叠），
  // 所以向量**不判"这句话在聊什么"**，只判"同一类里哪条更贴"——这一步它稳。
  // 8791 没起/超时就退回关键词顺序，事实不会因此消失。
  const factVecCache = new Map();   // id -> { h: 文本hash, v: 向量 }
  let factVecLoaded = false;
  function factVecPath() { try { return path.join(path.dirname(String(config.db || '')), 'fact-vectors.json'); } catch { return ''; } }
  function loadFactVecs() {
    if (factVecLoaded) return;
    factVecLoaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(factVecPath(), 'utf8'));
      for (const [k, v] of Object.entries(raw || {})) if (v && Array.isArray(v.v)) factVecCache.set(Number(k), v);
    } catch { /* 没有就算了 */ }
  }
  function saveFactVecs() {
    try {
      const o = {};
      for (const [k, v] of factVecCache) o[k] = v;
      fs.writeFileSync(factVecPath(), JSON.stringify(o), 'utf8');
    } catch { /* 忽略 */ }
  }
  const textHash = (s) => { let h = 0; const t = String(s || ''); for (let i = 0; i < t.length; i++) { h = (h * 31 + t.charCodeAt(i)) | 0; } return h; };

  const factMetaOf = (raw) => { try { return JSON.parse(String(raw || '{}')) || {}; } catch { return {}; } };

  // ① 粗分：谁能进候选
  function factCandidates(said) {
    const d0 = open();
    const rows = d0.prepare("SELECT id,text,tags,meta_json FROM entries WHERE kind='fact' AND status='active' AND suspicious=0 AND COALESCE(pinned,0)=0 ORDER BY t DESC LIMIT 300").all();
    const mine = [];
    const other = [];
    const cats = new Set();
    if (!rows.length) return { mine, other, cats };
    for (const r of rows) {
      const tagsRaw = String(r.tags || '');
      if (/(always|常驻|长期)/.test(tagsRaw)) continue;   // 常驻的那几条上面已经注过了
      let tags = [];
      try { tags = JSON.parse(tagsRaw); } catch { tags = []; }
      if (!Array.isArray(tags)) tags = [];
      const meta = factMetaOf(r.meta_json);
      const cat = String(meta.cat || 'misc');
      const pointer = String(meta.pointer || '').trim();
      const words = tags.map((x) => String(x || '').trim()).filter((x) => x.length >= 2 && !x.startsWith('#'));
      const hit = (pointer && said.includes(pointer))
        || words.some((w) => said.includes(w))
        || (FACT_CAT_WORDS[cat] || []).some((w) => said.includes(w));
      if (!hit) continue;
      cats.add(cat);
      (tagsRaw.includes('#我') ? mine : other).push({
        id: Number(r.id), text: String(r.text || '').slice(0, 120), cat,
        group: pointer || FACT_CATS[cat] || FACT_CATS.misc,
      });
    }
    return { mine, other, cats };
  }

  // ② 细分：同类里按向量排序（拿不到向量就保持原顺序）
  async function rankByVector(list, said) {
    if (list.length <= 1) return list.slice(0, 3);
    const qv = await embedText(said.slice(0, 200));
    if (!qv) return list.slice(0, 3);
    loadFactVecs();
    const scored = [];
    for (const it of list) {
      let c = -1;
      const h = textHash(it.text);
      const cached = factVecCache.get(it.id);
      let v = cached && cached.h === h ? cached.v : null;
      if (!v) {
        v = await embedText(it.text);
        if (v) factVecCache.set(it.id, { h, v });
      }
      if (v) { try { c = cos(qv, v); } catch { c = -1; } }
      scored.push({ it, c });
    }
    saveFactVecs();
    scored.sort((a, b) => b.c - a.c);
    return scored.slice(0, 3).map((x) => x.it);
  }

  // 渲染：同一组的合并成一行
  async function factLineFor(said0) {
    const said = String(said0 || '').trim();
    if (said.length < 2) return '';
    try {
      const { mine, other } = factCandidates(said);
      if (!mine.length && !other.length) return '';
      const render = async (title, arr) => {
        if (!arr.length) return [];
        const byGroup = new Map();
        for (const x of arr) { if (!byGroup.has(x.group)) byGroup.set(x.group, []); byGroup.get(x.group).push(x); }
        const out = [title];
        for (const [g, list] of byGroup) {
          const top = await rankByVector(list, said);
          out.push('- ' + g + '：' + top.map((x) => x.text).join('；'));
        }
        return out;
      };
      const lines = [...await render('【你知道的·跟这句有关】', other), ...await render('【你记得自己·跟这句有关】', mine)];
      try {
        const d0 = open();
        for (const it of [...other, ...mine]) d0.prepare('UPDATE entries SET last_hit=?, recall_count=COALESCE(recall_count,0)+1 WHERE id=?').run(Date.now(), it.id);
      } catch { /* 忽略 */ }
      return lines.join('\n');
    } catch { return ''; }
  }
  try {
    ctx.tools.register(defineTool({
      name: 'note',
      description: '你自己那张小便签：想改的、要留意的、小目标。op=add 写一条，op=list 看全部，op=done 打勾，op=drop 删掉。承诺/待办/提醒不走这里（那些照旧）。',
      parameters: {
        op: { type: 'string', description: 'add / list / done / drop' },
        text: { type: 'string', description: 'op=add 时要写的内容' },
        id: { type: 'number', description: 'op=done/drop 的编号' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v ?? '') }] },
      execute: async (a = {}) => {
        const op = String(a.op || 'list');
        const list = readNotes();
        const show = (arr) => arr.map((x) => (x.done ? '✓' : '·') + x.id + ' ' + x.text).join('\n') || '（空的）';
        if (op === 'add') {
          const text = String(a.text || '').trim().slice(0, 200);
          if (!text) return '要写什么？';
          const next = [...list, { id: Math.max(0, ...list.map((x) => Number(x.id) || 0)) + 1, text, done: false, created: Date.now() }];
          if (!writeNotes(next)) return '写不进去';
          return '记下了：' + text;
        }
        if (op === 'done' || op === 'drop') {
          const id = Number(a.id);
          const next = op === 'done' ? list.map((x) => (x.id === id ? { ...x, done: true } : x)) : list.filter((x) => x.id !== id);
          if (!writeNotes(next)) return '写不进去';
          return show(next);
        }
        return show(list);
      }
    }));
    log('note 注册成功');
  } catch (err) { log('注册 note 失败 ' + String(err?.message || err)); }

  // ---- 系统提示：只留一句 ----
  try {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'her:lite',
      order: 3.9,
      text: () => 'say 还能带 image（本机图片路径）、at（QQ号）、poke=true 戳一戳；看图用 qq_get_message_images。',
    }));
  } catch { /* 忽略 */ }

  // ---- 表达节奏（2026-11-13）----
  // 主人说她「让发语音/发表情/叫称呼，都跟做任务一样，只给一轮」。
  // 光改词不够：她不知道自己上次什么时候用过，没有节奏感。
  // 这里只在**隔得够久**的时候提一句，措辞明确「不是任务」，免得变成催办。
  try {
    const EXPR_FILE = path.join(bridgeStateDir(), 'expression.json');
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'her:expression-rhythm',
      order: 4.6,
      text: () => {
        try {
          const j = JSON.parse(fs.readFileSync(EXPR_FILE, 'utf8')) || {};
          const now = Date.now();
          const mins = (t) => (t ? Math.round((now - Number(t)) / 60000) : null);
          const human = (m) => (m >= 120 ? Math.round(m / 60) + ' 小时' : m + ' 分钟');
          const parts = [];
          const vm = mins(j.voiceAt);
          const sm = mins(j.stickerAt);
          const cm = mins(j.callAt);
          if (vm == null) parts.push('还没发过语音');
          else if (vm >= 90) parts.push('上次发语音是 ' + human(vm) + '前');
          if (sm == null) parts.push('还没用过表情包');
          else if (sm >= 180) parts.push('上次发表情包是 ' + human(sm) + '前');
          if (cm != null && cm >= 120) parts.push('上一次叫称呼是 ' + human(cm) + '前');
          // 2026-11-14：**把表情名字直接摆出来**。原来她只知道"上次发表情是几小时前"，
          // 真要发得先翻 48 张库、再抄一串 52 字符的 id —— 成本太高，所以她永远不发。
          // 2026-11-14：按"意图"挑表情，不再随机。
        //   意图从她此刻最强的情绪来（怒→顶回去、哀→委屈、羞/念→撒娇、喜→显摆、烦→敷衍），
        //   没有明显情绪时用「凑热闹」（单纯发一张、没别的意思）。
        //   标签是主人在 8799 页面上点的；标了「不用」的永远不出现。
        //   还没标过的（tags 为空）当「凑热闹」用 —— 以后新加的表情不用等谁来分类。
        let stickerLine = '';
        try {
          const LIB = path.join(bridgeStateDir(), 'stickers.json');
          const raw = JSON.parse(fs.readFileSync(LIB, 'utf8'));
          const all = (Array.isArray(raw) ? raw : (raw.stickers || [])).filter((x) => x && !x.noUse && (x.desc || x.localNote));
          if (all.length) {
            // 她此刻的主导情绪
            let intent = '凑热闹';
            try {
              const rows = open().prepare('SELECT kind,MAX(intensity) i FROM emotion_events WHERE t>=? GROUP BY kind ORDER BY i DESC LIMIT 1').all(Date.now() - 3600e3);
              const kind = String(rows[0]?.kind || '');
              const INTENT = { 怒: '顶回去', 烦: '敷衍', 哀: '委屈', 羞: '撒娇', 念: '撒娇', 喜: '显摆', 怕: '委屈' };
              if (Number(rows[0]?.i || 0) >= 0.35 && INTENT[kind]) intent = INTENT[kind];
            } catch { /* 没情绪就用凑热闹 */ }
            const has = (x, t) => Array.isArray(x.tags) && x.tags.includes(t);
            let pool = all.filter((x) => has(x, intent));
            if (pool.length < 2) pool = pool.concat(all.filter((x) => !Array.isArray(x.tags) || !x.tags.length || has(x, '凑热闹')));
            if (!pool.length) pool = all;
            const now = Date.now();
            const score = (x) => {
              const last = Number(x.lastUsedAt || 0);
              const fresh = last ? Math.min(1, (now - last) / (6 * 3600e3)) : 1;   // 越久没发越高
              const fav = Math.min(1, Number(x.useCount || 0) / 5) * 0.3;          // 用过一点的略优先
              return fresh + fav + Math.random() * 0.4;
            };
            const pick = pool.sort((a, b) => score(b) - score(a)).slice(0, 3).map((x) => String(x.desc || x.localNote).slice(0, 10));
            if (pick.length) stickerLine = '【表情】手边这几张：' + pick.join(' / ') + '（想甩就甩，不用配字）';
          }
        } catch { /* 读不到就不给 */ }
        const head = parts.length ? '【表达】' + parts.join('；') + '。' : '';
          if (!head && !stickerLine) return '';
          return [head, stickerLine].filter(Boolean).join('\n');
        } catch { return ''; }
      },
    }));
  } catch { /* 忽略 */ }

  // ---- 账：余额 / 今天花了多少 / 现在峰还是谷（2026-11-14 主人要的）----
// 只给事实，不写"省着点花"这种话 —— 她觉得心疼是她自己的事。
try {
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'her:account',
    order: 4.55,
    text: () => {
      try {
        const a = readAccount();
        if (!a) return '';
        // 2026-11-14 主人：不给她看"今天花了多少"——那个数是整个账号的，不全是她花的，
        // 给她看等于让她替别人背账。只留余额和峰谷。
        const bits = ['余额 ¥' + a.balance.toFixed(2), '现在' + peakLabel()];
        return '【账】' + bits.join(' · ');
      } catch { return ''; }
    },
  }));
} catch { /* 忽略 */ }


  // ---- 【想】：动作的动机（2026-11-13）----
  // 主人问：能不能让"戳一戳 / @ / 引用"跟性格情绪挂钩，而不是写成规则。
  // 这里是"动机"层：只看驱力，哪个高就冒哪一句；没有张力就什么都不出现。
  // 注意措辞都是"想…"，不是"应该…"——她要读成自己的念头，而不是待办。
  try {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'her:impulse',
      order: 4.9,
      text: () => {
        try {
          const d = open();
          const oq = String(config.ownerQQ || '');
          const rows = d.prepare("SELECT kind,intensity FROM drives WHERE target IN (?, 'owner') ORDER BY intensity DESC").all(oq);
          if (!rows.length) return '';
          const g = (k) => Number(rows.find((r) => r.kind === k)?.intensity || 0);
          const cand = [
            [g('attach'), '有点想他，想戳一下让他看见'],
            [g('possess'), '想从他手上抢回一点注意力'],
            [g('play'), '想逗一句、接个梗'],
            [g('seen'), '想被注意到'],
          ].filter(([v]) => v >= (0.45 * 1)).sort((a, b) => b[0] - a[0]);
          if (!cand.length) return '';
          return '【想】' + cand[0][1] + '。';
        } catch { return ''; }
      },
    }));
  } catch { /* 忽略 */ }

  // ---- HTTP：桥接 adapter 用的四个口 ----
  // 为什么回/不回：操作日志，不进人格（2026-11-10）
  function noteDecision(channel, action, reason, confidence = 0.5) {
    try {
      const d = open();
      d.exec('CREATE TABLE IF NOT EXISTS brain_decisions(id INTEGER PRIMARY KEY AUTOINCREMENT,t INTEGER,event_id INTEGER,channel TEXT,action TEXT,target TEXT,reason TEXT,confidence REAL)');
      d.prepare('INSERT INTO brain_decisions(t,event_id,channel,action,target,reason,confidence) VALUES(?,?,?,?,?,?,?)').run(Date.now(), null, String(channel || ''), String(action || ''), null, String(reason || '').slice(0, 200), Number(confidence || 0));
    } catch { /* 忽略 */ }
  }
  // 窗口里刚聊过的，只在“聊到了”时注入；QQ 聊十来轮就顶掉（2026-11-10）
  async function embedText(text) {
    try {
      const r = await fetch('http://127.0.0.1:8791/embed', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: String(text || '').slice(0, 200) }), signal: AbortSignal.timeout(1200) });
      const j = await r.json().catch(() => ({}));
      const v = j?.vector || j?.embedding || j?.data;
      return Array.isArray(v) ? v : null;
    } catch { return null; }
  }
  function cos(a, b) { let s = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { s += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return s / (Math.sqrt(na) * Math.sqrt(nb) || 1); }
  async function computeWindowContext(key, text) {
    try {
      if (!/^private:/.test(String(key))) return;
      const d = open();
      const rows = d.prepare("SELECT t,text FROM entries WHERE kind='window_chat' AND channel='window' ORDER BY t DESC LIMIT 6").all();
      if (!rows.length) return;
      const lastT = Math.max(...rows.map((r) => Number(r.t || 0)));
      const n = Number(d.prepare('SELECT COUNT(*) c FROM raw_messages WHERE key=? AND t>?').get(String(key), lastT)?.c || 0);
      if (n >= 10) return d.prepare("DELETE FROM meta WHERE key='window_ctx'").run(), undefined;
      const v = await embedText(text);
      if (!v) return;
      let best = 0, line = '';
      for (const r of rows) {
        const rv = await embedText(r.text);
        if (!rv) continue;
        const c = cos(v, rv);
        if (c > best) { best = c; line = String(r.text || '').slice(0, 160); }
      }
      if (best < 0.55 || !line) return d.prepare("DELETE FROM meta WHERE key='window_ctx'").run(), undefined;
      d.prepare("INSERT INTO meta(key,value) VALUES('window_ctx',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({ t: Date.now(), key, text: line, score: best }));
    } catch { /* 忽略 */ }
  }
  function windowContextFor(key, text) {
    try {
      if (!/^private:/.test(String(key))) return '';
      const d = open();
      try {
        const c = d.prepare("SELECT value v FROM meta WHERE key='window_ctx'").get();
        const cv = c?.v ? JSON.parse(c.v) : null;
        if (cv && cv.key === key && Date.now() - Number(cv.t || 0) < 5 * 60e3) return '【窗口里刚聊过】' + cv.text + '（他可能在接着说这个）';
      } catch { /* 忽略 */ }
      const rows = d.prepare("SELECT t,text,meta_json FROM entries WHERE kind='window_chat' AND channel='window' ORDER BY t DESC LIMIT 6").all();
      if (!rows.length) return '';
      const lastT = Math.max(...rows.map((r) => Number(r.t || 0)));
      const n = Number(d.prepare('SELECT COUNT(*) c FROM raw_messages WHERE key=? AND t>?').get(String(key), lastT)?.c || 0);
      if (n >= 10) return '';
      const bigrams = (s) => { const x = String(s || '').replace(/[\s\p{P}]/gu, ''); const out = new Set(); for (let i = 0; i < x.length - 1; i++) out.add(x.slice(i, i + 2)); return out; };
      const a = bigrams(text);
      if (!a.size) return '';
      let best = 0, pick = [];
      for (const r of rows) {
        const b = bigrams(r.text);
        let hit = 0; for (const x of b) if (a.has(x)) hit++;
        const score = hit / Math.max(1, Math.min(a.size, b.size));
        if (score > best) { best = score; pick = [r]; }
      }
      if (best < 0.18) return '';
      const line = pick.map((r) => String(r.text || '').slice(0, 160)).join(' / ');
      return '【窗口里刚聊过】' + line + '（他可能在接着说这个）';
    } catch { return ''; }
  }
  function send(res, code, obj) {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  }
  function auth(req, url) {
    return req.headers['x-brain-token'] === token || url.searchParams.get('token') === token;
  }
  function body(req) {
    return new Promise((resolve) => {
      let s = '';
      req.on('data', (c) => { s += c; if (s.length > 2e6) req.destroy(); });
      req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } });
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/health') {
      identify();   // 懒认领：有人来问健康的时候顺手试一次
      const held = [...pending.values()].reduce((n, e) => n + (e.held ? e.events.length : 0), 0);
      return send(res, 200, { ok: true, now: Date.now(), lite: true, mode: 'say', say: sayRegistered, agent: !!grabAgent(), targetAgent: (() => { try { return String(grabAgent()?.id || ''); } catch { return ''; } })(), asleep: !awakeNow(), sleep: !!(sleepApi && typeof sleepApi.gateMessage === 'function'), held, self: selfId || '', target: targetId() || '', adopt: adoptCfg.mode, policy: toolPolicy.enabled ? (toolPolicyChannel || '未设') : 'off' });
    }
    if (!auth(req, url)) return send(res, 401, { ok: false, error: 'unauthorized' });

    if (req.method === 'POST' && url.pathname === '/appraise') {
      // 窗口里说的话：只评估情绪+火候，不触发回复（2026-11-10）
      let consentInfo = null;
      try {
        const b = await body(req);
        const text = String(b.text || '').trim();
        const key = String(b.key || 'private:' + String(config.ownerQQ || ''));
        if (!text) return send(res, 200, { ok: true, skipped: 'empty' });
        const uid = String(b.meta?.userId || config.ownerQQ || '');
        const isOwner = uid === String(config.ownerQQ || '');
        if (!emotionApi) return send(res, 200, { ok: false, why: 'no emotion' });
        const d = open();
        observeConsent(d, { text });
        const evs = emotionApi.appraise(text, { source: isOwner ? 'owner' : (/^group:/.test(key) ? 'group' : 'stranger'), owner: isOwner, target: uid, now: Date.now(), db: d });
        if (Array.isArray(evs) && evs.length) emotionApi.applyEvents(d, evs, { now: Date.now() });
        let heatAdded = 0;
        try {
          const type = classifyHeat(text);
          const chk = consentCheck(d, { text, type });
          consentInfo = chk;
          if (isOwner && type && !chk.violation) {
            const fw = {};
            for (const r of d.prepare('SELECT name,weight FROM persona_facets').all()) fw[r.name] = Number(r.weight || 0);
            try { for (const r of d.prepare('SELECT name,weight FROM preferences').all()) fw[r.name] = Number(r.weight || 0); } catch { /* 忽略 */ }
            const add = heatDelta(type, fw, { context: 'private' });
            if (add) {
  // 发布版：不再维护热度值
              d.prepare("INSERT INTO meta(key,value) VALUES('windowHeat',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({ t: Date.now(), add, type }));
              heatAdded = add;
            }
          }
          if (chk.violation) {
            d.prepare("INSERT INTO meta(key,value) VALUES('consent_violation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({ t: Date.now(), reason: chk.reason, text: text.slice(0, 120) }));
          }
        } catch { /* 忽略 */ }
        return send(res, 200, { ok: true, applied: (evs || []).map((e) => e.kind + ':' + Number(e.intensity).toFixed(2)), consent: consentInfo, heatAdded });
      } catch (e) { return send(res, 500, { ok: false, error: String(e?.message || e) }); }
    }
    if (req.method === 'POST' && url.pathname === '/publish') {
      const b = await body(req);
      const key = String(b.key || '');
      const text = String(b.text || '').trim();
      if (!text) return send(res, 200, { ok: true, admitted: false, why: 'empty' });
      // 幂等：同一条消息（messageId 相同）只收一次。
      // 判重落在库里，(key,messageId) 是主键，进程重启也挡得住；不是内存里记个数那种补丁。
      const mid = String(b.meta?.messageId || '').trim();
      if (replayGuard.enabled && mid) {
        try {
          const d0 = open();
          d0.exec("CREATE TABLE IF NOT EXISTS brain_seen_msg(key TEXT NOT NULL, msg_id TEXT NOT NULL, at INTEGER, woke INTEGER DEFAULT 0, PRIMARY KEY(key,msg_id))");
          try { d0.exec("ALTER TABLE brain_seen_msg ADD COLUMN woke INTEGER DEFAULT 0"); } catch { /* 已经有这列 */ }
          const ins = d0.prepare('INSERT OR IGNORE INTO brain_seen_msg(key,msg_id,at) VALUES(?,?,?)').run(key, mid, Date.now());
          if (!Number(ins.changes)) {
            // 2026-11-14：**判重不能只看"收过"，要看"处理成功过"**。
            //   适配器 publish 超时 → 落盘 → 补送；第一条其实已经插进判重表、但没叫醒她，
            //   补送就被当"重放"挡掉 —— 群里消息就是这么丢的（11:17 连丢 5 条）。
            //   现在：上次没叫醒、且已过 20 秒，就当新消息重新处理。
            let prevWoke = 1, prevAt = Date.now();
            try {
              const row = d0.prepare('SELECT woke, at FROM brain_seen_msg WHERE key=? AND msg_id=?').get(key, mid);
              prevWoke = Number(row?.woke ?? 1);
              prevAt = Number(row?.at || 0);
            } catch { /* 读不到就按老行为 */ }
            if (prevWoke === 0 && Date.now() - prevAt > 20000) {
              d0.prepare('DELETE FROM brain_seen_msg WHERE key=? AND msg_id=?').run(key, mid);
              log('重放但上次没叫醒（' + key + ' messageId=' + mid + '），重试');
            } else {
              log('重放挡住 ' + key + ' messageId=' + mid + '（这条已经收过了）');
              return send(res, 200, { ok: true, admitted: false, duplicate: true, why: '重放' });
            }
          }
          if (Math.random() < 0.02) {
            d0.prepare('DELETE FROM brain_seen_msg WHERE at < ?').run(Date.now() - Math.max(1, Number(replayGuard.ttlDays) || 7) * 86400e3);
          }
        } catch (e) { log('重放守卫失败（照常放行）: ' + String(e?.message || e).slice(0, 200)); }
      }
      const ev = {
        key, text,
        source: String(b.source || ''),
        kind: String(b.kind || ''),
        meta: b.meta && typeof b.meta === 'object' ? b.meta : {},
        proactive: b.proactive === true || String(b.source || '') === 'self',
        at: Date.now(),
      };
      try { rememberRecent(key, String(ev.meta?.from || ''), text, ev.at); } catch { /* 忽略 */ }
      // 崩坏到深处：群里不接，转私聊（2026-11-11）
      try {
        if (/^group:/.test(key)) {
          const br = JSON.parse(open().prepare("SELECT value v FROM meta WHERE key='broken_state'").get()?.v || 'null');
          if (br && Number(br.level || 1) >= 3) {
            open().prepare("INSERT INTO meta(key,value) VALUES('force_private',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({ t: Date.now(), from: key, mode: br.mode }));
            try {
              const d = open();
              d.exec("CREATE TABLE IF NOT EXISTS brain_outbox(id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, key TEXT, text TEXT, segments_json TEXT, delay_ms INTEGER, status TEXT, sent_at INTEGER)");
              d.prepare("INSERT INTO brain_outbox(t,key,text,segments_json,delay_ms,status) VALUES(?,?,?,NULL,0,'pending')").run(Date.now(), 'private:' + String(config.ownerQQ || ''), '……回私聊');
            } catch { /* 忽略 */ }
            return send(res, 200, { ok: true, admitted: false, held: true, why: '崩坏，转私聊' });
          }
        }
      } catch { /* 忽略 */ }
      try {
        const fr = open().prepare("SELECT value v FROM meta WHERE key='faint_state'").get();
        const f2 = fr?.v ? JSON.parse(fr.v) : null;
        if (f2 && Date.now() < Number(f2.until || 0)) {
          pushEvent(key, ev, { hold: true });
          log('她还昏着，先存着 ' + key);
          return send(res, 200, { ok: true, admitted: true, held: true, woke: false, why: '昏着' });
        }
      } catch { /* 忽略 */ }
      // 情绪：收到消息就按 dsh-her-emotion 的规则评估一次（以前 her-core 每句都做，裂脑后没人做，面板才一直冻着）
      try {
        if (emotionApi && !ev.proactive) {
          const ownerQQ = String(config.ownerQQ || '');
          const uid = String(ev.meta?.userId || '');
          const isOwner = !!uid && uid === ownerQQ;
          // 群里只在冲她来的消息上评估：别人互相骂，别把火记到她头上
          const directed = isOwner || !/^group:/.test(key) || ev.kind === 'at' || ev.kind === 'name';
          if (!directed) return;
          const evs = emotionApi.appraise(text, { source: isOwner ? 'owner' : (/^group:/.test(key) ? 'group' : 'stranger'), owner: isOwner, target: uid, now: ev.at, db: open() });
          if (Array.isArray(evs) && evs.length) {
            // 性格决定她被追问/打断时更气还是更羞（2026-11-10）
            try {
              const fw = {};
              for (const r of open().prepare('SELECT name,weight FROM persona_facets').all()) fw[r.name] = Number(r.weight || 0);
              const bump = (kind, d) => { const x = evs.find((e) => e.kind === kind); if (x) x.intensity = Math.max(0, Math.min(0.6, x.intensity + d)); else if (d > 0) evs.push({ kind, intensity: d, source: 'self', target: uid, cause: '被追问', intent: 'neutral', t: ev.at }); };
              if ((fw['傲娇'] || 0) >= 0.5 || (fw['毒舌'] || 0) >= 0.5) bump('怒', 0.08);
              if ((fw['敏感'] || 0) >= 0.5) bump('羞', 0.08);
              if ((fw['依赖'] || 0) >= 0.5) bump('念', 0.08);
              if ((fw['清冷'] || 0) >= 0.5) { bump('怒', -0.05); bump('羞', -0.05); }
              // 2026-11-13：单纯对"羞"的影响改成过渡带——0.55 起慢慢减，0.35 到满。
              // 原来 <=0.35 一刀切，等于某天早上醒来突然不害羞了。
            } catch { /* 忽略 */ }
            emotionApi.applyEvents(open(), evs, { now: ev.at });
            // 发布版：删掉了「单纯度」自动漂移整套（含自发好奇、自动回升）。

          }
        }
      } catch (e) { log('情绪评估失败 ' + String(e?.message || e).slice(0, 120)); }
      // 被放太久之后你才回来：另一种反应（2026-11-10）
      try {
        const ig = open().prepare("SELECT value FROM meta WHERE key='aftercare_ignored'").get();
        if (ig?.value) {
          const info = JSON.parse(ig.value) || {};
          const uid4 = String(ev.meta?.userId || '');
          if (uid4 === String(config.ownerQQ || '')) {
            const fw = {};
            for (const r of open().prepare('SELECT name,weight FROM persona_facets').all()) fw[r.name] = Number(r.weight || 0);
            const evs = [];
            if ((fw['傲娇'] || 0) >= 0.5) evs.push({ kind: '怒', intensity: 0.12, source: 'owner', target: uid4, cause: '被放太久，嘴硬', intent: 'neutral', t: ev.at });
            else if ((fw['依赖'] || 0) >= 0.45 || (fw['缺爱'] || 0) >= 0.45) { evs.push({ kind: '念', intensity: 0.15, source: 'owner', target: uid4, cause: '终于回来了', intent: 'neutral', t: ev.at }); evs.push({ kind: '惧', intensity: 0.08, source: 'owner', target: uid4, cause: '怕又被放着', intent: 'neutral', t: ev.at }); }
            else if ((fw['敏感'] || 0) >= 0.5) { evs.push({ kind: '耻', intensity: 0.12, source: 'owner', target: uid4, cause: '被放这么久', intent: 'neutral', t: ev.at }); evs.push({ kind: '愧', intensity: 0.1, source: 'owner', target: uid4, cause: '自己是不是不值得', intent: 'neutral', t: ev.at }); }
            else evs.push({ kind: '哀', intensity: 0.1, source: 'owner', target: uid4, cause: '被放太久', intent: 'neutral', t: ev.at });
            if (evs.length && emotionApi) emotionApi.applyEvents(open(), evs, { now: ev.at });
            open().prepare("DELETE FROM meta WHERE key='aftercare_ignored'").run();
            log('被放太久后回来');
          }
        }
      } catch { /* 忽略 */ }

        if (driveApi) {
          const ownerQQ = String(config.ownerQQ || '');
          const uid = String(ev.meta?.userId || '');
          if (uid && uid === ownerQQ && /抱|亲|想你|喜欢|爱你|乖|贴|蹭/.test(text)) {
            // 2026-11-13：占有欲一直没有"被满足"的通道，只会涨。他认了她、要了她，就该落地。
            driveApi.recordDriveEvent(open(), { target: ownerQQ, kind: 'possess', delta: -0.06, cause: '他认了我', now: ev.at });
          }
        }
      // 他的状态：只记主人私聊，不动声色地攒线索
      try {
        const ownerQQ2 = String(config.ownerQQ || '');
        if (String(ev.meta?.userId || '') === ownerQQ2 && /^private:/.test(key)) { noteOwnerMood(text, ev.at); warmVoice().catch(() => {}); }
      } catch { /* 忽略 */ }
      // 驱力输入：主人说话 = 有接触（久不联系时生活层会按“他一直在忙”慢慢涨 attach）
      try {
        if (driveApi) {
          const ownerQQ = String(config.ownerQQ || '');
          if (String(ev.meta?.userId || '') === ownerQQ) {
            driveApi.noteContact(open(), { target: ownerQQ, now: ev.at });
            bumpRelationDaily(open(), { warmth: 0.004, familiarity: 0.01, cause: '他来找我' });
          }
        }
      } catch { /* 忽略 */ }
      // ---- 群注意力：不是每条都叫醒她（私聊不受影响）----
      if (!ev.proactive && /^group:/.test(key) && inbound.enabled !== false) {
        const kk = String(ev.kind || '');
        const mentioned = kk === 'at';
        const called = kk === 'name';
        // 她把话接上了就别再拦：刚开口的 `engagedMs` 内、或这条是在回她，正常聊天都直接叫醒（2026-11-06 主人要求）
        const replyFrom = String(ev.meta?.reply?.from || '');
        const replyToMe = !!replyFrom && (inbound.selfNames || []).some((n) => n && replyFrom.includes(String(n)));
        const engaged = ev.at - attention.lastActiveAt(key) < Number(inbound.engagedMs || 120e3);
        // 她自己报的：「让我看图认东西的」接、「纯表情刷屏」不接。
        // 注意：不是“有图就叫醒”——光甩一张图不叫人，带话的图按话算分；
        // 真把她叫醒了，wake 里的【有图】会给她 messageId，她自己去认。
        const bareImage = /^\[图片\]$/.test(text.trim());
        // 「有人吹过头等我拆台的」：靠语义判吹牛，命中就醒（词表在 brain.config.json 的 inbound.challenge）
        const chalTopics = inbound.challenge?.topics || [];
        const chal = inbound.challenge?.enabled !== false && !bareImage ? await semanticHitOf(text, chalTopics) : null;
        const challengeHit = chal != null && chal >= Number(inbound.challenge?.threshold ?? 0.55);
        if (inQuietHours(ev.at)) {
          rememberSilent(key, ev);
          return send(res, 200, { ok: true, admitted: false, woke: false, why: '安静时段' });
        }
        // 连场：这条跟她刚聊的那段有没有关系（本地句向量，几十毫秒）
        let contHit = null;
        if (!bareImage && !mentioned && !called && !replyToMe && !engaged && !challengeHit) {
          contHit = await continuationHit(key, text, ev.at);
        }
        const contRelated = contHit != null && contHit >= Number(CONT.threshold);
        // 纯图也叫她看一眼：看不看、聊不聊、回不回图，她自己定（2026-11-10）
        if (bareImage) {
          const lastImg = Number(imageWakeAt.get(key) || 0);
          const imgCool = Number(config.imageWake?.cooldownMs ?? 300000);
          if (config.imageWake?.enabled !== false && ev.at - lastImg >= imgCool) {
            imageWakeAt.set(key, ev.at);
            ev.attn = { decision: 'image', score: 0, why: ['发图'] };
            log('注意力 ' + key + ' image（纯图也叫她看一眼）');
            // 2026-11-13：好奇心以前只有"一阵没看点新东西就涨"，没有落地的通道。
            // 看到一张新图 = 满足了一次好奇（记在 world 上：好奇心是对世界的）。
            try { if (driveApi) driveApi.recordDriveEvent(open(), { target: 'world', kind: 'curiosity', delta: -0.05, cause: '看了张新图', now: ev.at }); } catch { /* 忽略 */ }
          } else {
            rememberSilent(key, ev);
            return send(res, 200, { ok: true, admitted: false, woke: false, why: '纯图冷却中' });
          }
        } else if (mentioned || called || replyToMe || engaged || challengeHit || contRelated) {
          const why = mentioned ? '被@' : called ? '被叫' : replyToMe ? '回她' : challengeHit ? '吹牛(' + Number(chal).toFixed(2) + ')' : contRelated ? '连场(' + Number(contHit).toFixed(2) + ')' : '接话中';
          ev.attn = { decision: 'call', score: 0, why: [why] };
          log('注意力 ' + key + ' call ' + why + '（不拦）');
        } else {
          const beh = behaviorOf();
          // 阈值随主动程度浮动：想说话时 3 分就够，缩的时候要 4 分以上
          attention.wakeScore = Math.max(1.5, Number(inbound.wakeScore || 3) - (beh.init - 0.35) * 4);
          // 发呆是浅状态：叫醒值比醒着低一点，但比深睡高（深睡由睡眠门控管）
          // 发呆/幻想时：注意力阈值跟着降，但要按活动和深度算——用门控同一套数，不再各算各的
          try {
            const ddNow = daydreamInfo();
            if (ddNow) attention.wakeScore = Math.min(attention.wakeScore, ddNow.need);
          } catch { /* 忽略 */ }
          const sem = await semanticHitOf(text);
          // ★ 2026-11-13：**戳一戳必须叫醒**。
          //   它是冲她来的动作，不该走兴趣打分：18:32 那次能醒是碰巧，
          //   19:21 这次 text="戳了你一下" 打分为 0、小模型也说"不用回"，她就没反应。
          const isPoke = String(ev.kind || '') === 'poke' || ev.meta?.poke === true;
          // 2026-11-13 主人定的规则：她**开口后** 10 分钟内，同通道的消息都算"还在聊"——
          // 直接给她看，回不回她自己决定；连续 10 分钟她没说话，才回到注意力打分。
          // 用 lastSpokeAt（只用"她自己的话"算），不能用 lastActiveAt：
          // 后者被"叫醒"也会刷新，等于每条消息都在续期，永远回不到打分。
          const engagedMs = Number(inbound.engagedMs || 600000);
          const lastActive = Number(attention.lastSpokeAt?.(key) || 0);
          const engaged = lastActive > 0 && (Number(ev.at) || Date.now()) - lastActive <= engagedMs;
          const dec = attention.observe({ key, text, now: ev.at, mentioned, called: called || isPoke, semanticHit: sem != null && sem >= Number(semanticCfg.threshold ?? 0.55) });
          if (isPoke) { dec.decision = 'call'; dec.why = ['戳一戳']; dec.score = Math.max(Number(dec.score || 0), 5); }
          // 峰时：不是冲她来的（闲聊/兴趣）就提高门槛，少醒一次省一半钱；@她/叫她名字照旧叫醒。
          try {
            if (isPeakNow() && !isPoke && !mentioned && !called && !engaged && dec.decision === 'call'
              && Number(dec.score || 0) < Number(inbound.wakeScore || 3) + 1) {
              dec.decision = 'ignore';
              dec.why = [...(dec.why || []), '峰时省着点'];
            }
          } catch { /* 忽略 */ }
          // 5 分钟内还在聊：不管打分，直接给她看（回不回她自己定）
          if (engaged && dec.decision === 'ignore') {
            const mins = Math.max(0, Math.round(((Number(ev.at) || Date.now()) - lastActive) / 60000));
            dec.decision = 'call';
            dec.why = ['接话中(' + mins + '分)'];
            dec.score = Math.max(Number(dec.score || 0), 5);
          }
          log('注意力 ' + key + ' ' + dec.decision + ' score=' + dec.score + ' ' + (dec.why || []).join('/') + (sem != null ? ' 语义=' + sem : '') + (chal != null ? ' 吹牛语义=' + chal : ''));
        // 小模型复核：向量说"不理"时，边界带的那几条交给 CPU 上的 1.5B 再看一眼
        if (dec.decision === 'ignore' && JUDGE.enabled) {
          const inBand = sem == null || (Number(sem) >= Number(JUDGE.band[0]) && Number(sem) <= Number(JUDGE.band[1]));
          if (inBand) {
            const verdict = await judgeWorth(text);
            if (verdict === 'call') {
              dec.decision = 'call';
              dec.why = ['小模型'];
              dec.score = Math.max(Number(dec.score || 0), Number(inbound.wakeScore || 3));
              log('小模型复核 ' + key + ' → 回（向量 ' + (sem ?? 'null') + '）');
            } else if (verdict) {
              log('小模型复核 ' + key + ' → ' + verdict);
            }
          }
        }
          let moodWake = false;
          if (dec.decision === 'ignore' && !dec.meme) {
            const lastAt = Number(moodWakeAt.get(key) || 0);
            const p = Math.max(0.04, Math.min(0.32, 0.05 + beh.init * 0.25));
            if (ev.at - lastAt > 10 * 60e3 && Math.random() < p) {
              moodWake = true;
              moodWakeAt.set(key, ev.at);
              ev.attn = { decision: 'mood', score: dec.score, why: ['想插一句'] };
              // 2026-11-13：自主欲以前没有落地通道。她自己决定"想插一句"（没人叫她）——这就是自主。
              try { if (driveApi) driveApi.recordDriveEvent(open(), { target: 'self', kind: 'autonomy', delta: -0.05, cause: '自己决定插一句', now: ev.at }); } catch { /* 忽略 */ }
            }
          }
          if (dec.decision === 'ignore' && !moodWake) {
            // 群里的热闹她没接：这份“想被看见”记在群这个目标上（不是记在主人头上）
            try {
              if (driveApi && /^group:/.test(key)) driveApi.recordDriveEvent(open(), { target: key, kind: 'seen', delta: 0.03, cause: 'group_skipped', now: ev.at });
            } catch { /* 忽略 */ }
            rememberSilent(key, ev);
            noteDecision(key, 'ignore', '注意力:' + (dec.why || []).join('/'), Number(dec.score || 0) / 10);
            return send(res, 200, { ok: true, admitted: false, woke: false, why: '注意力:' + (dec.why || []).join('/'), score: dec.score });
          }
          if (!moodWake) ev.attn = dec;
        }
      }
      // 低价值的自主动作：只留言，不叫醒，等主人下次说话时一起看到（2026-11-12）
      if (b.passive === true || b.meta?.passive === true) {
        ev.passive = true;
        pushEvent(key, ev, { hold: true });
        return send(res, 200, { ok: true, admitted: true, woke: false, held: true, passive: true, why: '留言' });
      }
      // 睡着的判断交给睡眠插件；不该叫醒就替她存着，等醒了或下一次真叫她时一起送
      // 闹钟：到点必须叫（这是她自己定的），睡不睡回去由她决定
      const gate = (ev.meta && ev.meta.alarm)
        ? { wake: true, why: '闹钟' }
        : (Number(open().prepare('SELECT asleep FROM sleep_state WHERE id=1').get()?.asleep || 0) === 1 ? sleepGate(ev) : daydreamGate(ev));
      if (!gate.wake) {
        // 主动开口时她睡着：不叫醒，也不替她存（醒了再看这条念头就过时了）
        if (ev.proactive) return send(res, 200, { ok: true, admitted: true, woke: false, held: false, why: gate.why });
        pushEvent(key, ev, { hold: true });
        log('睡着，先存着 ' + key + '（' + gate.why + '）');
        return send(res, 200, { ok: true, id: Date.now(), score: 1, admitted: true, batched: true, woke: false, why: gate.why });
      }
      // 睡着了被这条叫醒的：wake 里要告诉她是被吵醒的，回完可以接着睡（2026-11-06 主人要求）
      if (gate.wake && gate.asleep) {
        ev.wokeFromSleep = true;
        try {
          if (emotionApi) emotionApi.applyEvents(open(), [
            { kind: '怒', intensity: 0.22, source: 'self', cause: '睡着被叫醒', intent: 'neutral', t: Date.now() },
          ], { now: Date.now() });
        } catch { /* 忽略 */ }
      }
      // 刚写完幻想就被叫：按写的内容给情绪（2026-11-10）
      try {
        const row = open().prepare("SELECT value FROM meta WHERE key='fantasy_afterglow'").get();
        if (row?.value) {
          const fa = JSON.parse(row.value) || {};
          const age = Date.now() - Number(fa.t || 0);
          const ttl = Math.max(10 * 60e3, Math.min(120 * 60e3, Number(fa.ttlMs || 30 * 60e3)));
          if (age < ttl && emotionApi) {
            const txt = String(fa.text || '') + ' ' + String(fa.title || '') + ' ' + String(fa.series || '');
            const evs = [{ kind: '惊', intensity: 0.18, source: 'self', cause: '正写着幻想被叫', intent: 'neutral', t: Date.now() }];
            if (/亲密|热|要|身体|忍不住|贴着/.test(txt)) {
              evs.push({ kind: '羞', intensity: 0.3, source: 'self', cause: '写的东西被撞见', intent: 'neutral', t: Date.now() });
            } else if (/他|重逢|想|抱/.test(txt)) {
              evs.push({ kind: '念', intensity: 0.25, source: 'self', cause: '正想着他', intent: 'neutral', t: Date.now() });
              evs.push({ kind: '羞', intensity: 0.2, source: 'self', cause: '被叫回神', intent: 'neutral', t: Date.now() });
            } else {
              evs.push({ kind: '喜', intensity: 0.1, source: 'self', cause: '被叫回神', intent: 'neutral', t: Date.now() });
            }
            emotionApi.applyEvents(open(), evs, { now: Date.now() });
            log('幻想被打断 情绪 ' + evs.map((x) => x.kind).join(','));
          }
          open().prepare("DELETE FROM meta WHERE key='fantasy_afterglow'").run();
        }
      } catch { /* 忽略 */ }
      if (gate.wake && gate.dd) endDaydreamIfAny(open(), ev.at || Date.now(), ev, gate.dd);
      // 小本本：这时候算好挂在这条事件上，wake 里直接用（这里能 await 向量排序）
      try { ev.factLine = await factLineFor(text); } catch { /* 忽略 */ }
      pushEvent(key, ev);
      noteDecision(key, 'reply', String(gate.why || ''), 0.9);
      return send(res, 200, { ok: true, id: Date.now(), score: 1, admitted: true, batched: true, woke: true, why: gate.why });
    }

    if (req.method === 'GET' && url.pathname === '/outbox') {
      const after = Number(url.searchParams.get('after') || 0);
      const limit = Math.min(20, Number(url.searchParams.get('limit') || 2));
      const rows = open().prepare("SELECT id,key,text,segments_json,delay_ms FROM brain_outbox WHERE status='pending' AND id>? ORDER BY id LIMIT ?").all(after, limit);
      return send(res, 200, { ok: true, items: rows.map((r) => ({ id: r.id, key: r.key, text: r.text, segments: r.segments_json ? JSON.parse(r.segments_json) : null, delayMs: r.delay_ms || 0 })) });
    }

    if (req.method === 'POST' && url.pathname === '/sent') {
      const b = await body(req);
      const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter((n) => n > 0);
      if (!ids.length) return send(res, 200, { ok: true, marked: 0 });
      const st = open().prepare(`UPDATE brain_outbox SET status='sent', sent_at=? WHERE id IN (${ids.map(() => '?').join(',')})`);
      const r = st.run(Date.now(), ...ids);
      return send(res, 200, { ok: true, marked: Number(r.changes || 0) });
    }

    if (req.method === 'POST' && url.pathname === '/heartbeat') {
      identify();
      releaseHeld('心跳时已经醒了');
      return send(res, 200, { ok: true, asleep: !awakeNow(), agent: !!grabAgent(), self: selfId || '', target: targetId() || '', held: [...pending.values()].reduce((n, e) => n + (e.held ? e.events.length : 0), 0) });
    }

    return send(res, 404, { ok: false, error: 'not found' });
  });

  // 端口被占：多半是"另一个她的窗口"先占着（开着旧窗口）。不退出，等它关掉再把端口接过来。
  function startServer() {
    server.listen(port, '127.0.0.1', () => log('http://127.0.0.1:' + port + ' db=' + dbPath + ' coreSessionId=' + (coreSessionId || '(未配置)') + ' 认领=' + adoptCfg.mode + ' 睡眠门控=' + (sleepApi ? '已挂上' : '没有（睡着也会叫醒）')));
  }
  server.on('error', (e) => {
    const code = String(e?.code || '');
    if (code === 'EADDRINUSE') {
      log('端口 ' + port + ' 被另一个她的窗口占着，10 秒后重试');
      const t = setTimeout(() => { try { server.close(); } catch { /* 忽略 */ } try { startServer(); } catch { /* 忽略 */ } }, 10000);
      t.unref?.();
      return;
    }
    log('server 错误 ' + String(e?.message || e));
  });
  startServer();
  try { ctx.effect(() => () => { try { server.close(); } catch { /* 忽略 */ } }); } catch { /* 忽略 */ }
}