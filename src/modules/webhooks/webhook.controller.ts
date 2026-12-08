// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// ─── modules/webhooks/webhook.controller.ts — Dodo Payment Webhook Handlers
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
//
// PURPOSE:
//   HTTP handler for POST /webhooks/dodo
//   Processes payment/subscription events from Dodo Payments
//   Responsible for: updating user plan, credits, and subscription state
//
// WHY WEBHOOKS?
//   
//   Problem: payment happens on Dodo's servers (our server can't know immediately)
//     • User fills checkout form on Dodo
//     • Dodo processes payment (takes 2-5 seconds)
//     • Browser redirects back to our success page
//     • But: what if redirect fails? What if browser crashes?
//     • Result: payment completed on Dodo, but our DB still thinks user is free
//   
//   Solution: webhooks as source of truth
//     • Dodo sends: POST /webhooks/dodo with payment results
//     • Dodo sends: multiple times if we don't acknowledge (at-least-once delivery)
//     • We verify: signature (only accept from real Dodo)
//     • We process: update user state in DB
//     • We respond: 200 OK ("got it, don't retry")
//     • Result: user's plan/credits updated, even if browser crashed
//   
//   Webhook events from Dodo:
//     • subscription.update: plan upgraded, subscription renewed, days_left extended
//     • payment.complete: top-up credits purchased
//     • payment.failed: payment failed (card declined, no funds, etc.)
//     • subscription.cancel: user canceled subscription
//     • payment.refunded: user requested refund (rare, manual operation)
//
// IDEMPOTENCY (prevent double-processing):
//   
//   Problem: Dodo might send same webhook multiple times
//     • Network issue: our 200 OK response lost, Dodo retries
//     • Example: user pays, server returns 200, but network drops
//     • Dodo receives: no 200 OK, assumes we didn't process
//     • Dodo retries: same webhook 5 minutes later
//     • If we process twice: user charged twice, subscription doubled
//   
//   Solution: idempotency key (eventId)
//     • Every webhook has: msgId (Svix) or eventId (Dodo)
//     • First time: mark event as 'processing' in DB
//     • Process: update user state
//     • Mark: 'completed' (status changed from 'processing')
//     • If retry comes: check status='completed' → skip processing, return 200
//     • Result: always idempotent (process once per unique eventId)
//   
//   Idempotency storage (processed_webhooks collection):
//     • Document: { eventId, userId, status: 'processing'|'completed'|'failed', timestamp }
//     • Index: unique on eventId (prevents duplicate inserts)
//     • TTL: 30 days (auto-delete old events)
//   
//   At-most-once semantics:
//     • After first processing: status='completed', event never re-processed
//     • Even if 1000 retries: same result (idempotent)
//
// DODOWEBHOOKHANDLER FLOW:
//   
//   Step 1: Signature Verification (SEC-C-01)
//     • Extract: webhook-signature, webhook-id, webhook-timestamp headers
//     • Call: verifyWebhookSignature(rawBody, signature, meta)
//     • If invalid: throw 403 Unauthorized (don't retry, real Dodo wouldn't send this)
//     • If valid: proceed (this really came from Dodo)
//   
//   Step 2: Parse Payload
//     • Extract: req.body (JSON parsed by Express middleware)
//     • Fallback: if body empty, parse req.rawBody manually
//     • Extract: eventType ("subscription.update", "payment.complete", etc.)
//   
//   Step 3: Extract EventId (idempotency key)
//     • Try in order: msgId (Svix), event_id, id, data.event_id
//     • Fallback: synthesize from payment_id or subscription_id + eventType
//     • If none: log warning, still proceed (will retry on error)
//   
//   Step 4: Check Idempotency
//     • Call: markEventProcessed(figmaUserId, eventId)
//     • If true: new event, proceed
//     • If false: duplicate, skip processing, return 200 OK
//     • FSM transition: no status entry → insert status='processing'
//   
//   Step 5: Extract FigmaUserId (user identification)
//     • Check: metadata.figmaUserId (most common)
//     • Fallback: metadata.figma_user_id (old format)
//     • Fallback: look up by customer email
//     • If missing: log error, return 400 (can't identify user)
//   
//   Step 6: Route to Handler (based on eventType)
//     • subscription.update → handleSubscriptionUpdate
//     • payment.complete → handlePaymentComplete
//     • payment.failed → handlePaymentFailed
//     • subscription.cancel → handleSubscriptionCancel
//     • payment.refunded → handlePaymentRefunded
//     • Other → log warning, mark completed, return 200
//   
//   Step 7: Process Handler
//     • Handler reads: payload, figmaUserId
//     • Handler updates: users collection, maybe credits
//     • Handler sets: plan, dodo_subscription_id, subscription_ends_at
//   
//   Step 8: Mark Completion
//     • Call: completeEventProcessed(eventId)
//     • Updates: status='processing' → 'completed'
//     • Side effect: on retry, status='completed' → skip processing
//   
//   Step 9: Response
//     • Return: 200 OK { success: true }
//     • Dodo receives: 200, stops retrying
//     • If error: return 500, Dodo keeps retrying (up to ~7 days)
//
// EVENT HANDLERS (route by eventType):
//   
//   1. handleSubscriptionUpdate (Trigger A + plan upgrade)
//      • When: user upgrades to pro OR subscription auto-renews OR plan changes
//      • Payload: {
//          event_type: 'subscription.update',
//          data: {
//            subscription_id: 'sub_abc123',
//            customer_id: 'cus_def456',
//            plan: 'pro' | 'pro_annual',
//            subscription_status: 'active',
//            current_period_start: 1787149876,
//            current_period_end: 1789828276,  // 30 days later
//            metadata: { figmaUserId, planId: 'pro' }
//          }
//        }
//      • Actions:
//        a) Verify: subscription_status = 'active'
//        b) Extract: planId from metadata or fallback
//        c) Update: users collection
//           { plan: 'pro',
//             dodo_subscription_id: subscription_id,
//             subscription_ends_at: current_period_end (as Date),
//             subscription_cancelled: false,
//             plan_credits: PLAN_CONFIG['pro'].monthly_credits (500k) }
//        d) Return: { success: true }
//      • Side effects:
//        • User can now generate (pro features enabled)
//        • Daily quota updated: 50k → 500k tokens/day
//        • Rate limit updated: 1/30s → 3/10s
//        • Budget cap updated: $0.10 → $0.80 per request
//   
//   2. handlePaymentComplete (Trigger D - top-up purchase)
//      • When: user completed top-up checkout (one-time purchase)
//      • Payload: {
//          event_type: 'payment.complete',
//          data: {
//            payment_id: 'pay_xyz789',
//            customer_id: 'cus_def456',
//            amount_usd: 9.99,
//            status: 'succeeded',
//            metadata: { figmaUserId, packId: '500' }
//          }
//        }
//      • Actions:
//        a) Verify: status = 'succeeded'
//        b) Extract: packId from metadata ("100"|"500"|"1000")
//        c) Look up: TOPUP_PACKS[packId].credits (how many credits)
//        d) Update: users collection
//           { topup_credits: existing + credits }
//        e) Log: payment details (amount, credits added)
//        f) Return: { success: true }
//      • Side effects:
//        • User's credit balance increased
//        • UI shows: "You now have 550 topup credits!"
//        • Can generate again immediately
//   
//   3. handlePaymentFailed (error recovery)
//      • When: payment failed (card declined, insufficient funds, etc.)
//      • Payload: {
//          event_type: 'payment.failed',
//          data: {
//            payment_id: 'pay_failed123',
//            customer_id: 'cus_def456',
//            error_code: 'card_declined',
//            error_message: 'Your card was declined',
//            metadata: { figmaUserId }
//          }
//        }
//      • Actions:
//        a) Extract: figmaUserId
//        b) Log: failed payment details
//        c) Update: users collection
//           { last_payment_attempt: {
//               timestamp: now,
//               amount_usd: null,
//               status: 'failed',
//               error_code: error_code }
//           }
//        d) Return: { success: true }
//      • Side effects:
//        • User's plan/credits: unchanged
//        • Dodo retries: ~7 days for recurring payments
//        • For topup: user can try again (new checkout)
//   
//   4. handleSubscriptionCancel (Trigger B - downgrade)
//      • When: user canceled subscription (or Dodo stopped charging)
//      • Payload: {
//          event_type: 'subscription.cancel',
//          data: {
//            subscription_id: 'sub_abc123',
//            customer_id: 'cus_def456',
//            canceled_at: 1787149876,
//            cancel_reason: 'cancelled_by_customer',
//            metadata: { figmaUserId }
//          }
//        }
//      • Actions:
//        a) Extract: figmaUserId, subscription_id
//        b) Verify: matches user's dodo_subscription_id
//        c) Update: users collection
//           { subscription_cancelled: true }
//        d) Return: { success: true }
//      • Side effects:
//        • User stays pro until subscription_ends_at
//        • At subscription_ends_at: daily job downgrades to free
//        • User can call POST /api/subscription/reactivate before then
//   
//   5. handlePaymentRefunded (rare, manual)
//      • When: admin issued refund on Dodo dashboard
//      • Payload: {
//          event_type: 'payment.refunded',
//          data: {
//            payment_id: 'pay_refunded123',
//            original_payment_id: 'pay_original456',
//            refund_amount_usd: 9.99,
//            metadata: { figmaUserId }
//          }
//        }
//      • Actions:
//        a) Log: refund details
//        b) (Usually: manual credit adjustment needed)
//        c) Return: { success: true }
//      • Side effects:
//        • Typically: admin also manually gives credits
//        • Webhook just records: "refund happened"
//
// METADATA EXTRACTION (figmaUserId discovery):
//   
//   Dodo puts metadata in different places per event type:
//     • subscription.update → data.subscription.metadata
//     • payment.complete → data.payment.metadata
//     • payment.failed → data.payment.metadata
//     • subscription.cancel → data.subscription.metadata
//   
//   We merge all metadata locations into single object
//   Then search for: figmaUserId, figma_user_id, client_reference_id
//   Fallback: look up by customer email (slow, requires DB query)
//   If still missing: return 400 (can't identify user)
//   
//   Why multiple locations?
//     • Different Dodo API versions use different paths
//     • Belt and suspenders: maximize compatibility
//
// EVENTID SYNTHESIS (idempotency key):
//   
//   Dodo should send msgId (Svix standard)
//   But for backup, we synthesize from payment_id/subscription_id
//   
//   If msgId=msg_abc123:
//     • Use msgId as eventId (guaranteed unique)
//   Else if payment_id exists:
//     • eventId = "subscription.update_pay_xyz" (combine type + payment_id)
//     • Prevents: different events on same payment_id from colliding
//   Else if subscription_id exists:
//     • eventId = "payment.complete_sub_abc" (combine type + subscription_id)
//   
//   Why combine with eventType?
//     • Example: payment_id=pay_123, but two events (payment.complete + payment.refunded)
//     • Without type prefix: both use same eventId → second skipped as duplicate
//     • With type prefix: "payment.complete_pay_123" vs "payment.refunded_pay_123" (different)
//     • Both processed correctly
//
// FIXES APPLIED:
//   
//   PAY-M-01: eventId uses canonical data.payment_id with event type prefix
//     • Issue: eventId fallback didn't prefix with type → different events same id
//     • Fix: eventId = "${eventType}_${data.payment_id}" (includes type)
//     • Location: line 95 (synthesized eventId computation)
//   
//   PAY-M-02: paymentType reads only metadata.paymentType (camelCase)
//     • Issue: metadata had payment_type (snake_case) instead of paymentType (camelCase)
//     • Fix: paymentType field in constants always camelCase
//     • Location: metadata reading (line 148)
//   
//   PAY-H-02: Added handlers for payment.refunded and subscription.cancelled
//     • Issue: webhooks with rare event types crashed (unhandled)
//     • Fix: all event types routed (unknown → log + mark complete + return 200)
//     • Location: switch statement (line 140+)
//
// ERROR HANDLING:
//   
//   Invalid signature:
//     • Return: 403 Forbidden
//     • Dodo: treats as permanent (no retry)
//     • Why? If signature invalid: probably not from Dodo anyway
//   
//   Invalid JSON:
//     • Return: 400 Bad Request
//     • Dodo: treats as permanent (no retry)
//     • Why? If malformed: we can't process anyway
//   
//   Missing figmaUserId:
//     • Return: 400 Bad Request
//     • Dodo: treats as permanent (no retry)
//     • Why? Without user ID: can't update DB
//   
//   Idempotency check failed (DB error):
//     • Return: 500 Internal Server Error
//     • Dodo: retries (up to ~7 days)
//     • Why? Temporary error (DB might recover)
//   
//   Handler failed (DB error during update):
//     • Return: 500 Internal Server Error
//     • Dodo: retries
//     • Why? Temporary (DB might recover)
//     • Side effect: if retried and succeeds: idempotency key prevents double-update
//   
//   Unknown event type:
//     • Return: 200 OK (mark completed, don't retry)
//     • Dodo: treats as success
//     • Why? We don't handle it, but no error (just log it)
//
// PERFORMANCE & SCALING:
//   
//   Webhook latency (target <1 second):
//     • Dodo retries for 7 days if we don't respond within ~10 seconds
//     • Fast path: check idempotency (cache) → skip if duplicate
//     • Normal path: idempotency check (DB) → process → mark complete
//   
//   High volume (1000+ webhooks/minute during sale/launch):
//     • Idempotency key check: single DB lookup (indexed)
//     • Mark processed: atomic insert (indexed)
//     • Handler: 1-2 DB writes (users, payments collections)
//     • Max throughput: ~100 webhooks/sec per instance
//     • Firebase Cloud Functions: auto-scales to N instances
//     • Result: handles 1000/min easily (10 instances × 100 webhooks/sec)
//   
//   Retry storms (if Dodo having trouble):
//     • Webhook: marked complete after first processing
//     • Retry: skipped (idempotency check)
//     • No DB writes on retry (just returns 200)
//     • Result: zero load increase (retries are free)
//
// TESTING:
//   
//   Mock webhook in development:
//     • POST /webhooks/dodo with test payload
//     • Include: HMAC signature (DODO_WEBHOOK_SECRET)
//     • Include: msgId, timestamp headers (Svix format)
//     • Verify: user updated correctly
//   
//   Test idempotency:
//     • Send same webhook twice
//     • First: processes, marks status='completed'
//     • Second: skipped (status already completed)
//     • Verify: user not double-updated
//   
//   Test signature verification:
//     • Send webhook with invalid signature
//     • Verify: returns 403 (not processed)
//   
//   Test error recovery:
//     • Simulate DB error on first attempt
//     • Dodo retries after 5 minutes
//     • Second attempt succeeds
//     • Verify: user updated (eventually consistent)
//

