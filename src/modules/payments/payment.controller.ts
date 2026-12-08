// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// ─── modules/payments/payment.controller.ts — Checkout Session Initiators
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
//
// PURPOSE:
//   HTTP handlers for two checkout endpoints:
//     1. POST /api/checkout/init (plan upgrade)
//     2. POST /api/checkout/topup (credit purchase)
//   Responsible for: validating checkout requests, calling Dodo API, returning checkout URLs
//   NOT responsible for: payment processing (done by Dodo), webhook handling (done by webhook.controller)
//
// TWO CHECKOUT FLOWS:
//   
//   Flow 1: Plan Upgrade (Trigger C)
//     • User: "I want to upgrade to Pro"
//     • POST /api/checkout/init { planId: 'pro' }
//     • initCheckoutHandler:
//       1. Validate: planId = 'pro' (only option)
//       2. Check: not already pro with active auto-renewal
//       3. Call: createPlanCheckout(figmaUserId, 'pro', topup_credits, days_left)
//       4. Return: { checkoutUrl, checkoutId }
//     • Client: redirect to checkoutUrl (Dodo hosted page)
//     • User: enters credit card on Dodo
//     • Dodo: processes payment, sends webhook
//     • webhook.controller: updates user.plan='pro'
//     • Result: user now pro! ✓
//   
//   Flow 2: Credit Top-Up (Trigger D)
//     • User: "I need more credits"
//     • Selects pack: small (100 credits), medium (500 credits), large (1000 credits)
//     • POST /api/checkout/topup { packId: 'medium' }
//     • topupCheckoutHandler:
//       1. Validate: isActive (must be pro)
//       2. Validate: packId in ['small', 'medium', 'large']
//       3. Call: createTopUpCheckout(figmaUserId, 'medium')
//       4. Return: { checkoutUrl, checkoutId, pack_info }
//     • Client: redirect to checkoutUrl
//     • User: enters card (or uses saved card)
//     • Dodo: processes payment, sends webhook
//     • webhook.controller: updates user.topup_credits += 500
//     • Result: user has 500 more credits! ✓
//
// INITCHECKOUTHANDLER LOGIC (Trigger C):
//   
//   Step 1: Parse request
//     • Extract: planId from req.body
//     • Expected: planId='pro' (only option)
//   
//   Step 2: Validate planId
//     • Check: planId exists and = 'pro'
//     • If not: return 400 "invalid_plan"
//     • Why validate? Prevent typos/future expansion
//   
//   Step 3: Check current subscription (FIX-C-01)
//     • Extract: plan, isActive, subscription_cancelled from planState
//     • FIX-C-01: allow re-subscription if user canceled auto-renewal
//     • Logic:
//       - If: isActive + currentPlan='pro' + subscription_cancelled=false
//         → return 409 Conflict (already pro, not canceled)
//       - Otherwise: allow checkout
//     • Why? User can upgrade, re-subscribe after cancel, or stay free
//   
//   Step 4: Validate configuration
//     • Check: PLAN_CONFIG['pro'].priceId exists
//     • Check: DODO_API_KEY environment variable set
//     • If missing: return 500 "configuration_error"
//     • Why? Checkout can't work without config
//   
//   Step 5: Call Dodo API
//     • createPlanCheckout(figmaUserId, 'pro', topup_credits, days_left)
//     • Dodo returns: { checkoutUrl, checkoutId }
//     • On error: catch and return 502 Bad Gateway
//   
//   Step 6: Return response
//     • 200 OK { checkoutUrl, checkoutId }
//     • Client redirects browser to checkoutUrl
//   
//   Example successful response:
//     {
//       checkoutUrl: "https://test.dodopayments.com/checkouts/sess_abc123",
//       checkoutId: "sess_abc123"
//     }
//   
//   Example error response (already pro):
//     {
//       error: {
//         message: "You are already on the Pro plan with active auto-renewal.",
//         code: "already_on_plan"
//       },
//       status: 409
//     }
//
// TOPUPCHECKOUTHANDLER LOGIC (Trigger D):
//   
//   Step 1: Parse request
//     • Extract: packId from req.body
//     • Expected: packId in ['small', 'medium', 'large']
//   
//   Step 2: Authorization (must be pro)
//     • Check: isActive from planState
//     • If not: return 403 "plan_required"
//     • Why? Top-up is for pro users only (free users upgrade instead)
//   
//   Step 3: Validate packId
//     • Check: packId is one of ['small', 'medium', 'large']
//     • If not: return 400 "invalid_pack"
//   
//   Step 4: Validate configuration
//     • Check: TOPUP_PACKS[packId].priceId exists
//     • If missing: return 500 "configuration_error"
//   
//   Step 5: Call Dodo API
//     • createTopUpCheckout(figmaUserId, packId)
//     • Dodo returns: { checkoutUrl, checkoutId }
//     • On error: catch and return 502 Bad Gateway
//   
//   Step 6: Return response
//     • 200 OK { checkoutUrl, checkoutId, pack_info }
//     • pack_info: { credits: 500, price: "$9.99" }
//     • Client uses: to show user summary ("Buy 500 credits for $9.99?")
//   
//   Example successful response:
//     {
//       checkoutUrl: "https://test.dodopayments.com/checkouts/sess_def456",
//       checkoutId: "sess_def456",
//       pack_info: {
//         credits: 500,
//         price: "$9.99"
//       }
//     }
//
// TOPUP PACK STRUCTURE (constants.ts):
//   
//   TOPUP_PACKS = {
//     'small': {
//       credits: 100,
//       price: 1.99,
//       priceLabel: '$1.99',
//       priceId: 'prod_topup_100_1_99'  // Dodo product ID
//     },
//     'medium': {
//       credits: 500,
//       price: 9.99,
//       priceLabel: '$9.99',
//       priceId: 'prod_topup_500_9_99'
//     },
//     'large': {
//       credits: 1000,
//       price: 19.99,
//       priceLabel: '$19.99',
//       priceId: 'prod_topup_1000_19_99'
//     }
//   }
//   
//   Why separate priceId for each pack?
//     • Dodo: tracks inventory and revenue by product
//     • Each pack: separate product ID in Dodo dashboard
//     • This controller: maps pack → priceId → Dodo checkout
//
// PLANSTATE STRUCTURE (from auth.middleware):
//   
//   planState = {
//     plan: 'free' | 'pro',          // current plan
//     isActive: boolean,              // plan expires in future?
//     credits: number,                // monthly allocation (resets monthly)
//     topup_credits: number,          // purchased credits (unlimited)
//     days_left: number,              // until subscription expires
//     subscription_ends_at: Date,     // exact expiration time
//     subscription_cancelled: boolean, // scheduled to cancel at period end?
//     last_payment_attempt: object    // last payment result
//   }
//   
//   Computed by: auth.middleware (user.service.computePlanState)
//   Cached by: per-request (single HTTP request)
//   Used by: all endpoints for authorization
//
// CHECKOUTURL FLOW (what happens after we return it?):
//   
//   1. Server returns: { checkoutUrl: "https://test.dodopayments.com/checkouts/sess_abc123" }
//   2. Client (Figma plugin) calls: window.open(checkoutUrl)
//   3. Browser: opens new window, navigates to Dodo
//   4. Dodo: displays hosted checkout form
//   5. User: enters credit card details
//   6. Dodo: validates card, processes payment (~5 seconds)
//   7. Success: Dodo redirects to success_url (configured in Dodo dashboard)
//   8. Dodo: sends webhook to /webhooks/dodo (async, ~1 second delay)
//   9. webhook.controller: receives webhook, updates user.plan='pro'
//   10. Plugin: (if user closed window) next API call hits /status, sees plan='pro'
//   11. Plugin: updates UI to show pro features
//   
//   Why return both checkoutUrl and checkoutId?
//     • checkoutUrl: for user to pay
//     • checkoutId: for server to reference if client asks "is payment done?"
//     • Not used in current flow (we rely on webhook)
//     • Useful for polling pattern (if client polls instead of webhook)
//
// ERROR SCENARIOS:
//   
//   Scenario A: User tries to upgrade while already pro
//     • initCheckoutHandler checks: isActive + plan='pro' + subscription_cancelled=false
//     • Returns: 409 Conflict "already on plan"
//   
//   Scenario B: Free user tries to topup
//     • topupCheckoutHandler checks: isActive
//     • Returns: 403 Forbidden "plan_required"
//   
//   Scenario C: Dodo API is down
//     • createPlanCheckout throws: AxiosError
//     • Caught by: try-catch in controller
//     • Returns: 502 Bad Gateway "checkout_failed"
//     • Client: shows error, user can retry
//   
//   Scenario D: DODO_API_KEY environment variable missing
//     • Check: if (!process.env.DODO_API_KEY)
//     • Returns: 500 "configuration_error"
//     • Indicates: server misconfiguration (admin should fix)
//   
//   Scenario E: User submits invalid packId
//     • topupCheckoutHandler checks: packId in ['small', 'medium', 'large']
//     • Returns: 400 "invalid_pack"
//     • Possible: client bug, or malicious request
//
// METADATA PASSED TO DODO:
//   
//   initCheckoutHandler passes:
//     • figmaUserId: identify user after payment
//     • planId: 'pro'
//     • paymentType: 'subscription' (webhook uses this)
//     • existing_topup_credits: snapshot before upgrade
//     • existing_days_left: snapshot before upgrade
//   
//   topupCheckoutHandler passes:
//     • figmaUserId: identify user after payment
//     • packId: 'small', 'medium', or 'large'
//     • paymentType: 'topup' (webhook uses this)
//   
//   Why metadata?
//     • Webhook has full context (doesn't need to query DB again)
//     • Dodo returns metadata in webhook payload
//     • webhook.controller uses: to identify user and action
//
// RATE LIMITING:
//   
//   No explicit rate limiting on these endpoints
//   But: checkout.rate-limit.middleware is applied
//     • Max 15 checkout attempts per 60 seconds
//     • Prevents: spamming checkout (accidental or malicious)
//     • Tracks: by figmaUserId + endpoint
//   
//   Result: user can't spam checkouts (would get 429 Too Many Requests)
//
// FUTURE IMPROVEMENTS:
//   
//   1. Checkout upsells: "Upgrade to annual plan, save 20%"
//   2. Checkout analytics: track conversion rates
//   3. Checkout error recovery: "Card declined? Try again with new card."
//   4. Bundle pricing: "Buy plan + topup, save $2"
//   5. Gift purchases: "Buy credits for friend"
//

