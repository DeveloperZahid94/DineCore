import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { toE164 } from '@dinecore/domain';
import { IconComponent, PagesComponent, RevealDirective, SheetComponent, SpotlightDirective, paged } from '@dinecore/ui';
import { API_URL, RealtimeService, ToastService } from '@dinecore/web-core';
import { debounce, opsError, timeIn } from '../orders/ops-shared';
import { todayIn } from '../dashboard/shared/format';
import { isoToZoned, minutesUntil, zonedToIso, type Reservation } from './floor-shared';

/** A table offered when booking or seating. */
export interface BookableTable { id: string; label: string; seats: number; area: string; free: boolean }

const STATUS: Record<Reservation['status'], { label: string; badge: string }> = {
  booked: { label: 'Booked', badge: 'dc-badge--info' },
  seated: { label: 'Seated', badge: 'dc-badge--success' },
  cancelled: { label: 'Cancelled', badge: '' },
  no_show: { label: 'No-show', badge: 'dc-badge--danger' },
};

interface Draft { guestName: string; guestPhone: string; partySize: number; date: string; time: string; durationMinutes: number; tableId: string; note: string; whatsapp: boolean }

/** Today's bookings for the branch: add, edit, seat, cancel or mark a no-show. */
@Component({
  selector: 'dc-reservations',
  imports: [FormsModule, IconComponent, SheetComponent, SpotlightDirective, RevealDirective, PagesComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './reservations.component.html',
  styleUrl: './reservations.component.scss',
})
export class ReservationsComponent {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly toast = inject(ToastService);

  readonly branchId = input.required<string>();
  readonly timeZone = input('UTC');
  readonly locale = input('en');
  readonly tables = input<BookableTable[]>([]);
  readonly now = input(Date.now());
  /** A party was seated (the floor reloads and may open the table). */
  readonly seated = output<string>();

  protected readonly status = STATUS;
  protected readonly day = signal('');
  protected readonly items = signal<Reservation[] | null>(null);
  /** WhatsApp booking confirmations are switched on (and the country code for local numbers). */
  protected readonly whatsapp = signal<{ enabled: boolean; cc: string }>({ enabled: false, cc: '92' });
  protected readonly error = signal('');
  protected readonly busy = signal<string | null>(null);

  protected readonly editing = signal<Reservation | 'new' | null>(null);
  protected draft: Draft = this.blank();
  protected readonly seating = signal<Reservation | null>(null);
  protected seatTable = '';

  protected readonly upcoming = computed(() => (this.items() ?? []).filter((r) => r.status === 'booked'));
  protected readonly done = computed(() => (this.items() ?? []).filter((r) => r.status !== 'booked'));
  protected readonly upcomingPage = paged(() => this.upcoming(), () => this.day());
  protected readonly donePage = paged(() => this.done(), () => this.day());
  protected readonly covers = computed(() => (this.items() ?? []).filter((r) => r.status !== 'cancelled' && r.status !== 'no_show').reduce((s, r) => s + r.partySize, 0));
  protected readonly freeTables = computed(() => this.tables().filter((t) => t.free));
  protected readonly isToday = computed(() => this.day() === todayIn(this.timeZone()));

  constructor() {
    const reload = debounce(() => void this.load(), 250);
    const off = inject(RealtimeService).on(['reservation.changed', 'table.session.opened', 'table.session.closed'], reload);
    inject(DestroyRef).onDestroy(off);
    effect(() => {
      this.branchId();
      const tz = this.timeZone();
      untracked(() => {
        this.day.set(todayIn(tz));
        void this.load();
      });
    });
  }

  protected shiftDay(days: number) {
    const d = new Date(`${this.day()}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    this.day.set(d.toISOString().slice(0, 10));
    void this.load();
  }

  protected pickDay(value: string) {
    if (!value) return;
    this.day.set(value);
    void this.load();
  }

  async load() {
    try {
      const res = await firstValueFrom(
        this.http.get<{ items: Reservation[]; whatsappEnabled: boolean; whatsappCountryCode: string }>(
          `${this.api}/api/v1/branches/${this.branchId()}/reservations`, { params: { day: this.day() } }),
      );
      this.items.set(res.items);
      this.whatsapp.set({ enabled: res.whatsappEnabled, cc: res.whatsappCountryCode });
      this.error.set('');
    } catch (err) {
      this.error.set(opsError(err));
    }
  }

  // ---------------------------------------------------------------- view helpers
  protected time(iso: string) {
    return timeIn(iso, this.timeZone(), this.locale());
  }

  protected until(r: Reservation): string {
    const m = minutesUntil(r.startsAt, this.now());
    if (m < -10) return `${-m} min late`;
    if (m <= 0) return 'due now';
    if (m < 60) return `in ${m} min`;
    return '';
  }

  protected late(r: Reservation) {
    return minutesUntil(r.startsAt, this.now()) < -10;
  }

  protected waPreview() {
    return toE164(this.draft.guestPhone, this.whatsapp().cc);
  }

  protected fits(t: BookableTable) {
    return t.seats >= (this.draft.partySize || 1);
  }

  // ---------------------------------------------------------------- edit
  private blank(): Draft {
    const tz = this.timeZone?.() ?? 'UTC';
    const next = new Date(Math.ceil(Date.now() / 1_800_000) * 1_800_000 + 1_800_000); // next half hour + 30 min
    const z = isoToZoned(next.toISOString(), tz);
    return { guestName: '', guestPhone: '', partySize: 2, date: this.day?.() || z.date, time: z.time, durationMinutes: 90, tableId: '', note: '', whatsapp: false };
  }

  protected openNew() {
    this.draft = this.blank();
    this.editing.set('new');
  }

  protected openEdit(r: Reservation) {
    const z = isoToZoned(r.startsAt, this.timeZone());
    this.draft = {
      guestName: r.guestName, guestPhone: r.guestPhone ?? '', partySize: r.partySize, date: z.date, time: z.time,
      durationMinutes: r.durationMinutes, tableId: r.tableId ?? '', note: r.note ?? '', whatsapp: r.whatsapp,
    };
    this.editing.set(r);
  }

  protected async save() {
    const e = this.editing();
    const d = this.draft;
    if (!e || !d.guestName.trim() || !d.date || !d.time) return;
    const waPhone = d.whatsapp ? toE164(d.guestPhone, this.whatsapp().cc) : null;
    if (d.whatsapp && !waPhone) {
      this.toast.error('Enter a valid phone number for WhatsApp, e.g. 0300 1234567.');
      return;
    }
    const body = {
      guestName: d.guestName.trim(), guestPhone: d.guestPhone.trim() || null, partySize: Number(d.partySize) || 1,
      startsAt: zonedToIso(d.date, d.time, this.timeZone()), durationMinutes: Number(d.durationMinutes) || 90,
      tableId: d.tableId || null, note: d.note.trim() || null,
      whatsappConsent: !!waPhone, whatsappPhone: waPhone,
    };
    this.busy.set('save');
    try {
      if (e === 'new') await firstValueFrom(this.http.post(`${this.api}/api/v1/branches/${this.branchId()}/reservations`, body));
      else await firstValueFrom(this.http.put(`${this.api}/api/v1/reservations/${e.id}`, { ...body, version: e.version }));
      this.toast.success(e === 'new' ? `Booked ${body.guestName} for ${d.time}` : 'Reservation updated');
      this.editing.set(null);
      if (d.date !== this.day()) this.day.set(d.date);
      await this.load();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(null);
    }
  }

  protected async setStatus(r: Reservation, status: 'booked' | 'cancelled' | 'no_show') {
    this.busy.set(r.id);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/reservations/${r.id}/status`, { version: r.version, status }));
      this.toast.success(status === 'booked' ? 'Booking restored' : status === 'cancelled' ? 'Booking cancelled' : 'Marked as no-show');
      await this.load();
    } catch (err) {
      this.toast.error(opsError(err));
      void this.load();
    } finally {
      this.busy.set(null);
    }
  }

  // ---------------------------------------------------------------- seat
  protected startSeat(r: Reservation) {
    const booked = r.tableId ? this.tables().find((t) => t.id === r.tableId) : null;
    if (booked?.free) {
      void this.seat(r, booked.id);
      return;
    }
    this.seatTable = this.freeTables().find((t) => t.seats >= r.partySize)?.id ?? '';
    this.seating.set(r);
  }

  protected async seat(r: Reservation, tableId: string) {
    if (!tableId) return;
    this.busy.set(r.id);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/reservations/${r.id}/seat`, { tableId }));
      const label = this.tables().find((t) => t.id === tableId)?.label;
      this.toast.success(`${r.guestName}'s party is seated at table ${label}`);
      this.seating.set(null);
      this.seated.emit(tableId);
      await this.load();
    } catch (err) {
      this.toast.error(opsError(err));
    } finally {
      this.busy.set(null);
    }
  }
}
