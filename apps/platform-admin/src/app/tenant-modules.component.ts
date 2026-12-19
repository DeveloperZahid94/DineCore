import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { IconComponent } from '@dinecore/ui';
import { ToastService, errorMessage } from '@dinecore/web-core';
import { PlatformApi, type TenantModule } from './platform-api';

type Choice = 'plan' | 'on' | 'off';

/**
 * One restaurant's modules: by default they follow the plan; the admin can force
 * a module on (an add-on) or off for this restaurant only.
 */
@Component({
  selector: 'dc-tenant-modules',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="pa-section">
      <h3><dc-icon name="layers" [size]="16" />Modules</h3>
      <p class="dc-muted intro">Each module follows the <strong>{{ planName() }}</strong> plan unless you turn it on or off for this restaurant.
        Staff see the change at their next sign-in; the server applies it at once.</p>
      <ul class="rows">
        @for (m of optional(); track m.code) {
          <li [class.off]="!result(m)">
            <span class="ic"><dc-icon [name]="$any(m.icon)" [size]="16" /></span>
            <span class="t"><strong>{{ m.name }}</strong><small class="dc-faint">{{ m.menu.join(' · ') }}</small></span>
            <span class="dc-badge" [class.dc-badge--success]="result(m)">{{ result(m) ? 'On' : 'Off' }}</span>
            <div class="seg" role="radiogroup" [attr.aria-label]="m.name">
              @for (c of choices; track c.id) {
                <button type="button" role="radio" [attr.aria-checked]="choice(m) === c.id" [class.on]="choice(m) === c.id" (click)="set(m, c.id)">
                  {{ c.id === 'plan' ? 'Plan (' + (m.inPlan ? 'on' : 'off') + ')' : c.label }}</button>
              }
            </div>
          </li>
        }
      </ul>
      <div class="pa-row">
        <p class="dc-faint core">Always included: {{ coreNames() }}.</p>
        <span class="pa-spacer"></span>
        @if (dirty()) { <button type="button" class="dc-btn dc-btn--ghost" (click)="reset()">Undo changes</button> }
        <button type="button" class="dc-btn dc-btn--primary" (click)="save()" [disabled]="!dirty() || busy()"><dc-icon name="save" [size]="16" />Save modules</button>
      </div>
    </section>
  `,
  styles: `
    .intro { margin: 0 0 var(--dc-space-3); font-size: var(--dc-text-sm); }
    .rows { list-style: none; margin: 0; padding: 0; display: grid; column-gap: var(--dc-space-6);
      grid-template-columns: repeat(auto-fill, minmax(min(520px, 100%), 1fr));
      li { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 12px; padding: 10px 0; border-top: 1px solid var(--dc-border);
        &.off .t strong { color: var(--dc-text-muted); } } }
    .ic { flex: none; display: grid; place-items: center; width: 32px; height: 32px; border-radius: 10px; background: var(--dc-surface-2); color: var(--dc-brand-2); }
    .t { flex: 1 1 150px; min-width: 0; display: flex; flex-direction: column; small { font-size: var(--dc-text-xs); } }
    .seg { display: inline-flex; gap: 3px; padding: 3px; border-radius: 999px; border: 1px solid var(--dc-border); background: var(--dc-surface);
      button { min-height: 36px; padding: 0 12px; border: 0; border-radius: 999px; background: none; color: var(--dc-text-muted); cursor: pointer;
        font: 700 var(--dc-text-xs) var(--dc-font-sans); &.on { background: var(--dc-text); color: var(--dc-bg); } } }
    .core { flex: 1 1 320px; margin: var(--dc-space-2) 0; font-size: var(--dc-text-xs); }
  `,
})
export class TenantModulesComponent {
  private readonly api = inject(PlatformApi);
  private readonly toast = inject(ToastService);
  readonly tenantId = input.required<string>();
  readonly planName = input('');
  readonly modules = input.required<TenantModule[]>();
  readonly changed = output<void>();

  protected readonly choices: { id: Choice; label: string }[] = [{ id: 'plan', label: 'Plan' }, { id: 'on', label: 'Always on' }, { id: 'off', label: 'Always off' }];
  protected readonly busy = signal(false);
  /** Overrides being edited: module code -> true / false (missing = follow the plan). */
  protected readonly draft = signal<Record<string, boolean>>({});
  protected readonly optional = computed(() => this.modules().filter((m) => !m.core));
  protected readonly coreNames = computed(() => this.modules().filter((m) => m.core).map((m) => m.name).join(', '));
  private readonly saved = computed(() => Object.fromEntries(this.optional().filter((m) => m.override !== null).map((m) => [m.code, m.override as boolean])));
  protected readonly dirty = computed(() => JSON.stringify(sortKeys(this.draft())) !== JSON.stringify(sortKeys(this.saved())));

  constructor() {
    effect(() => this.draft.set({ ...this.saved() }));
  }

  protected choice(m: TenantModule): Choice {
    const o = this.draft()[m.code];
    return o === undefined ? 'plan' : o ? 'on' : 'off';
  }
  protected result(m: TenantModule) {
    const o = this.draft()[m.code];
    return o === undefined ? m.inPlan : o;
  }
  protected set(m: TenantModule, c: Choice) {
    const next = { ...this.draft() };
    if (c === 'plan') delete next[m.code];
    else next[m.code] = c === 'on';
    this.draft.set(next);
  }
  protected reset() {
    this.draft.set({ ...this.saved() });
  }

  protected async save() {
    this.busy.set(true);
    try {
      await this.api.setTenantModules(this.tenantId(), this.draft());
      this.toast.success('Modules saved');
      this.changed.emit();
    } catch (err) {
      this.toast.error(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}

function sortKeys(o: Record<string, boolean>) {
  return Object.keys(o).sort().map((k) => [k, o[k]]);
}
