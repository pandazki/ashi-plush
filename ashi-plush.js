// 阿柿毛绒版：实时毛发渲染的角色头像。WebGL2，无依赖，无贴图素材。
//
//   const bot = new Ashi(el, { size: 96 })
//   bot.set('work')        // idle listen think work done ask error sleep
//   bot.look(0.5, -0.3)    // 看向某处，不传参数回到自然视线
//   bot.pet(x, y, dx, dy)  // 摸一下（interactive: true 时鼠标和手指会自动触发）
//
// 毛不是每帧都重画：画好一张存起来，之后贴着身体拉到新姿势；动得多了、拉不准了，才重画一次。
// 动得慢就少更新几次，而且所有头像踩同一个节拍，中间的帧整条流水线都能歇着。
// 所有头像共用一个 WebGL 上下文，画完拷进各自的 2D 画布，所以一页放几十个也不会撞上浏览器的上下文数量限制。
import { GROW, FUR, FRAG, NOFRAG, SKIN, LEAFGROW, LEAF, LEAFSKIN, BEAD, BEADFRAG, SHADOW, SHADOWFRAG, WARP, WARPFRAG } from './fur-shaders.js'

const TAU = Math.PI * 2
const N = 64
const smooth = (t) => t * t * (3 - 2 * t)
const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v))
const lerp = (a, b, t) => a + (b - a) * t
const wave = (t, hz, ph = 0) => Math.sin((t * hz + ph) * TAU)
const gap = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)))
const ANGLES = Array.from({ length: N }, (_, i) => (i / N) * TAU)

/* ---------- 向量和矩阵（列主序） ---------- */
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const norm = (a) => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l] }
const mul3 = (a, b) => { const o = new Array(9); for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) o[c * 3 + r] = a[r] * b[c * 3] + a[3 + r] * b[c * 3 + 1] + a[6 + r] * b[c * 3 + 2]; return o }
const app = (m, v) => [m[0] * v[0] + m[3] * v[1] + m[6] * v[2], m[1] * v[0] + m[4] * v[1] + m[7] * v[2], m[2] * v[0] + m[5] * v[1] + m[8] * v[2]]
const appT = (m, v) => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]]
const rotX = (a) => [1, 0, 0, 0, Math.cos(a), Math.sin(a), 0, -Math.sin(a), Math.cos(a)]
const rotY = (a) => [Math.cos(a), 0, -Math.sin(a), 0, 1, 0, Math.sin(a), 0, Math.cos(a)]
const rotZ = (a) => [Math.cos(a), Math.sin(a), 0, -Math.sin(a), Math.cos(a), 0, 0, 0, 1]
function mul4(a, b) { const o = new Float32Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]; return o }

/* ---------- 轮廓：64 个等角度半径，从右侧开始顺时针 ---------- */
export function outlineFromPath(d, size = 1) {
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', d)
  const total = path.getTotalLength()
  const pts = Array.from({ length: 480 }, (_, i) => path.getPointAtLength((i / 480) * total)).map((p) => [p.x, p.y])
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1])
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2
  const radii = ANGLES.map((a) => {
    const dx = Math.cos(a), dy = Math.sin(a)
    let far = 0
    pts.forEach(([px, py], i) => {
      const [qx, qy] = pts[(i + 1) % pts.length]
      const ax = px - cx, ay = py - cy, ex = qx - px, ey = qy - py, den = dx * ey - dy * ex
      if (Math.abs(den) < 1e-9) return
      const hit = (ax * ey - ay * ex) / den, along = (ax * dy - ay * dx) / den
      if (hit > far && along >= -1e-6 && along <= 1 + 1e-6) far = hit
    })
    return far || 0.4
  })
  const k = size / Math.max(...radii)
  return radii.map((r) => r * k)
}

export const PERSIMMON = ANGLES.map((a) => {
  const body = ((Math.abs(Math.cos(a)) / 1.06) ** 2.4 + (Math.abs(Math.sin(a)) / 0.88) ** 2.4) ** (-1 / 2.4)
  return body * (1 - 0.06 * Math.exp(-((gap(a, -Math.PI / 2) / 0.36) ** 2)) - 0.03 * Math.exp(-((gap(a, Math.PI / 2) / 0.4) ** 2)))
})

/* ---------- 八个状态 ----------
   look 是头的朝向（弧度），eye 是 [半宽, 半高, 弯度]，mouth 同理再加张开程度。
   puff 是毛的长度倍数，lean 是毛倒伏的角度：炸毛就是 puff 大、lean 小。 */
const DOT = [0.108, 0.142, 0]
const eyes = (l, r = l) => [l, r]
const REST = { x: 0, y: 0, yaw: 0, pitch: 0, roll: 0, sx: 1, sy: 1, spin: 0, lift: -0.1, puff: 1, lean: 1.14, wag: [0, 0, 0, 0] }

export const STATES = {
  idle: {
    label: '待命', eye: eyes(DOT), mouth: [0.08, 0.021, -0.035, 0], cheek: 0.5, wander: 1,
    motion: (t) => ({ roll: 0.02 * wave(t, 0.17), sy: 1 + 0.012 * wave(t, 0.3), lift: -0.1 + 0.05 * wave(t, 0.29) }),
  },
  listen: {
    label: '在听', eye: eyes([0.118, 0.162, 0]), mouth: [0.058, 0.02, -0.024, 0], cheek: 0.5, wander: 0.3,
    motion: (t) => ({ yaw: -0.3, pitch: -0.04, roll: -0.13 + 0.012 * wave(t, 0.4), sy: 1.05 + 0.014 * wave(t, 1.6), lift: 0.72 + 0.12 * wave(t, 1.6) * (0.6 + 0.4 * wave(t, 0.35)), puff: 1.04 }),
  },
  think: {
    label: '在想', eye: eyes([0.1, 0.128, 0]), mouth: [0.05, 0.021, 0.014, 0], cheek: 0.35, wander: 0.35,
    motion: (t) => ({
      yaw: 0.42, pitch: -0.24 + 0.03 * wave(t, 0.26), roll: 0.09 + 0.05 * wave(t, 0.26), lift: -0.08,
      wag: [0, 1, 2, 3].map((i) => 0.5 * Math.max(0, wave(t, 0.7, -i / 4)) ** 3 * 1.3),
    }),
  },
  work: {
    label: '在干活', eye: eyes([0.115, 0.07, 0]), mouth: [0.065, 0.02, 0, 0], cheek: 0.35, wander: 0.15,
    motion: (t) => ({ yaw: 0.07 * wave(t, 0.23), pitch: 0.1, roll: 0.035 * wave(t, 0.45), y: 0.2 * clamp(t * 2.5) + 0.045 * wave(t, 0.8), spin: 15 * Math.max(0, t - 0.15), sy: 1.02, lift: 0.34, lean: 1.05 }),
  },
  done: {
    label: '办成了', eye: eyes([0.125, 0.034, 0.085]), mouth: [0.115, 0.066, -0.04, 1], cheek: 1, wander: 0.3,
    motion: (t) => {
      const h = hop(t, 0.17, 0.6, 0.42) ?? hop(t - 0.79, 0.02, 0.36, 0.2) ?? hop((t - 1.17) % 2.6 - 1.7, 0.1, 0.34, 0.16) ?? { y: 0, sy: 1 }
      return { ...h, yaw: TAU * ease(clamp((t - 0.17) / 0.68)), roll: 0.05 * wave(t, 0.55), pitch: -0.05, lift: 0.3 + h.y * 0.5, puff: 1.12 }
    },
  },
  ask: {
    label: '等你定', eye: eyes([0.13, 0.172, 0], [0.106, 0.134, 0]), mouth: [0.045, 0.048, 0, 0.7], cheek: 0.5, wander: 0.25,
    motion: (t) => ({ yaw: -0.14, pitch: -0.08, roll: 0.17 + 0.03 * wave(t, 0.42), lift: -0.08, wag: [1.05 + 0.32 * wave(t, 1.3), 0, 0, 0], spin: 0.35 }),
  },
  error: {
    label: '出岔子', eye: eyes([0.085, 0.1, 0]), shock: [0.125, 0.145, 0], mouth: [0.085, 0.021, 0.05, 0], cheek: 0.12, wander: 0.2,
    motion: (t) => t < 0.75
      ? { x: 0.05 * wave(t, 9) * (1 - t), y: 0.12 * Math.max(0, Math.sin((t / 0.34) * Math.PI)) * (t < 0.34), sy: 1.05, lift: 0.85, puff: 1.7, lean: 0.06 }
      : { sy: 0.87 + 0.01 * wave(t, 0.3), pitch: 0.2, roll: 0.02 * wave(t, 0.2), lift: -0.5, puff: 0.92, lean: 1.36 },
  },
  sleep: {
    label: '睡着了', eye: eyes([0.115, 0.026, -0.05]), mouth: [0.036, 0.03, 0, 0.5], cheek: 0.6, wander: 0, shut: true,
    motion: (t) => ({ yaw: 0.12, pitch: 0.16, roll: 0.07, sy: 0.85 + 0.035 * wave(t, 0.22), lift: -0.32 + 0.05 * wave(t, 0.22), puff: 1 + 0.05 * wave(t, 0.22), lean: 1.26 }),
  },
}