import { Request, Response } from 'express';
import { createPlanCheckout, createTopUpCheckout } from './providers/dodo.provider';
import { PLAN_CONFIG, TOPUP_PACKS } from '../../config/constants';
import { InitCheckoutRequest, TopUpCheckoutRequest } from './payment.types';
import { BadRequestError, ConflictError, ForbiddenError, AppError, BadGatewayError } from '../../utils/errors';
import { sendSuccess } from '../../utils/response';
import { logger } from '../../utils/logger';

// ── POST /api/checkout/init ───────────────────────────────────────────────────

export async function initCheckoutHandler(
  req: Request,
  res: Response
): Promise<void> {
  const { planId } = req.body as InitCheckoutRequest;
  const { plan: currentPlan, isActive, topup_credits, days_left, subscription_cancelled } = req.planState;

  if (!planId || planId !== 'pro') {
    throw new BadRequestError('planId must be "pro"', 'invalid_plan');
  }

  // BUG-C-01 fix: If the user cancelled auto-renewal, allow them to re-subscribe
  if (isActive && currentPlan === planId && !subscription_cancelled) {
    throw new ConflictError('You are already on the Pro plan with active auto-renewal.', 'already_on_plan');
  }

  if (!PLAN_CONFIG[planId].priceId) {
    logger.error(`[payment.controller] Dodo price ID not configured for plan: ${planId}`);
    throw new AppError('Payment provider not configured. Please contact support.', 500, 'configuration_error');
  }

  if (!process.env.DODO_API_KEY) {
    logger.error('[payment.controller] DODO_API_KEY is not set in environment');
    throw new AppError('Payment provider not configured. Please contact support.', 500, 'configuration_error');
  }

  try {
    const { checkoutUrl, checkoutId } = await createPlanCheckout(
      req.figmaUserId,
      planId,
      topup_credits,
      days_left
    );

    sendSuccess(res, { checkoutUrl, checkoutId });
  } catch (err) {
    logger.error('[payment.controller] createPlanCheckout error:', err);
    throw new BadGatewayError('Failed to create checkout session. Please try again.', 'checkout_failed');
  }
}

