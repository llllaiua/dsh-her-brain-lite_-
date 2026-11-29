// 群注意力：全收，但只有分数够才叫醒。不调模型。
// 从薄桥接 lib/attention.mjs 挪过来的（2026-11-06），规则没改：
// 被@/被叫 +5，提问 +2，精确兴趣 +3，语义兴趣 +3，泛兴趣 +broadWeight，复读 +1，刚说过 -3，够 wakeScore 才叫醒。
const STOP = /[\s，。！？!?、,.~～…]/g;
const QUESTION = /[?？]|吗|怎么|为什么|为啥|哪个|有没有|是不是|能不能|会不会|谁/;

function norm(s) { return String(s || '').replace(STOP, '').toLowerCase(); }

export class Attention {
  constructor({ interests = [], broadInterests = [], broadWeight = 1, wakeScore = 3, memeCooldownMs = 20 * 60e3, speakCooldownMs = 3 * 60e3, interestCooldownMs = 5 * 60e3 } = {}) {
    this.interests = interests.map(norm).filter(Boolean);
    this.broadInterests = broadInterests.map(norm).filter(Boolean);
    this.broadWeight = Number(broadWeight) || 1;
    this.wakeScore = Number(wakeScore) || 3;
    this.memeCooldownMs = memeCooldownMs;
    this.speakCooldownMs = speakCooldownMs;
    this.interestCooldownMs = Number(interestCooldownMs) || 5 * 60e3;
    this.state = new Map();
  }

  st(key) {
    if (!this.state.has(key)) this.state.set(key, { recent: [], lastSpoke: 0, memeUntil: 0, lastInterestAt: 0 });
    return this.state.get(key);
  }

  noteSpoke(key, now = Date.now()) { this.st(key).lastSpoke = now; }

  lastSpokeAt(key) { return Number(this.st(key).lastSpoke || 0); }

  // 被叫醒也算"在聊"：对话还在继续的时候，别聊两句又把她按回潜水
  noteWake(key, now = Date.now()) { this.st(key).lastActive = now; }

  lastActiveAt(key) {
    const s = this.st(key);
    return Math.max(Number(s.lastSpoke || 0), Number(s.lastActive || 0));
  }

  setInterests({ precise = [], broad = [] } = {}) {
    this.interests = precise.map(norm).filter(Boolean);
    this.broadInterests = broad.map(norm).filter(Boolean);
  }

  isMeme(key, text) {
    const s = this.st(key);
    s.recent.push(norm(text));
    if (s.recent.length > 5) s.recent.shift();
    const n = s.recent.filter(Boolean);
    if (n.length < 4) return false;
    const last = n[n.length - 1];
    return n.slice(0, -1).filter((x) => x === last).length >= 2;
  }

  observe({ key, text = '', now = Date.now(), mentioned = false, called = false, question = null, semanticHit = false } = {}) {
    const s = this.st(key);
    const t = norm(text);
    if (!mentioned && !called && now - Number(s.lastInterestAt || 0) < this.interestCooldownMs) {
      return { key, score: 0, decision: 'ignore', why: ['兴趣冷却'], meme: false, question: QUESTION.test(String(text)) };
    }
    const isQuestion = question == null ? QUESTION.test(String(text)) : !!question;
    const meme = this.isMeme(key, text);
    let score = 0;
    const why = [];
    if (mentioned) { score += 5; why.push('被@'); }
    if (called) { score += 5; why.push('被叫'); }
    if (isQuestion) { score += 2; why.push('提问'); }
    const hit = this.interests.find((x) => x && t.includes(x));
    if (hit) { score += 3; why.push('兴趣:' + hit); }
    else if (semanticHit) { score += 3; why.push('语义兴趣'); }
    else { const broad = this.broadInterests.find((x) => x && t.includes(x)); if (broad) { score += this.broadWeight; why.push('泛兴趣:' + broad); } }
    if (meme) { score += 1; why.push('复读'); }
    if (now - s.lastSpoke < this.speakCooldownMs) { score -= 3; why.push('刚说过'); }
    let decision = 'ignore';
    if (meme && now > s.memeUntil && !mentioned && !called) {
      decision = 'meme';
      s.memeUntil = now + this.memeCooldownMs;
    } else if (score >= this.wakeScore) {
      decision = mentioned || called ? 'call' : 'interest';
      if (decision === 'interest') s.lastInterestAt = now;
    }
    return { key, score, decision, why, meme, question: isQuestion };
  }
}