const ease = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2)
/** 蹲、跳、落地。不在这一跳的时间里就返回 undefined。 */
function hop(t, crouch, span, height) {
  if (t < 0 || t > crouch + span) return undefined
  if (t < crouch) return { y: 0, sy: 1 - 0.2 * Math.sin((t / crouch) * Math.PI * 0.5) }
  const p = (t - crouch) / span
  return { y: height * 4 * p * (1 - p), sy: 1 + 0.12 * Math.abs(1 - 2 * p) }
}

/* 弹簧：每个量都有自己的频率和阻尼，随时换目标都接得上 */
const SPRINGS = { x: [34, 0.8], y: [55, 1], yaw: [10, 0.72], pitch: [10, 0.7], roll: [9, 0.5], sx: [20, 0.6], sy: [24, 0.3], spin: [30, 1], puff: [17, 0.42], lean: [11, 0.7] }
class Spring {
  constructor(v, w, z) { this.v = v; this.d = 0; this.w = w; this.z = z }
  to(goal, dt) {
    const n = Math.max(1, Math.ceil(dt * this.w / 0.35)), h = dt / n
    for (let i = 0; i < n; i++) { this.d += (this.w * this.w * (goal - this.v) - 2 * this.z * this.w * this.d) * h; this.v += this.d * h }
    return this.v
  }
}

/* ---------- 配色：给一个毛色，根和尖自动推出来 ---------- */
const lin = (h) => [1, 3, 5].map((i) => (parseInt(h.slice(i, i + 2), 16) / 255) ** 2.2)
const mixc = (a, b, t) => a.map((v, i) => lerp(v, b[i], t))
export const COLORS = { fur: '#f2701d', leaf: '#6f9a35', stem: '#7a5433', cheek: '#e8262a', eye: '#1a0d0a', tongue: '#e8605c' }
function palette(c) {
  const raw = lin(c.fur), lum = dot(raw, [0.3, 0.59, 0.11]), m = raw.map((v) => v * (1 - 0.24 * lum * lum)) // 很浅的毛压暗一点，免得糊成一片白
  const root = m.map((v) => v ** 1.25 * 0.62)
  return {
    root, mid: m, tip: mixc(m.map((v) => v * (1.3 - 0.32 * lum) + 0.012), [1, 0.86, 0.6], 0.09 + 0.12 * lum),
    leafRoot: lin(c.leaf).map((v) => v ** 1.25 * 0.6), leafTip: lin(c.leaf).map((v) => v * 1.45 + 0.01),
    stem: lin(c.stem), cheek: lin(c.cheek), ink: lin(c.eye).map((v) => v * 0.6), glow: mixc(m, [1, 1, 1], 0.12), tongue: lin(c.tongue),
  }
}

/* ---------- 共用的 WebGL ---------- */
let G = null
const MAXPX = 1400 // 共用画布的边长上限；从小开始，不够才变大
const FULL = 220000 // 毛的总根数上限，按画面大小取前面的一段
const ROWS = 64 // 轮廓表的行数，一批最多画几个头像
const ROOM = FULL * 1.6, LEAFN = 40000, LEAFROOM = LEAFN * 3 // 缓冲里最多容纳多少根毛、多少根叶绒
const BUDGET = FULL * 1.2 // 一帧最多重画多少根毛，超出的下一帧再说，先用旧图顶着
const STEADY = 0.08 // 挪动不到这么多像素就不动画布
const PACES = [[3, 15], [12, 30]] // [每秒挪动不到多少 CSS 像素, 每秒更新几次]，再快就按 fps 上限更新
const PHASES = 8, SPARE = PHASES + 2 // 叶子存几张旧图：转起来四片对称，每 90 度重复一次，挑最接近的一张来用
const FADE = 0.13 // 重画之后，新图用这么多秒盖过旧图，看不出换过

function r2(i) { const g = 1.32471795724; return [(0.5 + i / g) % 1, (0.5 + i / (g * g)) % 1] }
function dirs(i) { const [a, b] = r2(i); const y = 1 - 2 * a, s = Math.sqrt(1 - y * y); return [s * Math.cos(b * TAU), y, s * Math.sin(b * TAU)] }
function rng(seed) { return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } }

function strands(count, clumps) {
  const rnd = rng(7), K = 36, at = (v) => Math.floor((v + 1.05) * K / 2.1)
  const cen = new Float32Array(clumps * 4), cell = Array.from({ length: K * K * K }, () => null)
  for (let i = 0; i < clumps; i++) {
    const c = norm(dirs(i).map((v) => v + (rnd() - 0.5) * 0.05)), k = (at(c[0]) * K + at(c[1])) * K + at(c[2])
    cen.set([...c, rnd()], i * 4); (cell[k] ??= []).push(i)
  }
  // 每个格子先收好周围 27 格里的毛簇，种毛时只查一次
  const near = cell.map(() => null)
  const around = (a, b, c) => {
    const l = []
    for (let x = Math.max(0, a - 1); x <= Math.min(K - 1, a + 1); x++) for (let y = Math.max(0, b - 1); y <= Math.min(K - 1, b + 1); y++) for (let z = Math.max(0, c - 1); z <= Math.min(K - 1, c + 1); z++) l.push(...(cell[(x * K + y) * K + z] ?? []))
    return l
  }
  const out = new Float32Array(count * 12), g = 1.32471795724, g2 = g * g
  for (let i = 0, o = 0; i < count; i++, o += 12) {
    const a = 1 - 2 * ((0.5 + i / g) % 1), b = ((0.5 + i / g2) % 1) * TAU, q = Math.sqrt(1 - a * a)
    let x = q * Math.cos(b) + (rnd() - 0.5) * 0.012, y = a + (rnd() - 0.5) * 0.012, z = q * Math.sin(b) + (rnd() - 0.5) * 0.012
    const l = 1 / Math.sqrt(x * x + y * y + z * z); x *= l; y *= l; z *= l
    const ca = at(x), cb = at(y), cc = at(z), k = (ca * K + cb) * K + cc, list = (near[k] ??= around(ca, cb, cc))
    let best = -1, far = -2
    for (let n = 0; n < list.length; n++) { const j = list[n] * 4, s = x * cen[j] + y * cen[j + 1] + z * cen[j + 2]; if (s > far) { far = s; best = j } }
    out[o] = x; out[o + 1] = y; out[o + 2] = z; out[o + 3] = rnd()
    out[o + 4] = best < 0 ? x : cen[best]; out[o + 5] = best < 0 ? y : cen[best + 1]; out[o + 6] = best < 0 ? z : cen[best + 2]; out[o + 7] = best < 0 ? 0.5 : cen[best + 3]
    out[o + 8] = rnd(); out[o + 9] = rnd(); out[o + 10] = rnd(); out[o + 11] = rnd()
  }
  return out
}

