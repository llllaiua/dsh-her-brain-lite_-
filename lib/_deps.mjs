// 可选依赖层：scene / sleep 这两个插件不在时，脑子也要能跑
// 有就真用，没有就给"什么都不做"的空实现（返回值形状跟原函数一致）
//
// 为什么不在 index.js 里直接 try/catch：ESM 的静态 import 一旦失败，
// 整个模块加载就会抛错 —— 插件直接起不来。所以集中到这里。

const noopNum = () => 0;
const noopNull = () => null;
const noopArr = () => [];
const noopStr = () => '';
const noopBool = () => false;

let heatDelta = noopNum;
let classifyHeat = noopStr;
let classifyHeatSmart = noopStr;
let tabooOrRequest = noopNull;
let threatReaction = noopNull;
let coercedReaction = noopNull;
let abandonReaction = noopNull;
let jealousyReaction = noopNull;
let identityWilling = noopBool;
let eventEmotions = noopArr;
let observeConsent = noopNull;
let getConsent = noopNull;
let consentCheck = noopNull;
let consentLine = noopStr;
let recallDream = noopNull;

const tried = [];

async function load(url, names) {
  try {
    const m = await import(url);
    for (const n of names) if (typeof m[n] === 'function') globalThis.__herDeps[n] = m[n];
    tried.push('✔ ' + url);
  } catch (e) {
    tried.push('· 跳过 ' + url + '（' + String(e && e.message || e).slice(0, 60) + '）');
  }
}

globalThis.__herDeps = globalThis.__herDeps || {};

await load('../../dsh-her-scene/lib/热力.mjs', ['heatDelta', 'classifyHeat', 'classifyHeatSmart']);
await load('../../dsh-her-scene/lib/雷点.mjs', ['tabooOrRequest', 'threatReaction']);
await load('../../dsh-her-scene/lib/威胁.mjs', ['coercedReaction', 'abandonReaction', 'jealousyReaction', 'identityWilling']);
await load('../../dsh-her-scene/lib/事件情绪.mjs', ['eventEmotions']);
await load('../../dsh-her-scene/lib/同意.mjs', ['observeConsent', 'getConsent', 'consentCheck', 'consentLine']);
await load('../../dsh-her-sleep/lib/梦.mjs', ['recallDream']);

const D = globalThis.__herDeps;
if (typeof D.heatDelta === 'function') heatDelta = D.heatDelta;
if (typeof D.classifyHeat === 'function') classifyHeat = D.classifyHeat;
if (typeof D.classifyHeatSmart === 'function') classifyHeatSmart = D.classifyHeatSmart;
if (typeof D.tabooOrRequest === 'function') tabooOrRequest = D.tabooOrRequest;
if (typeof D.threatReaction === 'function') threatReaction = D.threatReaction;
if (typeof D.coercedReaction === 'function') coercedReaction = D.coercedReaction;
if (typeof D.abandonReaction === 'function') abandonReaction = D.abandonReaction;
if (typeof D.jealousyReaction === 'function') jealousyReaction = D.jealousyReaction;
if (typeof D.identityWilling === 'function') identityWilling = D.identityWilling;
if (typeof D.eventEmotions === 'function') eventEmotions = D.eventEmotions;
if (typeof D.observeConsent === 'function') observeConsent = D.observeConsent;
if (typeof D.getConsent === 'function') getConsent = D.getConsent;
if (typeof D.consentCheck === 'function') consentCheck = D.consentCheck;
if (typeof D.consentLine === 'function') consentLine = D.consentLine;
if (typeof D.recallDream === 'function') recallDream = D.recallDream;

export {
  heatDelta, classifyHeat, classifyHeatSmart,
  tabooOrRequest, threatReaction,
  coercedReaction, abandonReaction, jealousyReaction, identityWilling,
  eventEmotions,
  observeConsent, getConsent, consentCheck, consentLine,
  recallDream,
};
