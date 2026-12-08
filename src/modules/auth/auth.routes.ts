// ═══════════════════════════════════════════════════════════════════════════════════════════════════════
// ─── modules/auth/auth.routes.ts — Authentication & Handshake Routes
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════
//
// PURPOSE:
//   Declares Express routes for authentication and session establishment.
//   Mounted at: /api/auth
//
// ROUTE MAP:
//   POST /api/auth/session — Handshake to register/verify device secret and issue signed session JWT
//
// SECURITY & TRUST BOUNDARIES:
//   • Public endpoint (no pre-existing session token required for handshake)
//   • Protected by IP rate limiting on new account provisioning in auth.service
//   • Prevents Figma user ID spoofing by pairing client secret hash to user doc

import { Router, Request, Response, NextFunction } from 'express';
import { sessionHandshakeHandler } from './auth.controller';

const router = Router();

// POST /api/auth/session — Handshake to register/verify device secret and issue session JWT
router.post('/session', (req: Request, res: Response, next: NextFunction) => {
  sessionHandshakeHandler(req, res).catch(next);
});

export default router;
