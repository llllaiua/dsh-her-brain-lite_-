// 群聊/私聊的“条件层”：只算要不要接、什么立场、多少能量、隔多久，不生成任何句子。
// 2026-11-11：主人要求“只给条件，不教说话”。
import fs from 'node:fs';
const CFG = JSON.parse(fs.readFileSync(new URL('./社交条件.json', import.meta.url), 'utf8'));
const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
const num = (v) => Number(v || 0);
export function socialConditions(db, { key = '', directed = false, fromOwner = false, now = Date.now() } = {}) {
  try {
    db.exec('CREATE TABLE IF NOT EXISTS social_decisions(id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, key TEXT, respond TEXT, stance TEXT, energy TEXT, attention REAL, delay_ms INTEGER, facts TEXT)');
    const facets = {};
    try { for (const r of db.prepare('SELECT name,weight,enabled FROM persona_facets').all()) if (Number(r.enabled ?? 1)) facets[r.name] = num(r.weight); } catch { /* 忽略 */ }
    const emo = {};
    try { for (const r of db.prepare('SELECT kind,MAX(intensity) i FROM emotion_events WHERE t>=? GROUP BY kind').all(now - 30 * 60e3)) emo[r.kind] = num(r.i); } catch { /* 忽略 */ }
    let fatigue = 0, asleep = 0;
    try { const s = db.prepare('SELECT fatigue,asleep FROM sleep_state WHERE id=1').get() || {}; fatigue = num(s.fatigue); asleep = num(s.asleep); } catch { /* 忽略 */ }
    let availability = 'online', doing = '';
// 2026-11-15：**自闭会把自己锁死**。到期清零那段写在 her-life 的 tick 里，
// 而 tick 只在"有活动"时跑；她自闭 → 不回话 → 没活动 → tick 不跑 → 永远自闭。
// 这里在读取时就把到期的自闭当 online（顺带把库改回来）。
try {
  const l = db.prepare('SELECT availability, doing FROM life_state WHERE id=1').get() || {};
  availability = String(l.availability || 'online');
  doing = String(l.doing || '');
  if (availability === '自闭') {
    const ru = Number(db.prepare("SELECT value v FROM meta WHERE key='retreat_until'").get()?.v || 0);
    if (!ru || now >= ru) {
      availability = 'online';
      try {
        db.prepare("UPDATE life_state SET availability='online', doing='缓过来了', updated_at=? WHERE id=1").run(now);
        db.prepare("DELETE FROM meta WHERE key='retreat_until'").run();
      } catch { /* 忽略 */ }
    }
  }
} catch { /* 忽略 */ }
    try { const l = db.prepare('SELECT availability,doing FROM life_state WHERE id=1').get() || {}; availability = String(l.availability || 'online'); doing = String(l.doing || ''); } catch { /* 忽略 */ }
    let warmth = 0, trust = 0, stage = '';
    try { const p = db.prepare('SELECT warmth,trust,stage FROM people WHERE qq=?').get('') || {}; warmth = num(p.warmth); trust = num(p.trust); stage = String(p.stage || ''); } catch { /* 忽略 */ }
    let recentSelf = 0;
    try { recentSelf = Number(db.prepare('SELECT MAX(t) m FROM raw_messages WHERE key=? AND is_self=1').get(key)?.m || 0); } catch { /* 忽略 */ }
    const recent = recentSelf && now - recentSelf < 2 * 60e3;
    const busy = asleep || !['online', '发呆', '走神'].includes(availability);
    const A = CFG.注意力 || {};
    let attention = num(A.基础);
    if (directed) attention += num(A.被点名);
    if (fromOwner) attention += num(A.主人);
    attention += (warmth + trust) * 0.5 * num(A.亲近);
    attention += fatigue * num(A.疲劳);
    attention += (emo['怒'] || 0) * num(A.怒);
    if (busy) attention += num(A.忙);
    if (recent) attention += num(A.刚回过);
    attention = clamp(attention);
    const respond = attention >= num(A.现在) ? 'now' : attention >= num(A.晚点) ? 'later' : 'skip';

    const scores = {};
    for (const [label, w] of Object.entries(CFG.立场 || {})) {
      let s = 0;
      for (const [k, n] of Object.entries(w)) {
        s += k === '疲劳' ? fatigue * n : (k === '忙' ? (busy ? 1 : 0) * n : (facets[k] || 0) * n + (emo[k] || 0) * n);
      }
      scores[label] = s;
    }
    const stance = Object.entries(scores).sort((a, b) => b[1] - a[1])[0]?.[0] || '接梗';

    const E = CFG.能量 || {};
    const energy = fatigue < num(E.高 ?? 0.35) ? 'high' : fatigue < num(E.中 ?? 0.65) ? 'mid' : 'low';
    const D = CFG.延迟 || {};
    let delayMs = num(D.基础 ?? 1.5) * 1000 + (busy ? num(D.忙 ?? 3) * 1000 : 0) + fatigue * num(D.疲劳 ?? 2) * 1000 + Math.random() * 1500;
    delayMs = Math.max(800, Math.min(num(D.上限 ?? 9) * 1000, delayMs));

    const facts = [];
    if (directed) facts.push('这条是冲你来的');
    if (fromOwner) facts.push('是他在说');
    if (asleep) facts.push('你刚睡着，被这条叫醒');
    else if (busy) facts.push('你手头正忙');
    if (fatigue >= 0.55) facts.push('你有点累');
    if (recent) facts.push('你刚回过话');
    if (respond === 'skip') facts.push('你不太想接');
    else if (respond === 'later') facts.push('你想晚点再说');
    const stanceText = { 怼: '你现在更想怼回去', 软: '你现在偏软', 接梗: '你现在想接个梗', 问: '你现在想问回去', 冷淡: '你现在想冷淡一点', '说自己的': '你现在想说自己的事' };
    if (stanceText[stance]) facts.push(stanceText[stance]);
    if (energy === 'low') facts.push('你现在没什么力气展开');

    const out = { attention: Number(attention.toFixed(3)), respond, stance, energy, delayMs: Math.round(delayMs), facts, scores };
    try {
      db.prepare('INSERT INTO social_decisions(t,key,respond,stance,energy,attention,delay_ms,facts) VALUES(?,?,?,?,?,?,?,?)').run(now, key, respond, stance, energy, out.attention, out.delayMs, JSON.stringify(facts));
      db.prepare("INSERT INTO meta(key,value) VALUES('social_condition',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({ t: now, ...out }));
      db.prepare("DELETE FROM social_decisions WHERE id NOT IN (SELECT id FROM social_decisions ORDER BY id DESC LIMIT 200)").run();
    } catch { /* 忽略 */ }
    return out;
  } catch { return null; }
}