// 阿柿毛绒版的着色器。毛、叶子、眼睛都是真几何体，不用任何贴图素材。

/* 身体表面：64 个半径的轮廓鼓成立体。uShape 每行一个头像，每格存 (半径, 半径的导数, 平滑半径, 平滑半径的导数)。 */
const SURFACE = `
uniform highp sampler2D uShape;
uniform int uRow;
uniform float uDepth;
void surf(vec3 d, out vec3 p, out vec3 n) {
  float s = length(d.xy), c = d.z;
  vec2 e = s > 1e-5 ? d.xy / s : vec2(1., 0.);
  float a = (atan(e.y, e.x) / 6.2831853 + 1.) * 256.;
  int i = int(floor(a));
  vec4 q = mix(texelFetch(uShape, ivec2(i & 255, uRow), 0), texelFetch(uShape, ivec2((i + 1) & 255, uRow), 0), fract(a));
  float m = s * s;
  float r = mix(q.z, q.x, m), rt = mix(q.w, q.y, m), rp = (q.x - q.z) * 2. * s * c;
  p = vec3(e * s * r, c * uDepth);
  vec3 dp = vec3(e * (c * r + s * rp), -s * uDepth);
  vec3 dt = vec3(e * rt + vec2(-e.y, e.x) * r, 0.);
  n = normalize(cross(dp, dt));
}`

/* 光：左上主光、天光、地面反光、右后轮廓光。全部在线性空间里算。 */
const LIGHT = `
uniform vec3 uKey, uSky, uBounce;
const vec3 L = vec3(-.46, .74, .49);
const vec3 LR = vec3(.72, .42, -.55);
vec3 tone(vec3 c) { c = c * (1. + c * .12) / (1. + c * .32); return pow(clamp(c, 0., 1.), vec3(.4545)); }
`

const HEAD = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D;
uniform mat4 uVP, uM; uniform mat3 uNM; uniform vec3 uEye; uniform float uPx;
`

export const FRAG = `#version 300 es
precision mediump float; in vec3 vC; out vec4 o; void main() { o = vec4(vC, 1.); }`

/* 毛分两步画。第一步（GROW）每根只跑一次：根在哪、往哪倒、被什么挡住，结果写进缓冲。
   第二步（FUR）每个顶点跑一次，只把算好的曲线展开成朝镜头的细带子。重活不会按顶点数重复。 */
export const NOFRAG = `#version 300 es
precision mediump float; out vec4 o; void main() { o = vec4(0.); }`

/* 毛尖往哪指：立起来的程度、梳理方向、重力、惯性、被手抹过的方向 */
const AIM = `
vec3 comb(vec3 d) {
  vec3 q = d * 2.1;
  return vec3(sin(q.y * 2.3 + 1.7) + .7 * sin(q.z * 3.7 + q.x * 2.1), sin(q.z * 2.9 + 4.2) * .8 - .5, sin(q.x * 2.6 + .6) + .7 * sin(q.y * 4.1 - q.z)) * .55
    + vec3(d.x * .5, -.55, .1);
}
vec3 aim(vec3 d, vec3 P, vec3 N, mat3 M, vec3 lag, float time, float lean, vec3 hand) {
  vec3 g = M * comb(d) + vec3(0., -.45, 0.);
  g -= N * dot(g, N); g = normalize(g + 1e-4);
  float sway = sin(time * 1.3 + P.x * 2.2 + P.y * 1.6) * .05 + sin(time * 2.1 + P.y * 4. - P.x * 3.) * .03;
  vec3 v = N * cos(lean) + g * (sin(lean) + sway) + lag + hand;
  float up = dot(v, N);
  v += N * (max(up, .14 + .1 * length(v)) - up);
  return normalize(v);
}`

export const GROW = `${HEAD}${SURFACE}${AIM}
layout(location=0) in vec4 aDir;    // 根的方向，长度随机数
layout(location=1) in vec4 aClump;  // 所属毛簇的方向，毛簇随机数
layout(location=2) in vec4 aRnd;    // 四个随机数
uniform float uLen, uLean, uTuft, uTime, uCrownY, uGround;
uniform vec3 uLagV, uLagW, uCenter;
uniform vec3 uFC[3], uFR[3], uFU[3]; uniform vec4 uFS[3];   // 左眼、右眼、嘴：位置、朝向、(半宽, 半高, 弯度, 0)
uniform vec3 uCheek[2];
uniform sampler2D uPress;
out vec4 oA, oB, oC, oD;  // (根, 毛长，负数表示不画) (控制点, 剪短程度) (毛尖, 遮挡和五官阴影) (法线, 腮红)

