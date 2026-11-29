# dsh-her-brain-lite · 对话决策

> 一个一直在后台看着 QQ 群和私聊的调度器。
> **不生成一个字**，只决定：要不要叫醒她、叫醒时给她看什么、她说完的话怎么发出去。

![license](https://img.shields.io/badge/license-MIT-3DA639)
![node](https://img.shields.io/badge/node-%E2%89%A5%2022-339933)
![deps](https://img.shields.io/badge/%E7%A1%AC%E4%BE%9D%E8%B5%96-0-blue)

---

## 它做什么

模型（云端或本地）负责“说什么”，这个插件负责“什么时候说、说什么背景”。

三件事：

| 事 | 说明 |
|---|---|
| **叫不叫** | 不是每条消息都叫醒她，先算值不值得 |
| **给她看什么** | 叫醒时，把该看到的拼成一段话塞给模型 |
| **话怎么出去** | 她说完的话收进发送队列，等桥接来取 |

不调模型（除非你自己开了小模型复核）、不联网、只读写本地 SQLite。

## 凭什么决定叫不叫

按五层依次判：

```
① 被点名 / @ / 戳一戳          → 一定叫（除非她昏着）
② 刚说过话的 10 分钟内          → 算“还在聊”，直接给她看
③ 群里且没被叫                  → 算分：语义相似度 + 是否问句 + 兴趣词 + 刷屏
④ 分数落在边界带（0.30–0.65）   → 可选：交给本机小模型再看一眼
⑤ 都不满足                      → 不理，攒着
```

私聊不走这套：**私聊默认每条都给她看**。

## 和别的插件的关系

都不硬依赖，装了就真用，没装就用空实现（返回形状一致）：

| 插件 | 用来干什么 |
|---|---|
| `dsh-her-scene` | 热力 / 雷点 / 威胁 / 同意 / 事件情绪 |
| `dsh-her-sleep` | 梦的回放 |

**只装这一个也能跑**，只是少了剧情判断和梦。

另外它假设有一个“桥接”（QQ 侧）在推消息进来、拉回复出去。没有桥接时它照样能跑——只是没人喂它消息。

## 快速开始

### 让 AI 装

把 [`docs/安装.md`](docs/安装.md) 整份丢给 DSH，让它照着做。

### 手动装

1. 放到固定目录（路径别带中文和空格），例如 `D:\dsh-plugins\dsh-her-brain-lite`
2. profile 的 `package.json` 加：

```json
{ "dependencies": { "dsh-her-brain-lite": "link:D:/dsh-plugins/dsh-her-brain-lite" } }
```

3. `cordis.patch.yml` 末尾加：

```yaml
- insert:
    - id: her-brain-lite
      name: dsh-her-brain-lite
      config:
        ownerQQ: '<你的 QQ>'
```

4. 重启 DSH。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `db` | `~/.dsh/memory/instances/<instance>/memory.db` | 记忆库路径 |
| `ownerQQ` | 空 | 主人的 QQ，用来认“是不是他在说话” |
| `instance` | `default` | 实例名 |
| `port` | `8795` | 桥接往这里发消息 |
| `token` | `brain-local` | **发布版请改掉** |
| `coreSessionId` | 空 | 锁定某个窗口；不填 = 自动认领最后打开的窗口 |
| `adopt.mode` | `latest` | `latest` 自动认领 / `pinned` 只认 coreSessionId |
| `bridgeDir` | 空 | 桥接目录（表情库、表达时间戳在它的 `state/` 下） |
| `judge.enabled` | `false` | 小模型复核 |
| `judge.url` | `http://127.0.0.1:8782` | 小模型地址 |
| `toolPolicy.enabled` | — | 按通道少给一些工具（群聊 / 私聊 / 窗口三档） |

## 目录

```
lib/index.js         主体（约 3300 行，带分区表）
lib/attention.mjs    群注意力打分
lib/社交条件.mjs      要不要接话的细化判断
lib/社交条件.json     判断用的阈值
lib/media-burst.mjs  同一个人连发表情合成一条「[表情]×3」
lib/_deps.mjs        可选依赖层（没有兄弟插件也不崩）
lib/称呼池.json       她想换称呼时查的池子（已替换为示例，自己填）
brain.config.json    默认配置
judge/               小模型复核用的提示词与启动脚本
docs/                安装说明、功能说明
```

## 两个提醒

1. **`token` 默认是 `brain-local`**，正式用之前改成自己的串，否则同一台机器上的任何程序都能往它的端口发消息。
2. **称呼池是空的示例**。原包里那份是从真实聊天里长出来的，属于个人内容，没有放进来；自己按格式填即可。

## 许可

MIT。改、删、商用都行。
