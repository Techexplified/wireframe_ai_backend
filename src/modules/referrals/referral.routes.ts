// ─── modules/referrals/referral.routes.ts — Referral API Routes ──────────────
import { Router, Request, Response, NextFunction } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { getReferralCodeHandler, claimReferralCodeHandler } from './referral.controller';

const router = Router();

router.get(
  '/code',
  authMiddleware,
  (req: Request, res: Response, next: NextFunction) => {
    getReferralCodeHandler(req, res).catch(next);
  }
);

router.post(
  '/claim',
  authMiddleware,
  (req: Request, res: Response, next: NextFunction) => {
    claimReferralCodeHandler(req, res).catch(next);
  }
);

export default router;
