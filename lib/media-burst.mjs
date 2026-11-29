// 表情/图片连发（media session）：把同一个人连着甩来的一串表情/图片，在「叫醒她的那一段」里合成一条。
//
// 为什么要有：
//   QQ 上斗图是真事——对方会连着甩三四张表情。原来它们会变成「同一批 3 条」里的三行，
//   她看到的是三条一模一样的「[表情]」，就容易一张一张回（真人不会这么干）。
//   合成「[表情]×3」之后，她才有可能按一组来回应：1～3 条气泡收住。
//
// 只改**给她看的那几行**：事件本身、messageId、入库、唤醒判断全都不动。
//
// 不变量：
//   ① 合并项必须带 `meta.messageIds`（组内每一条的 messageId），否则她想看图/收藏时没有入口；
//   ② 只在「纯表情/纯图片」且同一个人、间隔 ≤ windowMs 时合并；带文字/引用/拍一拍的一律不并；
//   ③ 不乱序、不丢事件：其余事件原样留在原位；
//   ④ 单张不成组（至少 2 条），否则原样返回同一个对象。

export const MEDIA_BURST_DEFAULTS = Object.freeze({
  enabled: true,
  windowMs: 45000,
  maxGroup: 9
});

// 纯表情/纯图片：整条消息只由这些段拼成（桥接拼出来的形态就是 [图片] / [表情] / [表情:笑死]）
const MEDIA_ONLY_RE = /^(?:\[(?:图片|表情[^\]]*|动画表情|超级表情)\])+$/;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeBurstOptions(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: src.enabled !== false,
    windowMs: clampInt(src.windowMs, MEDIA_BURST_DEFAULTS.windowMs, 0, 10 * 60 * 1000),
    maxGroup: clampInt(src.maxGroup, MEDIA_BURST_DEFAULTS.maxGroup, 1, 50)
  };
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 这条事件是不是「只有表情/图片」——自己发的、带转发的都不算。 */
export function isMediaOnlyEvent(event) {
  if (!isRecord(event)) return false;
  if (event.proactive || String(event.source || '') === 'self') return false;
  const text = String(event.text || '').trim();
  if (!text) return false;
  if (!MEDIA_ONLY_RE.test(text)) return false;
  return true;
}

function whoOf(event) {
  const meta = isRecord(event?.meta) ? event.meta : {};
  return {
    userId: meta.userId == null ? '' : String(meta.userId),
    from: String(meta.from || '')
  };
}

function sameWho(a, b) {
  const x = whoOf(a);
  const y = whoOf(b);
  if (x.userId && y.userId) return x.userId === y.userId;
  return Boolean(x.from) && x.from === y.from;
}

function stickerOrImageWord(text) {
  return /\[图片\]/.test(text) ? '图片' : '表情';
}

function buildBurst(members) {
  const first = members[0];
  const last = members[members.length - 1];
  const ids = members
    .map((m) => String(m?.meta?.messageId ?? '').trim())
    .filter(Boolean);
  const words = new Set(members.map((m) => stickerOrImageWord(String(m.text || ''))));
  const word = words.size === 1 ? [...words][0] : '表情/图片';
  const meta = { ...(isRecord(first.meta) ? first.meta : {}) };
  if (ids.length) meta.messageIds = ids;
  const burst = {
    ...first,
    // 保留方括号写法（[表情]×3）：别处按 /\[图片\]|\[表情\]/ 找「有图事件」的正则还能命中。
    text: `[${word}]×${members.length}`,
    meta,
    at: last.at || first.at,
    burstCount: members.length
  };
  return burst;
}

/**
 * 把连续的纯表情/图片事件合成一条。输入输出都是事件数组（元素形状不变，只是多了合成项）。
 * @param {Array} events 同一个会话的一批事件（按时间正序）
 * @param {object} options { enabled, windowMs, maxGroup }
 */
export function collapseMediaBursts(events, options = {}) {
  const opts = normalizeBurstOptions(options);
  const list = Array.isArray(events) ? events : [];
  if (!opts.enabled) return list.slice();
  const out = [];
  let members = [];
  const flush = () => {
    if (!members.length) return;
    out.push(members.length > 1 ? buildBurst(members) : members[0]);
    members = [];
  };
  for (const event of list) {
    if (!isMediaOnlyEvent(event)) {
      flush();
      out.push(event);
      continue;
    }
    if (members.length) {
      const prevAt = Number(members[members.length - 1].at);
      const nextAt = Number(event.at);
      const gapOk = Number.isFinite(prevAt) && Number.isFinite(nextAt) ? nextAt - prevAt <= opts.windowMs : false;
      if (!sameWho(members[0], event) || !gapOk) flush();
    }
    if (members.length >= opts.maxGroup) flush();
    members.push(event);
  }
  flush();
  return out;
}

/** 合成项带出来的一句话（只在真的合并了的时候才注入，平时不花 token）。 */
export function burstHintLine(burst, key) {
  if (!burst || !burst.burstCount || burst.burstCount < 2) return '';
  const ids = Array.isArray(burst.meta?.messageIds) ? burst.meta.messageIds : [];
  const idText = ids.length ? `（messageId=${ids.join(',')}）` : '';
  return `【连发】对方一口气发了 ${burst.burstCount} 张表情/图片${idText}。这是一个回合的事：回一组就够，1～3 条气泡收住，别一张一张回；最多挑 2 张合心的用 qq_get_message_images 看清或 qq_collect_sticker 收藏（要收藏就用 messageIds 一次收，别逐张调）。`;
}
