import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { IconComponent } from '@dinecore/ui';
import { ToastService, errorMessage } from '@dinecore/web-core';
import { PlatformApi, type AppModule, type Plan } from './platform-api';

/**
 * Modules × plans: which parts of DineCore (and so which menu items) each plan
 * includes. A tick saves at once; restaurants on the plan see the change at their
 * next sign-in, and the server refuses the module's functions straight away.
 */
@Component({
  selector: 'dc-modules-matrix',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="dc-card dc-card--flush wrap">
      <header class="mh">
        <div><h2>Modules by plan</h2>
          <p class="dc-muted">Tick what each plan includes. A module that is off disappears from the restaurant's menu and the server refuses it.
            Core modules are in every plan.</p></div>
      </header>
      <div class="dc-table-wrap">
        <table class="dc-table grid">
          <thead><tr>
            <th scope="col">Module · where it shows</th>
            @for (p of plans(); track p.code) {
              <th scope="col" class="pc" [class.retired]="!p.isActive">{{ p.name }}<small>{{ p.modules.length }} / {{ optional().length }}</small></th>
            }
          </tr></thead>
          <tbody>
            @for (m of modules(); track m.code) {
              <tr [class.core]="m.core">
                <th scope="row">
                  <span class="mod">
                    <span class="ic"><dc-icon [name]="$any(m.icon)" [size]="16" /></span>
                    <span><strong>{{ m.name }}</strong>
                      <small class="dc-faint">{{ m.menu.join(' · ') }}</small></span>
                  </span>
                </th>
                @for (p of plans(); track p.code) {
                  <td class="pc">
                    @if (m.core) {
                      <span class="locked" title="Always included"><dc-icon name="check" [size]="16" /></span>
                    } @else {
                      <label class="tick" [class.on]="has(p, m.code)">
                        <input type="checkbox" [checked]="has(p, m.code)" [disabled]="busy() === p.code"
                               (change)="toggle(p, m, $any($event.target).checked)"
                               [attr.aria-label]="m.name + ' in ' + p.name" />
                        <span aria-hidden="true"><dc-icon name="check" [size]="14" /></span>
                      </label>
                    }
                  </td>
                }
              </tr>
            }
          </tbody>
        </table>
      </div>
    </section>
  `,
  styles: `
    .wrap { overflow: hidden; }
    .mh { padding: var(--dc-space-4) var(--dc-space-5); border-bottom: 1px solid var(--dc-border);
      h2 { margin: 0; font-size: var(--dc-text-lg); } p { margin: 4px 0 0; font-size: var(--dc-text-sm); max-width: 80ch; } }
    .grid { th[scope='row'] { font: 400 var(--dc-text-sm) var(--dc-font-sans); text-transform: none; letter-spacing: 0; color: var(--dc-text); min-width: 260px; } }
    .pc { text-align: center; white-space: nowrap; small { display: block; font-weight: 600; color: var(--dc-text-faint); text-transform: none; letter-spacing: 0; }
      &.retired { opacity: 0.6; } }
    .mod { display: flex; align-items: center; gap: 10px;
      strong { display: block; } small { display: block; font-size: var(--dc-text-xs); } }
    .ic { flex: none; display: grid; place-items: center; width: 32px; height: 32px; border-radius: 10px; background: var(--dc-surface-2); color: var(--dc-brand-2); }
    tr.core .ic { color: var(--dc-text-faint); }
    .locked { display: inline-grid; place-items: center; width: 30px; height: 30px; color: var(--dc-text-faint); }
    .tick { position: relative; display: inline-grid; place-items: center; width: 44px; height: 44px; cursor: pointer;
      input { position: absolute; inset: 0; margin: 0; opacity: 0; cursor: pointer; }
      span { display: grid; place-items: center; width: 26px; height: 26px; border-radius: 8px; border: 1.5px solid var(--dc-border-strong);
        color: transparent; transition: background var(--dc-dur), border-color var(--dc-dur), color var(--dc-dur); }
      &.on span { background: var(--dc-gradient); border-color: transparent; color: var(--dc-brand-ink); }
      input:focus-visible + span { outline: 2px solid var(--dc-brand); outline-offset: 2px; }
      input:disabled + span { opacity: 0.5; } }
    @media (prefers-reduced-motion: reduce) { .tick span { transition: none; } }
  `,
})
export class ModulesMatrixComponent {
  private readonly api = inject(PlatformApi);
  private readonly toast = inject(ToastService);
  readonly plans = input.required<Plan[]>();
  readonly modules = input.required<AppModule[]>();
  readonly changed = output<void>();

  protected readonly busy = signal<string | null>(null);
  protected readonly optional = computed(() => this.modules().filter((m) => !m.core));

  protected has(p: Plan, code: string) {
    return p.modules.includes(code);
  }

  protected async toggle(p: Plan, m: AppModule, on: boolean) {
    const next = on ? [...p.modules, m.code] : p.modules.filter((c) => c !== m.code);
    this.busy.set(p.code);
    try {
      await this.api.setPlanModules(p.code, next);
      this.toast.success(`${m.name} ${on ? 'added to' : 'removed from'} ${p.name}`);
      this.changed.emit();
    } catch (err) {
      this.toast.error(errorMessage(err));
      this.changed.emit();   // put the tick back as the server has it
    } finally {
      this.busy.set(null);
    }
  }
}