function setup() {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 256
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: true, depth: false, powerPreference: 'high-performance', failIfMajorPerformanceCaveat: true }) // 没有显卡加速时宁可用静止图
  if (!gl) return null
  const info = gl.getExtension('WEBGL_debug_renderer_info')
  if (/swiftshader|llvmpipe|softpipe|software|basic render/i.test(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER))) return null // 用 CPU 硬画会卡成幻灯片
  const build = (vs, fs, outs) => {
    const p = gl.createProgram()
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(type)
      gl.shaderSource(s, src); gl.compileShader(s); gl.attachShader(p, s)
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(s))
    }
    if (outs) gl.transformFeedbackVaryings(p, outs, gl.INTERLEAVED_ATTRIBS)
    gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(p))
    const u = {}
    for (let i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i < n; i++) { const a = gl.getActiveUniform(p, i); u[a.name.replace('[0]', '')] = [gl.getUniformLocation(p, a.name), a.type] }
    return { p, u }
  }
  const buffer = (data, layout, divisor = 0, index, store) => {
    const vao = gl.createVertexArray(); gl.bindVertexArray(vao)
    const buf = store ?? gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buf); if (!store) gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
    const stride = layout.reduce((a, b) => a + b, 0) * 4
    let o = 0
    layout.forEach((n, i) => { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, n, gl.FLOAT, false, stride, o); gl.vertexAttribDivisor(i, divisor); o += n * 4 })
    if (index) { gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, index, gl.STATIC_DRAW) }
    return { vao, buf, n: index ? index.length : (data.byteLength / stride) }
  }
  const grid = (w, h, f) => {
    const v = [], ix = []
    for (let j = 0; j <= h; j++) for (let i = 0; i <= w; i++) v.push(...f(i / w, j / h))
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { const a = j * (w + 1) + i, b = a + w + 1; ix.push(a, b, a + 1, a + 1, b, b + 1) }
    return [v, ix]
  }
  const skin = grid(72, 48, (u, v) => [Math.sin(v * Math.PI) * Math.cos(u * TAU), Math.sin(v * Math.PI) * Math.sin(u * TAU), Math.cos(v * Math.PI)])
  const bead = grid(36, 28, (u, v) => [u * 2 - 1, v])
  const lv = [], li = []
  for (let id = 0; id < 5; id++) for (const side of id === 4 ? [1] : [1, -1]) {
    const [v, ix] = grid(12, 12, (a, b) => [id, a, b * 2 - 1, side])
    const base = lv.length / 4
    lv.push(...v); li.push(...ix.map((i) => i + base))
  }
  const rnd = rng(11), fuzz = new Float32Array(LEAFN * 8)
  for (let i = 0; i < LEAFN; i++) {
    const [a, b] = r2(i), stem = i % 26 === 0
    fuzz.set([stem ? 4 : (i * 7) % 4, stem ? a : a ** 0.62, b * 2 - 1, stem || rnd() < 0.68 ? 1 : -1, rnd(), rnd(), rnd(), rnd()], i * 8)
  }
  const tex = (w, h, inner, filter, wrap) => {
    const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texImage2D(gl.TEXTURE_2D, 0, inner, w, h, 0, gl.RGBA, gl.FLOAT, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return t
  }
  // 毛和叶绒：同一份静态数据，算的时候一根一个点，画的时候一根一个实例；outs 是第一步写出来的 vec4 个数
  const strand = (data, layout, outs, room) => {
    const seed = buffer(data, layout), draw = buffer(data, layout, 1, null, seed.buf), size = outs * 16, grown = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, grown); gl.bufferData(gl.ARRAY_BUFFER, room * size, gl.DYNAMIC_COPY)
    for (let i = 0; i < outs; i++) { gl.enableVertexAttribArray(layout.length + i); gl.vertexAttribDivisor(layout.length + i, 1) }
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
    return {
      n: seed.n,
      grow(first, count) {
        gl.bindVertexArray(seed.vao); gl.bindBufferRange(gl.TRANSFORM_FEEDBACK_BUFFER, 0, grown, first * size, count * size)
        gl.beginTransformFeedback(gl.POINTS); gl.drawArrays(gl.POINTS, 0, count); gl.endTransformFeedback()
        gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null)
      },
      draw(first, count, seg) {
        gl.bindVertexArray(draw.vao); gl.bindBuffer(gl.ARRAY_BUFFER, grown)
        for (let i = 0; i < outs; i++) gl.vertexAttribPointer(layout.length + i, 4, gl.FLOAT, false, size, first * size + i * 16)
        gl.bindBuffer(gl.ARRAY_BUFFER, null) // 不解绑的话，下一帧就不能再往这块缓冲里写
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, (seg + 1) * 2, count)
      },
    }
  }
  const g = {
    canvas, gl, lost: false,
    prog: { grow: build(GROW, NOFRAG, ['oA', 'oB', 'oC', 'oD']), leafgrow: build(LEAFGROW, NOFRAG, ['oA', 'oB', 'oC']), fur: build(FUR, FRAG), skin: build(SKIN, FRAG), leaf: build(LEAF, FRAG), leafskin: build(LEAFSKIN, FRAG), bead: build(BEAD, BEADFRAG), shadow: build(SHADOW, SHADOWFRAG), warp: build(WARP, WARPFRAG) },
    fur: strand(strands(FULL, 5200), [4, 4, 4], 4, ROOM), leaf: strand(fuzz, [4, 4], 3, LEAFROOM),
    skin: buffer(new Float32Array(skin[0]), [3], 0, new Uint16Array(skin[1])),
    bead: buffer(new Float32Array(bead[0]), [2], 0, new Uint16Array(bead[1])),
    leafskin: buffer(new Float32Array(lv), [4], 0, new Uint16Array(li)),
    quad: buffer(new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), [2]),
    shape: tex(256, ROWS, gl.RGBA32F, gl.NEAREST, gl.REPEAT),
    newPress: () => tex(PW, PH, gl.RGBA16F, gl.LINEAR, gl.REPEAT),
    warp: [12, 28, 56].map((n) => { const [v, ix] = grid(n, n, (a, b) => [a * 2 - 1, b * 2 - 1]); return buffer(new Float32Array(v), [2], 0, new Uint16Array(ix)) }),
    rows: [], stages: new Map(), out: gl.createFramebuffer(),
  }
  const samples = Math.min(4, gl.getParameter(gl.MAX_SAMPLES))
  /** 画毛用的带抗锯齿的画板，按大小分几档，大家轮流用 */
  g.stage = ({ x, y, w, h }, px) => {
    const need = Math.max(w, h), size = need <= 256 ? 256 : Math.ceil(need / 128) * 128
    let fbo = g.stages.get(size)
    if (!fbo) {
      if (g.stages.size > 3) { const [old, f] = g.stages.entries().next().value; f.bufs.forEach((b) => gl.deleteRenderbuffer(b)); gl.deleteFramebuffer(f.id); g.stages.delete(old) }
      fbo = { id: gl.createFramebuffer(), bufs: [] }
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.id)
      for (const [at, fmt] of [[gl.COLOR_ATTACHMENT0, gl.RGBA8], [gl.DEPTH_ATTACHMENT, gl.DEPTH_COMPONENT24]]) {
        const b = gl.createRenderbuffer(); fbo.bufs.push(b)
        gl.bindRenderbuffer(gl.RENDERBUFFER, b); gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, fmt, size, size)
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, at, gl.RENDERBUFFER, b)
      }
    } else g.stages.delete(size)
    g.stages.set(size, fbo)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.id); gl.viewport(-x, -y, px, px)
    gl.disable(gl.BLEND); gl.enable(gl.DEPTH_TEST); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
  }
  /** 把画板上画好的那一块存进一张贴图 */
  g.keep = (old, { w, h }) => {
    let t = old
    if (!t || t.of !== g || t.w !== w || t.h !== h) {
      if (t?.of === g) gl.deleteTexture(t.id)
      t = { of: g, w, h, id: gl.createTexture() }
      gl.bindTexture(gl.TEXTURE_2D, t.id); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h)
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v)
    }
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, g.out); gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.id, 0)
    gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST)
    gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, [gl.COLOR_ATTACHMENT0, gl.DEPTH_ATTACHMENT])
    return t
  }
  g.calm = g.newPress()
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
  canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); g.lost = true })
  canvas.addEventListener('webglcontextrestored', () => { G = null })
  return g
}

export const supported = (() => { let ok; return () => (ok ??= !!(G ??= setup())) })()

function use(prog, values) {
  const { gl } = G
  gl.useProgram(prog.p)
  for (const k in prog.u) {
    const [loc, type] = prog.u[k], v = values[k]
    if (v === undefined) continue
    if (type === gl.FLOAT) gl.uniform1f(loc, v)
    else if (type === gl.INT || type === gl.SAMPLER_2D) gl.uniform1i(loc, v)
    else if (type === gl.FLOAT_VEC2) gl.uniform2fv(loc, v)
    else if (type === gl.FLOAT_VEC3) gl.uniform3fv(loc, v)
    else if (type === gl.FLOAT_VEC4) gl.uniform4fv(loc, v)
    else if (type === gl.FLOAT_MAT3) gl.uniformMatrix3fv(loc, false, v)
    else if (type === gl.FLOAT_MAT4) gl.uniformMatrix4fv(loc, false, v)
  }
}

/* ---------- 所有头像共用一个 requestAnimationFrame ---------- */
const live = new Set()
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
let raf = 0, nap = 0, heavyAt = 0
// 设备跟不上就少画一些毛（剩下的每根变粗），不掉帧。少画也没变快，说明瓶颈不在这里，就恢复原样。
const pace = { quality: matchMedia('(pointer: coarse)').matches ? 0.8 : 1, time: 0, frames: 0, slow: 0, before: 0, start: 0, done: false }
/** 只看刚重画过毛的那些帧花了多久，其余的帧本来就很轻。 */
function govern(ms) {
  if (pace.done || !(ms < 3000) || document.hidden) return
  pace.time += ms; pace.frames++; if (ms > 22) pace.slow++
  if (pace.time < 1200 || pace.frames < 4) return
  const avg = pace.time / pace.frames, busy = pace.slow > pace.frames * 0.6 // 偶尔卡一下不算
  pace.time = pace.frames = pace.slow = 0
  if (pace.before && avg > pace.before * 0.93) { pace.quality = pace.start; pace.done = true; return }
  if (busy && pace.quality > 0.2) { pace.start ||= pace.quality; pace.before = avg; pace.quality = Math.max(0.15, pace.quality * clamp(17 / avg, 0.35, 0.8)) } else pace.before = 0
}

