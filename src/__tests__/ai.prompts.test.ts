// ─── __tests__/ai.prompts.test.ts ─────────────────────────────────────────────
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildSystemPrompt, buildAgentPrompt, buildChatUserPrompt, pickClosestAspectRatio } from '../modules/ai/ai.service';
import { scoreComplexity } from '../modules/ai/ai.complexity';

describe('AI Prompt Builders (Fidelity, Layout Variants, Chat & Memory)', () => {
  it('buildSystemPrompt distinguishes low-fidelity wireframes from high-fidelity UI', () => {
    const lowSys = buildSystemPrompt('minimal', 'SaaS dashboard', 'low', 'generate');
    const highSys = buildSystemPrompt('minimal', 'SaaS dashboard', 'high', 'generate');

    assert.ok(lowSys.includes('LOW-FIDELITY WIREFRAME MODE'), 'Low fidelity must include wireframe constraints');
    assert.ok(lowSys.includes('Unsplash URLs') && lowSys.includes('NO <img> photo tags'), 'Low fidelity must disallow external stock photos');
    assert.ok(!highSys.includes('LOW-FIDELITY WIREFRAME MODE'), 'High fidelity must use full color palette');
  });

  it('buildAgentPrompt injects distinct layout directives for variants A, B, and C', () => {
    const promptA = buildAgentPrompt('Analytics dashboard', 'desktop', 'minimal', 'high', 'A');
    const promptB = buildAgentPrompt('Analytics dashboard', 'desktop', 'minimal', 'high', 'B');
    const promptC = buildAgentPrompt('Analytics dashboard', 'desktop', 'minimal', 'high', 'C');

    assert.ok(promptA.includes('VARIANT A'), 'Variant A directive expected');
    assert.ok(promptB.includes('VARIANT B'), 'Variant B directive expected');
    assert.ok(promptC.includes('VARIANT C'), 'Variant C directive expected');
    assert.notStrictEqual(promptA, promptB);
    assert.notStrictEqual(promptB, promptC);
  });

  it('buildSystemPrompt injects persistent memoryRules and WF_META format in chat mode', () => {
    const sys = buildSystemPrompt('corporate', 'Make chart bigger', 'high', 'chat', [
      { label: 'Always keep', value: 'Order of the 4 KPI cards' },
    ]);

    assert.ok(sys.includes('Order of the 4 KPI cards'), 'Memory rule must be injected');
    assert.ok(sys.includes('WF_META'), 'Chat mode must instruct WF_META summary comment');
  });

  it('buildChatUserPrompt constructs mix prompt when mode is mix with secondaryHtml', () => {
    const mixPrompt = buildChatUserPrompt(
      "Mix B's chart with A's layout",
      '<div>Layout A</div>',
      'desktop',
      'minimal',
      'high',
      [],
      '<div>Layout B</div>',
      'mix'
    );
    assert.ok(mixPrompt.includes('LAYOUT A HTML'));
    assert.ok(mixPrompt.includes('LAYOUT B HTML'));
  });

  it('scoreComplexity caps low-fidelity tokenBudget and boosts chat tokenBudget', () => {
    const lowComp = scoreComplexity('Full enterprise dashboard with sidebar header chart table faq pricing footer', 'desktop', 'low', 'generate');
    const chatComp = scoreComplexity('Make chart taller', 'desktop', 'high', 'chat');

    assert.ok(lowComp.tokenBudget <= 12_288);
    assert.ok(chatComp.tokenBudget >= 20_480);
  });

  it('scoreComplexity allocates >= 16,384 tokens for short full-page and clone prompts', () => {
    const flipkart = scoreComplexity('Flipkart clone website', 'desktop', 'high', 'generate');
    const ecommerce = scoreComplexity('Ecommerce marketplace store with deals and cart', 'desktop', 'high', 'generate');

    assert.ok(flipkart.tokenBudget >= 16_384, `Expected >= 16384 for Flipkart clone, got ${flipkart.tokenBudget}`);
    assert.ok(ecommerce.tokenBudget >= 16_384, `Expected >= 16384 for ecommerce store, got ${ecommerce.tokenBudget}`);
  });

  it('buildSystemPrompt applies Flipkart brand signature & wf-ai visual directives for Flipkart clone', () => {
    const sys = buildSystemPrompt('minimal', 'Flipkart clone website', 'high', 'generate');
    const user = buildAgentPrompt('Flipkart clone website', 'desktop', 'minimal', 'high');

    assert.ok(sys.includes('#2874F0'), 'Flipkart clone prompt must include Flipkart Royal Blue #2874F0');
    assert.ok(sys.includes('#FFE500'), 'Flipkart clone prompt must include Flipkart yellow #FFE500');
    assert.ok(!sys.includes('#4F46E5'), 'Flipkart clone should override generic indigo #4F46E5 SaaS palette');
    assert.ok(user.includes('wf-ai://'), 'High-fidelity agent prompt should request wf-ai:// generated images');
  });

  it('pickClosestAspectRatio maps layout dimensions to valid OpenRouter aspect ratios', () => {
    assert.strictEqual(pickClosestAspectRatio(200, 200), '1:1');
    assert.strictEqual(pickClosestAspectRatio(1440, 600), '21:9');
    assert.strictEqual(pickClosestAspectRatio(480, 270), '16:9');
    assert.strictEqual(pickClosestAspectRatio(300, 400), '3:4');
  });
});
