// ─── modules/referrals/referral.service.ts — Referral Codes & Rewards ────────
import crypto from 'crypto';
import { getUsersCollection, getUsageLogsCollection } from '../../config/database';
import { BadRequestError, ConflictError, NotFoundError } from '../../utils/errors';
import { logger } from '../../utils/logger';

export const REFERRAL_REWARD_CREDITS = 1;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export interface ReferralServiceDeps {
  getUsersCollection?: typeof getUsersCollection;
  getUsageLogsCollection?: typeof getUsageLogsCollection;
  generateCode?: () => string;
}

export interface ReferralStatusResult {
  referral_code: string;
  referral_count: number;
  referred_by: string | null;
  reward_credits: number;
}

export interface ReferralClaimResult {
  claimed: true;
  reward_credits: number;
  credits_left: number;
  topup_credits_left: number;
  total_credits: number;
  referrer_credited: boolean;
}

function defaultGenerateReferralCode(): string {
  const bytes = crypto.randomBytes(6);
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return `WF-${suffix}`;
}

export function normalizeReferralCode(raw: string): string {
  const trimmed = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!trimmed) return '';
  if (/^[A-Z0-9]{6,10}$/.test(trimmed)) {
    return `WF-${trimmed}`;
  }
  return trimmed;
}

export async function getOrCreateReferralCode(
  figmaUserId: string,
  deps: ReferralServiceDeps = {}
): Promise<ReferralStatusResult> {
  const getUsers = deps.getUsersCollection || getUsersCollection;
  const genCode = deps.generateCode || defaultGenerateReferralCode;
  const users = await getUsers();

  const existing = await users.findOne({ figmaUserId });
  if (!existing) {
    throw new NotFoundError('User account not found', 'user_not_found');
  }

  if (existing.referral_code) {
    return {
      referral_code: existing.referral_code,
      referral_count: existing.referral_count ?? 0,
      referred_by: existing.referred_by ?? null,
      reward_credits: REFERRAL_REWARD_CREDITS,
    };
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = normalizeReferralCode(genCode());
    try {
      const updated = await users.findOneAndUpdate(
        {
          figmaUserId,
          $or: [
            { referral_code: { $exists: false } },
            { referral_code: null as unknown as string },
            { referral_code: '' },
          ],
        },
        {
          $set: {
            referral_code: candidate,
            updatedAt: new Date(),
          },
        },
        { returnDocument: 'after' }
      );
      if (updated?.referral_code) {
        return {
          referral_code: updated.referral_code,
          referral_count: updated.referral_count ?? 0,
          referred_by: updated.referred_by ?? null,
          reward_credits: REFERRAL_REWARD_CREDITS,
        };
      }
      // Concurrent call populated referral_code first
      const reloaded = await users.findOne({ figmaUserId });
      if (reloaded?.referral_code) {
        return {
          referral_code: reloaded.referral_code,
          referral_count: reloaded.referral_count ?? 0,
          referred_by: reloaded.referred_by ?? null,
          reward_credits: REFERRAL_REWARD_CREDITS,
        };
      }
    } catch (err: any) {
      if (err?.code === 11000 && attempt < 4) continue;
      throw err;
    }
  }

  throw new Error('Failed to generate unique referral code');
}

export async function claimReferralCode(
  claimerFigmaUserId: string,
  rawCode: string,
  deps: ReferralServiceDeps = {}
): Promise<ReferralClaimResult> {
  const code = normalizeReferralCode(rawCode);
  if (!/^WF-[A-Z0-9]{6,10}$/.test(code)) {
    throw new BadRequestError('Enter a valid invite code (e.g. WF-ABC123).', 'invalid_referral_code');
  }

  const getUsers = deps.getUsersCollection || getUsersCollection;
  const getLogs = deps.getUsageLogsCollection || getUsageLogsCollection;
  const users = await getUsers();

  const claimer = await users.findOne({ figmaUserId: claimerFigmaUserId });
  if (!claimer) {
    throw new NotFoundError('User account not found', 'user_not_found');
  }
  if (claimer.referred_by) {
    throw new ConflictError('You have already claimed an invite bonus.', 'referral_already_claimed');
  }

  const referrer = await users.findOne({ referral_code: code });
  if (!referrer) {
    throw new NotFoundError('Invite code not found. Double check the code and try again.', 'invalid_referral_code');
  }
  if (referrer.figmaUserId === claimerFigmaUserId) {
    throw new BadRequestError('You cannot claim your own invite code.', 'self_referral');
  }

  const now = new Date();
  // Grant bonus credits into topup_credits so free users do not lose them to FREE_TRIAL_CREDITS cap
  const updatedClaimer = await users.findOneAndUpdate(
    {
      figmaUserId: claimerFigmaUserId,
      $or: [
        { referred_by: { $exists: false } },
        { referred_by: null },
        { referred_by: '' },
      ],
    },
    {
      $set: {
        referred_by: referrer.figmaUserId,
        updatedAt: now,
      },
      $inc: {
        topup_credits: REFERRAL_REWARD_CREDITS,
      },
    },
    { returnDocument: 'after' }
  );

  if (!updatedClaimer) {
    throw new ConflictError('You have already claimed an invite bonus.', 'referral_already_claimed');
  }

  const updatedReferrer = await users.findOneAndUpdate(
    { figmaUserId: referrer.figmaUserId },
    {
      $inc: {
        topup_credits: REFERRAL_REWARD_CREDITS,
        referral_count: 1,
      },
      $set: { updatedAt: now },
    },
    { returnDocument: 'after' }
  );

  try {
    const usageLogs = await getLogs();
    await usageLogs.insertOne({
      figmaUserId: claimerFigmaUserId,
      action: 'referral_claim_bonus',
      credits_used: -REFERRAL_REWARD_CREDITS,
      plan: updatedClaimer.plan,
      timestamp: now,
    } as any);
    if (updatedReferrer) {
      await usageLogs.insertOne({
        figmaUserId: referrer.figmaUserId,
        action: 'referral_invite_reward',
        credits_used: -REFERRAL_REWARD_CREDITS,
        plan: updatedReferrer.plan,
        timestamp: now,
      } as any);
    }
  } catch (logErr) {
    logger.warn('[referral.service] Usage log warning:', logErr);
  }

  logger.info(`[referral.service] Referral claimed: ${claimerFigmaUserId} <- ${referrer.figmaUserId} (${code})`);

  const creditsLeft = updatedClaimer.credits ?? 0;
  const topupLeft = updatedClaimer.topup_credits ?? 0;
  return {
    claimed: true,
    reward_credits: REFERRAL_REWARD_CREDITS,
    credits_left: creditsLeft,
    topup_credits_left: topupLeft,
    total_credits: creditsLeft + topupLeft,
    referrer_credited: Boolean(updatedReferrer),
  };
}
