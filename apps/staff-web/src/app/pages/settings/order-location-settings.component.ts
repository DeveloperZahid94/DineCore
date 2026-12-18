import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, effect, inject, input, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import type { BranchLocation, OrderLocationMode } from '@dinecore/contracts';
import { API_URL, ToastService, errorCode, errorMessage } from '@dinecore/web-core';
import { IconComponent } from '@dinecore/ui';

const RADII = [
  { m: 50, label: '50 m: a small café' },
  { m: 100, label: '100 m' },
  { m: 150, label: '150 m: most restaurants' },
  { m: 200, label: '200 m' },
  { m: 300, label: '300 m: with outdoor seating' },
  { m: 500, label: '500 m: a large venue' },
  { m: 1000, label: '1 km: a mall or food court' },
];

/** Settings → Service & receipt: QR orders only from inside this branch. */
@Component({
  selector: 'dc-order-location-settings',
  imports: [FormsModule, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <form class="dc-card form" (ngSubmit)="save()">
      <h2><span class="dc-icon-tile dc-icon-tile--warning"><dc-icon name="pin" [size]="18" /></span>Orders only at the restaurant</h2>
      <p class="dc-faint">A photo of a table’s QR code shouldn’t let anyone order from home. When this is on, the guest’s phone shares its
        location once when they scan, and DineCore checks it is at <strong>{{ branchName() }}</strong>. Locations are not stored.</p>

      @if (loaded()) {
        <fieldset class="modes">
          <legend>When a guest scans a QR code</legend>
          <label class="dc-check"><input type="radio" name="mode" value="off" [(ngModel)]="mode" />
            <span><strong>Works from anywhere</strong><small>No location check (as before).</small></span></label>
          <label class="dc-check"><input type="radio" name="mode" value="confirm" [(ngModel)]="mode" />
            <span><strong>Check the location</strong> <em class="dc-badge dc-badge--success">Recommended</em>
              <small>Phones far away are refused. A phone that can’t share its location can still order, but a waiter confirms it first.</small></span></label>
          <label class="dc-check"><input type="radio" name="mode" value="strict" [(ngModel)]="mode" />
            <span><strong>Location required</strong>
              <small>Only phones that share a location here can order. Guests who refuse ask a waiter instead.</small></span></label>
        </fieldset>

        <div class="where">
          <span class="lbl">Where the restaurant is</span>
          @if (lat !== null && lng !== null) {
            <p class="point"><dc-icon name="pin" [size]="15" />{{ lat.toFixed(5) }}, {{ lng.toFixed(5) }}
              @if (accuracy()) { <span class="dc-faint">· measured to about {{ accuracy() }} m</span> }
              <a [href]="mapUrl()" target="_blank" rel="noopener">Check on the map</a></p>
          } @else {
            <p class="dc-faint">Not set yet. Stand inside the restaurant and press the button.</p>
          }
          <div class="row">
            <button type="button" class="dc-btn" [disabled]="finding()" (click)="useHere()"><dc-icon name="pin" [size]="16" />{{ finding() ? 'Finding…' : 'Use my current location' }}</button>
            <button type="button" class="dc-btn dc-btn--ghost" (click)="manual.set(!manual())">{{ manual() ? 'Hide' : 'Type coordinates' }}</button>
          </div>
          @if (manual()) {
            <div class="coords">
              <label class="dc-field"><span>Latitude</span><input class="dc-input" type="number" step="0.000001" min="-90" max="90" name="lat" [(ngModel)]="lat" /></label>
              <label class="dc-field"><span>Longitude</span><input class="dc-input" type="number" step="0.000001" min="-180" max="180" name="lng" [(ngModel)]="lng" /></label>
            </div>
            <small class="dc-faint">From Google Maps: press and hold on the restaurant, then copy the two numbers shown.</small>
          }
        </div>

        <label class="dc-field"><span>Counts as “at the restaurant” within</span>
          <select class="dc-select" name="radius" [(ngModel)]="radiusM">
            @for (r of radii; track r.m) { <option [ngValue]="r.m" [selected]="radiusM === r.m">{{ r.label }}</option> }
          </select>
          <small>Phones indoors can be off by 20–100 m, so a little extra is always allowed.</small>
        </label>

        <p class="dc-faint fine">Good to know: someone determined can fake their phone’s location. With “Check the location”, waiters still
          confirm orders from phones that didn’t share one, and “A waiter confirms the first order” (above) adds a second check.</p>
        <div class="actions"><button type="submit" class="dc-btn dc-btn--primary" [disabled]="saving()"><dc-icon name="save" [size]="16" />Save</button></div>
      } @else {
        <div class="dc-skeleton" style="height: 220px"></div>
      }
    </form>
  `,
  styles: `
    .form { display: flex; flex-direction: column; gap: var(--dc-space-4); }
    h2 { display: flex; align-items: center; gap: 12px; font-size: var(--dc-text-xl); }
    .modes { border: 0; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px;
      legend { padding: 0; margin-bottom: 8px; font-size: var(--dc-text-sm); font-weight: 700; color: var(--dc-text-muted); }
      label { align-items: flex-start; padding: 10px 12px; border: 1px solid var(--dc-border); border-radius: var(--dc-radius-md); min-height: 44px;
        &:has(input:checked) { border-color: color-mix(in oklab, var(--dc-brand) 55%, var(--dc-border)); background: color-mix(in oklab, var(--dc-brand) 7%, transparent); }
        input { margin-top: 3px; } span { display: flex; flex-direction: column; gap: 2px; }
        small { font-size: var(--dc-text-xs); color: var(--dc-text-faint); } em { font-style: normal; align-self: flex-start; } } }
    .where { display: flex; flex-direction: column; gap: 8px; }
    .lbl { font-size: var(--dc-text-xs); font-weight: 800; letter-spacing: 0.08em; text-transform: uppercase; color: var(--dc-text-muted); }
    .point { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; margin: 0; font-variant-numeric: tabular-nums;
      a { color: var(--dc-brand-2); font-weight: 700; } }
    .row { display: flex; flex-wrap: wrap; gap: 8px; }
    .coords { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .fine { font-size: var(--dc-text-xs); }
    .actions { display: flex; justify-content: flex-end; }
  `,
})
export class OrderLocationSettingsComponent {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);

  readonly branchId = input.required<string>();
  readonly branchName = input('');
  /** The branch's current version (the page reloads the branch after every save). */
  readonly branchVersion = input.required<number>();
  readonly saved = output<void>();

  protected radii: { m: number; label: string }[] = RADII;
  protected readonly loaded = signal(false);
  protected readonly saving = signal(false);
  protected readonly finding = signal(false);
  protected readonly manual = signal(false);
  protected readonly accuracy = signal<number | null>(null);
  protected mode: OrderLocationMode = 'off';
  protected lat: number | null = null;
  protected lng: number | null = null;
  protected radiusM = 150;

  constructor() {
    effect(() => {
      const id = this.branchId();
      untracked(() => void this.load(id));
    });
  }

  private async load(id: string) {
    this.loaded.set(false);
    try {
      const l = await firstValueFrom(this.http.get<BranchLocation>(`${this.api}/api/v1/branches/${id}/location`));
      this.mode = l.mode;
      this.lat = l.lat === null ? null : Number(l.lat);
      this.lng = l.lng === null ? null : Number(l.lng);
      this.radiusM = l.radiusM;
      if (!this.radii.some((r) => r.m === l.radiusM)) this.radii = [...this.radii, { m: l.radiusM, label: `${l.radiusM} m` }].sort((a, b) => a.m - b.m);
      this.accuracy.set(null);
      this.loaded.set(true);
    } catch (err) {
      this.toast.error(errorMessage(err));
    }
  }

  protected mapUrl() {
    return `https://www.openstreetmap.org/?mlat=${this.lat}&mlon=${this.lng}#map=18/${this.lat}/${this.lng}`;
  }

  protected useHere() {
    if (!navigator.geolocation || !globalThis.isSecureContext) {
      this.toast.error('This browser cannot share a location here. Type the coordinates instead.');
      this.manual.set(true);
      return;
    }
    this.finding.set(true);
    navigator.geolocation.getCurrentPosition(
      (p) => {
        this.lat = Math.round(p.coords.latitude * 1e6) / 1e6;
        this.lng = Math.round(p.coords.longitude * 1e6) / 1e6;
        this.accuracy.set(Math.round(p.coords.accuracy));
        this.finding.set(false);
        if (p.coords.accuracy > 200) this.toast.error(`That position is only accurate to about ${Math.round(p.coords.accuracy)} m. Try again near a window, or type the coordinates.`);
        else this.toast.success('Location found. Save to use it.');
      },
      (e) => {
        this.finding.set(false);
        this.toast.error(e.code === e.PERMISSION_DENIED ? 'Location is blocked for this page. Allow it in the browser’s site settings, or type the coordinates.' : 'Could not find this device’s location. Type the coordinates instead.');
        this.manual.set(true);
      },
      { enableHighAccuracy: true, timeout: 15_000, maximumAge: 0 },
    );
  }

  protected async save() {
    const lat = this.lat === null || (this.lat as unknown) === '' ? null : Number(this.lat);
    const lng = this.lng === null || (this.lng as unknown) === '' ? null : Number(this.lng);
    if (this.mode !== 'off' && (lat === null || lng === null)) {
      this.toast.error('Set where the restaurant is first: press “Use my current location” while you are there.');
      return;
    }
    this.saving.set(true);
    try {
      await firstValueFrom(this.http.put(`${this.api}/api/v1/branches/${this.branchId()}/location`, {
        version: this.branchVersion(), mode: this.mode, lat, lng, radiusM: this.radiusM,
      }));
      this.toast.success(this.mode === 'off' ? 'QR codes work from anywhere' : 'QR orders now work only at the restaurant');
      this.saved.emit();
    } catch (err) {
      this.toast.error(errorCode(err) === 'version_conflict' ? 'This branch was changed by someone else. It has been reloaded: try again.' : errorMessage(err));
      if (errorCode(err) === 'version_conflict') this.saved.emit();
    } finally {
      this.saving.set(false);
    }
  }
}
