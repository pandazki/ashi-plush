# 阿柿

一颗毛茸茸的柿子，给 AI 助手当头像用。毛是 WebGL2 实时画的，没有贴图素材，能摸、能戳，有八个状态，可以换轮廓和毛色。

预览：https://pandazki.github.io/ashi-plush/

## 用法

把 `ashi-plush.js`、`fur-shaders.js` 和 `stills/` 放在同一个目录。没有其他依赖，不用构建。

```js
import { createAshi, outlineFromPath } from './ashi-plush.js'

const bot = createAshi(document.querySelector('#avatar'), { size: 64 })

bot.set('work')      // 切换状态，随时可以打断
bot.look(0.6, -0.2)  // 看向右上方；不传参数就回到自然视线
bot.destroy()
```

| 状态 | 含义 |
|---|---|
| `idle` | 待命 |
| `listen` | 在听 |
| `think` | 在想 |
| `work` | 在干活 |
| `done` | 办成了 |
| `ask` | 等你定 |
| `error` | 出岔子 |
| `sleep` | 睡着了 |

| 选项 | 默认 | 说明 |
|---|---|---|
| `size` | `64` | 像素数，或 CSS 长度，如 `'100%'` |
| `fps` | `30` | 帧率上限。大图或能摸的建议 60 |
| `state` | `'idle'` | 起始状态 |
| `outline` | 柿子 | 64 个半径。用 `outlineFromPath(d, size)` 可以从闭合的 SVG 路径得到 |
| `colors` | 橙色 | `{ fur, leaf, stem, cheek, eye, tongue }`，只写要改的 |
| `fur` | `1` | 毛长倍数 |
| `leaves` | `true` | 要不要柿蒂 |
| `interactive` | `false` | 能不能摸 |
| `name` | `'阿柿'` | 读屏软件念的名字 |

## 本地预览

浏览器不允许从 `file://` 加载模块，要起一个本地服务：

```bash
python3 -m http.server 8000
```

然后打开 http://localhost:8000 。

## 怎么做到又毛又不卡

- 毛画一次存成图，之后贴着身体拉到新姿势；动得多了才重画，新旧两张图用 0.13 秒过渡。手在摸或轮廓在变时每帧重画。
- 动得慢就少更新，所有头像踩同一个节拍。
- 所有头像共用一个 WebGL 上下文，画完拷进各自的画布。
- 设备跟不上时自动减少毛的根数。

## 限制

- 需要显卡加速的 WebGL2。没有的设备显示 `stills/` 里的静止图，不能摸。
- 系统开了“减少动态效果”时只显示静止画面。
- 在桌面版 Chromium 和 WebKit 上测过。真手机、Windows 和 Firefox 还没测。
- 叶子一直在转，所以 `work` 是最费显卡的状态。

## 参考仓库

这是一个复现演示，参考的是 [meowsora/bloub](https://github.com/meowsora/bloub)（代码为 MIT 许可）：

- 想复现的是它毛绒角色的质感。
- “毛画一次、反复用”“没动就不重画”的省电思路也是跟它学的。

代码是重新写的，没有用 bloub 的代码、贴图或角色。
