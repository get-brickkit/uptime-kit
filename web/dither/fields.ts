/**
 * Adapted from dithercn (https://dithercn.dev, https://github.com/opencoredev/dithercn),
 * registry item "dither-glow" (components/dithercn/dither-glow.tsx). MIT licensed, see ./LICENSE.
 * Changes: the GLSL field only, no React; two lights instead of one, drifting slowly.
 */

import type { ShaderOptions } from "./shader";

/**
 * Two soft dithered lights that breathe and drift. Uniforms: `glowA`, `glowB` (a point in the
 * box, x from the left, y from the top, 0 to 1), `glowRadius` (1 reaches the farthest corner)
 * and `glowIntensity` (0 to 1, the brightness at the centre).
 */
export const GLOW_FIELD = `
float light(vec2 p, vec2 pos, float aspect, float t, float warp) {
  vec2 c = vec2(pos.x * aspect, 1.0 - pos.y);
  c += 0.04 * vec2(sin(t * 0.2 + pos.x * 5.0), cos(t * 0.17 + pos.y * 5.0));
  vec2 far = vec2(max(c.x, aspect - c.x), max(c.y, 1.0 - c.y));
  float reach = length(far) * glowRadius;
  float breathe = 1.0 + 0.045 * sin(t * 0.32 + pos.x * 6.0);
  float d = max(length(p - c) / (reach * breathe) + warp * 0.22, 0.0);
  float core = exp(-d * d * 4.5);
  float halo = exp(-d * 2.6) * (1.0 - smoothstep(0.55, 1.25, d));
  return core * 0.6 + halo * 0.4;
}

float field(vec2 uv, vec2 res, float t) {
  float aspect = res.x / res.y;
  vec2 p = vec2(uv.x * aspect, uv.y);
  float warp = fbm(p * 1.6 + vec2(t * 0.035, -t * 0.025)) - 0.5;
  float lit = light(p, glowA, aspect, t, warp) + 0.7 * light(p, glowB, aspect, t + 7.0, warp);
  return glowIntensity * clamp(lit, 0.0, 1.0);
}
`;

type Scene = Pick<ShaderOptions, "field" | "uniforms" | "matrix" | "stillTime" | "cell">;

/** The animated backgrounds, by name. Colours come from `--dither-paper` and `--dither-ink`. */
export const SCENES = {
    /** The landing page: light from the top right and the bottom left. */
    hero: {
        field: GLOW_FIELD,
        matrix: "bayer8",
        stillTime: 4,
        uniforms: { glowA: [0.9, 0.0], glowB: [0.05, 1.0], glowRadius: 0.75, glowIntensity: 0.6 },
    },
    /** Beside the sign-in and sign-up forms. */
    panel: {
        field: GLOW_FIELD,
        matrix: "bayer8",
        stillTime: 9,
        uniforms: { glowA: [0.15, 0.0], glowB: [0.95, 1.0], glowRadius: 0.8, glowIntensity: 0.6 },
    },
} as const satisfies Record<string, Scene>;

export type SceneName = keyof typeof SCENES;
