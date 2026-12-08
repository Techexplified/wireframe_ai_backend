// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// ─── modules/payments/providers/dodo.provider.ts — Dodo Payments API Integration
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
//
// PURPOSE:
//   Wraps Dodo Payments API for checkout creation, subscription management, and webhook verification
//   Responsible for: delegating payment processing to Dodo (external provider)
//   NOT responsible for: database updates (done by webhook.controller)
//
// WHY DODO PAYMENTS?
//   
//   Alternatives considered:
//     • Stripe: strong, but designed for US/EU (not global)
//     • Square: good regional coverage, but payment fees higher
//     • Adyen: global reach, but complex integration
//   
//   Dodo chosen for:
//     • Global coverage (supported in 180+ countries)
//     • Subscription support (auto-billing, renewal)
//     • Low payment fees (2.5% + $0.30)
//     • Simpler integration (webhook verification straightforward)
//     • Test/Live environment support (DODO_ENV=test|live)
//
// API ENVIRONMENT CONFIGURATION:
//   
//   Test environment:
//     • DODO_ENV=test or undefined (default)
//     • Base URL: https://test.dodopayments.com
//     • API Key: DODO_API_KEY (test key from Dodo dashboard)
//     • Webhook Secret: DODO_WEBHOOK_SECRET (test secret)
//     • Cards to use: 4242 4242 4242 4242 (test success)
//     • Used for: development, staging, manual testing
//   
//   Live environment:
//     • DODO_ENV=live
//     • Base URL: https://live.dodopayments.com
//     • API Key: DODO_API_KEY (live key from Dodo dashboard)
//     • Webhook Secret: DODO_WEBHOOK_SECRET (live secret)
//     • Cards: real user credit cards
//     • Used for: production (real payments)
//   
//   Configuration in Firebase Cloud Functions:
//     • Set environment variables in firebase.json or via Firebase CLI
//     • gcloud functions deploy --set-env-vars DODO_ENV=live,DODO_API_KEY=key_...
//     • Secrets stored in Secrets Manager (not in code)
//
// DODO API STRUCTURE:
//   
//   Product IDs (Dodo dashboard configuration):
//     • Each plan / top-up pack has a productId in Dodo
//     • Example: PLAN_CONFIG.pro.priceId = 'prod_pro_monthly_19_99'
//     • Example: TOPUP_PACKS['500'].priceId = 'prod_topup_500_9_99'
//     • Store productIds in constants.ts (NOT in code, in env or constants)
//   
//   Checkout Flow:
//     1. Server calls: POST /checkouts with product_cart + metadata
//     2. Dodo creates: temporary checkout session
//     3. Returns: { checkout_url, session_id }
//     4. Client redirects: browser to checkout_url
//     5. User enters card: on Dodo's hosted checkout page (PCI-DSS compliant)
//     6. Dodo processes: payment authorization
//     7. Dodo redirects: back to success_url (configured in Dodo dashboard)
//     8. Dodo calls: POST /webhooks/dodo with payment/subscription event
//   
//   Subscription Management:
//     • After subscription.update webhook: Dodo stores subscription_id
//     • Server stores: user.dodo_subscription_id
//     • To cancel: PATCH /subscriptions/{subscriptionId} { cancel_at_next_billing_date: true }
//     • To reactivate: PATCH /subscriptions/{subscriptionId} { cancel_at_next_billing_date: false }
//     • Cancel takes effect: at end of current billing period (user gets full access until then)
//
// CHECKOUT CREATION (Two types):
//   
//   Type 1: Plan Upgrade (Trigger C)
//     • User clicks "Upgrade to Pro" in plugin
//     • POST /api/checkout/init called
//     • payment.controller calls: createPlanCheckout(figmaUserId, 'pro')
//     • This function:
//       1. Looks up: PLAN_CONFIG['pro'].priceId
//       2. Calls: Dodo POST /checkouts
//       3. Stores metadata:
//          { figmaUserId, planId: 'pro', paymentType: 'subscription',
//            existing_topup_credits: 50, existing_days_left: 0 }
//       4. Returns: { checkoutUrl, checkoutId }
//     • Client receives checkoutUrl, redirects browser
//     • User pays on Dodo checkout
//     • Dodo sends webhook: { event_type: 'subscription.update', subscription_id: '...', ... }
//     • webhook.controller processes: updates user.plan, user.dodo_subscription_id
//   
//   Type 2: Top-up Credits (Trigger D)
//     • User clicks "Buy More Credits" in plugin
//     • Selects package: 100/500/1000 credits
//     • POST /api/checkout/topup { packId: '500' } called
//     • payment.controller calls: createTopUpCheckout(figmaUserId, '500')
//     • This function:
//       1. Looks up: TOPUP_PACKS['500'].priceId
//       2. Calls: Dodo POST /checkouts
//       3. Stores metadata:
//          { figmaUserId, packId: '500', paymentType: 'topup' }
//       4. Returns: { checkoutUrl, checkoutId }
//     • Client receives checkoutUrl, redirects browser
//     • User pays on Dodo checkout (uses saved card if available)
//     • Dodo sends webhook: { event_type: 'payment.complete', credits: 500, ... }
//     • webhook.controller processes: updates user.topup_credits
//   
//   Metadata Fields:
//     • figmaUserId (required): Used by webhook to identify user
//     • planId / packId: Indicates which product was purchased
//     • paymentType: 'subscription' or 'topup' (webhook uses this)
//     • existing_topup_credits: snapshot of user's topup balance before purchase
//     • existing_days_left: snapshot of user's subscription days before upgrade
//     • Purpose: webhook has full context (doesn't need to query DB again)
//
// SUBSCRIPTION CANCELLATION (Trigger B - partial):
//   
//   User clicks "Cancel Plan" in plugin
//   POST /api/subscription/cancel called
//   subscription.controller calls: dodoProvider.cancelSubscription(user.dodo_subscription_id)
//   This function:
//     1. Calls: Dodo PATCH /subscriptions/{subscriptionId}
//     2. Sets: cancel_at_next_billing_date = true
//     3. Reason: 'cancelled_by_customer'
//     4. Returns: updated subscription object
//   
//   Result:
//     • Dodo marks subscription as "cancel scheduled"
//     • At end of billing period: Dodo stops charging
//     • Dodo sends: subscription.cancel webhook
//     • webhook.controller updates: user.subscription_cancelled = true
//     • User keeps pro access until subscription_ends_at (end of period)
//     • After subscription_ends_at: daily cleanup job downgrades to free
//   
//   Why not cancel immediately?
//     • Dodo & industry standard: user keeps access through end of period
//     • User feels: "I paid for this month, should get the month"
//     • Prevents: refund disputes ("I canceled, why can't I use it?")
//
// SUBSCRIPTION REACTIVATION (Trigger B - partial):
//   
//   User canceled on Feb 1, still pro until Feb 15
//   User clicks "Reactivate Plan" before Feb 15
//   POST /api/subscription/reactivate called
//   subscription.controller calls: dodoProvider.reactivateSubscription(user.dodo_subscription_id)
//   This function:
//     1. Calls: Dodo PATCH /subscriptions/{subscriptionId}
//     2. Sets: cancel_at_next_billing_date = false
//     3. Returns: updated subscription object
//   
//   Result:
//     • Dodo removes "cancel scheduled" flag
//     • At Feb 15 (end of period): Dodo auto-renews (instead of canceling)
//     • Dodo sends: subscription.update webhook (with new subscription_ends_at)
//     • webhook.controller updates: user.subscription_cancelled = false
//     • Subscription continues indefinitely (until user cancels again)
//
// WEBHOOK SIGNATURE VERIFICATION (SEC-C-01):
//   
//   Problem: Webhooks are HTTP POST from Dodo to our server
//     • Anyone could POST to /webhooks/dodo
//     • Could fake payment.complete event ("User paid! Give credits!")
//     • Could steal other users' credits
//   
//   Solution: HMAC signature verification
//     • Dodo sends: Authorization header with HMAC-SHA256 signature
//     • Signature computed: HMAC-SHA256(request_body, DODO_WEBHOOK_SECRET)
//     • Server verifies: compute same HMAC, compare with header
//     • Only passes if: signatures match (webhook really came from Dodo)
//   
//   Signature Formats (we support both):
//     
//     Format A: Svix standard (Dodo's preference)
//       • Headers:
//         - webhook-id: msg_abc123
//         - webhook-timestamp: 1787149876 (Unix timestamp)
//         - webhook-signature: v1,base64_sig1 v1,base64_sig2 ...
//       • Signature computation: HMAC-SHA256('msg_abc123.1787149876.{raw_body}', secret)
//       • Multiple signatures: for key rotation (server supports old+new key)
//     
//     Format B: Legacy Dodo format
//       • Header: Authorization-Signature: t=1787149876,v1=hex_sig
//       • Signature computation: HMAC-SHA256('1787149876.{raw_body}', secret)
//       • Fallback: if Format A not detected, try Format B
//   
//   Replay Attack Prevention:
//     • Webhook timestamp checked: must be within 300 seconds (5 minutes)
//     • If older: reject ("this webhook is from 10 minutes ago, probably replayed")
//     • Why 300s? Allows for clock skew between Dodo and our servers
//   
//   Implementation Flow (verifyWebhookSignature):
//     1. Check: DODO_WEBHOOK_SECRET env var exists (fail-closed)
//     2. Check: signatureHeader provided (fail-closed)
//     3. Determine: Svix format (v1,) or legacy format (t=)
//     4. Extract: timestamp (replay check)
//     5. Compute: expected HMAC-SHA256 signature
//     6. Compare: timingSafeEqual (constant-time, prevents timing attacks)
//     7. Return: true if match, false otherwise
//   
//   Used by: webhook.routes.ts before processing event
//     • If verification fails: return 403 Forbidden
//     • If verification succeeds: process event (update DB, return 200)
//
// TIMING ATTACK PREVENTION (crypto.timingSafeEqual):
//   
//   Simple comparison: sig1 === sig2
//     • If sig1[0] !== sig2[0]: returns false immediately (0 ms)
//     • If match on [0] but fail on [1]: returns false (1ms more)
//     • Attacker times comparison: "Failed at byte 5? Let me adjust byte 5..."
//     • Result: attacker can forge signatures byte-by-byte (very slow, but possible)
//   
//   Timing-safe comparison: crypto.timingSafeEqual
//     • Always compares all bytes (even if early mismatch)
//     • Always takes ~same time (whether sig matches or not)
//     • Attacker can't use timing to guess bytes
//     • Result: safer against timing attacks
//   
//   Why bother? These attacks are exotic (require precise timing on network)
//   But security best practice: use timingSafeEqual for HMACs
//
// AXIOSClient Configuration:
//   
//   baseURL: DODO_BASE_URL (test or live)
//   headers:
//     • Authorization: Bearer {DODO_API_KEY}
//     • Content-Type: application/json
//   timeout: 25000 ms (25 seconds)
//   
//   Why 25s? (vs. Firebase Cloud Functions default 5 min)
//     • Dodo API usually responds in <5 seconds
//     • 25s allows for network latency, processing delays
//     • If Dodo slower than 25s: timeout, error returned, client sees 502
//   
//   Error Handling:
//     • If Dodo down: axios throws AxiosError
//     • Caught by: payment.controller try-catch
//     • Returned to client: 502 Bad Gateway ("Checkout service unavailable")
//     • Credits: not reserved (error before reservation)
//
// PRODUCT IDMISMATCH (critical bug):
//   
//   If PLAN_CONFIG.pro.priceId not configured:
//     • createPlanCheckout throws: "Dodo product ID not configured"
//     • Firebase Cloud Functions error log shows exception
//     • Client sees: 500 Internal Server Error
//     • Credits: not reserved (error before reservation)
//   
//   Prevention:
//     • constants.ts must list all priceIds (from Dodo dashboard)
//     • startup.validation.ts should verify priceIds are set (if not, fail-closed)
//     • Test environment: verify priceIds point to test products
//     • Live environment: verify priceIds point to live products
//
// CIRCUIT BREAKER (not implemented, but recommended):
//   
//   If Dodo API is experiencing issues:
//     • We could implement: circuit breaker pattern
//     • After N consecutive failures: stop calling Dodo
//     • Return: 503 Service Unavailable (instead of 502)
//     • Allow time: for Dodo to recover
//     • Retry: after exponential backoff
//   
//   Currently: each call independent (no circuit breaker)
//   If Dodo down: every checkout attempt fails
//   Better: after 5 failures, disable checkouts temporarily (return 503)
//
// TESTING:
//   
//   Test environment setup:
//     • firebase.json: set DODO_ENV=test
//     • constants.ts: point to test product IDs (from Dodo dashboard)
//     • Test card: 4242 4242 4242 4242 (always succeeds)
//     • Verify: checkouts work, webhooks signed correctly
//   
//   Production setup:
//     • firebase.json: set DODO_ENV=live
//     • constants.ts: point to live product IDs (from Dodo dashboard)
//     • Real cards: users enter their real credit cards
//     • Monitor: Dodo dashboard for payment activity
//

