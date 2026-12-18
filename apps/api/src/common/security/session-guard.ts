import type { Database } from '../../infrastructure/database/db';

export type SessionState = 'active' | 'replaced' | 'ended';

/** How long an "active" answer is trusted before asking the database again. */
const ACTIVE_TTL_MS = 15_000;
/** Ended answers only matter while a token could still be valid (15 minutes). */
const ENDED_TTL_MS = 16 * 60_000;
const MAX_ENTRIES = 20_000;

/**
 * Is the sign-in behind an access token still open? Access tokens live 15 minutes,
 * so without this a device signed out elsewhere (another device took over, the
 * password changed, it logged out) would keep working until its token ran out.
 *
 * Answers are cached briefly per sign-in, so an open app costs one tiny query per
 * 15 seconds at most. Ended sign-ins are also pushed in by the outbox dispatcher
 * ('auth.session_ended'), so on this server they stop at once.
 */
export class SessionGuard {
  private readonly cache = new Map<string, { state: SessionState; at: number }>();
  private readonly pending = new Map<string, Promise<SessionState>>();

  constructor(private readonly db: Database) {}

  state(sessionId: string): Promise<SessionState> {
    const hit = this.cache.get(sessionId);
    const now = Date.now();
    if (hit && now - hit.at < (hit.state === 'active' ? ACTIVE_TTL_MS : ENDED_TTL_MS)) return Promise.resolve(hit.state);
    let p = this.pending.get(sessionId);
    if (!p) {
      p = this.lookup(sessionId).finally(() => this.pending.delete(sessionId));
      this.pending.set(sessionId, p);
    }
    return p;
  }

  /** Ask the database again about every sign-in believed open (one of them was just ended). */
  forgetActive() {
    for (const [k, v] of this.cache) if (v.state === 'active') this.cache.delete(k);
  }

  /** The database ended this sign-in (outbox event). */
  ended(sessionId: string, reason: string) {
    this.remember(sessionId, reason === 'replaced' ? 'replaced' : 'ended');
  }

  private async lookup(sessionId: string): Promise<SessionState> {
    let state: SessionState;
    try {
      const [row] = await this.db.system({ requestId: 'session-check' }, (q) =>
        q<{ state: string }>('SELECT sys.auth_session_state($1) AS state', [sessionId]),
      );
      state = row?.state === 'active' || row?.state === 'replaced' ? row.state : 'ended';
    } catch {
      // The database is unreachable: the request will fail on its own query anyway.
      // Do not cache, so the next request asks again.
      return 'active';
    }
    this.remember(sessionId, state);
    return state;
  }

  private remember(sessionId: string, state: SessionState) {
    // An ended sign-in never reopens: a slower "active" answer must not overwrite it.
    const current = this.cache.get(sessionId)?.state;
    if (state === 'active' && current && current !== 'active') return;
    if (this.cache.size >= MAX_ENTRIES) {
      const cutoff = Date.now() - ENDED_TTL_MS;
      for (const [k, v] of this.cache) if (v.at < cutoff || v.state === 'active') this.cache.delete(k);
    }
    this.cache.set(sessionId, { state, at: Date.now() });
  }
}
