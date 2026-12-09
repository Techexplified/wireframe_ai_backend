// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// ─── modules/credits/credit.types.ts — Credit Reservation & Refund Types
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════════
//
// PURPOSE:
//   TypeScript interfaces for credit system
//   Covers credit reservation (prevent double-charging) and refund mechanisms
//
// CREDIT SYSTEM OVERVIEW:
//   
//   Problem: AI generation consumes variable tokens
//     • Budget middleware estimates tokens (before API call)
//     • But actual tokens only known after generation completes
//     • If we deduct estimated credits upfront, might overcharge or undercharge
//   
//   Solution: Credit Reservation FSM
//     1. Reserve (deduct estimated amount) — prevents double-charging
//     2. Process (call OpenRouter, stream generation) — happens in background
//     3. Settle (update reservation with actual amount) — after stream completes
//     4. Refund (undo reservation if generation fails) — on error or client disconnect
//   
//   Why important?
//     • Prevents: user seeing "generation complete" then "insufficient credits" error
//     • Prevents: UI inconsistency (showing credits then revealing shortage)
//     • Prevents: double-charging if generation fails mid-stream
//
// CREDIT RESERVATION (CreditReservationResult):
//   
//   Returned by credit.controller.ts → reserveCredits() function
//   Called at START of /generate/start before calling OpenRouter
//   
//   Fields:
//   
//   success (boolean):
//     • true = reservation succeeded, credits deducted from balance
//     • false = reservation failed (insufficient credits, error, etc.)
//     • If false: entire generation should abort, return 402 or 403 to client
//   
//   creditsLeft (integer):
//     • User's remaining plan_credits after reservation
//     • Example: user had 100 plan credits, reserved 5 → creditsLeft=95
//     • Sent to client via HTTP header X-Credits-Left (for UI counter update)
//     • If creditsLeft reaches 0 after reserve: UI should disable generate button
//   
//   topup_creditsLeft (integer):
//     • User's remaining topup_credits after reservation
//     • These are purchased credits (never reset, permanent until used)
//     • Shown separately from plan_credits in UI
//     • Used for: user awareness ("You have 50 top-up credits")
//   
//   pool ('plan' | 'topup'):
//     • Which credit pool was charged for this reservation
//     • 'topup' = topup_credits were deducted (purchased credits)
//     • 'plan' = plan_credits were deducted (monthly credits)
//     • Shown in analytics ("User used more topup than plan")
//     • Used for: settlement (settle from same pool)
//   
//   reservationId (string, UUID):
//     • Unique identifier for this reservation
//     • Fix CREDIT-C-01: server-generated UUID (not client-supplied)
//     • Used to: authorize refunds (/generate/refund endpoint)
//     • Stored in credit_reservations collection
//     • Prevents: clients refunding arbitrary amounts ("refund me 1000 credits")
//     • Example: reservationId = "abc-123-def-456"
//   
//   Reservation Lifecycle:
//     1. Create: insert { reservationId, userId, amount, pool, status: 'reserved' } to DB
//     2. Deduct: update user.plan_credits or user.topup_credits (atomically with insert)
//     3. Client receives: reservationId in response header X-Reservation-Id
//     4. If /generate/start succeeds:
//        → ai.controller calls completeEventProcessed() in webhook
//        → Updates reservation.status = 'completed', reservation.actual_cost = tokens
//     5. If /generate/start fails mid-stream:
//        → Client calls /generate/refund with reservationId
//        → credit.controller looks up reservation by ID
//        → Verifies not already refunded (status='refunded')
//        → Adds back credits to user (using original amount)
//        → Updates status = 'refunded'
//     6. If refund expires (no action for 24 hours):
//        → Automatic cleanup job converts expired 'reserved' to 'abandoned'
//        → Credits NOT returned (client forgot to refund)
//        → Analytics: track abandoned reservations
//
// REFUND REQUEST (RefundRequest):
//   
//   Sent by client to /api/features/generate/refund endpoint
//   Used when: generation failed mid-stream and user wants credits back
//   
//   Fields:
//   
//   reservationId (string):
//     • The UUID returned in X-Reservation-Id header from /generate/start
//     • Example: "abc-123-def-456" (same as reservation.reservationId)
//     • ONLY field accepted (no cost, pool, etc.)
//     • Fix CREDIT-C-01: Server looks up amount from DB, not from client
//   
//   Fix CREDIT-C-01 Explanation:
//     
//     Before:
//       • Client sent: { reservationId, amount, pool }
//       • Problem: Client could lie ("refund me 1000 credits")
//       • Attacker flow: user=123 generates (reserves 5), calls refund with amount=1000
//       • Result: user gets +995 undeserved credits
//   
//     After:
//       • Client sent: { reservationId }
//       • Server looks up from DB: INSERT found (amount=5, pool='topup')
//       • Server refunds: add 5 back to user.topup_credits
//       • Attacker can't lie: server knows the truth
//   
//   Refund Validation:
//     1. Look up reservationId in credit_reservations collection
//     2. Verify: exists and belongs to current user
//     3. Verify: status is 'reserved' (not already refunded, completed, or failed)
//     4. Verify: created within last 24 hours (prevent late refunds)
//     5. Extract: amount, pool, user_id, original_credits_balance
//     6. Perform refund: user.topup_credits += amount (or plan_credits)
//     7. Mark: reservation.status = 'refunded', reservation.refunded_at = now
//     8. Return: { success: true, credits_restored, credits_left }
//   
//   Refund Error Cases:
//     • Reservation not found → 404 Not Found
//     • Already refunded → 409 Conflict ("Already refunded")
//     • Already completed → 409 Conflict ("Generation succeeded, can't refund")
//     • Expired (>24h old) → 410 Gone ("Refund window expired")
//     • Database error → 500 Internal
//
// DATABASE SCHEMA (credit_reservations collection):
//   
//   Document:
//     {
//       _id: ObjectId,
//       reservationId: "abc-123-def-456",  // UUID, unique index
//       firebaseUid: "user_123",
//       figmaUserId: "figma_user_456",
//       amount: 5,                          // Credits reserved
//       pool: "topup" | "plan",           // Which pool
//       status: "reserved" | "completed" | "refunded" | "failed" | "abandoned",
//       original_balance: 100,              // User's balance before reserve
//       actual_cost: 4.8,                   // Filled by settlement (after generation)
//       refunded_at: ISODate(...),          // When refund happened
//       generationId: "gen_123",           // Linked to which generation
//       createdAt: ISODate("2024-01-15T12:34:56Z"),
//       updatedAt: ISODate("2024-01-15T12:34:57Z")
//     }
//   
//   Indexes:
//     • Unique index on reservationId (prevent duplicates)
//     • Index on firebaseUid (lookup user's reservations)
//     • Index on status (query reserved vs. completed)
//     • Index on createdAt (find expired reservations)
//     • TTL index on createdAt → auto-delete after 30 days
//
// FLOW EXAMPLE (complete credit cycle):
//   
//   1. User clicks Generate button
//      • Client calls POST /api/features/generate/start
//      • Budget middleware: score=6, tokenBudget=1800, cost_estimate=0.08
//   
//   2. ai.controller reserves credits:
//      • Calls credit.controller.reserveCredits(amount=5, pool='topup')
//      • DB inserts: { reservationId: 'xyz-789', firebaseUid, amount: 5, status: 'reserved' }
//      • DB updates: user.topup_credits -= 5 (atomic transaction)
//      • Returns: { success: true, creditsLeft: 45, reservationId: 'xyz-789' }
//   
//   3. ai.controller returns to client:
//      • HTTP 200 OK
//      • X-Reservation-Id: xyz-789 (client saves this)
//      • X-Credits-Left: 45 (UI updates counter)
//      • Content-Type: text/event-stream
//      • Begins streaming HTML chunks
//   
//   4a. SUCCESS PATH: Generation completes
//      • ai.telemetry.ts calculates: actual_tokens=1234
//      • Settlement: actual_cost = 1.23 credits
//      • ai.controller calls: completeEventProcessed(reservationId)
//      • DB updates: reservation.status='completed', reservation.actual_cost=1.23
//      • No further action: credits remain deducted (1.23)
//      • Client receives: final SSE event with complete HTML
//   
//   4b. ERROR PATH: Generation fails mid-stream
//      • OpenRouter returns error or stream cuts off
//      • ai.controller throws error
//      • error.middleware returns 500 to client
//      • Client receives: partial HTML + error
//      • Client calls: POST /api/features/generate/refund { reservationId: 'xyz-789' }
//      • credit.controller processes refund:
//        → Looks up reservation by ID
//        → Verifies status='reserved', not yet completed/refunded
//        → Adds 5 back to user.topup_credits
//        → Updates reservation.status='refunded'
//      • Client receives: { success: true, credits_restored: 5, creditsLeft: 50 }
//      • User back to 50 topup credits (as if reservation never happened)
//   
//   4c. INCOMPLETE PATH: Client closes browser mid-stream
//      • Stream cut off, reservation still status='reserved'
//      • User has 45 topup credits (5 reserved, frozen)
//      • After 24 hours: cleanup job marks as 'abandoned'
//      • User loses those 5 credits (no refund window anymore)
//      • Analytics: count abandoned = lost revenue opportunity
//
// SETTLEMENT vs. REFUND:
//   
//   Settlement (completeEventProcessed):
//     • Called after successful generation
//     • Updates reservation.status = 'completed'
//     • Updates reservation.actual_cost = real tokens used
//     • Credits stay deducted (user consumed them)
//   
//   Refund (via /generate/refund endpoint):
//     • Called after failed generation
//     • Updates reservation.status = 'refunded'
//     • Adds credits back to user's balance
//     • Happens within 24-hour window
//
// ATOMIC OPERATIONS:
//   
//   Reserve must be atomic (prevent race conditions):
//     • Check: user.topup_credits >= amount
//     • Deduct: user.topup_credits -= amount
//     • Insert: reservation document
//     • All in one transaction (MongoDB session)
//     • If any step fails: entire operation rolled back
//   
//   Refund must be atomic:
//     • Read: reservation by ID
//     • Verify: not already refunded, not too old
//     • Add back: user credits += amount
//     • Update: reservation.status = 'refunded'
//     • All in one transaction
//   
//   Why? Prevent:
//     • User reserved 5, server crashes before deducting → user not charged
//     • User refunds, server crashes before adding back → credits lost
//     • Two refunds processed for same reservation → double-refund
//

export interface CreditReservationResult {
  success:           boolean;
  creditsLeft:       number;
  topup_creditsLeft: number;
  pool:              'plan' | 'topup' | 'deferred';
  reservationId:     string;   // Fix CREDIT-C-01: UUID used to authorize confirm/release/refund
  held?:             boolean;  // True when using deferred hold-and-commit settlement
}

// Fix CREDIT-C-01: Refund/confirm/release only accept reservationId.
// Server looks up the authoritative cost and pool from the reservation doc.
export interface RefundRequest {
  reservationId: string;
}

export interface ConfirmRequest {
  reservationId: string;
}

export interface ReleaseRequest {
  reservationId: string;
}