function wake() {
  if (nap) { clearTimeout(nap); nap = 0 }
  raf ||= requestAnimationFrame(tick)
}

/** 从零点数起的第几拍。大家数的是同一个零点，所以快慢不同也会踩在一起。 */
const beat = (ms, fps) => Math.floor((ms + 4) * fps / 1000)

function tick(ms) {
  raf = 0
  if (heavyAt) { govern(ms - heavyAt); heavyAt = 0 }
  const due = []
  let next = Infinity
  for (const a of live) {
    if (!a.visible) continue
    if (ms >= a.nextAt - 4) {
      a.step(clamp((ms - a.steppedAt) / 1000, 0, 0.05)); a.steppedAt = ms
      a.measure()
      const move = a.judge(), speed = move / Math.max(ms - a.drawnAt, 1) * 1000 * a.css / a.out
      const fps = Math.min(a.fps, PACES.find(([v]) => speed < v)?.[1] ?? Infinity)
      if (move >= STEADY && beat(ms, fps) !== beat(a.drawnAt, fps)) { a.drawnAt = ms; due.push(a) }
      const check = Math.max(fps, Math.min(30, a.fps)) // 推演很便宜，至少每秒看 30 次，好及时发现它要动了
      a.nextAt = (beat(ms, check) + 1) * 1000 / check
    }
    next = Math.min(next, a.nextAt)
  }
  if (due.length && paint(due)) heavyAt = ms
  if (raf || next === Infinity) return
  const wait = heavyAt ? 0 : next - ms
  if (wait > 12) nap = setTimeout(() => { nap = 0; raf ||= requestAnimationFrame(tick) }, wait - 5); else raf = requestAnimationFrame(tick)
}

/** 先给需要的头像重画毛，再把所有头像拼进同一张画布，最后一起拷出去。返回这一帧有没有重画。 */
function paint(list, all) {
  if (G?.lost) return false
  G ??= setup()
  if (!G) return false
  const { gl, canvas } = G, stale = []
  let hairs = 0, fuzzes = 0
  for (const a of list.filter((a) => a.redoBody || a.redoLeaf).sort((a, b) => b.stale - a.stale)) {
    const hair = a.redoBody ? a.count : 0, fuzz = a.redoLeaf ? a.fuzz : 0
    if (stale.length && (fuzzes + fuzz > LEAFROOM || hairs + hair + (fuzzes + fuzz) / 2 > BUDGET)) { a.nextAt = 0; continue }
    a.first = [hairs, fuzzes]; hairs += hair; fuzzes += fuzz; stale.push(a)
  }
  if (stale.length) {
    // 先把所有上传和逐根的计算做完，再一口气画，中途不打断显卡
    gl.enable(gl.RASTERIZER_DISCARD)
    for (const a of stale) a.grow()
    gl.disable(gl.RASTERIZER_DISCARD)
    gl.activeTexture(gl.TEXTURE2)
    for (const a of stale) a.render()
  }
  gl.disable(gl.DEPTH_TEST); gl.enable(gl.BLEND)
  let batch = []
  const flush = () => {
    if (!batch.length) return
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT)
    for (const [a, x, y] of batch) a.show(x, y)
    for (const [a, x, y] of batch) a.blit(canvas, x, y)
    batch = []
  }
  const ready = list.filter((a) => a.body.tex?.of === G), GAP = 2
  const want = Math.max(...ready.map((a) => a.view), Math.sqrt(ready.reduce((sum, a) => sum + (a.view + GAP) ** 2, 0)) * 1.15)
  if (want > canvas.width && canvas.width < MAXPX) canvas.width = canvas.height = Math.min(MAXPX, Math.ceil(want / 128) * 128)
  const side = canvas.width
  let x = 0, y = 0, tall = 0, colW = 0, colY = 0 // 从大到小一列列往右码，放不下就另起一行
  for (const a of ready.sort((a, b) => b.view - a.view)) {
    const p = a.view + GAP
    if (batch.length === ROWS) { flush(); x = y = tall = colW = colY = 0 }
    if (!batch.length || p > colW || colY + p > y + tall) {
      if (batch.length) x += colW
      if (!batch.length || x + a.view > side) { y += tall; x = 0; tall = p }
      if (y + a.view > side) { flush(); y = 0; x = 0; tall = p }
      colW = p; colY = y
    }
    batch.push([a, x, colY]); colY += p
  }
  flush()
  return stale.length > 0
}

const PW = 64, PH = 32
const SAMPLES = Array.from({ length: 220 }, (_, i) => dirs(i))
const CORNERS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1]]
const turned = (a, b) => Math.acos(clamp((dot9(a.R, b.R) - 1) / 2, -1, 1)) // 两个姿势之间转了多少弧度
const dot9 = (a, b) => { let t = 0; for (let i = 0; i < 9; i++) t += a[i] * b[i]; return t }
const EYE_X = 0.36, EYE_Y = 0.05
let seq = 0, tally = 0

export class Ashi {
  /**
   * @param host 放头像的元素
   * @param options size 像素或 CSS 长度；fps 上限；state 起始状态；outline 64 个半径；colors 覆盖配色；
   *   fur 毛的长度倍数；leaves 要不要柿蒂；interactive 是否能摸；name 读屏用的名字；
   *   frame 取景的半宽，1 约等于身体的一半宽；tune 毛的细调 { strands, tuft, curl, light }，都是 0–1
   */
  constructor(host, { size = 64, fps = 30, state = 'idle', outline = PERSIMMON, colors, fur = 1, leaves = true, interactive = false, name = '阿柿', tune, frame = typeof size === 'number' && size < 48 ? 1.42 : 1.62 } = {}) {
    if (!supported()) throw new Error('这台设备不支持 WebGL2')
    Object.assign(this, { fps, state, fur, leaves, name, frame, tune: { strands: 1, tuft: 0.3, curl: 0.24, light: 1, ...tune }, visible: true, id: seq, drawnAt: 0, steppedAt: 0, nextAt: 0, t: 0, body: {}, leaf: {}, leafs: [], ver: 0, clock: (seq++ * 1.7) % 9, goal: null, joy: 0, poke: 0, still: false })
    this.setColors(colors)
    this.canvas = document.createElement('canvas')
    this.canvas.setAttribute('role', 'img')
    this.canvas.style.cssText = `display:block;width:${typeof size === 'number' ? `${size}px` : size};aspect-ratio:1`
    this.ctx = this.canvas.getContext('2d')
    host.append(this.canvas)
    this.reset()
    this.setOutline(outline)
    this.radii = [...this.outline]
    this.label()
    this.sizeWatch = new ResizeObserver(([e]) => { this.css = e.contentRect.width; if (this.still) this.pose(); else this.stir() })
    this.sizeWatch.observe(this.canvas)
    this.css = this.canvas.clientWidth || (typeof size === 'number' ? size : 300)
    this.seen = new IntersectionObserver(([e]) => { this.visible = e.isIntersecting; if (this.visible && !this.still) this.stir() })
    this.seen.observe(this.canvas)
    if (interactive) this.listenPointer()
    this.onMotion = () => this.start()
    reduced.addEventListener('change', this.onMotion)
    this.start()
  }

  reset() {
    this.s = Object.fromEntries(Object.entries(SPRINGS).map(([k, [w, z]]) => [k, new Spring(REST[k], w, z)]))
    this.lifts = [0, 1, 2, 3].map(() => new Spring(-0.1, 17, 0.26))
    this.lagV = [0, 1, 2].map(() => new Spring(0, 21, 0.3)); this.lagW = [0, 1, 2].map(() => new Spring(0, 21, 0.3))
    this.gy = new Spring(0, 7, 0.9); this.gp = new Spring(0, 7, 0.9)
    this.face = [...Array(12)].map((_, i) => new Spring(0, 26, i === 11 ? 1 : 0.75))
    this.press = new Float32Array(PW * PH * 4); this.pressed = false
    this.gaze = [0, 0]; this.gazeAt = 0; this.blinkAt = 1.5; this.blink = 0
    const f = this.features()
    this.face.forEach((s, i) => { s.v = f[i] })
    this.prev = null
  }

  setColors(colors) { this.colors = { ...COLORS, ...colors }; this.pal = palette(this.colors); this.ver++; this.stir() }

  /** 换轮廓：64 个半径，1 约等于身体的一半宽。会从现在的形状长过去。 */
  setOutline(radii) { this.outline = [...radii]; if (this.still && this.radii) this.radii = [...radii]; this.stir() }

  /** 有事发生：别等下一格，马上接着动。静止模式就重出一张。 */
  stir() { if (this.still) { if (this.radii) this.pose() } else if (live.has(this)) { this.nextAt = 0; wake() } }

