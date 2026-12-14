import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { API_URL, AuthStore, RealtimeService, ToastService, errorMessage } from '@dinecore/web-core';

export interface MyShift {
  onShift: boolean; shiftId: string | null; branchId: string | null; branchName: string | null; startedAt: string | null;
  capacity: number; tables: { sessionId: string; tableLabel: string; assignedAt: string | null }[];
}

/**
 * The signed-in person's shift (clock in / clock out) and the tables they are
 * serving. Also tells them when a table is given to them or calls for them.
 */
@Injectable({ providedIn: 'root' })
export class ShiftStore {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly auth = inject(AuthStore);
  private readonly toast = inject(ToastService);
  private readonly realtime = inject(RealtimeService);

  readonly shift = signal<MyShift | null>(null);
  readonly busy = signal(false);
  readonly onShift = computed(() => !!this.shift()?.onShift);
  private started = false;

  /** Called once by the shell. */
  init() {
    if (this.started) return;
    this.started = true;
    void this.load();
    this.realtime.on(['table.assigned', 'staff.shift', 'service.request.created', 'table.session.closed', 'staff.message'], (e) => {
      const me = this.auth.user()?.id;
      const p = (e.payload ?? {}) as { waiterId?: string | null; userId?: string; assignedTo?: string | null; tableLabel?: string; kind?: string; note?: string | null };
      if (e.topic === 'table.assigned' && p.waiterId && p.waiterId === me) {
        this.toast.show(`Table ${p.tableLabel ?? ''} is now yours`, 'success', 6000);
      }
      // Calls ring through CallAlarmService (shown on every screen until accepted).
      if (e.topic === 'staff.message') {
        const m = e.payload as { to?: string | null; from?: string; fromId?: string };
        if (m.fromId !== me && (!m.to || m.to === me)) this.toast.show(`New message from ${m.from ?? 'your manager'} — see My dashboard`, 'info', 8000);
        return;
      }
      if (e.topic !== 'service.request.created') void this.load();
    });
  }

  async load() {
    try {
      this.shift.set(await firstValueFrom(this.http.get<MyShift>(`${this.api}/api/v1/me/shift`)));
    } catch {
      /* not fatal: the button just stays hidden until it loads */
    }
  }

  async start(branchId: string) {
    this.busy.set(true);
    try {
      const s = await firstValueFrom(this.http.post<MyShift>(`${this.api}/api/v1/branches/${branchId}/shifts/start`, {}));
      this.shift.set(s);
      this.toast.success(s.tables.length ? `Shift started · you have ${s.tables.length} table${s.tables.length === 1 ? '' : 's'}` : 'Shift started');
    } catch (err) {
      this.toast.error(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  async end(note: string | null = null) {
    this.busy.set(true);
    try {
      const handed = this.shift()?.tables.length ?? 0;
      this.shift.set(await firstValueFrom(this.http.post<MyShift>(`${this.api}/api/v1/me/shift/end`, { note })));
      this.toast.success(handed ? `Shift ended · ${handed} table${handed === 1 ? '' : 's'} handed over` : 'Shift ended');
    } catch (err) {
      this.toast.error(errorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }
}
