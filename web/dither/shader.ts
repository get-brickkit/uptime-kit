/**
 * Ported from dithercn (https://dithercn.dev, https://github.com/opencoredev/dithercn),
 * registry item "dither-core", files lib/dither/shader.tsx (the WebGL runner and its GLSL
 * helpers) and lib/dither/motion.ts (frame loop). MIT licensed, see ./LICENSE.
 * Changes: plain TypeScript, no React. `startShader(host, options)` returns a stop function, so
 * any framework can call it on mount and run the result on unmount. Left out: the shared
 * budget of live contexts (this app draws one canvas per page), `colorField`, palettes of more
 * than two colours, the blue-noise matrix. The canvas is created when the host first has a
 * size, so a hidden host holds no GL context.
 */

import { readDitherCell, resolveColor, type Rgba } from "./color";
import { getThresholdMap, type DitherMatrix, type ThresholdMap } from "./matrices";

export type ShaderUniformValue =
    | number
    | readonly [number, number]
    | readonly [number, number, number]
    | readonly [number, number, number, number];

export interface ShaderOptions {
    /**
     * GLSL that defines `float field(vec2 uv, vec2 res, float t)`, returning the tone in [0, 1]
     * for one cell: 0 is paper, 1 is ink. `uv` is the cell centre in [0, 1] with y pointing up,
     * `res` the size in cells, `t` the time in seconds. May define helpers too.
     */
    field: string;
    /** Extra uniforms, declared for you by name: numbers become `float`, tuples `vec2` to `vec4`. */
    uniforms?: Readonly<Record<string, ShaderUniformValue>>;
    /** Threshold matrix. Default `bayer4`. */
    matrix?: DitherMatrix;
    /** Paper (tone 0) and ink (tone 1): CSS colours or custom property names. */
    paper?: string;
    ink?: string;
    /** Cell size in CSS pixels. Default: `--dither-cell` on the host, or 3. */
    cell?: number;
    /** Time multiplier. Default 1. */
    speed?: number;
    /** Frame rate cap. Default 30. */
    fps?: number;
    /** The moment shown under reduced motion, in field seconds. Default 0. */
    stillTime?: number;
}

/**
 * GLSL helpers available to every field. Names starting with `u_` are reserved.
 * `hash21(p)`: stable pseudo-random value in [0, 1). `snoise(p)`: 2D simplex noise in [-1, 1].
 * `fbm(p)`: four octaves of simplex noise, in [0, 1].
 */
const GLSL_HELPERS = `
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

vec3 dither_permute(vec3 x) {
  return mod(((x * 34.0) + 1.0) * x, 289.0);
}

float snoise(vec2 v) {
  const vec4 C = vec4(0.211324865405187, 0.366025403784439, -0.577350269189626, 0.024390243902439);
  vec2 i = floor(v + dot(v, C.yy));
  vec2 x0 = v - i + dot(i, C.xx);
  vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
  vec4 x12 = x0.xyxy + C.xxzz;
  x12.xy -= i1;
  i = mod(i, 289.0);
  vec3 p = dither_permute(dither_permute(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));
  vec3 m = max(0.5 - vec3(dot(x0, x0), dot(x12.xy, x12.xy), dot(x12.zw, x12.zw)), 0.0);
  m = m * m;
  m = m * m;
  vec3 x = 2.0 * fract(p * C.www) - 1.0;
  vec3 h = abs(x) - 0.5;
  vec3 ox = floor(x + 0.5);
  vec3 a0 = x - ox;
  m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);
  vec3 g;
  g.x = a0.x * x0.x + h.x * x0.y;
  g.yz = a0.yz * x12.xz + h.yz * x12.yw;
  return 130.0 * dot(m, g);
}

float fbm(vec2 p) {
  float sum = 0.0;
  float amp = 0.5;
  mat2 rotate = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 4; i++) {
    sum += amp * snoise(p);
    p = rotate * p * 2.02 + vec2(11.3, 4.7);
    amp *= 0.5;
  }
  return clamp(0.5 + 0.5 * sum / 0.9375, 0.0, 1.0);
}
`;

const VERTEX_SHADER = `
attribute vec2 a_position;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

interface UniformSpec {
    readonly name: string;
    readonly size: 1 | 2 | 3 | 4;
}

const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]*$/;
const GLSL_TYPES = { 1: "float", 2: "vec2", 3: "vec3", 4: "vec4" } as const;

const uniformSpecs = (uniforms: Readonly<Record<string, ShaderUniformValue>>): UniformSpec[] =>
    Object.keys(uniforms)
        .toSorted()
        .flatMap((name) => {
            const value = uniforms[name];
            if (value === undefined) return [];
            if (!IDENTIFIER.test(name) || name.startsWith("u_")) {
                console.error(
                    `[dither] uniform "${name}" skipped: use a GLSL name not starting with "u_"`,
                );
                return [];
            }
            return [
                {
                    name,
                    size: typeof value === "number" ? 1 : (value.length as UniformSpec["size"]),
                },
            ];
        });

const fragmentShader = (field: string, specs: readonly UniformSpec[]) => `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform vec2 u_resolution;
uniform float u_time;
uniform float u_levels;
uniform sampler2D u_thresholds;
uniform float u_matrixSize;
uniform float u_rankStep;
uniform vec4 u_paper;
uniform vec4 u_ink;
${specs.map(({ name, size }) => `uniform ${GLSL_TYPES[size]} ${name};`).join("\n")}
${GLSL_HELPERS}
${field}

