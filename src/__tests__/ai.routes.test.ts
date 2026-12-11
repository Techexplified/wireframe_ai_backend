// ─── __tests__/ai.routes.test.ts ──────────────────────────────────────────────
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startGenerationHandler, generateImageHandler } from '../modules/ai/ai.controller';
import { ForbiddenError, BadRequestError } from '../utils/errors';
import { PlanState } from '../modules/users/user.types';

function createMockResponse() {
  let statusCode = 200;
  let body: any = null;
  const res: any = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(data: any) {
      body = data;
      return res;
    },
  };
  return {
    res,
    getStatusCode: () => statusCode,
    getBody: () => body,
  };
}

describe('AI Controller & Wireframe Generation Route Logic', () => {
  describe('POST /api/features/generate/start', () => {
    it('throws ForbiddenError (403) when user has 0 credits and inactive plan', async () => {
      const planState: PlanState = {
        plan: 'free',
        isActive: false,
        credits: 0,
        topup_credits: 0,
        days_left: 0,
        subscription_ends_at: null,
        subscription_cancelled: false,
        dodo_subscription_id: null,
      };

      const req: any = {
        body: { prompt: 'SaaS analytics dashboard' },
        planState,
        figmaUserId: 'usr_free_0cred',
      };
      const { res } = createMockResponse();

      await assert.rejects(
        async () => {
          await startGenerationHandler(req, res);
        },
        (err: any) => {
          assert.ok(err instanceof ForbiddenError);
          assert.strictEqual(err.errorCode, 'plan_required');
          assert.strictEqual(err.statusCode, 403);
          return true;
        }
      );
    });

    it('allows inactive/expired user with topup_credits > 0 past plan_required guard (reaches validation)', async () => {
      const planState: PlanState = {
        plan: 'free',
        isActive: false,
        credits: 0,
        topup_credits: 5,
        days_left: 0,
        subscription_ends_at: null,
        subscription_cancelled: false,
        dodo_subscription_id: null,
      };

      const req: any = {
        body: { prompt: '   ' },
        planState,
        figmaUserId: 'usr_expired_topup',
      };
      const { res } = createMockResponse();

      await assert.rejects(
        async () => {
          await startGenerationHandler(req, res);
        },
        (err: any) => {
          assert.ok(err instanceof BadRequestError);
          assert.strictEqual(err.errorCode, 'invalid_request');
          return true;
        }
      );
    });

    it('throws ForbiddenError (403) when user has fewer credits than required model cost', async () => {
      const planState: PlanState = {
        plan: 'pro',
        isActive: true,
        credits: 1,
        topup_credits: 0,
        days_left: 14,
        subscription_ends_at: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
        subscription_cancelled: false,
        dodo_subscription_id: 'sub_123',
      };

      // gemini-3-7 costs 2 credits
      const req: any = {
        body: { prompt: 'E-commerce checkout flow', model: 'gemini-3-7' },
        planState,
        figmaUserId: 'usr_pro_lowcred',
      };
      const { res } = createMockResponse();

      await assert.rejects(
        async () => {
          await startGenerationHandler(req, res);
        },
        (err: any) => {
          assert.ok(err instanceof ForbiddenError);
          assert.strictEqual(err.errorCode, 'insufficient_credits');
          assert.strictEqual(err.statusCode, 403);
          return true;
        }
      );
    });

    it('throws BadRequestError (400) when prompt is empty or whitespace', async () => {
      const planState: PlanState = {
        plan: 'free',
        isActive: false,
        credits: 3,
        topup_credits: 0,
        days_left: 0,
        subscription_ends_at: null,
        subscription_cancelled: false,
        dodo_subscription_id: null,
      };

      const req: any = {
        body: { prompt: '   ' },
        planState,
        figmaUserId: 'usr_free_valid',
      };
      const { res } = createMockResponse();

      await assert.rejects(
        async () => {
          await startGenerationHandler(req, res);
        },
        (err: any) => {
          assert.ok(err instanceof BadRequestError);
          assert.strictEqual(err.errorCode, 'invalid_request');
          assert.strictEqual(err.statusCode, 400);
          return true;
        }
      );
    });

    it('throws BadRequestError (400) when prompt is missing entirely', async () => {
      const planState: PlanState = {
        plan: 'free',
        isActive: false,
        credits: 3,
        topup_credits: 0,
        days_left: 0,
        subscription_ends_at: null,
        subscription_cancelled: false,
        dodo_subscription_id: null,
      };

      const req: any = {
        body: {},
        planState,
        figmaUserId: 'usr_free_valid',
      };
      const { res } = createMockResponse();

      await assert.rejects(
        async () => {
          await startGenerationHandler(req, res);
        },
        (err: any) => {
          assert.ok(err instanceof BadRequestError);
          assert.strictEqual(err.errorCode, 'invalid_request');
          assert.strictEqual(err.statusCode, 400);
          return true;
        }
      );
    });

    it('throws ForbiddenError (403) when free user requests 3 layouts', async () => {
      const planState: PlanState = {
        plan: 'free',
        isActive: false,
        credits: 3,
        topup_credits: 0,
        days_left: 0,
        subscription_ends_at: null,
        subscription_cancelled: false,
        dodo_subscription_id: null,
      };

      const req: any = {
        body: { prompt: 'SaaS analytics dashboard', layoutCount: 3 },
        planState,
        figmaUserId: 'usr_free_3layouts',
      };
      const { res } = createMockResponse();

      await assert.rejects(
        async () => {
          await startGenerationHandler(req, res);
        },
        (err: any) => {
          assert.ok(err instanceof ForbiddenError);
          assert.strictEqual(err.errorCode, 'plan_required');
          assert.strictEqual(err.statusCode, 403);
          return true;
        }
      );
    });

    it('throws BadRequestError (400) when parentReservationId has invalid layoutVariant', async () => {
      const planState: PlanState = {
        plan: 'pro',
        isActive: true,
        credits: 50,
        topup_credits: 0,
        days_left: 20,
        subscription_ends_at: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000),
        subscription_cancelled: false,
        dodo_subscription_id: 'sub_123',
      };

      const req: any = {
        body: {
          prompt: 'SaaS analytics dashboard',
          layoutCount: 3,
          layoutVariant: 'A',
          parentReservationId: 'res_parent_123',
        },
        planState,
        figmaUserId: 'usr_pro_batch',
      };
      const { res } = createMockResponse();

      await assert.rejects(
        async () => {
          await startGenerationHandler(req, res);
        },
        (err: any) => {
          assert.ok(err instanceof BadRequestError);
          assert.strictEqual(err.errorCode, 'invalid_request');
          assert.strictEqual(err.statusCode, 400);
          return true;
        }
      );
    });
  });

  describe('POST /api/features/image/generate', () => {
    it('throws BadRequestError (400) when prompt is empty', async () => {
      const req: any = {
        body: { prompt: '   ', width: 200, height: 180 },
        planState: { plan: 'free', isActive: true, credits: 3, topup_credits: 0 },
        figmaUserId: 'usr_img_empty',
      };
      const { res } = createMockResponse();

      await assert.rejects(
        async () => {
          await generateImageHandler(req, res);
        },
        (err: any) => {
          assert.ok(err instanceof BadRequestError);
          assert.strictEqual(err.errorCode, 'invalid_request');
          assert.strictEqual(err.statusCode, 400);
          return true;
        }
      );
    });
  });
});