  /** 看向某处，x、y 取 -1 到 1，y 向下为正；不传参数回到自然视线。 */
  look(x, y) { this.goal = x === undefined ? null : [clamp(x, -1, 1), clamp(y, -1, 1)]; if (!this.still) this.stir() }

  /** 切换状态，随时可以打断。 */
  set(state) {
    if (state === this.state || !STATES[state]) return
    this.state = state; this.t = 0
    const m = STATES[state].motion(0)
    // 整圈整圈的转角看起来一样，折回最近的一圈，免得切走时倒着转回来
    for (const k of ['yaw', 'spin']) { const s = this.s[k]; s.v -= Math.round((s.v - (m[k] ?? 0)) / TAU) * TAU; this.prev = null }
    this.label(); this.stir()
  }

  label() { this.canvas.setAttribute('aria-label', `${this.name}，${STATES[this.state].label}`) }

  /** 系统要求减少动态效果时，每个状态只画一张静止的画面。 */
  start() {
    this.still = reduced.matches
    if (this.still) { live.delete(this); this.pose() } else { live.add(this); wake() }
  }

  /** 从头推演到某一刻再画，用来出静止画面。 */
  pose(at = { done: 0.47, error: 2.4 }[this.state] ?? 2) {
    this.reset(); this.t = 0; this.radii = [...this.outline]; this.shape = null; this.ver++
    for (let i = 0; i < at * 60; i++) this.step(1 / 60)
    this.draw()
  }

  destroy() {
    live.delete(this); this.seen.disconnect(); this.sizeWatch.disconnect()
    reduced.removeEventListener('change', this.onMotion)
    this.unlisten?.(); this.canvas.remove()
    for (const t of [this.pressTex, this.body.tex, this.past?.tex, ...this.leafs.map((l) => l.tex)]) if (t && t.of === G) G.gl.deleteTexture(t.id)
  }

  /** 五官的 11 个数：左眼、右眼、嘴、嘴张开、腮红、端头方圆 */
  features() {
    const s = STATES[this.state], joy = clamp(this.joy * 1.6)
    let [l, r] = s.shock && this.t < 0.75 ? [s.shock, s.shock] : s.eye
    let mouth = s.mouth, cheek = s.cheek
    if (joy > 0.3 && !s.shut) { l = r = [0.12, 0.032, 0.075]; mouth = [0.085, 0.034, -0.035, 0.7]; cheek = 1 }
    return [...l, ...r, ...mouth, cheek, 0]
  }

  step(dt) {
    this.t += dt; this.clock += dt
    if (this.fade > 0) this.fade = Math.max(0, this.fade - dt / FADE)
    const S = STATES[this.state], { t, clock } = this
    this.moved = this.radii.some((r, i) => Math.abs(r - this.outline[i]) > 1e-4)
    if (this.moved || this.pressed) this.ver++ // 轮廓在变、手在摸：老老实实每帧重画
    if (this.moved) this.radii = this.radii.map((r, i) => r + (this.outline[i] - r) * (1 - Math.exp(-dt * 11)))

    // 视线：自己东张西望，或者跟着人
    if (clock > this.gazeAt) { this.gazeAt = clock + 1.2 + Math.random() * 2.8; this.gaze = Math.random() < 0.35 ? [0, 0] : [(Math.random() - 0.5) * 0.9, (Math.random() - 0.5) * 0.4] }
    const g = this.hold ? [0, 0] : this.goal && !S.shut ? [this.goal[0] * 0.62, this.goal[1] * 0.42] : this.gaze.map((v) => v * S.wander)
    const own = this.goal && !S.shut ? 0.25 : 1
    const gy = this.gy.to(g[0], dt), gp = this.gp.to(g[1], dt)

    // 眨眼
    if (clock > this.blinkAt) this.blinkAt = clock + (Math.random() < 0.18 ? 0.24 : 1.8 + Math.random() * 3.6), this.blink = 0.17
    this.blink = Math.max(0, this.blink - dt)
    this.shut = this.blink > 0 && !S.shut && !(S.shock && t < 0.8) ? Math.sin((this.blink / 0.17) * Math.PI) : 0

    const m = this.hold ? { ...REST, pitch: 0.13 } : { ...REST, ...S.motion(t) }, s = this.s
    this.joy *= Math.exp(-dt * 1.1); this.poke *= Math.exp(-dt * 9)
    const joy = clamp(this.joy)
    const yawGoal = Math.abs(m.yaw) > 1 ? m.yaw : m.yaw * own
    s.x.to(m.x, dt); s.y.to(m.y * (this.room ?? 1), dt)
    s.yaw.to(yawGoal + gy * 0.8, dt); s.pitch.to(m.pitch * own + gp * 0.8 - 0.13, dt)
    s.roll.to(m.roll + joy * 0.07 * wave(clock, 1.1), dt)
    s.sy.to(m.sy - this.poke * 0.28 - joy * 0.05, dt); s.sx.to(m.sx, dt)
    s.spin.to(m.spin, dt); s.puff.to(m.puff + this.poke * 0.25 + joy * 0.06, dt); s.lean.to(m.lean, dt)
    this.lifts.forEach((l, i) => l.to(m.lift + m.wag[i] + joy * 0.25 * wave(clock, 2.2, i / 4) - clamp(s.y.d * 0.12, -0.5, 0.5), dt))
    const f = this.features()
    this.face.forEach((p, i) => { p.z = 0.75; p.to(f[i], dt) })

    this.matrices()
    // 毛的惯性：身体的速度和角速度先经过弱阻尼的弹簧，再把毛往反方向带
    const now = { c: this.center, R: this.R }
    let v = [0, 0, 0], w = [0, 0, 0]
    if (this.prev && dt > 0) {
      v = sub(now.c, this.prev.c).map((d) => d / dt)
      const d = mul3(now.R, [0, 3, 6, 1, 4, 7, 2, 5, 8].map((i) => this.prev.R[i]))
      w = [d[5] - d[7], d[6] - d[2], d[1] - d[3]].map((k) => k / 2 / dt)
    }
    this.prev = now
    const lim = (a, k) => clamp(-a * 0.2, -k, k)
    this.lv = this.lagV.map((p, i) => p.to(lim(v[i], 0.95), dt)); this.lw = this.lagW.map((p, i) => p.to(lim(w[i], 1.2), dt))

    if (this.pressed) {
      const k = Math.exp(-dt / 1.5), h = Math.exp(-dt / 0.55)
      let top = 0
      for (let i = 0; i < this.press.length; i += 4) {
        this.press[i] *= k; this.press[i + 1] *= k; this.press[i + 2] *= k; this.press[i + 3] *= h
        top = Math.max(top, Math.abs(this.press[i]), Math.abs(this.press[i + 1]), Math.abs(this.press[i + 2]))
      }
      if (top < 0.004) { this.press.fill(0); this.pressed = false }
    }
  }

  radius(a) { const i = (((a / TAU) % 1) + 1) % 1 * N, k = Math.floor(i); return lerp(this.radii[(N - k) % N], this.radii[(2 * N - k - 1) % N], i - k) }

  matrices() {
    const { x, y, yaw, pitch, roll, sx, sy } = this.s
    this.depth = 0.95 * (this.radius(0) + this.radius(Math.PI)) / 2
    this.R = mul3(rotZ(-roll.v), mul3(rotX(pitch.v), rotY(yaw.v)))
    const sh = 1 / Math.sqrt(sy.v) * sx.v, k = [sh, sy.v, sh]
    // 找出转动之后的最低点，让身体始终贴着地面
    let low = 0
    for (const d of SAMPLES) { const p = this.surface(d); low = Math.min(low, this.R[1] * p[0] + this.R[4] * p[1] + this.R[7] * p[2]) }
    this.M3 = this.R.map((v, i) => v * k[i % 3]); this.NM = this.R.map((v, i) => v / k[i % 3]) // 先转再压扁，落地时总是竖着扁
    this.center = [x.v, y.v - low * sy.v, 0]
    this.M = new Float32Array([this.M3[0], this.M3[1], this.M3[2], 0, this.M3[3], this.M3[4], this.M3[5], 0, this.M3[6], this.M3[7], this.M3[8], 0, ...this.center, 1])
  }

  surface(d) {
    const s = Math.hypot(d[0], d[1]), r = s > 1e-5 ? this.radius(Math.atan2(d[1], d[0])) : 1
    return [d[0] * r, d[1] * r, d[2] * this.depth]
  }

  camera() {
    const e = this.wide ?? this.frame, dist = 7.2, eye = [0, 3, dist], at = [0, (this.up ?? 0.14) + e * 0.54, 0]
    const z = norm(sub(eye, at)), x = norm(cross([0, 1, 0], z)), y = cross(z, x)
    const f = Math.hypot(...sub(eye, at)) / e, n = 2, F = 14
    const P = [f, 0, 0, 0, 0, f, 0, 0, 0, 0, (F + n) / (n - F), -1, 0, 0, (2 * F * n) / (n - F), 0]
    const V = [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1]
    return { e, eye, x, y, z, f, VP: mul4(P, V) }
  }

