// ── EffectShaders ─────────────────────────────────────────────────────────────
// Fragment shaders for placing the picture in the frame and for the newer effects.
// Colors are not premultiplied between passes; only FRAG_PRESENT and the direct
// path of FRAG_FRAME premultiply, for the canvas. Positions count from the top left.

const HEAD = /* glsl */ `#version 300 es
precision highp float;
uniform sampler2D u_tex;
in vec2 v_uv;
out vec4 o_color;
`;

export const FRAG_PRESENT = /* glsl */ `${HEAD}
void main() { vec4 c = texture(u_tex, v_uv); o_color = vec4(c.rgb * c.a, c.a); }`;

/** Crops, turns and scales the source picture into the frame (see ClipFraming). */
export const FRAG_FRAME = /* glsl */ `${HEAD}
uniform vec2 u_out;       // frame size in pixels
uniform vec2 u_src;       // source size in pixels
uniform float u_quarter;  // quarter turns clockwise
uniform vec2 u_flip;      // 1 or -1
uniform float u_angle;    // straighten, radians
uniform vec4 u_cut;       // left, right, top, bottom
uniform float u_fill;
uniform float u_premultiply;
void main() {
  bool turned = u_quarter == 1.0 || u_quarter == 3.0;
  vec2 size = turned ? u_src.yx : u_src;
  vec2 region = size * max(vec2(1.0) - vec2(u_cut.x + u_cut.y, u_cut.z + u_cut.w), 0.001);
  vec2 center = size * vec2(u_cut.x - u_cut.y, u_cut.z - u_cut.w) * 0.5;
  vec2 fit = u_out / region;
  float scale = u_fill > 0.5 ? max(fit.x, fit.y) : min(fit.x, fit.y);

  vec2 p = (vec2(v_uv.x, 1.0 - v_uv.y) - 0.5) * u_out / scale;
  vec2 inside = (region * 0.5 - abs(p)) * scale + 0.5;
  float cover = clamp(min(inside.x, inside.y), 0.0, 1.0);
  p += center;

  float c = cos(u_angle), s = sin(u_angle);
  float zoom = max(abs(c) + size.y / size.x * abs(s), abs(c) + size.x / size.y * abs(s));
  p = vec2(c * p.x + s * p.y, c * p.y - s * p.x) / zoom;
  p *= u_flip;
  if (u_quarter == 1.0) p = vec2(p.y, -p.x);
  else if (u_quarter == 2.0) p = -p;
  else if (u_quarter == 3.0) p = vec2(-p.y, p.x);

  vec2 uv = p / u_src + 0.5;
  vec4 col = texture(u_tex, vec2(uv.x, 1.0 - uv.y));
  col.a *= cover;
  o_color = u_premultiply > 0.5 ? vec4(col.rgb * col.a, col.a) : (cover > 0.0 ? col : vec4(0.0));
}`;

/** Moves, scales and turns the frame. Undoes the transform to find what to show at each pixel. */
export const FRAG_TRANSFORM = /* glsl */ `${HEAD}
uniform float u_tx, u_ty;    // translation, fraction of the frame
uniform float u_sx, u_sy;
uniform float u_rot;         // radians, clockwise
uniform float u_ax, u_ay;    // anchor, fraction of the frame
uniform float u_opacity;
uniform vec2 u_size;         // frame size in pixels
void main() {
  vec2 anchor = vec2(u_ax, u_ay);
  vec2 p = (vec2(v_uv.x, 1.0 - v_uv.y) - anchor - vec2(u_tx, u_ty)) * u_size;
  float c = cos(u_rot), s = sin(u_rot);
  vec2 scale = vec2(u_sx, u_sy);
  scale = mix(vec2(-1.0), vec2(1.0), step(0.0, scale)) * max(abs(scale), 1e-4);
  p = vec2(c * p.x + s * p.y, c * p.y - s * p.x) / scale;
  vec2 uv = p / u_size + anchor;
  vec2 inside = min(uv, 1.0 - uv) * u_size * abs(scale) + 0.5;
  float cover = clamp(min(inside.x, inside.y), 0.0, 1.0);
  if (cover <= 0.0) { o_color = vec4(0.0); return; }
  uv = clamp(uv, 0.0, 1.0);
  vec4 col = texture(u_tex, vec2(uv.x, 1.0 - uv.y));
  o_color = vec4(col.rgb, col.a * cover * u_opacity);
}`;

export const FRAG_CHROMA_KEY = /* glsl */ `${HEAD}
uniform vec3 u_key;
uniform float u_similarity, u_smoothness, u_spill;
vec2 chroma(vec3 c) {
  return vec2(dot(c, vec3(-0.1146, -0.3854, 0.5)), dot(c, vec3(0.5, -0.4542, -0.0458)));
}
void main() {
  vec4 col = texture(u_tex, v_uv);
  float over = distance(chroma(col.rgb), chroma(u_key)) - u_similarity;
  float keep = pow(clamp(over / max(u_smoothness, 0.001), 0.0, 1.0), 1.5);
  // What is nearly the key color was lit by it, so it loses its color
  float clean = pow(clamp(over / max(u_spill, 0.001), 0.0, 1.0), 1.5);
  float grey = dot(col.rgb, vec3(0.2126, 0.7152, 0.0722));
  o_color = vec4(mix(vec3(grey), col.rgb, clean), col.a * keep);
}`;