void main() {
  vec2 cell = floor(gl_FragCoord.xy);
  vec2 uv = (cell + 0.5) / u_resolution;
  float tone = clamp(field(uv, u_resolution, u_time), 0.0, 1.0);
  float steps = u_levels - 1.0;
  tone = floor(tone * steps + 0.5) / steps;

  // Ranks are stored as rank * (256 / steps), so this threshold is exactly
  // (rank + 0.5) / steps, halfway between two tones.
  vec2 at = (mod(cell, u_matrixSize) + 0.5) / u_matrixSize;
  float stored = floor(texture2D(u_thresholds, at).r * 255.0 + 0.5);
  float threshold = (stored + 0.5 * u_rankStep) / 256.0;

  float ink = min(floor(tone) + step(threshold, fract(tone)), 1.0);
  vec4 color = mix(u_paper, u_ink, ink);
  gl_FragColor = vec4(color.rgb * color.a, color.a);
}
`;

interface Renderer {
    readonly draw: (input: { columns: number; rows: number; time: number }) => void;
    readonly setColors: (paper: Rgba, ink: Rgba) => void;
    readonly dispose: () => void;
}

const compile = (gl: WebGLRenderingContext, type: GLenum, source: string) => {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        if (!gl.isContextLost())
            console.error("[dither] shader failed to compile", gl.getShaderInfoLog(shader));
        gl.deleteShader(shader);
        return null;
    }
    return shader;
};

const createRenderer = (
    gl: WebGLRenderingContext,
    field: string,
    specs: readonly UniformSpec[],
    map: ThresholdMap,
    uniforms: Readonly<Record<string, ShaderUniformValue>>,
): Renderer | null => {
    const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fragment = compile(gl, gl.FRAGMENT_SHADER, fragmentShader(field, specs));
    const program = gl.createProgram();
    if (!vertex || !fragment || !program) return null;
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        gl.deleteProgram(program);
        return null;
    }
    gl.useProgram(program);

    // One triangle that covers the viewport.
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const position = gl.getAttribLocation(program, "a_position");
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

    const at = (name: string) => gl.getUniformLocation(program, name);
    const uResolution = at("u_resolution");
    const uTime = at("u_time");
    const uPaper = at("u_paper");
    const uInk = at("u_ink");

    // The threshold map as a texture of ranks, scaled to fill a byte.
    const rankStep = 256 / map.steps;
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.LUMINANCE,
        map.size,
        map.size,
        0,
        gl.LUMINANCE,
        gl.UNSIGNED_BYTE,
        Uint8Array.from(map.ranks, (rank) => rank * rankStep),
    );
    gl.uniform1i(at("u_thresholds"), 0);
    gl.uniform1f(at("u_matrixSize"), map.size);
    gl.uniform1f(at("u_rankStep"), rankStep);
    gl.uniform1f(at("u_levels"), map.steps + 1);

    // Custom uniforms never change after the program is built.
    for (const spec of specs) {
        const value = uniforms[spec.name];
        const location = at(spec.name);
        if (value === undefined) continue;
        if (typeof value === "number") gl.uniform1f(location, value);
        else if (value.length === 2) gl.uniform2f(location, value[0], value[1]);
        else if (value.length === 3) gl.uniform3f(location, value[0], value[1], value[2]);
        else gl.uniform4f(location, value[0], value[1], value[2], value[3]);
    }

    return {
        dispose: () => {
            gl.deleteTexture(texture);
            gl.deleteBuffer(buffer);
            gl.deleteProgram(program);
        },
        draw: ({ columns, rows, time }) => {
            gl.viewport(0, 0, columns, rows);
            gl.uniform2f(uResolution, columns, rows);
            gl.uniform1f(uTime, time);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        },
        setColors: (paper, ink) => {
            gl.uniform4f(uPaper, ...paper);
            gl.uniform4f(uInk, ...ink);
        },
    };
};

// One long frame (a tab switch, a debugger) must not jump the motion.
const MAX_DELTA = 0.1;

/**
 * Draw a dithered, animated field into a canvas inside `host` (which needs a size and
 * `position: relative` or similar). Pauses offscreen and in hidden tabs, draws one still frame
 * under reduced motion, follows the light and dark theme, and sets `host.dataset.state` to
 * `fallback` (no frame yet), `running`, `paused` or `static`. Returns the function that stops
 * it: it cancels the frame loop, removes every listener and observer, and releases the GL
 * context.
 */
export const startShader = (host: HTMLElement, options: ShaderOptions): (() => void) => {
    const {
        field,
        uniforms = {},
        matrix = "bayer4",
        paper = "--dither-paper",
        ink = "--dither-ink",
        speed = 1,
        fps = 30,
        stillTime = 0,
    } = options;
    const map = getThresholdMap(matrix);
    const specs = uniformSpecs(uniforms);
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const dark = window.matchMedia("(prefers-color-scheme: dark)");

    let canvas: HTMLCanvasElement | null = null;
    let gl: WebGLRenderingContext | null = null;
    let renderer: Renderer | null = null;
    let size = { columns: 0, rows: 0 };
    let time = stillTime;
    let hasFrame = false;
    let frame = 0;
    let lastTick = 0;
    let lastDraw = -Infinity;
    let onScreen = true;
    let stopped = false;

    const running = () => !reduced.matches && onScreen && document.visibilityState === "visible";
    const report = () => {
        host.dataset.state = !hasFrame
            ? "fallback"
            : reduced.matches
              ? "static"
              : running()
                ? "running"
                : "paused";
    };

    const draw = () => {
        if (!renderer || size.columns === 0) return;
        renderer.draw({ ...size, time });
        hasFrame = true;
        if (canvas) canvas.style.opacity = "1";
        report();
    };

    const setColors = () => renderer?.setColors(resolveColor(paper, host), resolveColor(ink, host));

    const build = () => {
        if (!gl) return;
        renderer?.dispose();
        renderer = createRenderer(gl, field, specs, map, uniforms);
        setColors();
    };

    const tick = (now: number) => {
        frame = 0;
        if (stopped || !running()) return;
        frame = requestAnimationFrame(tick);
        time += Math.min((now - lastTick) / 1000, MAX_DELTA) * speed;
        lastTick = now;
        // A small tolerance so 60Hz screens hit 30fps evenly.
        if (now - lastDraw >= 1000 / Math.max(1, fps) - 2) {
            lastDraw = now;
            draw();
        }
    };
    const schedule = () => {
        report();
        if (frame === 0 && !stopped && renderer && running()) {
            lastTick = performance.now();
            frame = requestAnimationFrame(tick);
        }
    };
    const halt = () => {
        if (frame !== 0) cancelAnimationFrame(frame);
        frame = 0;
    };

    const onContextLost = (event: Event) => {
        event.preventDefault();
        renderer = null;
        hasFrame = false;
        if (canvas) canvas.style.opacity = "0";
        report();
    };
    const onContextRestored = () => {
        build();
        draw();
    };

    const resize = () => {
        const dpr = window.devicePixelRatio || 1;
        // Whole device pixels per cell, so every cell is the same size.
        const deviceCell = Math.max(1, Math.round((options.cell ?? readDitherCell(host)) * dpr));
        const snapped = deviceCell / dpr;
        const rect = host.getBoundingClientRect();
        const columns = Math.ceil(rect.width / snapped);
        const rows = Math.ceil(rect.height / snapped);
        if (columns === 0 || rows === 0 || stopped) return;
        if (!canvas) {
            const made = document.createElement("canvas");
            made.setAttribute("aria-hidden", "true");
            made.style.cssText =
                "position:absolute;left:0;top:0;display:block;opacity:0;image-rendering:pixelated;" +
                (reduced.matches ? "" : "transition:opacity .7s ease-out;");
            gl = made.getContext("webgl", {
                alpha: true,
                antialias: false,
                depth: false,
                powerPreference: "low-power",
                premultipliedAlpha: true,
                stencil: false,
            });
            if (!gl) return; // No WebGL: the host's CSS fallback stays.
            canvas = made;
            host.append(canvas);
            canvas.addEventListener("webglcontextlost", onContextLost);
            canvas.addEventListener("webglcontextrestored", onContextRestored);
            build();
        }
        size = { columns, rows };
        canvas.width = columns;
        canvas.height = rows;
        canvas.style.width = `${columns * snapped}px`;
        canvas.style.height = `${rows * snapped}px`;
        draw();
        schedule();
    };

    const onMotion = () => {
        halt();
        if (reduced.matches) time = stillTime;
        draw();
        schedule();
    };
    const onVisibility = () => {
        if (running()) schedule();
        else {
            halt();
            report();
        }
    };
    const onTheme = () => {
        setColors();
        draw();
    };

    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(host);
    const intersection = new IntersectionObserver(([entry]) => {
        onScreen = entry?.isIntersecting ?? true;
        onVisibility();
    });
    intersection.observe(host);
    document.addEventListener("visibilitychange", onVisibility);
    reduced.addEventListener("change", onMotion);
    dark.addEventListener("change", onTheme);
    report();

    return () => {
        stopped = true;
        halt();
        resizeObserver.disconnect();
        intersection.disconnect();
        document.removeEventListener("visibilitychange", onVisibility);
        reduced.removeEventListener("change", onMotion);
        dark.removeEventListener("change", onTheme);
        canvas?.removeEventListener("webglcontextlost", onContextLost);
        canvas?.removeEventListener("webglcontextrestored", onContextRestored);
        renderer?.dispose();
        renderer = null;
        gl?.getExtension("WEBGL_lose_context")?.loseContext();
        canvas?.remove();
        canvas = null;
        gl = null;
        delete host.dataset.state;
    };
};