// ── POST /api/checkout/topup ──────────────────────────────────────────────────

export async function topupCheckoutHandler(
  req: Request,
  res: Response
): Promise<void> {
  const { packId } = req.body as TopUpCheckoutRequest;
  const { isActive } = req.planState;

  if (!isActive) {
    throw new ForbiddenError(
      'An active Pro plan is required to purchase credit top-ups.',
      'plan_required'
    );
  }

  if (!packId || !['small', 'medium', 'large'].includes(packId)) {
    throw new BadRequestError('packId must be "small", "medium", or "large"', 'invalid_pack');
  }

  if (!TOPUP_PACKS[packId].priceId) {
    logger.error(`[payment.controller] Dodo price ID not configured for pack: ${packId}`);
    throw new AppError('Payment provider not configured. Please contact support.', 500, 'configuration_error');
  }

  try {
    const { checkoutUrl, checkoutId } = await createTopUpCheckout(
      req.figmaUserId,
      packId
    );

    sendSuccess(res, {
      checkoutUrl,
      checkoutId,
      pack_info: {
        credits: TOPUP_PACKS[packId].credits,
        price:   TOPUP_PACKS[packId].priceLabel,
      },
    });
  } catch (err) {
    logger.error('[payment.controller] createTopUpCheckout error:', err);
    throw new BadGatewayError('Failed to create checkout session. Please try again.', 'checkout_failed');
  }
}
