import { ChangeDetectionStrategy, Component, ElementRef, NgZone, OnDestroy, afterNextRender, inject, input, viewChild } from '@angular/core';
import { lookColors, onLookChange } from './theme';

/**
 * Real-time 3D hero scene (Three.js, lazy-loaded): glossy floating forms —
 * a plate, a bowl, droplets and ring "garnishes" — lit like a studio, drifting,
 * and parallaxing with the pointer. Static frame for reduced motion; hidden
 * gracefully when WebGL is unavailable. Accent colours follow the restaurant's
 * theme (and change with it) unless accent / accent2 are given.
 */
@Component({
  selector: 'dc-scene',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<canvas #c aria-hidden="true"></canvas>`,
  styles: `
    :host { position: absolute; inset: 0; display: block; pointer-events: none; }
    canvas { width: 100%; height: 100%; display: block; opacity: 0; transform: scale(1.03);
      transition: opacity 1.2s ease, transform 1.6s cubic-bezier(0.22, 1, 0.36, 1); }
    canvas.on { opacity: 1; transform: none; }
  `,
})
export class SceneComponent implements OnDestroy {
  /** 'dining' = plate + bowl + garnish; 'orbs' = abstract glossy forms. */
  readonly variant = input<'dining' | 'orbs'>('dining');
  readonly accent = input<string | null>(null);
  readonly accent2 = input<string | null>(null);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  private readonly canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('c');
  private readonly zone = inject(NgZone);
  private dispose?: () => void;
  /** Set on destroy: three.js may still be downloading, and must not start a scene for a gone page. */
  private destroyed = false;

  constructor() {
    afterNextRender(() => this.zone.runOutsideAngular(() => void this.init()));
  }