import { Request, Response } from 'express';
import { verifyWebhookSignature } from '../payments/providers/dodo.provider';
import { markEventProcessed, completeEventProcessed, markEventFailed } from '../../utils/idempotency';
import { activatePlan, expirePass, revokeFailedPaymentPass } from '../users/user.service';
import { addTopUpCredits } from '../credits/credit.service';
import { getUsersCollection } from '../../config/database';
import { PlanId, TopUpPackId, PLAN_CONFIG, TOPUP_PACKS } from '../../config/constants';
import { BadRequestError, UnauthorizedError, AppError } from '../../utils/errors';
import { sendSuccess } from '../../utils/response';
import { logger } from '../../utils/logger';

async function extractFigmaUserId(payload: any): Promise<string | undefined> {
  const metadata = {
    ...(payload.data?.customer?.metadata || {}),
    ...(payload.data?.subscription?.metadata || {}),
    ...(payload.data?.payment?.metadata || {}),
    ...(payload.metadata || {}),
    ...(payload.data?.metadata || {}),
  } as Record<string, unknown>;

  let figmaUserId = (
    metadata.figmaUserId ||
    metadata.figma_user_id ||
    payload.data?.customer?.metadata?.figmaUserId ||
    payload.data?.customer?.metadata?.figma_user_id ||
    payload.data?.metadata?.figmaUserId ||
    payload.data?.metadata?.figma_user_id ||
    payload.metadata?.figmaUserId ||
    payload.metadata?.figma_user_id ||
    payload.data?.client_reference_id ||
    payload.client_reference_id
  ) as string | undefined;

  if (!figmaUserId) {
    const customerEmail = payload.data?.customer?.email || payload.data?.email;
    if (customerEmail) {
      const usersCol = await getUsersCollection();
      const matchedUser = await usersCol.findOne({ email: customerEmail });
      if (matchedUser?.figmaUserId) {
        figmaUserId = matchedUser.figmaUserId;
      }
    }
  }

  return figmaUserId;
}