  draw() { this.measure(); this.judge(); this.redoBody = true; this.redoLeaf = this.leaves; paint([this]) }

  measure() {
    this.out = Math.max(8, Math.round(this.css * Math.min(window.devicePixelRatio || 1, 2.5)))
    this.view = Math.min(MAXPX, this.out) // 拼图时占多大
    this.px = Math.min(MAXPX, this.out * 2) // 毛按两倍大小画，拉的时候才不糊
    // 个子高的把镜头拉远一点，叶子竖起来也不出画
    const tall = (this.radius(Math.PI / 2) + this.radius(-Math.PI / 2)) * 1.07 + (this.leaves ? this.reach() + 0.26 : 0.4)
    this.up = this.css < 48 ? 0.22 : 0.14 // 小头像脚下留白少一点
    this.wide = Math.max(this.frame, (tall - this.up) / 1.54)
    this.room = clamp((this.up + 1.54 * this.wide - tall + (this.leaves ? this.reach() : 0)) / 0.45, 0.3, 1) // 头顶不够高就跳矮一点
    if (this.cam?.e !== this.wide) this.cam = this.camera()
    this.unit = this.px / (2 * this.wide) // 一个身体单位有多少像素
    this.fine = this.out / (2 * this.wide) // 同上，按屏幕上的像素算
    this.count = Math.round(clamp((this.fine / 345) ** 0.85, 0.08, 1) * FULL * pace.quality * this.tune.strands)
    this.seg = this.unit > 220 ? 8 : this.unit > 90 ? 6 : 4 // 毛越小，弯得越看不清，折的段数就越少
    this.fuzz = this.leaves ? Math.round(clamp((this.fine / 345) ** 0.85, 0.08, 1) * LEAFN * Math.max(0.5, pace.quality)) : 0
    this.key = `${this.ver} ${this.px} ${this.count} ${this.fuzz} ${this.wide}`
  }

  /** 这一刻所有会影响画面的量 */
  snap() {
    const { s } = this, f = this.face.map((p) => p.v)
    const slide = [this.gy.v * 0.2, -this.gp.v * 0.18 - 0.02]
    const small = 1 + 0.42 * clamp((90 - this.css) / 70) // 小头像把五官放大一点
    const shutTo = (a) => { const k = this.shut * clamp((a[1] - 0.05) / 0.05); return [lerp(a[0], a[0] * 1.12, k), Math.max(0.014, lerp(a[1], 0.017, k)), lerp(a[2], -0.012, k)].map((v) => v * small) }
    const mouth = f.slice(6, 9).map((v) => v * small); mouth[1] = Math.max(0.012, mouth[1])
    return {
      R: this.R, M3: this.M3, NM: this.NM, center: this.center, tall: s.sy.v, lv: this.lv ?? [0, 0, 0], lw: this.lw ?? [0, 0, 0],
      len: 0.135 * this.fur * s.puff.v, lean: s.lean.v, time: this.clock, spin: s.spin.v, slide, small,
      marks: [shutTo(f.slice(0, 3)), shutTo(f.slice(3, 6)), mouth], open: clamp(f[9]), cheek: clamp(f[10]),
      lift: this.lifts.map((l) => clamp(l.v, -0.6, 1.5)), tips: this.leaves ? this.tips() : null,
    }
  }

  /** 四片叶子的尖在哪：(离轴多远, 多高)。和着色器里的 leaf() 同一套算法，只算叶尖。 */
  tips(spin = this.s.spin.v) {
    const top = this.radius(Math.PI / 2), reach = this.reach()
    return this.lifts.map((lift, i) => {
      const l = clamp(lift.v, -0.6, 1.5), az = i * Math.PI / 2 + 0.2 + spin, ang = 0.2 + 0.95 * l + (-1.3 + 0.75 * l) * 0.5
      const out = reach * Math.cos(ang), up = top + 0.05 + reach * Math.sin(ang), p = [Math.cos(az) * out, up, Math.sin(az) * out]
      const q = this.surface(norm(p)), k = Math.hypot(...q) / Math.hypot(...p) // 够不着身体时 k < 1
      return k < 1 ? [out, up] : [out * k, up * k]
    })
  }

  reach() { return 0.64 * Math.min(1.1, this.radius(0.6)) }