import axios from 'axios';
import * as crypto from 'crypto';
import { PlanId, TopUpPackId, PLAN_CONFIG, TOPUP_PACKS } from '../../../config/constants';

const DODO_API_KEY     = process.env.DODO_API_KEY     || '';
const DODO_ENV         = process.env.DODO_ENV         || 'test';
const DODO_BASE_URL    = DODO_ENV === 'live'
  ? 'https://live.dodopayments.com'
  : 'https://test.dodopayments.com';

const dodoClient = axios.create({
  baseURL: DODO_BASE_URL,
  headers: {
    Authorization:  `Bearer ${DODO_API_KEY}`,
    'Content-Type': 'application/json',
  },
  timeout: 25000,
});

// ─── Types ────────────────────────────────────────────────────────────────────

export interface CheckoutResult {
  checkoutUrl: string;
  checkoutId: string;
}

// ─── createPlanCheckout — Trigger C ──────────────────────────────────────────
//
// Creates a checkout session for a plan via Dodo Payments.
// Stores figmaUserId + planId + snapshot data in metadata for webhook processing.

export async function createPlanCheckout(
  figmaUserId: string,
  planId: PlanId,
  existingTopupCredits: number,
  existingDaysLeft: number
): Promise<CheckoutResult> {
  const config = PLAN_CONFIG[planId];

  if (!config.priceId) {
    throw new Error(`Dodo product ID not configured for plan: ${planId}`);
  }

  const response = await dodoClient.post('/checkouts', {
    product_cart: [
      {
        product_id: config.priceId,
        quantity:   1,
      },
    ],
    metadata: {
      figmaUserId,
      planId,
      paymentType:            'subscription',  // canonical field (webhook reads this)
      existing_topup_credits: String(existingTopupCredits),
      existing_days_left:     String(existingDaysLeft),
    },
  });

  return {
    checkoutUrl: response.data.checkout_url || response.data.url,
    checkoutId:  response.data.session_id  || response.data.id || '',
  };
}

