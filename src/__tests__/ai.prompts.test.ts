// ─── __tests__/ai.prompts.test.ts ─────────────────────────────────────────────
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildSystemPrompt, buildAgentPrompt, buildChatUserPrompt } from '../modules/ai/ai.service';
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
});
