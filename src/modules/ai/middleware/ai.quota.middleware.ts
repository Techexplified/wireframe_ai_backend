// ═══════════════════════════════════════════════════════════════════════════════════════════════════════
// ─── modules/ai/middleware/ai.quota.middleware.ts — Daily Token Quota Enforcement
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════
//
// PURPOSE:
//   Enforces daily token usage limits per user to prevent runaway cost and API exhaustion.
//   Evaluates cumulative tokens consumed in the current UTC day.
//
// PLAN QUOTAS (from DAILY_TOKEN_QUOTA in constants.ts):
//   • Free Plan: 50,000 tokens / UTC day
//   • Pro Plan:  500,000 tokens / UTC day
//
// LIFECYCLE:
//   • Check (pre-generation): Blocks request with 429 "daily_quota_exceeded" if limit reached
//   • Record (post-generation): incrementDailyTokenUsage() asynchronously updates usage
//   • Storage: MongoDB "daily_token_quotas" collection, auto-expires after 2 days via TTL index

import { Request, Response, NextFunction } from 'express';
import { getDailyQuotasCollection, DailyQuotaDoc } from '../../../config/database';
import { DAILY_TOKEN_QUOTA } from '../../../config/constants';
import { AppError } from '../../../utils/errors';
import { logger } from '../../../utils/logger';

export { DailyQuotaDoc };

function getTodayUTC(): string {
  return new Date().toISOString().slice(0, 10);
}

export async function aiQuotaMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  const figmaUserId = req.figmaUserId;
  const plan        = req.planState.plan;
  const quota       = DAILY_TOKEN_QUOTA[plan];
  const today       = getTodayUTC();

  try {
    const col = await getDailyQuotasCollection();
    const doc = await col.findOne({ figmaUserId, date: today });

    if (doc && doc.tokensUsed >= quota) {
      throw new AppError(
        `Daily token quota reached for your ${plan} plan (${quota.toLocaleString()} tokens). Quota resets at midnight UTC.`,
        429,
        'daily_quota_exceeded'
      );
    }

    next();
  } catch (err) {
    logger.warn('[ai.quota] Error:', err);
    next(err);
  }
}

/**
 * Called after generation completes to increment today's token count.
 * Non-blocking — errors here are non-fatal.
 */
export async function incrementDailyTokenUsage(
  figmaUserId: string,
  tokensUsed: number
): Promise<void> {
  try {
    const col   = await getDailyQuotasCollection();
    const today = getTodayUTC();

    await col.findOneAndUpdate(
      { figmaUserId, date: today },
      {
        $inc:         { tokensUsed },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true }
    );
  } catch (err) {
    logger.warn('[ai.quota] Failed to update daily token usage:', err);
  }
}