vec4 press(vec3 d) { return texture(uPress, vec2(atan(d.x, d.z) / 6.2831853 + .5, asin(clamp(d.y, -1., 1.)) / 3.1415927 + .5)); }

void main() {
  gl_Position = vec4(0.);
  oA = vec4(0., 0., 0., -1.); oB = oC = oD = vec4(0.);
  vec3 p, n, cp, cn;
  surf(aDir.xyz, p, n);
  vec3 P = (uM * vec4(p, 1.)).xyz, N = normalize(uNM * n);
  if (dot(N, normalize(uEye - P)) < -.5) return;   // 背面的不画

  // 五官周围的毛变短、朝外让开，压在下面的直接不画
  float keep = 1., near = 0.; vec3 away = vec3(0.);
  for (int i = 0; i < 3; i++) {
    float f = dot(aDir.xyz, uFC[i]);
    if (f < .4) continue;
    vec2 q = vec2(dot(aDir.xyz, uFR[i]), dot(aDir.xyz, uFU[i])) / f;
    vec4 s = uFS[i];
    float k = clamp(q.x / max(s.x, .02), -1., 1.);
    vec2 g = vec2(q.x, q.y - s.z * (1. - k * k));
    float r = length(g / (s.xy + .012));
    float pad = length(g) - length(g) / max(r, .001);
    if (r < .82) return;
    float w = 1. - smoothstep(0., g.y > 0. ? .15 : .09, pad);
    keep = min(keep, mix(1., g.y > 0. ? .34 : .5, w));
    near = max(near, 1. - smoothstep(0., .2, pad));
    away += mat3(uM) * (uFR[i] * g.x + uFU[i] * g.y) / (length(g) + .01) * w;
  }

  surf(aClump.xyz, cp, cn);
  vec3 C = (uM * vec4(cp, 1.)).xyz, CN = normalize(uNM * cn);
  float stray = step(.94, aRnd.w);
  vec4 pr = press(aDir.xyz); float pf = pr.w; mat3 M = mat3(uM);
  float crown = length(p - vec3(0., uCrownY, 0.));
  keep *= mix(.45, 1., smoothstep(.3, .78, crown));
  float len = uLen * mix(.62, 1.12, aDir.w) * mix(.82, 1.14, aClump.w) * keep * (1. + stray * .12);
  float lean = uLean * mix(.55, 1.25, aRnd.y);
  vec3 dir = aim(aDir.xyz, P, N, M, uLagV + cross(uLagW, P - uCenter), uTime, lean, M * pr.xyz);
  vec3 cdir = aim(aClump.xyz, C, CN, M, uLagV + cross(uLagW, C - uCenter), uTime, uLean * .9, M * press(aClump.xyz).xyz);
  dir = normalize(dir + away * .9);
  len *= 1. - .25 * pf;
  vec3 P2 = mix(P + dir * len, C + cdir * uLen * keep, uTuft * (1. - stray) * (1. - .6 * pf));
  P2 = P + normalize(P2 - P + N * .01) * len;

  float ch = 0.;
  for (int i = 0; i < 2; i++) ch = max(ch, 1. - smoothstep(.0, .36, distance(normalize(aDir.xyz), uCheek[i])));
  float occ = mix(.4, 1., smoothstep(.16, .7, crown)) * mix(.5, 1., smoothstep(0., .55, (P.y - uGround) + .1));
  oA = vec4(P, len);
  oB = vec4(P + mix(N, dir, .3) * len * .52, keep);
  oC = vec4(P2, occ + 2. * floor(near * 64.));   // 两个数并在一格里
  oD = vec4(N, ch);
}`

export const FUR = `${HEAD}${LIGHT}
layout(location=0) in vec4 aDir;
layout(location=1) in vec4 aClump;
layout(location=2) in vec4 aRnd;
layout(location=3) in vec4 iA; layout(location=4) in vec4 iB; layout(location=5) in vec4 iC; layout(location=6) in vec4 iD;
uniform int uSeg;
uniform float uWidth, uCurl, uLight, uCheekK;
uniform vec3 uRoot, uMid, uTip, uCheekC;
out vec3 vC;
void main() {
  float len = iA.w;
  if (len < 0.) { gl_Position = vec4(2., 2., 2., 1.); return; }
  vec3 P = iA.xyz, P1 = iB.xyz, P2 = iC.xyz, N = iD.xyz;
  float keep = iB.w, near = floor(iC.w * .5) / 64., occ0 = mod(iC.w, 2.), ch = iD.w, stray = step(.94, aRnd.w);

  int seg = gl_VertexID >> 1;
  float t = float(seg) / float(uSeg), side = float(gl_VertexID & 1) * 2. - 1.;
  vec3 X = mix(mix(P, P1, t), mix(P1, P2, t), t), T = normalize(mix(P1 - P, P2 - P1, t) + 1e-5);
  vec3 b1 = normalize(cross(T, N) + 1e-4), b2 = cross(T, b1);
  float ph = aRnd.x * 6.283 + t * mix(3., 8., aRnd.z);
  X += (b1 * sin(ph) + b2 * cos(ph * .83)) * uCurl * len * t * (1. + stray * .5) * mix(.4, 1.6, aRnd.y);
  vec3 VX = normalize(uEye - X), S = normalize(cross(T, VX) + 1e-5);
  float w = max(uWidth * mix(.7, 1.3, aRnd.z), uPx * .4) * mix(1., .35, t * t);
  X += S * side * w;
  gl_Position = uVP * vec4(X, 1.);

  // 上色：根深尖浅，簇与簇之间略有色差
  float tone_ = aClump.w * .35 + aDir.w * .65;
  vec3 m = aClump.xyz; // 大片大片的浓淡，绒布才有的那种
  float mottle = sin(m.x * 9.1 + 2.3 * sin(m.y * 7.3 + 1.1)) * sin(m.y * 8.7 + 1.9 * sin(m.z * 6.1 + m.x * 5.3));
  float tc = mix(t, .5 + .5 * t, 1. - keep);   // 剪短的地方不露黑根
  vec3 col = mix(uRoot, uMid, smoothstep(0., .5, tc));
  col = mix(col, uTip, smoothstep(.45, 1., t) * mix(.35, 1., tone_));
  col = mix(col, uCheekC * mix(.55, 1.1, t), ch * uCheekK);
  col *= mix(.88, 1.1, tone_) * (1. + .07 * mottle);

  vec3 NN = normalize(N + T * .55 * t);
  float wrap = clamp((dot(NN, L) + .42) / 1.42, 0., 1.); wrap = mix(wrap, wrap * wrap, .55);
  float tl = dot(T, L), fib = sqrt(max(0., 1. - tl * tl));
  vec3 H = normalize(L + VX); float th = dot(T, H);
  float gloss = pow(sqrt(max(0., 1. - th * th)), 34.) * mix(.3, 1., aRnd.x);
  float occ = mix(.56, 1., smoothstep(0., .8, tc)) * occ0 * (1. - .22 * near * (1. - .5 * t));
  vec3 amb = mix(uBounce, uSky, clamp(NN.y * .5 + .5, 0., 1.));
  float edge = 1. - clamp(dot(N, normalize(uEye - P)), 0., 1.), fuzz = pow(edge, 2.6) * t;
  vec3 c = col * (uKey * wrap * mix(1., fib, .45) + amb) * occ;
  c += uKey * gloss * wrap * .16 * t * (col * .6 + .25);
  c += (uTip * .62 + .025) * fuzz * (.5 * uSky + uKey * (.42 * clamp(dot(NN, LR) + .2, 0., 1.) + .3 * clamp(NN.y + .2, 0., 1.)));
  vC = tone(mix(col * .8, c, uLight));
}`

/* 毛下面的皮，只为堵住缝隙 */
export const SKIN = `${HEAD}${SURFACE}${LIGHT}
layout(location=0) in vec3 aDir; uniform vec3 uRoot, uMid; uniform float uSwell; out vec3 vC;
void main() {
  vec3 p, n; surf(aDir, p, n);
  vec3 N = normalize(uNM * n), P = (uM * vec4(p + n * uSwell, 1.)).xyz;
  gl_Position = uVP * vec4(P, 1.);
  vC = tone(mix(uRoot, uMid, .45) * (uKey * clamp(dot(N, L) * .6 + .4, 0., 1.) + mix(uBounce, uSky, N.y * .5 + .5)) * .52);
}`

/* 柿蒂：四片叶子和一截梗。第 0–3 片是叶子，第 4 片是梗。 */
const LEAFSURF = `${SURFACE}
uniform vec4 uLift; uniform float uSpin, uCrownY, uReach;
vec3 leaf(int id, float u, float v, float side) {
  if (id == 4) {
    float a = v * 3.1415927, r = .062 * (1. - .22 * u + .5 * u * u * u);
    r *= sqrt(max(0., 1. - pow(u, 9.)));
    return vec3(cos(a) * r + u * u * .06, uCrownY + .02 + u * .23, sin(a) * r);
  }
  float az = float(id) * 1.5707963 + .2 + uSpin, l = uLift[id];
  float a0 = .2 + .95 * l, k = -1.7 + .75 * l + .4 * u * u;
  float ang = a0 + k * u * .5;
  float out_ = u * uReach * cos(ang), up = u * uReach * sin(ang);
  float w = uReach * .47 * pow(sin(3.1415927 * pow(mix(.12, 1., u), .86)), .8) * (1. - .1 * u);
  float cup = v * v * w * .22 + sin(u * 5. + v * 2.4) * .018 * u;
  vec3 e = vec3(cos(az), 0., sin(az)), f = vec3(-e.z, 0., e.x);
  vec3 lift = vec3(0., cos(ang), 0.) - e * sin(ang);
  vec3 p = vec3(0., uCrownY + .05, 0.) + e * out_ + vec3(0., up, 0.) + f * v * w + lift * cup;
  // 耷拉下来的叶子搭在身体上，不往里穿
  vec3 q, n, d = normalize(p); surf(d, q, n);
  d = normalize(vec3(p.xy * (length(d.xy) / max(length(q.xy), .01)), p.z / uDepth)); surf(d, q, n);
  q += n * (.045 + .015 * u + cup * .4);
  return mix(p, q, smoothstep(.06, -.02, dot(p - q, n)));
}
vec3 leafN(int id, float u, float v, float side) {
  vec3 a = leaf(id, u + .02, v, side) - leaf(id, u - .02, v, side), b = leaf(id, u, v + .03, side) - leaf(id, u, v - .03, side);
  vec3 n = normalize(cross(b, a) + 1e-6);
  return id == 4 ? -n : n * side;
}`

export const LEAFGROW = `${HEAD}${LEAFSURF}
layout(location=0) in vec4 aPos;   // 第几片, u, v, 正反面
layout(location=1) in vec4 aRnd;
uniform float uLeafLen; uniform vec3 uLagV, uLagW, uCenter;
out vec4 oA, oB, oC;  // (根, 毛长) (方向, 边缘光) (法线, 叶脉)
void main() {
  gl_Position = vec4(0.);
  oA = vec4(0., 0., 0., -1.); oB = oC = vec4(0.);
  int id = int(aPos.x + .5); float sd = aPos.w;
  vec3 p = leaf(id, aPos.y, aPos.z, sd), n = leafN(id, aPos.y, aPos.z, sd);
  vec3 P = (uM * vec4(p + n * .012, 1.)).xyz, N = normalize(uNM * n), V = normalize(uEye - P);
  float nv = dot(N, V);
  if (nv < -.55) return;
  vec3 along = normalize(uNM * (leaf(id, min(aPos.y + .05, 1.), aPos.z, sd) - leaf(id, aPos.y - .05, aPos.z, sd)) + 1e-5);
  vec3 r = aRnd.xyz * 2. - 1.;
  oA = vec4(P, uLeafLen * mix(.6, 1.35, aRnd.w));
  oB = vec4(normalize(N * .62 + along * .55 + r * .55 + (uLagV + cross(uLagW, P - uCenter)) * .6), pow(1. - clamp(nv, 0., 1.), 2.4));
  oC = vec4(N, id == 4 ? 1. : mix(.66, 1., smoothstep(.0, .13, abs(aPos.z))) * mix(.86, 1., smoothstep(0., .4, abs(fract(aPos.y * 4. - abs(aPos.z) * 1.4) - .5) * 2.)));
}`

export const LEAF = `${HEAD}${LIGHT}
layout(location=0) in vec4 aPos;
layout(location=1) in vec4 aRnd;
layout(location=2) in vec4 iA; layout(location=3) in vec4 iB; layout(location=4) in vec4 iC;
uniform int uSeg; uniform float uWidth; uniform vec3 uLeafRoot, uLeafTip, uStem;
out vec3 vC;
void main() {
  float len = iA.w;
  if (len < 0.) { gl_Position = vec4(2., 2., 2., 1.); return; }
  int id = int(aPos.x + .5);
  vec3 P = iA.xyz, dir = iB.xyz, N = iC.xyz, r = aRnd.xyz * 2. - 1.;
  int seg = gl_VertexID >> 1; float t = float(seg) / float(uSeg), side = float(gl_VertexID & 1) * 2. - 1.;
  vec3 X = P + mix(N, dir, t * .7 + .3) * len * t + r.zxy * len * .22 * t * t, T = normalize(dir + N * (1. - t) * .4);
  X += normalize(cross(T, normalize(uEye - X)) + 1e-5) * side * max(uWidth, uPx * .55) * mix(1., .3, t);
  gl_Position = uVP * vec4(X, 1.);
  vec3 col = id == 4 ? uStem * mix(.5, 1.25, t) : mix(uLeafRoot, uLeafTip, smoothstep(0., 1., t) * mix(.55, 1., aRnd.x)) * iC.w;
  if (id != 4) col = mix(col, uLeafTip * vec3(1.25, 1.08, .7), smoothstep(.72, 1., aPos.y) * .35);
  vec3 NN = normalize(N + T * .4);
  float wrap = clamp((dot(NN, L) + .4) / 1.4, 0., 1.);
  float occ = mix(.45, 1., t) * mix(.55, 1., smoothstep(0., .3, aPos.y + (id == 4 ? .3 : 0.))) * (aPos.w < 0. ? .72 : 1.);
  float fuzz = iB.w * t;
  vec3 c = col * (uKey * wrap + mix(uBounce, uSky, NN.y * .5 + .5)) * occ + uLeafTip * fuzz * .5 * uKey * (.3 + clamp(dot(NN, LR), 0., 1.));
  vC = tone(c);
}`

export const LEAFSKIN = `${HEAD}${LIGHT}${LEAFSURF}
layout(location=0) in vec4 aPos; uniform vec3 uLeafRoot, uStem; out vec3 vC;
void main() {
  int id = int(aPos.x + .5);
  vec3 p = leaf(id, aPos.y, aPos.z, aPos.w), n = leafN(id, aPos.y, aPos.z, aPos.w), N = normalize(uNM * n);
  gl_Position = uVP * uM * vec4(p + n * .012, 1.);
  vC = tone((id == 4 ? uStem * .5 : uLeafRoot * .8) * (uKey * clamp(dot(N, L) * .6 + .4, 0., 1.) + mix(uBounce, uSky, N.y * .5 + .5)) * (aPos.w < 0. ? .62 : .75));
}`

/* 眼睛和嘴：沿着身体表面扫出来的扁管子，圆豆和弯月是同一个形状的两头 */
export const BEAD = `${HEAD}${SURFACE}
layout(location=0) in vec2 aUv;
uniform vec3 uC, uR, uU; uniform vec4 uS; uniform vec2 uZ;  // uS: 半宽, 半高, 弯度, 端头方圆；uZ: 厚度, 抬高
out vec3 vP, vN; out vec2 vUv;
void main() {
  float s = sin(aUv.x * 1.5707963), a = aUv.y * 6.2831853;
  float rho = sqrt(max(0., 1. - pow(abs(s), uS.w)));
  float x = s * uS.x, y = uS.z * (1. - s * s);
  vec2 tan_ = normalize(vec2(uS.x, -2. * uS.z * s) + vec2(1e-5, 0.)), nor = vec2(-tan_.y, tan_.x);
  vec2 q = vec2(x, y) + nor * cos(a) * rho * uS.y;
  vec3 p, n, p0, n0; surf(normalize(uC + uR * q.x + uU * q.y), p, n);
  p += n * (uZ.y + sin(a) * rho * uZ.x);
  float gx = uS.w * pow(abs(s) + 1e-4, uS.w - 1.) * sign(s) / max(uS.x, .01);
  vec3 r = normalize(uR - n * dot(uR, n)), u = normalize(cross(n, r));
  vec2 pl = tan_ * gx + nor * (2. * cos(a) * rho / uS.y);
  vec3 N = normalize(r * pl.x + u * pl.y + n * (2. * sin(a) * rho / uZ.x) + n * .001);
  vP = (uM * vec4(p, 1.)).xyz; vN = normalize(uNM * N); vUv = vec2(s, cos(a) * rho);
  gl_Position = uVP * vec4(vP, 1.);
}`

export const BEADFRAG = `#version 300 es
precision highp float; in vec3 vP, vN; in vec2 vUv; out vec4 o;
uniform vec3 uEye, uInk, uGlow, uTongue; uniform float uGloss, uOpen;
${LIGHT}
float box(vec3 r, vec3 d, float w, float h, float s) {
  vec3 x = normalize(cross(vec3(0., 1., 0.), d)), y = cross(d, x);
  vec2 q = vec2(dot(r, x), dot(r, y)) / max(dot(r, d), .001);
  return step(0., dot(r, d)) * smoothstep(w + s, w - s, abs(q.x)) * smoothstep(h + s, h - s, abs(q.y));
}
void main() {
  vec3 N = normalize(vN), V = normalize(uEye - vP), R = reflect(-V, N);
  float f = pow(1. - clamp(dot(N, V), 0., 1.), 4.);
  vec3 c = uInk * (uKey * clamp(dot(N, L) * .6 + .4, 0., 1.) + uSky * .5);
  vec3 env = mix(uGlow * .5, uSky * .8, smoothstep(-.4, .7, R.y));
  c += env * (.035 + .5 * f) * uGloss;
  c += vec3(1.) * box(R, normalize(vec3(-.5, .72, .62)), .36, .3, .07) * 1.5 * uGloss;
  c += uGlow * box(R, normalize(vec3(.55, -.35, .75)), .3, .16, .16) * .55 * uGloss;
  float tongue = uOpen * smoothstep(-.05, -.45, vUv.y + vUv.x * vUv.x * .25);
  c = mix(c, uTongue * (.35 + .65 * clamp(dot(N, L) * .5 + .5, 0., 1.)), tongue);
  o = vec4(tone(c), 1.);
}`

/* 地上的影子 */
export const SHADOW = `#version 300 es
precision highp float; layout(location=0) in vec2 aUv; uniform mat4 uVP; uniform vec4 uBox; out vec2 q;
void main() { q = aUv; gl_Position = uVP * vec4(uBox.x + aUv.x * uBox.z, 0., uBox.y + aUv.y * uBox.w, 1.); }`
export const SHADOWFRAG = `#version 300 es
precision highp float; in vec2 q; out vec4 o; uniform vec4 uTint; uniform float uSoft;
void main() {
  float r = length(q);
  float g = clamp(1. - r, 0., 1.);
  float a = mix(g * g * (3. - 2. * g) * .55 + smoothstep(.82, .5, r) * .4, exp(-r * r * 5.) * smoothstep(1., .7, r), uSoft) * uTint.a;
  o = vec4(uTint.rgb * a, a);
}`

/* 把画好的毛贴着身体拉到新姿势。
   网格铺在上次画图的镜头平面上：每个格点先找到它落在身体的哪里，再问那个地方现在去了哪。
   姿势没变时格点原地不动，所以刚画好的图一个像素都不会偏。带 0 的是画图那一刻的量。 */
export const WARP = `${HEAD}${SURFACE}${AIM}
layout(location=0) in vec2 aUv;
uniform vec4 uBox;   // 这张图是整个画面里的哪一块：(中心, 半宽)
uniform vec3 uX, uY, uZ, uCenter, uCenter0; uniform float uF;
uniform mat3 uInv, uM0, uNM0;
uniform vec3 uLagV, uLagW, uLagV0, uLagW0; uniform vec3 uHair, uHair0;  // (毛长, 倒伏, 时间)
uniform vec3 uFC[3], uFR[3], uFU[3]; uniform vec4 uFS[3]; uniform vec2 uSlide;
uniform float uCrownY, uReach, uTwist, uSpin0; uniform vec2 uTips[4]; uniform int uLeafy;
// 刚换过图的时候，同一个点在上一张图里的位置也算出来，两张混着用；带 P 的是上一张图的量
uniform float uMix; uniform mat3 uMP, uNMP; uniform vec3 uCenterP, uLagVP, uLagWP, uHairP; uniform vec4 uBoxP; uniform vec2 uSlideP, uBig[3];
out vec2 vUv, vOld; out float vMix;
vec4 rim(vec2 p) {
  float a = (atan(p.y, p.x + 1e-6) / 6.2831853 + 1.) * 256.; int i = int(floor(a));
  return mix(texelFetch(uShape, ivec2(i & 255, uRow), 0), texelFetch(uShape, ivec2((i + 1) & 255, uRow), 0), fract(a));
}
void main() {
  vUv = vOld = aUv * .5 + .5; vMix = 0.;
  vec2 at = uBox.xy + aUv * uBox.zw;
  vec3 o = uInv * (uEye - uCenter0), d = uInv * ((uX * at.x + uY * at.y) / uF - uZ);
  float h = 1. + .4 * uHair0.x, r = 1.;
  vec3 p = o - d * dot(o, d) / dot(d, d);
  for (int i = 0; i < 4; i++) {   // 视线和鼓起的身体相交；擦身而过的取最近点
    r = rim(p.xy).x;
    vec3 k = 1. / vec3(r, r, uDepth), a = o * k, b = d * k;
    float bb = dot(b, b), m = -dot(a, b) / bb; vec3 c = a + b * m;
    p = o + d * (m - sqrt(max(0., h * h - dot(c, c)) / bb));
  }
  vec3 dir = normalize(vec3(p.xy / r, p.z / uDepth)), sp, n;
  surf(dir, sp, n);
  vec3 q = p, tip = vec3(0.);
  if (uLeafy == 1) {
    vec2 e = normalize(p.xz + 1e-5); float u = min(length(p.xz) / uReach, 1.3), az = atan(e.y, e.x) - uSpin0 - .2;
    vec2 t = vec2(0.);
    for (int i = 0; i < 4; i++) { float w = max(0., cos(az - float(i) * 1.5707963)); t += uTips[i] * w * w; }
    t *= u * sqrt(u);
    q += vec3(e.x * t.x, t.y, e.y * t.x);
    float c = cos(uTwist), s = sin(uTwist);
    q.xz = vec2(q.x * c - q.z * s, q.x * s + q.z * c);
  } else {
    float keep = smoothstep(.2, .7, length(sp - vec3(0., uCrownY, 0.)));
    float face = 0.; vec3 was = p;
    for (int i = 0; i < 3; i++) {
      float f = dot(dir, uFC[i]);
      if (f < .4) continue;
      vec2 g = vec2(dot(dir, uFR[i]), dot(dir, uFU[i])) / f;
      float l = length(g), pad = l - l / max(length(g / (uFS[i].xy + .012)), .001);
      keep = min(keep, smoothstep(.0, .16, pad)); if (uMix > 0.) { l = length(g); face = max(face, 1. - smoothstep(.05, .14, l - l / max(length(g / (uBig[i] + .012)), .001))); }
      float grip = 1. - smoothstep(.02, .2, pad);
      q += (uFR[i] * uSlide.x + uFU[i] * uSlide.y) * grip; was += (uFR[i] * uSlideP.x + uFU[i] * uSlideP.y) * grip;
    }
    mat3 M = mat3(uM);
    vec3 P0 = uM0 * p, P1 = M * q, N0 = normalize(uNM0 * n), N1 = normalize(uNM * n);
    vec3 t0 = aim(dir, P0 + uCenter0, N0, uM0, uLagV0 + cross(uLagW0, P0), uHair0.z, uHair0.y, vec3(0.)) * uHair0.x;
    vec3 t1 = aim(dir, P1 + uCenter, N1, M, uLagV + cross(uLagW, P1), uHair.z, uHair.y, vec3(0.)) * uHair.x;
    tip = (t1 - M * (uInv * t0)) * keep * .8;
    if (uMix > 0.) {
      vec3 P = uMP * was, t = aim(dir, P + uCenterP, normalize(uNMP * n), uMP, uLagVP + cross(uLagWP, P), uHairP.z, uHairP.y, vec3(0.)) * uHairP.x;
      vec4 c = uVP * vec4(P + uCenterP + (t - uMP * (uInv * t0)) * keep * .8, 1.);
      vOld = (c.xy / c.w - uBoxP.xy) / uBoxP.zw * .5 + .5;
      vMix = uMix * (1. - face);   // 脸不混，免得眨眼时有重影
    }
  }
  vec4 c = uVP * vec4(mat3(uM) * q + uCenter + tip, 1.);
  gl_Position = vec4(c.xy / c.w, 0., 1.);
}`

export const WARPFRAG = `#version 300 es
precision highp float; in vec2 vUv, vOld; in float vMix; out vec4 o; uniform sampler2D uTex, uOld; uniform vec2 uTap;
vec4 soft(sampler2D t, vec2 p) { if (any(greaterThan(abs(p - .5), vec2(.5)))) return vec4(0.); vec2 a = uTap, b = vec2(a.x, -a.y); return (texture(t, p + a) + texture(t, p + b) + texture(t, p - a) + texture(t, p - b)) * .25; }
void main() {
  o = soft(uTex, vUv);
  if (vMix > 0.) { vec4 was = soft(uOld, vOld); o = mix(o, was, vMix * clamp(1. - (o.a - was.a) * 8., 0., 1.)); }   // 旧图里没有的地方不混
}`