  /** 和上一次画的比：毛要不要重画、叶子要不要重画，返回画面最多挪动了多少像素。 */
  judge() {
    const now = this.now = this.snap(), px = this.fine, { body, leaf, key } = this
    const far = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])))
    const bend = clamp(Math.sqrt(0.8 / px), 0.045, 0.18), hair = Math.max(0.3 / px, 0.001)
    const face = (a, b) => Math.max(...a.marks.map((m, i) => far(m, b.marks[i])), Math.abs(a.open - b.open) / 8, Math.abs(a.cheek - b.cheek) / 30)

    this.stale = 0; this.redoBody = this.redoLeaf = true
    const was = body.snap
    if (was && body.key === key && body.tex?.of === G) {
      this.jolt = Math.max(turned(was, now) / bend, far(was.lv, now.lv) / 0.12, far(was.lw, now.lw) / 0.12, Math.abs(was.tall - now.tall) / 0.1,
        Math.abs(was.len - now.len) / (0.09 * now.len), Math.abs(was.lean - now.lean) / 0.09, far(was.center, now.center) / 0.25)
      this.stale = Math.max(this.jolt, face(was, now) / hair, far(was.slide, now.slide) / 0.03)
      this.redoBody = this.stale > 1
    } else this.stale = 99
    this.redoLeaf = this.leaves
    if (this.leaves) {
      let best = Infinity
      for (const l of this.leafs) {
        if (l.key !== key || l.tex.of !== G) continue
        const p = l.snap, turn = Math.round((now.spin - p.spin) / (Math.PI / 2)) // 隔了几个 90 度
        const flap = Math.max(...now.tips.map((t, i) => far(t, p.tips[(i + turn & 3)])))
        const late = Math.max(turned(p, now) / bend, Math.abs(now.spin - p.spin - turn * Math.PI / 2) / (Math.PI / 4 / PHASES + 0.01), flap / Math.max(0.02, 0.8 / px), far(p.lv, now.lv) / 0.4, far(p.lw, now.lw) / 0.4, far(p.center, now.center) / 0.25)
        if (late < best) { best = late; if (late <= 1) { this.leaf = l; l.turn = turn } }
      }
      if (best <= 1) { this.redoLeaf = false; this.leaf.used = ++tally } else if (best === Infinity) this.stale = 99
      this.stale = Math.max(this.stale, best === Infinity ? 0 : best)
    }

    const seen = this.shown
    if (this.stale >= 99 || !seen) return Infinity
    const mixing = this.fade > 0 || this.fading ? STEADY : 0 // 正在换图，不动也得画
    if (this.fade > 0 && (turned(this.past.snap, now) > 0.2 || Math.abs(this.past.snap.tall - now.tall) > 0.12)) this.fade = 0 // 动得太多，旧图已经对不上了
    this.fading = this.fade > 0
    const go = (p) => Math.hypot(...app(now.M3, p).map((v, i) => v + now.center[i] - app(seen.M3, p)[i] - seen.center[i]))
    return mixing + px * (Math.max(...CORNERS.map(go)) + face(seen, now) + far(seen.slide, now.slide)
      + now.len * (far(seen.lv, now.lv) + far(seen.lw, now.lw) + Math.abs(seen.lean - now.lean) + Math.abs(now.time - seen.time) * 0.1) + Math.abs(seen.len - now.len)
      + (now.tips ? Math.max(...now.tips.map((t, i) => far(t, seen.tips[i]))) + 0.64 * Math.abs(seen.spin - now.spin) : 0))
  }

  blit(canvas, x, y) {
    const { ctx, out, view } = this
    if (this.canvas.width !== out) this.canvas.width = this.canvas.height = out
    ctx.globalCompositeOperation = 'copy' // 直接盖掉旧画面，不用先擦
    ctx.imageSmoothingEnabled = view !== out
    ctx.drawImage(canvas, x, canvas.height - y - view, view, view, 0, 0, out, out)
    this.shown = this.now
    this.onDraw?.(ctx, out)
  }

  /** 身体上的一点周围 r 个单位，在画面里占哪一块（像素，左下角为原点；中心和半宽按 -1 到 1） */
  box(p, r) {
    const { px, cam } = this, [u, v] = this.project(p), h = r * cam.f / 6.6, side = Math.min(px, Math.ceil(h * px / 32) * 32)
    const put = (c) => clamp(Math.round(c * px - side / 2), 0, px - side), x = put(u), y = put(1 - v)
    return { x, y, w: side, h: side, at: [(2 * x + side) / px - 1, (2 * y + side) / px - 1, side / px, side / px] }
  }

  /** 轮廓表里给自己占一行，内容变了才上传 */
  row() {
    const { gl } = G, row = this.id % ROWS
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, G.shape)
    if (this.moved || !this.shape) { this.shape = this.bake(256) }
    if (G.rows[row] !== this.shape) { gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, 256, 1, gl.RGBA, gl.FLOAT, this.shape); G.rows[row] = this.shape }
    return row
  }

  /** 五官中心的朝向：[中心, 右, 上] */
  spot(x, y, slide) { const c = norm([Math.sin(x + slide[0]), Math.tan(y + slide[1]), Math.cos(x + slide[0])]), R = norm(cross([0, 1, 0], c)); return [c, R, cross(c, R)] }

  /** 重画要给着色器的所有数 */
  plan() {
    const { pal, cam, unit, count, now } = this, M = new Float32Array(this.M)
    const width = 0.0019 * (FULL / Math.max(1, count)) ** 0.8
    const spots = [this.spot(-EYE_X, EYE_Y, now.slide), this.spot(EYE_X, EYE_Y, now.slide), this.spot(0, -0.12 - 0.05 * (now.small - 1), now.slide)]
    this.spots = spots
    this.all = {
      uRow: this.row(), uLeafLen: 0.042, uLeafWidth: 0.0026 * Math.sqrt(LEAFN / Math.max(1, this.fuzz)), uSwell: -0.012,
      uVP: cam.VP, uM: M, uNM: this.NM, uEye: cam.eye, uPx: 1 / unit, uShape: 0, uPress: 1, uDepth: this.depth, uCrownY: this.leaves ? this.radius(Math.PI / 2) : 9, uGround: 0, uTime: now.time, uSeg: this.seg,
      uKey: [1.95, 1.82, 1.62], uSky: [0.36, 0.43, 0.55], uBounce: mixc([0.42, 0.36, 0.34], pal.mid, 0.45),
      uRoot: pal.root, uMid: pal.mid, uTip: pal.tip, uCheekC: pal.cheek, uCheekK: now.cheek * 0.62, uCheek: [...this.spot(-0.62, -0.15, now.slide)[0], ...this.spot(0.62, -0.15, now.slide)[0]],
      uLagV: now.lv, uLagW: now.lw, uCenter: now.center,
      uLen: now.len, uLean: now.lean, uWidth: width, uCurl: this.tune.curl, uTuft: this.tune.tuft, uLight: this.tune.light,
      uFC: spots.flatMap((v) => v[0]), uFR: spots.flatMap((v) => v[1]), uFU: spots.flatMap((v) => v[2]), uFS: now.marks.flatMap((m) => [...m, 0]),
      uLift: now.lift, uSpin: now.spin, uReach: this.reach(),
      uLeafRoot: pal.leafRoot, uLeafTip: pal.leafTip, uStem: pal.stem,
    }
    this.strandsDrawn = count
  }

  /** 重画第一步：每根毛算一次 */
  grow() {
    this.plan()
    const { gl, prog } = G, [hair, fuzz] = this.first
    let t = G.calm
    gl.activeTexture(gl.TEXTURE1)
    if (this.pressed) {
      if (this.pressTex?.of !== G) this.pressTex = { of: G, id: G.newPress() }
      t = this.pressTex.id
    }
    gl.bindTexture(gl.TEXTURE_2D, t)
    if (this.pressed) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, PW, PH, gl.RGBA, gl.FLOAT, this.press)
    if (this.redoBody && this.count) { use(prog.grow, this.all); G.fur.grow(hair, this.count) }
    if (this.redoLeaf) {
      // 转得快的时候，只在固定的几个角度上存图，转一圈就齐了
      const step = Math.PI / 2 / PHASES, spin = Math.abs(this.s.spin.d) > 2 ? Math.round(this.now.spin / step) * step : this.now.spin
      this.leafSnap = { ...this.now, spin, tips: this.tips(spin) }; this.all.uSpin = spin
    }
    if (this.redoLeaf && this.fuzz) { use(prog.leafgrow, this.all); G.leaf.grow(fuzz, this.fuzz) }
  }

  /** 重画第二步：毛和五官存一张图，叶子单独存一张 */
  render() {
    const { gl, prog } = G, { pal, all, now, px, key, s } = this
    if (this.redoBody) {
      const box = this.box([0, 0, 0], Math.max(...this.radii) * Math.max(1, s.sy.v, s.sx.v / Math.sqrt(s.sy.v)) + now.len * 1.5 + 0.06)
      G.stage(box, px)
      use(prog.skin, all); gl.bindVertexArray(G.skin.vao); gl.drawElements(gl.TRIANGLES, G.skin.n, gl.UNSIGNED_SHORT, 0)
      use(prog.bead, { ...all, uInk: pal.ink, uGlow: pal.glow, uTongue: pal.tongue })
      gl.bindVertexArray(G.bead.vao)
      now.marks.forEach((e, i) => {
        const [c, R, U] = this.spots[i], glossy = i < 2
        use(prog.bead, { uC: c, uR: R, uU: U, uS: [...e, 2 + 5 * clamp((e[0] * 0.75 - e[1]) / 0.05)], uZ: glossy ? [Math.min(0.085, e[1] * 0.85), 0.045] : [Math.min(0.035, e[1]), 0.08], uGloss: glossy ? 1 : 0.12, uOpen: glossy ? 0 : now.open })
        gl.drawElements(gl.TRIANGLES, G.bead.n, gl.UNSIGNED_SHORT, 0)
      })
      if (this.count) { use(prog.fur, all); G.fur.draw(this.first[0], this.count, this.seg) }
      // 上一次换图已经淡完，就把现在这张留作旧图；还没淡完就只更新新图
      const { body, past } = this, cut = this.stale >= 99 || body.key !== key
      if (cut || this.view < 130 || this.jolt > 1.6) this.fade = 0 // 头像小、动得猛的时候本来就看不出换图
      else if (!(this.fade > 0)) { this.past = body; this.fade = 1; this.body = { ...past, tex: past?.tex } }
      this.body = { tex: G.keep(this.body.tex, box), box, snap: now, spots: this.spots, key }
    }
    if (this.redoLeaf) {
      const box = this.box([0, this.radius(Math.PI / 2) + 0.05, 0], this.reach() * 1.12 + 0.16)
      G.stage(box, px)
      // 身体只留深度，挡住转到背后的叶子
      gl.colorMask(false, false, false, false)
      use(prog.skin, { ...all, uSwell: 0.02 }); gl.bindVertexArray(G.skin.vao); gl.drawElements(gl.TRIANGLES, G.skin.n, gl.UNSIGNED_SHORT, 0)
      gl.colorMask(true, true, true, true)
      use(prog.leafskin, all); gl.bindVertexArray(G.leafskin.vao); gl.drawElements(gl.TRIANGLES, G.leafskin.n, gl.UNSIGNED_SHORT, 0)
      use(prog.leaf, { ...all, uSeg: 2, uWidth: all.uLeafWidth }); G.leaf.draw(this.first[1], this.fuzz, 2)
      // 存满了就换掉最久没用的那张
      const { leafs } = this, old = leafs.length < SPARE ? null : leafs.splice(leafs.reduce((m, l, i) => (l.used < leafs[m].used ? i : m), 0), 1)[0]
      this.leaf = { tex: G.keep(old?.tex, box), box, snap: this.leafSnap, key, turn: 0, used: ++tally }
      leafs.push(this.leaf)
    }
  }

  /** 把存好的图拉到现在的姿势，画到大画布的 (left, bottom) */
  show(left, bottom) {
    const { gl, prog } = G, { s, cam, now, view } = this, row = this.row()
    gl.viewport(left, bottom, view, view)
    const air = clamp(s.y.v / 0.7), wide = this.radius(0) * (1 / Math.sqrt(s.sy.v))
    use(prog.shadow, { uVP: cam.VP, uBox: [now.center[0] + 0.12 * (1 - air), -0.02, Math.min(wide * (1.6 - 0.3 * air), this.wide - 0.12), wide * (1.42 - 0.3 * air)], uTint: [...(this.shadow ?? [0.05, 0.12, 0.2]), 0.8 * (1 - air * 0.5)], uSoft: air })
    gl.bindVertexArray(G.quad.vao); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

    const mesh = G.warp[view < 100 ? 0 : view < 420 ? 1 : 2]
    gl.bindVertexArray(mesh.vao); gl.enable(gl.CULL_FACE); gl.frontFace(gl.CW)
    const pull = (layer, more) => {
      const b = layer.snap, at = layer.box.at
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, layer.tex.id)
      use(prog.warp, {
        uTex: 2, uOld: 3, uTap: [0.25 / view / at[2], 0.25 / view / at[3]], uBox: at, uRow: row, uShape: 0, uDepth: this.depth, uVP: cam.VP, uEye: cam.eye, uX: cam.x, uY: cam.y, uZ: cam.z, uF: cam.f,
        uM: this.M, uNM: now.NM, uCenter: now.center, uM0: b.M3, uNM0: b.NM, uCenter0: b.center, uInv: [0, 3, 6, 1, 4, 7, 2, 5, 8].map((i) => b.NM[i]),
        uLagV: now.lv, uLagW: now.lw, uLagV0: b.lv, uLagW0: b.lw, uHair: [now.len, now.lean, now.time], uHair0: [b.len, b.lean, b.time],
        uCrownY: this.leaves ? this.radius(Math.PI / 2) : 9, uReach: this.reach(), uSpin0: b.spin, ...more,
      })
      gl.drawElements(gl.TRIANGLES, mesh.n, gl.UNSIGNED_SHORT, 0)
    }
    const { body, past, leaf } = this, { spots, snap: { slide } } = body, k = past?.tex.of === G ? smooth(this.fade || 0) : 0
    const old = k > 0 ? past.snap : null
    if (old) { gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, past.tex.id) }
    pull(body, {
      uLeafy: 0, uFC: spots.flatMap((v) => v[0]), uFR: spots.flatMap((v) => v[1]), uFU: spots.flatMap((v) => v[2]), uFS: body.snap.marks.flatMap((m) => [...m, 0]), uSlide: [now.slide[0] - slide[0], now.slide[1] - slide[1]], uMix: k,
      ...(old && { uMP: old.M3, uNMP: old.NM, uCenterP: old.center, uLagVP: old.lv, uLagWP: old.lw, uHairP: [old.len, old.lean, old.time], uBoxP: past.box.at, uSlideP: [old.slide[0] - slide[0], old.slide[1] - slide[1]],
        uBig: body.snap.marks.flatMap((m, i) => { const o = old.marks[i]; return [Math.max(m[0], o[0]), Math.max(m[1] + Math.abs(m[2]), o[1] + Math.abs(o[2]))] }) }),
    })
    if (this.leaves && leaf.tex?.of === G) pull(leaf, {
      uLeafy: 1, uMix: 0, uTwist: now.spin - leaf.snap.spin - leaf.turn * Math.PI / 2,
      uTips: leaf.snap.tips.flatMap((t, i) => { const n = now.tips[(i - leaf.turn & 3)]; return [n[0] - t[0], n[1] - t[1]] }),
    })
    gl.disable(gl.CULL_FACE)
  }

  /** 着色器要的轮廓：每格是半径、导数、平滑半径、平滑半径的导数 */
  bake(n) {
    const shape = new Float32Array(n * 4), r = Array.from({ length: n }, (_, i) => this.smooth(i / n * N)), soft = blur(r, 34)
    for (let i = 0; i < n; i++) {
      const d = (a) => (a[(i + 1) % n] - a[(i + n - 1) % n]) / (2 * TAU / n)
      shape.set([r[i], d(r), soft[i], d(soft)], i * 4)
    }
    return shape
  }

  /** 轮廓的平滑插值（逆时针、y 向上） */
  smooth(i) {
    const k = Math.floor(i), f = i - k, at = (j) => this.radii[(4 * N - (j % N)) % N]
    const [a, b, c, d] = [at(k + N - 1), at(k), at(k + 1), at(k + 2)]
    return b + 0.5 * f * (c - a + f * (2 * a - 5 * b + 4 * c - d + f * (3 * (b - c) + d - a)))
  }

  /** 身体坐标 → 画布上的 (u, v)，0–1 */
  project(p) {
    const c = this.cam ?? this.camera(), q = sub(app(this.M3, p).map((v, i) => v + this.center[i]), c.eye), w = -dot(q, c.z)
    return [(dot(q, c.x) * c.f / w + 1) / 2, (1 - dot(q, c.y) * c.f / w) / 2]
  }

  /** 画布上的 (u, v) → 轮廓所在平面上的 [x, y]，y 向下，和 64 个半径同一个朝向 */
  outlineAt(u, v) {
    const { eye, ray } = this.ray(u, v), n = this.NM.slice(6), t = dot(sub(this.center, eye), n) / dot(ray, n)
    const p = this.toBody(eye.map((e, i) => e + ray[i] * t))
    return [p[0], -p[1]]
  }

  ray(u, v) {
    const { eye, x, y, z, f } = this.cam ?? this.camera(), a = (u * 2 - 1) / f, b = (1 - v * 2) / f
    return { eye, ray: norm([0, 1, 2].map((i) => x[i] * a + y[i] * b - z[i])) }
  }

  toBody(p) { const sy = this.s.sy.v, sh = this.s.sx.v / Math.sqrt(sy), q = sub(p, this.center); return appT(this.R, [q[0] / sh, q[1] / sy, q[2] / sh]) }

  /* ---------- 摸 ---------- */

  /** 画布上的点（0–1）落在身体的哪里，返回身体坐标系里的方向；没碰到返回 null。 */
  hit(u, v) {
    const { eye, ray } = this.ray(u, v)
    for (let t = 5; t < 10; t += 0.03) {
      const p = this.toBody(eye.map((e, i) => e + ray[i] * t)), d = norm(p)
      if (Math.hypot(...p) < Math.hypot(...this.surface(d)) + 0.1 * this.fur) return d
    }
    return null
  }

  /** 从画布上的 (u, v) 往 (du, dv) 方向抹一下，单位都是画布宽度。 */
  pet(u, v, du, dv) {
    const d = this.hit(u, v)
    if (!d) return false
    const power = Math.min(1, Math.hypot(du, dv) * 26)
    if (power < 0.01) return true
    const dir = appT(this.R, norm([0, 1, 2].map((i) => this.cam.x[i] * du - this.cam.y[i] * dv)))
    for (let j = 0; j < PH; j++) for (let i = 0; i < PW; i++) {
      const lat = ((j + 0.5) / PH - 0.5) * Math.PI, lon = ((i + 0.5) / PW - 0.5) * TAU
      const c = [Math.sin(lon) * Math.cos(lat), Math.sin(lat), Math.cos(lon) * Math.cos(lat)], a = dot(c, d)
      if (a < 0.75) continue
      const w = Math.exp((a - 1) * 30) * power, o = (j * PW + i) * 4
      for (let k = 0; k < 3; k++) this.press[o + k] = clamp(lerp(this.press[o + k], dir[k] * 2, w * 0.7), -2, 2)
      this.press[o + 3] = Math.max(this.press[o + 3], w)
    }
    this.pressed = true; this.stir()
    this.joy = Math.min(1.1, this.joy + power * 0.045)
    return true
  }

  listenPointer() {
    const el = this.canvas, on = {}
    let last = null
    el.style.touchAction = 'pan-y'
    const uv = (e) => { const b = el.getBoundingClientRect(); return [(e.clientX - b.x) / b.width, (e.clientY - b.y) / b.height] }
    on.pointermove = (e) => { const p = uv(e); if (last && !this.still) el.style.cursor = this.pet(...p, p[0] - last[0], p[1] - last[1]) ? 'grab' : ''; last = p }
    on.pointerdown = (e) => { last = uv(e); if (this.hit(...last)) { this.poke = 1; this.stir(); if (e.pointerType !== 'mouse') this.joy = Math.min(1.1, this.joy + 0.1) } }
    on.pointerleave = () => { last = null }
    for (const k in on) el.addEventListener(k, on[k], { passive: true })
    this.unlisten = () => { for (const k in on) el.removeEventListener(k, on[k]) }
  }
}