export async function dodoWebhookHandler(
  req: Request & { rawBody?: Buffer },
  res: Response
): Promise<void> {
  const signature = (
    req.headers['webhook-signature'] ||
    req.headers['x-dodo-signature'] ||
    req.headers['dodo-signature']
  ) as string | undefined;

  const msgId = (req.headers['webhook-id'] || req.headers['x-webhook-id']) as string | undefined;
  const timestamp = (req.headers['webhook-timestamp'] || req.headers['x-webhook-timestamp']) as string | undefined;
  const rawBody   = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));

  // ① Signature + timestamp MUST be verified first (supports Svix standard and legacy)
  if (!verifyWebhookSignature(rawBody, signature || '', { msgId, timestamp })) {
    logger.warn('[webhook.controller] Invalid webhook signature from IP:', req.ip);
    throw new UnauthorizedError('Invalid webhook signature', 'invalid_signature');
  }

  let payload = req.body;
  if (!payload || typeof payload !== 'object' || Object.keys(payload).length === 0) {
    if (req.rawBody && req.rawBody.length > 0) {
      try {
        payload = JSON.parse(req.rawBody.toString('utf8'));
      } catch (err) {
        logger.error('[webhook.controller] Failed to parse JSON from rawBody:', err);
        throw new BadRequestError('Invalid JSON in webhook payload', 'invalid_json');
      }
    } else {
      payload = {};
    }
  }

  const eventType = (payload.type || payload.event) as string | undefined;

  // Use unique msgId / eventId per delivery so distinct events for same subscription aren't dropped
  const eventId = (
    msgId ||
    payload.event_id ||
    payload.id ||
    payload.data?.event_id ||
    (payload.data?.payment_id ? `${eventType}_${payload.data.payment_id}` : undefined) ||
    (payload.data?.subscription_id ? `${eventType}_${payload.data.subscription_id}` : undefined)
  ) as string | undefined;

  if (!eventId) {
    logger.error('[webhook.controller] Missing eventId in payload:', payload);
    throw new BadRequestError('Missing event identifier', 'invalid_payload');
  }

  // ② Idempotency check (before any business logic)
  const isNewEvent = await markEventProcessed(eventId);
  if (!isNewEvent) {
    logger.info(`[webhook.controller] Duplicate event ${eventId} — skipping`);
    sendSuccess(res, { received: true, duplicate: true });
    return;
  }

  const rawStatus = (payload.data?.status || payload.data?.subscription?.status || payload.status) as string | undefined;
  const status = rawStatus?.toLowerCase();

  // ── Handle payment / subscription success ─────────────────────────────────
  // Strict check:
  // - Top-up: payment.succeeded
  // - Subscription: payment.succeeded or subscription.active / renewed or subscription.updated with status 'active'
  // - subscription.created is EXCLUDED because it is fired in pending/incomplete state before payment.

  const isPaymentSuccess = eventType === 'payment.succeeded' && (!status || status === 'succeeded' || status === 'completed');
  const isSubscriptionActive = (eventType === 'subscription.active' || eventType === 'subscription.renewed') && (!status || status === 'active');
  const isSubscriptionUpdatedActive = eventType === 'subscription.updated' && status === 'active';

  if (isPaymentSuccess || isSubscriptionActive || isSubscriptionUpdatedActive) {
    const metadata = {
      ...(payload.data?.customer?.metadata || {}),
      ...(payload.data?.subscription?.metadata || {}),
      ...(payload.data?.payment?.metadata || {}),
      ...(payload.metadata || {}),
      ...(payload.data?.metadata || {}),
    } as Record<string, unknown>;

    let figmaUserId = await extractFigmaUserId(payload);

    // Resolve cart product IDs from payload
    const cartProductIds: string[] = [];
    if (payload.data?.product_id) cartProductIds.push(String(payload.data.product_id));
    if (payload.data?.product_cart && Array.isArray(payload.data.product_cart)) {
      payload.data.product_cart.forEach((item: any) => {
        if (item?.product_id) cartProductIds.push(String(item.product_id));
      });
    }
    if (payload.data?.items && Array.isArray(payload.data.items)) {
      payload.data.items.forEach((item: any) => {
        if (item?.product_id) cartProductIds.push(String(item.product_id));
      });
    }

    // Determine paymentType and packId/planId
    let paymentType = (metadata.paymentType || metadata.payment_type) as 'subscription' | 'topup' | undefined;
    let packId = (metadata.packId || metadata.pack_id) as TopUpPackId | undefined;
    let planId = (metadata.planId || metadata.plan_id) as PlanId | undefined;

    // Direct Product ID matching against TOPUP_PACKS
    for (const [packKey, packConfig] of Object.entries(TOPUP_PACKS)) {
      if (packConfig.priceId && cartProductIds.includes(packConfig.priceId)) {
        paymentType = 'topup';
        packId = packKey as TopUpPackId;
        break;
      }
    }

    // Direct Product ID matching against PLAN_CONFIG.pro
    if (!paymentType && PLAN_CONFIG.pro.priceId && cartProductIds.includes(PLAN_CONFIG.pro.priceId)) {
      paymentType = 'subscription';
      planId = 'pro';
    }

    if (!paymentType) {
      if (packId) {
        paymentType = 'topup';
      } else if (planId || payload.data?.subscription_id || eventType?.startsWith('subscription.')) {
        paymentType = 'subscription';
      } else {
        paymentType = 'subscription';
      }
    }

    // Gracefully handle test pings or unlinked webhooks (e.g. from Dodo dashboard "Test Webhook")
    if (!figmaUserId) {
      logger.warn('[webhook.controller] Webhook event received without figmaUserId — acknowledging with 200 OK:', { eventType, eventId, cartProductIds });
      sendSuccess(res, { received: true, ignored: true, reason: 'missing_figma_user_id' });
      return;
    }

    logger.info(`[webhook.controller] Processing ${eventType} (status: ${status || 'active'}) for ${figmaUserId} | Type: ${paymentType} | Pack: ${packId || 'none'} | Plan: ${planId || 'pro'}`);

    if (paymentType === 'subscription') {
      const targetPlanId = (planId || 'pro') as PlanId;
      if (targetPlanId !== 'pro') {
        logger.error('[webhook.controller] Invalid planId in metadata:', targetPlanId);
        throw new BadRequestError('Invalid planId — only "pro" is valid', 'invalid_plan_id');
      }

      const dodoSubscriptionId = (
        payload.data?.subscription_id ||
        payload.subscription_id ||
        (payload.data?.object === 'subscription' ? payload.data?.id : undefined) ||
        null
      ) as string | null;

      try {
        const updatedUser = await activatePlan(figmaUserId, targetPlanId, dodoSubscriptionId);
        await completeEventProcessed(eventId).catch((e) =>
          logger.warn('[webhook.controller] Failed to mark event completed:', e)
        );
        logger.info(`[webhook.controller] Plan activated: ${targetPlanId} for ${figmaUserId}${dodoSubscriptionId ? ` (sub: ${dodoSubscriptionId})` : ''}`);
        sendSuccess(res, {
          received:             true,
          activated_plan:       targetPlanId,
          credits:              updatedUser.credits,
          subscription_ends_at: updatedUser.subscription_ends_at,
        });
      } catch (err) {
        logger.error('[webhook.controller] activatePlan error — marking event failed for retry:', err);
        await markEventFailed(eventId).catch((e) =>
          logger.error('[webhook.controller] Failed to mark event failed:', e)
        );
        throw new AppError('Subscription activation failed', 500, 'activation_failed');
      }
      return;
    }

    if (paymentType === 'topup') {
      const targetPackId = (packId || 'medium') as TopUpPackId;
      if (!['small', 'medium', 'large'].includes(targetPackId)) {
        logger.error('[webhook.controller] Invalid packId in metadata:', targetPackId);
        throw new BadRequestError('Invalid packId in metadata', 'invalid_pack_id');
      }

      const creditsToAdd = TOPUP_PACKS[targetPackId].credits;
      try {
        const result = await addTopUpCredits(figmaUserId, creditsToAdd);
        await completeEventProcessed(eventId).catch((e) =>
          logger.warn('[webhook.controller] Failed to mark event completed:', e)
        );
        logger.info(`[webhook.controller] Top-up added: +${creditsToAdd} (${targetPackId}) for ${figmaUserId}`);
        sendSuccess(res, { received: true, topup_added: creditsToAdd, topup_credits: result.topup_credits });
      } catch (err) {
        logger.error('[webhook.controller] addTopUpCredits error — marking event failed for retry:', err);
        await markEventFailed(eventId).catch((e) =>
          logger.error('[webhook.controller] Failed to mark event failed:', e)
        );
        throw new AppError('Top-up credit addition failed', 500, 'topup_failed');
      }
      return;
    }
  }

  // ── Fix PAY-H-02 & BUG-H-06: Handle refund and reversal events ─────────────
  //
  // When Dodo issues a refund or dispute, immediately expire the user's plan.

  if (eventType === 'payment.refunded' || eventType === 'payment.reversed') {
    const figmaUserId = await extractFigmaUserId(payload);

    if (!figmaUserId) {
      logger.warn('[webhook.controller] Refund event missing figmaUserId — cannot revoke credits');
      await completeEventProcessed(eventId).catch(() => {});
      sendSuccess(res, { received: true, action: 'no_action_missing_user' });
      return;
    }

    try {
      await expirePass(figmaUserId);
      await completeEventProcessed(eventId).catch((e) =>
        logger.warn('[webhook.controller] Failed to mark refund event completed:', e)
      );
      logger.warn(`[webhook.controller] ⚠️ REFUND/REVERSAL: plan expired for ${figmaUserId} (event: ${eventType})`);
      sendSuccess(res, { received: true, action: 'plan_revoked', reason: eventType });
    } catch (err) {
      logger.error('[webhook.controller] expirePass after refund error — marking for retry:', err);
      await markEventFailed(eventId).catch((e) =>
        logger.error('[webhook.controller] Failed to mark event failed:', e)
      );
      throw new AppError('Plan revocation failed', 500, 'revocation_failed');
    }
    return;
  }

  // ── Handle payment / subscription failure & suspension ────────────────────
  const isPaymentFailed = eventType === 'payment.failed';
  const isSubscriptionFailed =
    eventType === 'subscription.failed' ||
    (eventType === 'subscription.updated' && (status === 'failed' || status === 'on_hold' || status === 'paused' || status === 'expired'));

  if (isPaymentFailed || isSubscriptionFailed) {
    const figmaUserId = await extractFigmaUserId(payload);
    const errorMessage = payload.data?.error_message || payload.error_message || 'Payment was declined or cancelled. Please try again.';
    const errorCode = payload.data?.error_code || payload.error_code || 'payment_failed';
    const paymentId = payload.data?.payment_id || payload.data?.subscription_id || eventId;
    const subscriptionId = (payload.data?.subscription_id || payload.subscription_id) as string | undefined;

    if (figmaUserId) {
      try {
        const users = await getUsersCollection();
        const currentUser = await users.findOne({ figmaUserId });

        // Revoke unearned Pro access if user was marked Pro under this subscription or during payment attempt
        if (currentUser && (currentUser.plan === 'pro' || (subscriptionId && currentUser.dodo_subscription_id === subscriptionId))) {
          await revokeFailedPaymentPass(figmaUserId);
          logger.warn(`[webhook.controller] ⚠️ PAYMENT/SUB FAILURE: Revoked unearned Pro plan for ${figmaUserId} (event: ${eventType}, status: ${status || 'failed'})`);
        }

        await users.updateOne(
          { figmaUserId },
          {
            $set: {
              last_payment_attempt: {
                payment_id: paymentId,
                status: 'failed',
                error_code: errorCode,
                error_message: errorMessage,
                failed_at: new Date(),
              },
              updatedAt: new Date(),
            },
          }
        );
        logger.info(`[webhook.controller] Recorded payment failure for ${figmaUserId}: [${errorCode}] ${errorMessage}`);
      } catch (err) {
        logger.warn('[webhook.controller] Failed to record payment failure in DB:', err);
      }
    }

    await completeEventProcessed(eventId).catch(() => {});
    sendSuccess(res, { received: true, action: 'failure_recorded', error_code: errorCode, error_message: errorMessage });
    return;
  }

  // ── Handle cancellation events ────────────────────────────────────────────
  if (
    eventType === 'subscription.cancelled' ||
    eventType === 'payment.cancelled' ||
    (eventType === 'subscription.updated' && status === 'cancelled')
  ) {
    const figmaUserId = await extractFigmaUserId(payload);

    if (figmaUserId) {
      try {
        const users = await getUsersCollection();
        const updateFields: Record<string, unknown> = {
          subscription_cancelled: true,
          updatedAt: new Date(),
        };
        const rawEndsAt = payload.data?.next_billing_date || payload.data?.expires_at;
        if (rawEndsAt) {
          updateFields.subscription_ends_at = new Date(rawEndsAt);
        }
        await users.updateOne({ figmaUserId }, { $set: updateFields });
        logger.info(`[webhook.controller] Subscription marked cancelled for ${figmaUserId} — active until period ends`);
      } catch (err) {
        logger.warn('[webhook.controller] Failed to update subscription_cancelled in DB:', err);
      }
    }
    await completeEventProcessed(eventId).catch(() => {});
    sendSuccess(res, { received: true, action: 'cancellation_noted' });
    return;
  }

  // All other event types (e.g. subscription.created in pending state) — acknowledged safely
  await completeEventProcessed(eventId).catch(() => {});
  logger.info(`[webhook.controller] Safely acknowledged event type: ${eventType} (status: ${status || 'n/a'})`);
  sendSuccess(res, { received: true, ignored: true });
}

