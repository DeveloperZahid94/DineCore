import { Injectable, NgZone, effect, inject, signal } from '@angular/core';
import { io, type Socket } from 'socket.io-client';
import { AuthStore } from './auth.store';
import { BranchStore } from './branch.store';
import { REALTIME_URL } from './config';

export interface RealtimeEvent {
  topic: string;
  payload: Record<string, unknown>;
  at: number;
}

type Handler = (e: RealtimeEvent) => void;

/**
 * Live notifications for staff screens. Events are hints: screens re-fetch
 * from the API. After any reconnect a synthetic 'reconnected' event tells
 * screens to reload, so nothing is missed while offline.
 */
@Injectable({ providedIn: 'root' })
export class RealtimeService {
  private readonly url = inject(REALTIME_URL);
  private readonly auth = inject(AuthStore);
  private readonly branches = inject(BranchStore);
  private readonly zone = inject(NgZone);

  readonly connected = signal(false);
  private socket?: Socket;
  private handlers = new Set<Handler>();

  constructor() {
    effect(() => {
      const branchId = this.branches.currentId();
      const user = this.auth.user();
      if (!user || !branchId) {
        this.disconnect();
        return;
      }
      this.connect();
      this.socket?.emit('join', { branchId });
    });
  }

  /** Subscribe to topics (use '*' for all). Returns an unsubscribe function. */
  on(topics: string[], handler: Handler): () => void {
    const wrapped: Handler = (e) => {
      if (topics.includes('*') || topics.includes(e.topic) || e.topic === 'reconnected') handler(e);
    };
    this.handlers.add(wrapped);
    return () => this.handlers.delete(wrapped);
  }

  private emit(e: RealtimeEvent) {
    this.zone.run(() => this.handlers.forEach((h) => h(e)));
  }

  private connect() {
    if (this.socket) return;
    let first = true;
    this.socket = io(`${this.url}/staff`, {
      path: '/realtime',
      transports: ['websocket'],
      // Called on every (re)connect, so an expired token is replaced transparently.
      auth: (cb) => cb({ token: this.auth.accessToken }),
      reconnectionDelayMax: 5000,
    });
    this.socket.on('connect', () => {
      this.zone.run(() => this.connected.set(true));
      const branchId = this.branches.currentId();
      if (branchId) this.socket?.emit('join', { branchId });
      if (!first) this.emit({ topic: 'reconnected', payload: {}, at: Date.now() });
      first = false;
    });
    this.socket.on('disconnect', () => this.zone.run(() => this.connected.set(false)));
    this.socket.on('connect_error', () => {
      this.zone.run(() => this.connected.set(false));
      void this.auth.refresh();
    });
    this.socket.on('event', (e: RealtimeEvent) => this.emit(e));
  }

  private disconnect() {
    this.socket?.disconnect();
    this.socket = undefined;
    this.connected.set(false);
  }
}