function blur(a, r) {
  const n = a.length; let out = a
  for (let pass = 0; pass < 2; pass++) { const src = out; out = src.map((_, i) => { let s = 0; for (let k = -r; k <= r; k++) s += src[(i + k + n) % n]; return s / (2 * r + 1) }) }
  return out
}

/** 没有 WebGL2 或没有显卡加速的设备用的后备：同样的接口，每个状态一张静止图。 */
class StillAshi {
  constructor(host, { size = 64, state = 'idle', name = '阿柿', stills = new URL('./stills/', import.meta.url).href } = {}) {
    Object.assign(this, { state, name, stills })
    this.canvas = new Image()
    this.canvas.style.cssText = `display:block;width:${typeof size === 'number' ? `${size}px` : size};aspect-ratio:1`
    host.append(this.canvas); this.show()
  }
  show() { this.canvas.src = `${this.stills}${this.state}.webp`; this.canvas.alt = `${this.name}，${STATES[this.state].label}` }
  set(state) { if (STATES[state]) { this.state = state; this.show() } }
  setOutline() {} setColors() {} look() {} pet() { return false }
  destroy() { this.canvas.remove() }
}

/** 建一个头像。有显卡加速的 WebGL2 就是会动的毛绒，没有就退回静止图。 */
export const createAshi = (host, options) => (supported() ? new Ashi(host, options) : new StillAshi(host, options))
