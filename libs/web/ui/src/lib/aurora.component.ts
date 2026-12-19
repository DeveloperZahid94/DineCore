import { ChangeDetectionStrategy, Component, ElementRef, NgZone, OnDestroy, afterNextRender, inject, input, viewChild } from '@angular/core';
import { lookColors, onLookChange } from './theme';

const VERT = `attribute vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }`;
// Flowing mesh-gradient: three soft colour fields drifting over a deep base, plus film grain.
const FRAG = `precision mediump float;
uniform vec2 r; uniform float t; uniform vec3 c1; uniform vec3 c2; uniform vec3 c3; uniform vec3 base; uniform float k;
float h(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float blob(vec2 uv, vec2 c, float s){ return exp(-dot(uv - c, uv - c) / s); }
void main(){
  vec2 uv = gl_FragCoord.xy / r; uv.x *= r.x / r.y;
  float a = r.x / r.y;
  vec2 p1 = vec2(0.25 * a + 0.18 * sin(t * 0.11), 0.85 + 0.10 * cos(t * 0.13));
  vec2 p2 = vec2(0.85 * a + 0.20 * cos(t * 0.09), 0.30 + 0.12 * sin(t * 0.12));
  vec2 p3 = vec2(0.55 * a + 0.25 * sin(t * 0.07 + 1.3), 0.05 + 0.10 * cos(t * 0.10));
  vec3 col = base;
  col = mix(col, c1, blob(uv, p1, 0.11) * 0.85 * k);
  col = mix(col, c2, blob(uv, p2, 0.09) * 0.55 * k);
  col = mix(col, c3, blob(uv, p3, 0.13) * 0.45 * k);
  col += (h(gl_FragCoord.xy + t) - 0.5) * 0.035;
  gl_FragColor = vec4(col, 1.0);
}`;

const hex = (c: string): [number, number, number] => {
  const n = parseInt(c.replace('#', ''), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

/**
 * Living mesh-gradient background (raw WebGL, ~2 KB, no library).
 * Pauses when off-screen or the tab is hidden; static for prefers-reduced-motion.
 * Falls back to a CSS gradient when WebGL is unavailable.
 * Colours: the restaurant's theme where it stands (and it follows a theme or
 * light/dark change), unless colors / base are given.
 */
@Component({
  selector: 'dc-aurora',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<canvas #c aria-hidden="true"></canvas>`,
  styles: `
    :host { position: absolute; inset: 0; z-index: 0; overflow: hidden; pointer-events: none;
      background: radial-gradient(60% 50% at 20% 0%, color-mix(in oklab, var(--dc-brand) 40%, transparent), transparent 70%),
                  radial-gradient(50% 40% at 90% 70%, color-mix(in srgb, var(--dc-violet) 25%, transparent), transparent 70%), var(--dc-bg); }
    canvas { width: 100%; height: 100%; display: block; opacity: 0; transition: opacity 1.2s ease; }
    canvas.on { opacity: 1; }
  `,
})
export class AuroraComponent implements OnDestroy {
  /** Three colour fields; default = the theme's accent, second and third accents. */
  readonly colors = input<[string, string, string] | null>(null);
  /** The canvas underneath; default = the page background. */
  readonly base = input<string | null>(null);
  readonly intensity = input(1);

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  private readonly canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('c');
  private readonly zone = inject(NgZone);
  private frame = 0;
  private cleanup: (() => void)[] = [];

  constructor() {
    afterNextRender(() => this.zone.runOutsideAngular(() => this.start()));
  }

  private start() {
    const canvas = this.canvas().nativeElement;
    const gl = canvas.getContext('webgl', { antialias: false, alpha: false, powerPreference: 'low-power' });
    if (!gl) return;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return;
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const u = (n: string) => gl.getUniformLocation(prog, n);
    const paint = () => {
      const look = lookColors(this.host.nativeElement);
      const [a, b, c] = (this.colors() ?? [look.brand, look.violet, look.cyan]).map(hex);
      gl.uniform3fv(u('c1'), a);
      gl.uniform3fv(u('c2'), b);
      gl.uniform3fv(u('c3'), c);
      gl.uniform3fv(u('base'), hex(this.base() ?? look.bg));
    };
    paint();
    gl.uniform1f(u('k'), this.intensity());

    const resize = () => {
      const scale = Math.min(window.devicePixelRatio, 1.25) * 0.6; // low-res is invisible under the blur, and cheap
      canvas.width = Math.max(1, Math.round(canvas.clientWidth * scale));
      canvas.height = Math.max(1, Math.round(canvas.clientHeight * scale));
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(u('r'), canvas.width, canvas.height);
    };
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    resize();

    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    let visible = true;
    // No frames at all while off screen or in a background tab (not just skipped draws).
    let running = true;
    const resume = () => {
      if (running || frozen || !visible || document.hidden) return;
      running = true;
      this.frame = requestAnimationFrame(draw);
    };
    const pause = () => {
      running = false;
      cancelAnimationFrame(this.frame);
    };
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting;
      if (visible) resume();
      else pause();
    });
    io.observe(canvas);
    const onVisibility = () => (document.hidden ? pause() : resume());
    document.addEventListener('visibilitychange', onVisibility);
    const t0 = performance.now() - 20_000;
    let last = 0;
    let slow = 0;
    let frozen = still;
    let shownAt = 40;
    const draw = (now: number) => {
      // ~30 fps is plenty for a slow drift; freeze if the device can't keep up.
      if (!frozen && running) this.frame = requestAnimationFrame(draw);
      if (now - last < 32 && last) return;
      if (last && now - last > 80) slow++;
      if (slow > 10) frozen = true;
      last = now;
      if (visible && !document.hidden) {
        shownAt = (frozen && still) ? 40 : (now - t0) / 1000;
        gl.uniform1f(u('t'), shownAt);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    };
    this.frame = requestAnimationFrame(draw);
    requestAnimationFrame(() => canvas.classList.add('on'));
    // New theme or light/dark: repaint (once, when the drift is frozen).
    const stopLook = onLookChange(() => {
      paint();
      if (frozen) {
        gl.uniform1f(u('t'), shownAt);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    });
    this.cleanup.push(stopLook, () => ro.disconnect(), () => io.disconnect(), () => document.removeEventListener('visibilitychange', onVisibility), () => gl.getExtension('WEBGL_lose_context')?.loseContext());
  }

  ngOnDestroy(): void {
    cancelAnimationFrame(this.frame);
    this.cleanup.forEach((f) => f());
  }
}
