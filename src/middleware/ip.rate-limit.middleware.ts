// ═══════════════════════════════════════════════════════════════════════════════════════════════════════
// ─── middleware/ip.rate-limit.middleware.ts — Anti-Abuse IP Sliding Window Rate Limiter
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════
//
// PURPOSE:
//   Guards the public AI generation pipeline against Sybil attacks and automated bot abuse.
//   Tracks generation attempts by client IP address within a rolling 10-minute sliding window.
//
// DESIGN & ARCHITECTURE:
//   • Sliding Window: Counts actual requests in [now - 10 minutes, now]
//   • Threshold: Maximum 20 free generation requests per 10-minute window per IP
//   • Plan Exemption: Active Pro users bypass this check because they possess per-user quotas
//   • Reverse-Proxy IP Resolution:
//       1. req.ip (populated by Express with app.set("trust proxy", 1))
//       2. x-forwarded-for header (first hop IP)
//       3. req.socket.remoteAddress
//       4. Fallback to "127.0.0.1"
//   • Storage: MongoDB collection "ip_rate_limits" with TTL index for auto-cleanup
//
// ERROR HANDLING:
//   • 429 Too Many Requests ("rate_limit_exceeded") if network threshold exceeded

import { Request, Response, NextFunction } from 'express';
import { getIpRateLimitsCollection } from '../config/database';
import { AppError } from '../utils/errors';
import { logger } from '../utils/logger';

const FREE_IP_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const FREE_IP_MAX_REQUESTS = 20;

export async function ipRateLimitMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  const plan = req.planState?.plan || 'free';

  // Pro users have their own strict per-user quotas & rate limits
  if (plan === 'pro') {
    return next();
  }

  const clientIp = req.ip || (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket.remoteAddress || '127.0.0.1';
  const now = new Date();
  const windowStart = new Date(now.getTime() - FREE_IP_WINDOW_MS);

  try {
    const col = await getIpRateLimitsCollection();

    const recentCount = await col.countDocuments({
      clientIp,
      action: 'free_gen',
      timestamp: { $gte: windowStart },
    });

    if (recentCount >= FREE_IP_MAX_REQUESTS) {
      logger.warn(`[ip.rate-limit] IP ${clientIp} exceeded free generation limit (${recentCount}/${FREE_IP_MAX_REQUESTS})`);
      throw new AppError(
        'Too many generation requests from this network. Please wait a few minutes or upgrade to Pro.',
        429,
        'rate_limit_exceeded'
      );
    }

    // Record attempt
    await col.insertOne({
      clientIp,
      action: 'free_gen',
      timestamp: now,
      metadata: { figmaUserId: req.figmaUserId },
    });

    next();
  } catch (err) {
    next(err);
  }
}