// ─── createTopUpCheckout — Trigger D ─────────────────────────────────────────
//
// Creates a checkout session for a credit top-up pack.

export async function createTopUpCheckout(
  figmaUserId: string,
  packId: TopUpPackId
): Promise<CheckoutResult> {
  const pack = TOPUP_PACKS[packId];

  if (!pack.priceId) {
    throw new Error(`Dodo product ID not configured for top-up pack: ${packId}`);
  }

  const response = await dodoClient.post('/checkouts', {
    product_cart: [
      {
        product_id: pack.priceId,
        quantity:   1,
      },
    ],
    metadata: {
      figmaUserId,
      packId,
      paymentType: 'topup',  // canonical field (webhook reads this)
    },
  });

  return {
    checkoutUrl: response.data.checkout_url || response.data.url,
    checkoutId:  response.data.session_id  || response.data.id || '',
  };
}

// ─── cancelSubscription ──────────────────────────────────────────────────────
//
// Schedules cancellation at the end of the current billing period via Dodo API.
// Subscription stays active until next billing date.

export async function cancelSubscription(subscriptionId: string): Promise<unknown> {
  const response = await dodoClient.patch(`/subscriptions/${subscriptionId}`, {
    cancel_at_next_billing_date: true,
    cancel_reason: 'cancelled_by_customer',
  });
  return response.data;
}

