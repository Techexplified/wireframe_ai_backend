// ═══════════════════════════════════════════════════════════════════════════════════════════════════════
// ─── modules/ai/middleware/ai.rate-limit.middleware.ts — AI Generation Rate Limiter
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════
//
// PURPOSE:
//   Per-user sliding-window rate limiter for AI generation requests.
//   Enforces pacing between consecutive calls to avoid overwhelming model APIs.
//
// PLAN CONFIGURATION (from RATE_LIMIT_CONFIG in constants.ts):
//   • Free Plan: 1 request per 30 seconds
//   • Pro Plan:  3 requests per 10 seconds
//
// STORAGE & PERFORMANCE:
//   • Stored in MongoDB "generation_rate_limits" collection
//   • Utilizes compound index: { figmaUserId: 1, requestedAt: -1 }
//   • Auto-purged via TTL index on "requestedAt" field

import { Request, Response, NextFunction } from 'express';
import { getRateLimitsCollection } from '../../../config/database';
import { RATE_LIMIT_CONFIG } from '../../../config/constants';
import { AppError } from '../../../utils/errors';
import { logger } from '../../../utils/logger';

export async function aiRateLimitMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  const figmaUserId = req.figmaUserId;
  const plan        = req.planState.plan;
  const config      = RATE_LIMIT_CONFIG[plan];

  // Sibling layout variants ('B' / 'C') belong to the same single 3-layout user action;
  // controller enforces strict claimBatchVariantHold() DB check so they can't be abused.
  if (req.body?.parentReservationId && plan === 'pro') {
    next();
    return;
  }

  const now         = new Date();
  const windowStart = new Date(now.getTime() - config.windowMs);

  try {
    const col = await getRateLimitsCollection();

    // Count requests in window (uses compound index { figmaUserId: 1, requestedAt: -1 })
    const recentCount = await col.countDocuments({
      figmaUserId,
      requestedAt: { $gte: windowStart },
    });

    if (recentCount >= config.maxRequests) {
      const retryAfterSec = Math.ceil(config.windowMs / 1000);
      throw new AppError(
        `Rate limit exceeded. Please wait ${retryAfterSec} seconds before generating again.`,
        429,
        'rate_limit_exceeded'
      );
    }

    // Record this request attempt (TTL index cleans up old docs automatically)
    await col.insertOne({ figmaUserId, requestedAt: now });

    next();
  } catch (err) {
    logger.warn('[ai.rate-limit] Error:', err);
    next(err);
  }
}
