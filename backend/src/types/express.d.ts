import type { PublicUser } from './auth';

declare global {
  namespace Express {
    interface Request {
      user?: PublicUser;
      /** Claims `requireAuth` validated; do not read the token again. */
      authSession?: { sessionVersion?: number; virkiAuthAt?: number };
    }
  }
}

export {};
