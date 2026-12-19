import { HttpClient } from '@angular/common/http';
import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { API_URL, AuthStore, BranchStore, RealtimeService, ToastService, errorMessage } from '@dinecore/web-core';
import { ShiftStore } from './shift.store';

export interface GuestCall {
  id: string; kind: 'waiter' | 'bill' | 'water' | 'cutlery'; note: string | null; status: 'open' | 'acknowledged';
  tableLabel: string; createdAt: string; mine: boolean; escalated: boolean; assignedTo: string | null; assignedName: string | null;
}

export const CALL_TEXT: Record<GuestCall['kind'], string> = {
  waiter: 'is calling', bill: 'wants the bill', water: 'wants water', cutlery: 'needs cutlery',
};

/**
 * Rings (repeating beep + vibration) on every screen while a guest call is
 * waiting for this person, until someone accepts it:
 *   - calls from their own tables;
 *   - calls nobody has yet / left too long, if they are on shift or assign tables.
 */
@Injectable({ providedIn: 'root' })
export class CallAlarmService {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly auth = inject(AuthStore);
  private readonly branches = inject(BranchStore);
  private readonly realtime = inject(RealtimeService);
  private readonly shifts = inject(ShiftStore);
  private readonly toast = inject(ToastService);

  private readonly open = signal<GuestCall[]>([]);
  /** Calls ringing for me now (oldest first). */
  readonly ringing = computed(() => {
    const onShift = this.shifts.onShift();
    const assigner = this.auth.can('service.assign');
    return this.open().filter((c) => c.status === 'open' && (c.mine || (c.escalated && (onShift || assigner))));
  });
  /** False until the browser lets this page play sound (needs one tap). */
  readonly soundReady = signal(false);
  readonly accepting = signal<string | null>(null);

  private ctx: AudioContext | null = null;
  private beepTimer: ReturnType<typeof setInterval> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private offEvents: (() => void) | undefined;
  private offUnlock: (() => void) | undefined;
  private readonly started = signal(false);

  constructor() {
    effect(() => {
      if (!this.started()) return;
      this.branches.currentId();
      untracked(() => void this.load());
    });
    // Signed out (button, idle, another device or tab): stop asking, or each call fails
    // with 401 on the sign-in page. The shell starts it again after the next sign-in.
    effect(() => {
      if (this.auth.isAuthenticated()) return;
      untracked(() => this.stop());
    });
    // Ring while anything is ringing for me.
    effect(() => {
      const n = this.ringing().length;
      untracked(() => (n ? this.startRinging() : this.stopRinging()));
    });
  }

  /** Called once by the shell (staff who serve tables only). */
  init() {
    if (this.started() || !this.auth.can('service.operate')) return;
    this.started.set(true);
    // Browsers only allow sound after the person has tapped the page.
    const unlock = () => {
      this.audio()?.resume().then(() => this.soundReady.set(this.ctx?.state === 'running')).catch(() => undefined);
    };
    document.addEventListener('pointerdown', unlock, { capture: true });
    document.addEventListener('keydown', unlock, { capture: true });
    // Removed on sign-out, or every sign-in would add another pair.
    this.offUnlock = () => {
      document.removeEventListener('pointerdown', unlock, { capture: true });
      document.removeEventListener('keydown', unlock, { capture: true });
    };
    this.offEvents = this.realtime.on(['service.request.created', 'service.request.updated', 'table.assigned', 'staff.shift', 'table.session.closed'],
      () => void this.load());
    // Calls escalate by time (no event), so look again regularly.
    this.pollTimer = setInterval(() => void this.load(), 15_000);
  }

  async load() {
    const b = this.branches.currentId();
    if (!b || !this.auth.isAuthenticated()) return;
    try {
      const r = await firstValueFrom(this.http.get<{ items: GuestCall[] }>(`${this.api}/api/v1/branches/${b}/requests`));
      this.open.set(r.items);
    } catch {
      /* keep the last list; try again on the next event or poll */
    }
  }

  async accept(call: GuestCall) {
    this.accepting.set(call.id);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/requests/${call.id}/status`, { status: 'acknowledged' }));
      this.open.update((l) => l.map((c) => (c.id === call.id ? { ...c, status: 'acknowledged' } : c)));
      this.toast.success(`Table ${call.tableLabel} told you're on your way`);
    } catch (err) {
      this.toast.error(errorMessage(err));
      void this.load();
    } finally {
      this.accepting.set(null);
    }
  }

  private audio(): AudioContext | null {
    if (!this.ctx) {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      this.ctx = new Ctor();
    }
    return this.ctx;
  }

  private startRinging() {
    if (this.beepTimer) return;
    this.beep();
    this.beepTimer = setInterval(() => this.beep(), 1800);
  }

  private stopRinging() {
    clearInterval(this.beepTimer);
    this.beepTimer = undefined;
  }

  /** Two short tones, like a call bell; vibrates phones too. */
  private beep() {
    navigator.vibrate?.([200, 100, 200]);
    const ctx = this.audio();
    if (!ctx) return;
    if (ctx.state !== 'running') {
      // Not allowed to play yet (no tap since the page opened): try again next beep.
      void ctx.resume().then(() => this.soundReady.set(ctx.state === 'running')).catch(() => undefined);
      return;
    }
    this.soundReady.set(true);
    const now = ctx.currentTime;
    for (const [i, freq] of [[0, 880], [1, 1175]] as const) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const t = now + i * 0.22;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.35, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.21);
    }
  }

  /** Stop polling and ringing (signed out); init() starts it again. */
  stop() {
    this.stopRinging();
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    this.offEvents?.();
    this.offEvents = undefined;
    this.offUnlock?.();
    this.offUnlock = undefined;
    this.open.set([]);
    this.started.set(false);
  }
}
