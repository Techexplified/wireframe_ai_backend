// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// ─── modules/payments/payment.types.ts — Payment & Checkout Types
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
//
// PURPOSE:
//   TypeScript interfaces for payment checkout flows
//   Covers: plan upgrade checkout, credit top-up checkout, Dodo integration
//
// CHECKOUT TYPES:
//   
//   InitCheckoutRequest:
//     • Client request to POST /api/checkout/init
//     • User wants to upgrade from free → pro plan
//   
//   TopUpCheckoutRequest:
//     • Client request to POST /api/checkout/topup
//     • User wants to buy additional credits (pro only)
//   
//   CheckoutResponse:
//     • Server response from both endpoints
//     • Contains Dodo checkout URL for client redirect
//
// INIT CHECKOUT (Plan Upgrade - Trigger C):
//   
//   InitCheckoutRequest:
//     • planId (PlanId: 'free' | 'pro', optional)
//       • Which plan to upgrade to
//       • If omitted: defaults to 'pro' (only option)
//       • 'free': no-op (user already free, nothing to upgrade)
//       • 'pro': standard checkout (redirect to Dodo)
//   
//   Workflow:
//     1. Free user sees "Upgrade to Pro" button in plugin
//     2. User clicks → POST /api/checkout/init { planId: 'pro' }
//     3. Server calls dodoProvider.createPlanCheckout(userId, 'pro')
//     4. Dodo API returns: { checkout_url, checkout_id, expires_in: 1800 }
//     5. Server returns: CheckoutResponse to client
//     6. Client's JavaScript: window.location.href = checkoutUrl
//     7. Browser redirects to Dodo checkout page
//     8. User enters credit card info in Dodo (secure, hosted by Dodo)
//     9. User clicks "Pay now"
//     10. Dodo processes payment
//     11. If successful: Dodo calls POST /webhooks/dodo { event_type: 'subscription.update' }
//     12. Server updates: user.plan = 'pro'
//     13. Browser redirects back to plugin (success page)
//     14. User now has pro plan and can use premium features
//   
//   CheckoutResponse for /init:
//     {
//       "checkoutUrl": "https://checkout.dodo.com/session/sess_123...",
//       "checkoutId": "sess_123",
//       "pack_info": undefined  // Not used for plan upgrades
//     }
//   
//   Error cases:
//     • User already pro → 409 Conflict ("Already on pro plan")
//     • Dodo API down → 502 Bad Gateway ("Checkout service unavailable")
//     • Checkout rate limit exceeded → 429 Too Many Requests
//
// TOP-UP CHECKOUT (Credit Purchase - Trigger D):
//   
//   TopUpCheckoutRequest:
//     • packId (TopUpPackId: '100' | '500' | '1000', optional)
//       • Which credit package to buy
//       • '100': 100 credits for $2.99
//       • '500': 500 credits for $9.99 (save 25%)
//       • '1000': 1000 credits for $19.99 (save 33%)
//       • If omitted: defaults to '500'
//     • Must be pro user (requireProMiddleware enforces)
//   
//   Workflow:
//     1. Pro user has low credits (e.g., 50 left)
//     2. User clicks "Buy More Credits" in plugin
//     3. Plugin shows 3 options: 100/$2.99, 500/$9.99, 1000/$19.99
//     4. User selects 500 credits
//     5. User clicks → POST /api/checkout/topup { packId: '500' }
//     6. Server calls dodoProvider.createTopUpCheckout(userId, packId='500')
//     7. Dodo API returns: { checkout_url, checkout_id }
//     8. Server returns: CheckoutResponse to client
//     9. Client redirects to Dodo checkout
//     10. User pays $9.99 (user's card stored in Dodo)
//     11. Dodo calls POST /webhooks/dodo { event_type: 'payment.complete', credits: 500 }
//     12. Server updates: user.topup_credits += 500
//     13. Browser redirects back to plugin
//     14. User can generate again (new credit balance: 550)
//   
//   CheckoutResponse for /topup:
//     {
//       "checkoutUrl": "https://checkout.dodo.com/session/sess_456...",
//       "checkoutId": "sess_456",
//       "pack_info": {
//         "credits": 500,
//         "price": "$9.99"
//       }
//     }
//   
//   Error cases:
//     • User not pro → 403 Forbidden ("Only pro users can top-up")
//     • Invalid packId → 400 Bad Request ("Pack must be 100, 500, or 1000")
//     • Dodo API down → 502 Bad Gateway
//     • Checkout rate limit exceeded → 429 Too Many Requests
//
// DODO PAYMENTS INTEGRATION:
//   
//   Dodo is external payment provider (not our system):
//     • Hosted checkout page (user enters card in Dodo's domain)
//     • PCI-DSS compliant (we don't handle credit card data)
//     • Subscription management (Dodo handles recurring billing)
//     • Webhook notifications (Dodo calls us when payment succeeds)
//   
//   Why Dodo instead of Stripe/Square?
//     • Dodo supports subscription auto-billing (monthly)
//     • Dodo has good regional coverage (supports many countries)
//     • Dodo has lower payment fees for SaaS (2.5% + $0.30)
//   
//   Checkout URL format:
//     • https://checkout.dodo.com/session/{checkout_id}
//     • Unique per request (prevents replay attacks)
//     • Expires after 30 minutes (client must complete payment within 30 min)
//     • After payment: Dodo redirects to success_url (configured in Dodo dashboard)
//   
//   Error handling:
//     • If Dodo API unavailable: we return 502, client sees error
//     • If user abandons checkout: checkout session expires, user can start over
//     • If payment fails: Dodo shows error page, user can retry
//     • If webhook fails to reach us: Dodo retries for 7 days (idempotent)
//
// WEBHOOK CONFIRMATION:
//   
//   After user completes Dodo checkout:
//   
//   subscription.update (plan upgrade):
//     • Dodo sends: { event_type: 'subscription.update', user_id, subscription_id, plan: 'pro' }
//     • Server: marks user as pro, stores dodo_subscription_id
//     • User now has pro features: higher credits, no rate limits
//   
//   payment.complete (topup):
//     • Dodo sends: { event_type: 'payment.complete', user_id, credits: 500 }
//     • Server: adds credits to user.topup_credits
//     • User can generate again
//   
//   payment.failed:
//     • Dodo sends: { event_type: 'payment.failed', user_id, error_code, card_last4 }
//     • Server: logs error, no plan change
//     • User's subscription/credits unchanged (still have old plan)
//     • Dodo retries auto-billing for ~7 days
//
// PRICING CONFIGURATION:
//   
//   In constants.ts:
//     • TOPUP_PACKS = [
//         { id: '100', credits: 100, price_usd: 2.99 },
//         { id: '500', credits: 500, price_usd: 9.99 },
//         { id: '1000', credits: 1000, price_usd: 19.99 }
//       ]
//     • PLAN_CONFIG.pro.monthly_credits = 500000 (plan credits per month)
//     • PLAN_CONFIG.pro.subscription_price_usd = 19.99 (monthly subscription fee)
//   
//   In Dodo dashboard:
//     • Plan upgrade product: $19.99/month recurring
//     • Topup 100 credits: $2.99 one-time
//     • Topup 500 credits: $9.99 one-time
//     • Topup 1000 credits: $19.99 one-time
//   
//   Pricing must match (constants.ts = Dodo products)
//   If mismatch: user charged wrong amount, trust issues
//   Solution: no manual price in response, fetch from Dodo
//
// CHECKOUT RATE LIMIT:
//   
//   Max 15 checkouts per 60 seconds per user (Fix NEW-H-02)
//   Prevents: accidental double-clicks, spam/abuse
//   Stored in: checkout_rate_limits collection (TTL=120s)
//   Returns: 429 Too Many Requests if exceeded
//
// EXAMPLE FLOW (complete topup journey):
//   
//   1. User has 30 topup credits left, wants to generate
//   2. User clicks "Generate" button
//   3. POST /api/features/generate/start
//      → Reserves 5 credits (from 30, now 25)
//      → Budget check passes
//      → Streaming generation starts
//   4. Generation completes in 2 minutes
//   5. After stream: actual cost = 4.8 credits (rounded to 5)
//      → User now has 25 topup credits
//   6. User realizes: "I'll run out soon, better buy more"
//   7. User clicks "Buy More Credits" button in plugin
//   8. Plugin shows: "100 credits for $2.99, 500 for $9.99, 1000 for $19.99"
//   9. User selects 500 credits (best value)
//   10. POST /api/checkout/topup { packId: '500' }
//       → dodoProvider.createTopUpCheckout(userId, '500')
//       → Dodo creates checkout session
//       → Returns: https://checkout.dodo.com/session/sess_abc123
//   11. Server returns CheckoutResponse:
//       {
//         checkoutUrl: "https://checkout.dodo.com/session/sess_abc123",
//         checkoutId: "sess_abc123",
//         pack_info: { credits: 500, price: "$9.99" }
//       }
//   12. Client receives response, JavaScript redirects:
//       window.location.href = checkoutUrl
//   13. Browser navigates to Dodo checkout page
//   14. Dodo checkout shows: "$9.99 for 500 credits"
//   15. User enters credit card (or uses saved card from previous purchase)
//   16. User clicks "Pay now"
//   17. Dodo processes payment (2-3 seconds)
//   18. If successful: Dodo calls POST /webhooks/dodo
//       {
//         eventId: "dodo_evt_xyz789",
//         event_type: "payment.complete",
//         user_id: "dodo_user_123",
//         credits: 500
//       }
//   19. webhook.controller processes:
//       • Verifies signature (DODO_WEBHOOK_SECRET)
//       • Checks idempotency (markEventProcessed)
//       • Updates: user.topup_credits += 500 (now 525)
//       • Marks event: completeEventProcessed
//       • Returns: 200 OK
//   20. Dodo receives 200 OK, stops retrying
//   21. Dodo redirects browser back to plugin (success page)
//   22. Plugin refreshes user state
//   23. User sees: "525 credits available!"
//   24. User can generate again
//

import { PlanId, TopUpPackId } from '../../config/constants';

export interface InitCheckoutRequest {
  planId?: PlanId;
}

export interface TopUpCheckoutRequest {
  packId?: TopUpPackId;
}

export interface CheckoutResponse {
  checkoutUrl: string;
  checkoutId: string;
  pack_info?: {
    credits: number;
    price: string;
  };
}