/** u_blurred holds the picture after a horizontal blur; the vertical one happens here. */
export const FRAG_CONCEAL = /* glsl */ `${HEAD}
uniform sampler2D u_blurred;
uniform float u_mode, u_round, u_amount, u_radius;
uniform vec4 u_region;    // center and size, fractions
uniform vec2 u_size;
void main() {
  vec4 col = texture(u_tex, v_uv);
  vec2 p = vec2(v_uv.x, 1.0 - v_uv.y) - u_region.xy;
  vec2 halfSize = max(u_region.zw * 0.5, 0.001);
  float feather = u_mode == 2.0 ? u_size.y * 0.02 : 1.5;
  float box = min((halfSize.x - abs(p.x)) * u_size.x, (halfSize.y - abs(p.y)) * u_size.y);
  float ellipse = (1.0 - length(p / halfSize)) * min(halfSize.x * u_size.x, halfSize.y * u_size.y);
  float mask = clamp((u_round > 0.5 ? ellipse : box) / feather, 0.0, 1.0);

  if (u_mode == 2.0) {
    o_color = vec4(col.rgb * mix(1.0 - u_amount, 1.0, mask), col.a);
    return;
  }
  if (mask <= 0.0) { o_color = col; return; }
  vec4 changed;
  if (u_mode == 1.0) {
    float cell = max(2.0, u_size.y * 0.08 * u_amount);
    vec2 at = (floor(v_uv * u_size / cell) + 0.5) * cell / u_size;
    changed = vec4(0.0);
    for (int i = 0; i < 16; i++) {
      vec2 offset = (vec2(float(i % 4), float(i / 4)) - 1.5) / 4.0;
      changed += texture(u_tex, at + offset * cell / u_size) / 16.0;
    }
  } else {
    vec4 sum = vec4(0.0);
    float weights = 0.0;
    float sigma2 = max(u_radius * u_radius / 9.0, 1.0);
    for (float i = -u_radius; i <= u_radius; i += 1.0) {
      float w = exp(-i * i / (2.0 * sigma2));
      sum += texture(u_blurred, v_uv + vec2(0.0, i / u_size.y)) * w;
      weights += w;
    }
    changed = sum / weights;
  }
  o_color = mix(col, changed, mask);
}`;

/** The modes of LOOK_MODES, in the same order. */
export const FRAG_LOOK = /* glsl */ `${HEAD}
uniform float u_mode, u_amount;
uniform vec2 u_size;
float grey(vec2 uv) { return dot(texture(u_tex, uv).rgb, vec3(0.299, 0.587, 0.114)); }
void main() {
  vec4 col = texture(u_tex, v_uv);
  vec3 c = col.rgb;
  int mode = int(u_mode + 0.5);
  if (mode == 0) { o_color = texture(u_tex, vec2(1.0 - v_uv.x, v_uv.y)); return; }
  if (mode == 1) { o_color = texture(u_tex, vec2(v_uv.x, 1.0 - v_uv.y)); return; }
  if (mode == 2) {
    float cell = max(1.0, u_size.y * 0.05 * u_amount);
    o_color = texture(u_tex, (floor(v_uv * u_size / cell) + 0.5) * cell / u_size);
    return;
  }
  if (mode == 3) {
    float steps = mix(12.0, 2.0, u_amount);
    c = floor(c * steps + 0.5) / steps;
  } else if (mode == 4) {
    c = mix(c, 1.0 - c, u_amount);
  } else if (mode == 5) {
    float line = 0.5 + 0.5 * cos(v_uv.y * 6.2831853 * 135.0);
    c *= 1.0 - u_amount * 0.75 * line;
  } else if (mode == 6) {
    vec2 p = (v_uv - 0.5) * vec2(u_size.x / u_size.y, 1.0);
    float slice = 6.2831853 / (4.0 + floor(u_amount * 8.0));
    float a = abs(mod(atan(p.y, p.x), slice) - slice * 0.5);
    p = length(p) * vec2(cos(a), sin(a)) / vec2(u_size.x / u_size.y, 1.0) + 0.5;
    c = texture(u_tex, 1.0 - abs(1.0 - mod(p, 2.0))).rgb;
  } else {
    vec2 d = 1.5 / u_size;
    float gx = grey(v_uv + vec2(d.x, 0.0)) - grey(v_uv - vec2(d.x, 0.0));
    float gy = grey(v_uv + vec2(0.0, d.y)) - grey(v_uv - vec2(0.0, d.y));
    c = mix(c, vec3(1.0 - clamp(length(vec2(gx, gy)) * 5.0, 0.0, 1.0)), u_amount);
  }
  o_color = vec4(c, col.a);
}`;
