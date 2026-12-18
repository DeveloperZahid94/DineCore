import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { AuroraComponent, IconComponent, SceneComponent } from '@dinecore/ui';

@Component({
  selector: 'dc-auth-layout',
  imports: [AuroraComponent, SceneComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  // Sign-in screens are designed around their dark backdrop: they stay dark in the light theme.
  host: { class: 'dc-theme-dark' },
  template: `
    <div class="wrap">
      <dc-aurora class="bg" [intensity]="0.9" />
      <div class="grid dc-grid-bg" aria-hidden="true"></div>

      <section class="visual" aria-hidden="true">
        <dc-scene variant="dining" />
        <div class="copy">
          <span class="pill"><span class="dot"></span>Restaurant OS · live</span>
          <h2>Run every table,<br /><em>beautifully.</em></h2>
          <p>QR ordering, a live kitchen, a fast floor and a calm till — in one place.</p>
          <ul>
            <li><span class="dc-icon-tile dc-icon-tile--brand"><dc-icon name="qr" [size]="18" /></span>Guests order from their phones — no app</li>
            <li><span class="dc-icon-tile dc-icon-tile--violet"><dc-icon name="zap" [size]="18" /></span>Tickets reach the right station in milliseconds</li>
            <li><span class="dc-icon-tile dc-icon-tile--success"><dc-icon name="sparkles" [size]="18" /></span>AI writes your menu and guides your guests</li>
          </ul>
        </div>
        <div class="float f1"><span class="dc-icon-tile dc-icon-tile--success"><dc-icon name="check" [size]="16" /></span><span><b>Order #42</b><small>Ready · Table 7</small></span></div>
        <div class="float f2"><span class="dc-icon-tile dc-icon-tile--brand"><dc-icon name="trend" [size]="16" /></span><span><b>+18%</b><small>Sales vs last week</small></span></div>
      </section>

      <section class="panel">
        <div class="card dc-aurora-border">
          <div class="logo"><span class="mark">D</span><span>DineCore</span></div>
          <h1>{{ title() }}</h1>
          @if (subtitle()) { <p class="sub">{{ subtitle() }}</p> }
          <ng-content />
        </div>
        <p class="legal"><dc-icon name="shield" [size]="14" />Protected by encrypted sessions & audit logging</p>
      </section>
    </div>
  `,
  styles: `
    .wrap { position: relative; display: grid; min-height: 100dvh; grid-template-columns: 1fr; overflow: hidden; }
    .bg { position: fixed; }
    .grid { position: fixed; inset: 0; pointer-events: none; }

    .visual { display: none; position: relative; overflow: hidden; }
    .copy::before { content: ''; position: absolute; inset: -40% -60% -10% -40%; z-index: -1;
      background: radial-gradient(closest-side at 30% 70%, rgb(8 7 10 / 0.88), rgb(8 7 10 / 0.55) 60%, transparent); }
    .copy { position: relative; z-index: 2; display: flex; flex-direction: column; gap: 22px; max-width: 480px; padding: 72px 64px; height: 100%; justify-content: flex-end; }
    .pill { align-self: flex-start; display: inline-flex; align-items: center; gap: 8px; padding: 7px 14px; border-radius: 999px;
      background: rgb(255 255 255 / 0.06); border: 1px solid var(--dc-border-strong); backdrop-filter: var(--dc-blur);
      font-size: var(--dc-text-xs); font-weight: 800; letter-spacing: 0.08em; text-transform: uppercase; color: var(--dc-text-muted); }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dc-success); box-shadow: 0 0 10px var(--dc-success); }
    h2 { font-size: var(--dc-text-hero); font-weight: 500; line-height: 1.02; letter-spacing: -0.03em; text-shadow: 0 10px 40px rgb(0 0 0 / 0.6); }
    em { font-style: italic; background: var(--dc-gradient-hot); -webkit-background-clip: text; background-clip: text; color: transparent; }
    .copy p { color: var(--dc-text-muted); font-size: var(--dc-text-lg); max-width: 40ch; }
    ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 12px; color: var(--dc-text); font-weight: 600; }
    li { display: flex; align-items: center; gap: 12px; padding: 8px 14px 8px 8px; border-radius: 16px; width: fit-content;
      background: rgb(10 9 12 / 0.45); border: 1px solid var(--dc-border); backdrop-filter: var(--dc-blur); font-size: var(--dc-text-sm); }

    .float { position: absolute; z-index: 2; display: flex; align-items: center; gap: 10px; padding: 10px 14px 10px 10px; border-radius: 18px;
      background: var(--dc-glass-strong); border: 1px solid var(--dc-border-strong); box-shadow: var(--dc-highlight), var(--dc-shadow-lg);
      backdrop-filter: var(--dc-blur); animation: bob 6s ease-in-out infinite;
      span:last-child { display: flex; flex-direction: column; line-height: 1.2; small { color: var(--dc-text-faint); font-size: var(--dc-text-xs); } } }
    .f1 { top: 9%; left: 9%; }
    .f2 { bottom: 16%; right: 7%; animation-delay: -3s; }
    @keyframes bob { 50% { transform: translateY(-10px); } }

    .panel { position: relative; z-index: 2; display: grid; place-items: center; align-content: center; gap: 18px; padding: 32px var(--dc-gutter); }
    .card { position: relative; width: min(460px, 100%); display: flex; flex-direction: column; gap: 18px; padding: 34px;
      border-radius: 28px; background: var(--dc-glass-strong); border: 1px solid var(--dc-border);
      box-shadow: var(--dc-highlight), var(--dc-shadow-lg), 0 0 120px -40px var(--dc-brand); backdrop-filter: var(--dc-blur);
      animation: dc-rise 800ms var(--dc-ease-out) both; }
    .logo { display: flex; align-items: center; gap: 10px; font-weight: 800; letter-spacing: 0.02em; color: var(--dc-text-muted);
      .mark { display: grid; place-items: center; width: 36px; height: 36px; border-radius: 11px; font: 700 1.1rem var(--dc-font-display);
        color: var(--dc-brand-ink); background: var(--dc-gradient-hot); box-shadow: var(--dc-glow); } }
    h1 { font-size: var(--dc-text-2xl); letter-spacing: -0.02em; }
    .sub { color: var(--dc-text-muted); margin-top: -8px; }
    .legal { display: flex; align-items: center; gap: 6px; color: var(--dc-text-faint); font-size: var(--dc-text-xs); }

    @media (min-width: 1024px) {
      .wrap { grid-template-columns: 1.15fr 1fr; }
      .visual { display: block; }
    }
  `,
})
export class AuthLayoutComponent {
  readonly title = input.required<string>();
  readonly subtitle = input<string>('');
}
