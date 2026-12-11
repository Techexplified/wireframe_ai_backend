// ─── modules/referrals/referral.controller.ts — HTTP Handlers for Referrals ─
import { Request, Response } from 'express';
import { BadRequestError } from '../../utils/errors';
import { sendSuccess } from '../../utils/response';
import {
  claimReferralCode,
  getOrCreateReferralCode,
  ReferralServiceDeps,
} from './referral.service';

export async function getReferralCodeHandler(
  req: Request,
  res: Response,
  deps?: ReferralServiceDeps
): Promise<void> {
  const result = await getOrCreateReferralCode(req.figmaUserId, deps);
  sendSuccess(res, result);
}

export async function claimReferralCodeHandler(
  req: Request,
  res: Response,
  deps?: ReferralServiceDeps
): Promise<void> {
  const rawCode = req.body?.code;
  if (typeof rawCode !== 'string' || !rawCode.trim()) {
    throw new BadRequestError('Invite code is required.', 'invalid_referral_code');
  }
  const result = await claimReferralCode(req.figmaUserId, rawCode, deps);
  sendSuccess(res, result);
}