  private async init() {
    const THREE = await import('three');
    if (this.destroyed) return;
    const canvas = this.canvas().nativeElement;
    let renderer: import('three').WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'low-power' });
    } catch {
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.outputColorSpace = THREE.SRGBColorSpace;

    const look = lookColors(this.host.nativeElement);
    const accent = this.accent() ?? look.brand;
    const accent2 = this.accent2() ?? look.violet;
    // Everything wearing a theme colour, to recolour when the theme changes.
    const tinted: { target: { color: import('three').Color }; role: 'brand' | 'violet' | 'cyan' }[] = [];
    const tint = <T extends { color: import('three').Color }>(target: T, role: 'brand' | 'violet' | 'cyan') => {
      tinted.push({ target, role });
      return target;
    };

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
    camera.position.set(0, 0.2, 9);

    // Studio lighting: soft key, coloured rims, ambient fill.
    scene.add(new THREE.HemisphereLight(0xfff1e0, 0x1a1020, 0.9));
    const key = new THREE.DirectionalLight(0xffffff, 2.4);
    key.position.set(3, 5, 6);
    scene.add(key);
    const rim1 = tint(new THREE.PointLight(new THREE.Color(accent), 60, 20), 'brand');
    rim1.position.set(-4, 2, 2);
    scene.add(rim1);
    const rim2 = tint(new THREE.PointLight(new THREE.Color(accent2), 50, 20), 'violet');
    rim2.position.set(4, -3, 1);
    scene.add(rim2);

    const group = new THREE.Group();
    scene.add(group);
    const glossy = (color: string, metalness = 0.1, roughness = 0.18) =>
      new THREE.MeshPhysicalMaterial({ color, metalness, roughness, clearcoat: 1, clearcoatRoughness: 0.12 });
    const themed = (role: 'brand' | 'violet' | 'cyan', color: string, metalness?: number, roughness?: number) =>
      tint(glossy(color, metalness, roughness), role);

    const floaters: { mesh: import('three').Object3D; speed: number; amp: number; phase: number; spin: number; y: number }[] = [];
    const add = (mesh: import('three').Object3D, x: number, y: number, z: number, speed = 1, amp = 0.15, spin = 0.2) => {
      mesh.position.set(x, y, z);
      group.add(mesh);
      floaters.push({ mesh, speed, amp, phase: Math.random() * Math.PI * 2, spin, y });
    };

    if (this.variant() === 'dining') {
      // Plate: a lathe profile with a raised rim.
      const plateProfile = [
        [0, 0], [1.35, 0], [1.6, 0.06], [1.72, 0.16], [1.78, 0.2], [1.62, 0.14], [1.3, 0.08], [0, 0.08],
      ].map(([x, y]) => new THREE.Vector2(x, y));
      const plate = new THREE.Mesh(new THREE.LatheGeometry(plateProfile, 96), glossy('#cdbfae', 0.1, 0.32));
      plate.scale.setScalar(0.58);
      plate.rotation.x = 1.05;
      add(plate, 1.95, -1.05, -0.6, 0.6, 0.12, 0.08);

      // Bowl with a warm glaze.
      const bowlProfile = Array.from({ length: 24 }, (_, i) => {
        const a = (i / 23) * Math.PI * 0.5;
        return new THREE.Vector2(Math.sin(a) * 0.95 + 0.05, -Math.cos(a) * 0.7 + 0.7);
      });
      const bowl = new THREE.Mesh(new THREE.LatheGeometry(bowlProfile, 96), themed('brand', accent, 0.2, 0.22));
      (bowl.material as import('three').MeshPhysicalMaterial).side = THREE.DoubleSide;
      bowl.rotation.x = 0.35;
      bowl.scale.setScalar(0.85);
      add(bowl, -0.2, 1.75, -0.8, 0.8, 0.18, 0.25);

      // Garnish: glossy droplets and rings.
      const palette = ['#ffb547', '#5ad58d', '#ff5d5d', accent2, '#f7f1e8'];
      for (let i = 0; i < 9; i++) {
        const r = 0.12 + Math.random() * 0.22;
        const c = i % palette.length;
        const m = new THREE.Mesh(new THREE.SphereGeometry(r, 32, 24), c === 3 ? themed('violet', accent2, 0.15, 0.12) : glossy(palette[c], 0.15, 0.12));
        add(m, 0.2 + Math.random() * 3.4, -0.4 + Math.random() * 3.0, -1 - Math.random() * 2, 0.7 + Math.random(), 0.25, 0.3);
      }
      for (let i = 0; i < 3; i++) {
        const t = new THREE.Mesh(new THREE.TorusGeometry(0.32 + i * 0.08, 0.06, 32, 96), i === 1 ? themed('violet', accent2, 0.6, 0.2) : glossy('#ffb547', 0.6, 0.2));
        add(t, [0.9, 3.0, 1.9][i], [-0.4, 2.2, 1.3][i], -1.5, 0.6 + i * 0.3, 0.2, 0.6);
      }
    } else {
      const forms = [
        new THREE.TorusKnotGeometry(0.8, 0.26, 220, 32),
        new THREE.IcosahedronGeometry(0.9, 4),
        new THREE.TorusGeometry(0.7, 0.24, 48, 128),
        new THREE.CapsuleGeometry(0.35, 0.9, 12, 32),
      ];
      const roles = ['brand', 'violet', 'cyan'] as const;
      const colors = [accent, accent2, look.cyan, '#f7f1e8'];
      forms.forEach((g, i) => add(new THREE.Mesh(g, i < 3 ? themed(roles[i], colors[i], 0.35, 0.15) : glossy(colors[i], 0.35, 0.15)), [-2.4, 2.3, 0.4, -0.6][i], [0.9, 1.1, -1.4, -1.2][i], -i * 0.4, 0.6 + i * 0.2, 0.2, 0.35));
    }

    // Soft "contact" glow under the group.
    const glow = new THREE.Mesh(
      new THREE.CircleGeometry(4, 64),
      tint(new THREE.MeshBasicMaterial({ color: new THREE.Color(accent), transparent: true, opacity: 0.08 }), 'brand'),
    );
    glow.rotation.x = -Math.PI / 2;
    glow.position.y = -2.6;
    scene.add(glow);

    const resize = () => {
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (!w || !h) return;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.position.z = w / h < 0.9 ? 12 : 9;
      camera.updateProjectionMatrix();
      // Keep the composition in the upper-right, leaving room for copy bottom-left.
      group.position.set(this.variant() === 'dining' && w / h > 0.7 ? 0.9 : 0, this.variant() === 'dining' ? 0.35 : 0, 0);
    };
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    resize();

    let tx = 0;
    let ty = 0;
    const onMove = (e: PointerEvent) => {
      tx = (e.clientX / window.innerWidth - 0.5) * 0.5;
      ty = (e.clientY / window.innerHeight - 0.5) * 0.35;
    };
    window.addEventListener('pointermove', onMove, { passive: true });

    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    let visible = true;
    const clock = new THREE.Clock();
    let frame = 0;
    // No frames at all while off screen or in a background tab (not just skipped renders).
    let running = false;
    const start = () => {
      if (running || frozen || !visible || document.hidden) return;
      running = true;
      frame = requestAnimationFrame(loop);
    };
    const stop = () => {
      running = false;
      cancelAnimationFrame(frame);
    };
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting;
      if (visible) start();
      else stop();
    });
    io.observe(canvas);
    const onVisibility = () => (document.hidden ? stop() : start());
    document.addEventListener('visibilitychange', onVisibility);
    // Adaptive quality: ~30 fps cap; if the device is struggling (slow frames),
    // freeze on a still frame instead of draining the battery or janking the UI.
    let last = 0;
    let slow = 0;
    let frames = 0;
    let frozen = still;
    const loop = (now = 0) => {
      if (!frozen && running) frame = requestAnimationFrame(loop);
      if (now - last < 32 && !frozen) return;
      const dt = now - last;
      last = now;
      if (frames++ > 5 && dt > 70) slow++;
      if (slow > 8) frozen = true;
      const t = clock.getElapsedTime();
      if (visible && !document.hidden) {
        for (const f of floaters) {
          f.mesh.position.y = f.y + Math.sin(t * f.speed + f.phase) * f.amp;
          f.mesh.rotation.y += 0.004 * f.spin * 3;
          f.mesh.rotation.z = Math.sin(t * 0.3 + f.phase) * 0.08;
        }
        group.rotation.y += (tx - group.rotation.y) * 0.04;
        group.rotation.x += (ty - group.rotation.x) * 0.04;
        renderer.render(scene, camera);
      }
    };
    if (frozen) {
      renderer.render(scene, camera);
    } else {
      start();
    }
    requestAnimationFrame(() => canvas.classList.add('on'));

    // The restaurant's theme arrived (or changed): recolour what wears it.
    const stopLook = onLookChange(() => {
      const now = lookColors(this.host.nativeElement);
      const pick = { brand: this.accent() ?? now.brand, violet: this.accent2() ?? now.violet, cyan: now.cyan };
      for (const t of tinted) t.target.color.set(pick[t.role]);
      if (frozen) renderer.render(scene, camera);
    });

    this.dispose = () => {
      stopLook();
      stop();
      ro.disconnect();
      io.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pointermove', onMove);
      scene.traverse((o) => {
        const m = o as import('three').Mesh;
        m.geometry?.dispose();
        const mat = m.material as import('three').Material | undefined;
        mat?.dispose?.();
      });
      renderer.dispose();
      // Give the WebGL context back now: browsers allow only a few, and GC may take a while.
      renderer.forceContextLoss();
    };
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.dispose?.();
  }
}
