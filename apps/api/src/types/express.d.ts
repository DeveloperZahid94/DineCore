import type { AuthContext } from '../common/security/tokens';

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}
export {};