// ─── reactivateSubscription ──────────────────────────────────────────────────
//
// Un-cancels a subscription that was scheduled to cancel at next billing date.
// Restores auto-renewal for the next cycle.

export async function reactivateSubscription(subscriptionId: string): Promise<unknown> {
  const response = await dodoClient.patch(`/subscriptions/${subscriptionId}`, {
    cancel_at_next_billing_date: false,
  });
  return response.data;
}

export interface WebhookSignatureMeta {
  msgId?: string;
  timestamp?: string;
}

export function verifyWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string,
  meta?: WebhookSignatureMeta
): boolean {
  const secret = process.env.DODO_WEBHOOK_SECRET;
  if (!secret) {
    console.error(
      '[dodo.provider] DODO_WEBHOOK_SECRET is not set. All webhook requests will be rejected.'
    );
    return false;
  }

  if (!signatureHeader) return false;

  const rawBodyStr = rawBody.toString('utf8');

  // Case A: Standard Webhook (Svix format used by Dodo Payments)
  // Headers:
  //   webhook-id: msg_...
  //   webhook-timestamp: 1787149876
  //   webhook-signature: v1,Base64...
  if (signatureHeader.startsWith('v1,') || meta?.msgId) {
    const timestamp = meta?.timestamp;
    const msgId = meta?.msgId;

    if (timestamp) {
      const REPLAY_WINDOW_SECONDS = 300;
      const webhookTime = parseInt(timestamp, 10);
      const nowSeconds  = Math.floor(Date.now() / 1000);
      if (!isNaN(webhookTime) && Math.abs(nowSeconds - webhookTime) > REPLAY_WINDOW_SECONDS) {
        console.warn(
          `[dodo.provider] Webhook timestamp rejected — age: ${nowSeconds - webhookTime}s (max: ${REPLAY_WINDOW_SECONDS}s)`
        );
        return false;
      }
    }

    const secretBytes = secret.startsWith('whsec_')
      ? Buffer.from(secret.slice(6), 'base64')
      : Buffer.from(secret, 'utf8');

    const signatures = signatureHeader
      .split(' ')
      .filter((s) => s.startsWith('v1,'))
      .map((s) => s.slice(3));

    if (msgId && timestamp) {
      const toSign = `${msgId}.${timestamp}.${rawBodyStr}`;
      const expectedSig = crypto
        .createHmac('sha256', secretBytes)
        .update(toSign)
        .digest('base64');

      for (const sig of signatures) {
        try {
          if (crypto.timingSafeEqual(Buffer.from(sig, 'base64'), Buffer.from(expectedSig, 'base64'))) {
            return true;
          }
        } catch {}
      }
    }
  }

  // Case B: Legacy / direct Dodo-Signature header: "t=1234567890,v1=abc123..."
  const parts = signatureHeader.split(',').reduce<Record<string, string>>((acc, part) => {
    const [key, val] = part.split('=');
    if (key && val) acc[key.trim()] = val.trim();
    return acc;
  }, {});

  const timestamp   = parts['t'] || meta?.timestamp;
  const receivedSig = parts['v1'] || (signatureHeader.startsWith('v1,') ? signatureHeader.slice(3) : signatureHeader);

  if (!timestamp || !receivedSig) return false;

  const REPLAY_WINDOW_SECONDS = 300;
  const webhookTime = parseInt(timestamp, 10);
  const nowSeconds  = Math.floor(Date.now() / 1000);
  if (isNaN(webhookTime) || Math.abs(nowSeconds - webhookTime) > REPLAY_WINDOW_SECONDS) {
    console.warn(
      `[dodo.provider] Webhook timestamp rejected — age: ${nowSeconds - webhookTime}s (max: ${REPLAY_WINDOW_SECONDS}s)`
    );
    return false;
  }

  const signedPayload = `${timestamp}.${rawBodyStr}`;

  // Check hex
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(signedPayload)
    .digest('hex');

  try {
    if (crypto.timingSafeEqual(Buffer.from(receivedSig, 'hex'), Buffer.from(expectedHex, 'hex'))) {
      return true;
    }
  } catch {}

  // Check base64
  const expectedB64 = crypto
    .createHmac('sha256', secret)
    .update(signedPayload)
    .digest('base64');

  try {
    if (crypto.timingSafeEqual(Buffer.from(receivedSig, 'base64'), Buffer.from(expectedB64, 'base64'))) {
      return true;
    }
  } catch {}

  return false;
}
