import { Router } from 'express';
import type { Database } from '../../infrastructure/database/db';

export function healthRoutes(db: Database) {
  const router = Router();
  // Liveness: the process is up.
  router.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });
  // Readiness: dependencies are reachable (used by the load balancer).
  router.get('/ready', async (_req, res) => {
    try {
      await db.ping();
      res.json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });
  return router;
}
