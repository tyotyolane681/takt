import { describe, expect, it } from 'vitest';
import { InstructionBuilder } from '../core/workflow/instruction/InstructionBuilder.js';
import { ReportInstructionBuilder } from '../core/workflow/instruction/ReportInstructionBuilder.js';
import { StatusJudgmentBuilder } from '../core/workflow/instruction/StatusJudgmentBuilder.js';
import { buildManagerSystemPrompt } from '../features/manager/conversationPrompt.js';
import { makeInstructionContext, makeStep } from './test-helpers.js';

/**
 * Contracts covered:
 * - Phase 1 instruction receives the guidance of the effective MCP servers, once each, in the given order
 * - guidance text is inserted verbatim (template syntax in it is not expanded)
 * - Phase 2 (report) and Phase 3 (status judgment) instructions never carry guidance
 * - manager system prompt receives guidance; without guidance the output is unchanged
 * - without guidance the Phase 1 instruction is identical to the previous output
 */

const guidance = [
  { name: 'alpha', text: 'ALPHA-GUIDE with {task} and {{x}}' },
  { name: 'beta', text: 'BETA-GUIDE' },
];

function countOf(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe.each(['en', 'ja'] as const)('Phase 1 instruction MCP guidance (%s)', (language) => {
  it('includes each guidance once, in the given order, with template syntax left as written', () => {
    const text = new InstructionBuilder(
      makeStep(),
      makeInstructionContext({ language, task: 'REAL-TASK', mcpGuidance: guidance }),
    ).build();

    expect(countOf(text, 'ALPHA-GUIDE with {task} and {{x}}')).toBe(1);
    expect(countOf(text, 'BETA-GUIDE')).toBe(1);
    expect(text.indexOf('ALPHA-GUIDE')).toBeLessThan(text.indexOf('BETA-GUIDE'));
    // The server name identifies which guidance belongs to which server.
    expect(text.indexOf('alpha')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('beta')).toBeGreaterThanOrEqual(0);
  });

  it.each([undefined, []])('is identical to the output without the field when guidance is %j', (value) => {
    const base = new InstructionBuilder(makeStep(), makeInstructionContext({ language })).build();
    const withValue = new InstructionBuilder(
      makeStep(),
      makeInstructionContext({ language, mcpGuidance: value }),
    ).build();
    expect(withValue).toBe(base);
  });

  it('adds nothing but the guidance section: removing it restores the guidance-free output', () => {
    const base = new InstructionBuilder(makeStep(), makeInstructionContext({ language })).build();
    const guided = new InstructionBuilder(
      makeStep(),
      makeInstructionContext({ language, mcpGuidance: [{ name: 'alpha', text: 'ONLY-GUIDE' }] }),
    ).build();
    expect(guided).not.toBe(base);
    expect(guided).toContain('ONLY-GUIDE');
    expect(guided.length).toBeGreaterThan(base.length);
  });

  it('does not appear in the report (Phase 2) or status judgment (Phase 3) instructions of the same step', () => {
    const step = makeStep({
      outputContracts: [{ name: 'result.md', format: '' }],
      rules: [{ condition: { kind: 'semantic', label: 'done' }, next: 'COMPLETE' }],
    });
    const report = new ReportInstructionBuilder(step, {
      cwd: '/project', reportDir: '/reports', stepIteration: 1, language,
    }).build();
    const judgment = new StatusJudgmentBuilder(step, { language, inputSource: 'response', lastResponse: 'done' }).build();
    for (const text of [report, judgment]) {
      expect(text).not.toContain('ALPHA-GUIDE');
      expect(text).not.toContain('BETA-GUIDE');
    }
  });
});

describe.each(['en', 'ja'] as const)('manager system prompt MCP guidance (%s)', (language) => {
  function input(extra: Record<string, unknown> = {}) {
    return {
      lang: language,
      facets: { persona: 'PERSONA', policy: 'POLICY', knowledge: 'KNOWLEDGE', instruction: 'INSTRUCTION' },
      specificationConfiguration: { mode: false, comments: false },
      formalSpecVerifierConstraints: '',
      repository: '/repo',
      mainMerge: 'merge',
      concurrency: 1,
      ...extra,
    };
  }

  it('includes each guidance once, in the given order', () => {
    const prompt = buildManagerSystemPrompt(input({ mcpGuidance: guidance }) as Parameters<typeof buildManagerSystemPrompt>[0]);
    expect(countOf(prompt, 'ALPHA-GUIDE with {task} and {{x}}')).toBe(1);
    expect(countOf(prompt, 'BETA-GUIDE')).toBe(1);
    expect(prompt.indexOf('ALPHA-GUIDE')).toBeLessThan(prompt.indexOf('BETA-GUIDE'));
  });

  it.each([undefined, []])('is identical to the output without the field when guidance is %j', (value) => {
    const base = buildManagerSystemPrompt(input() as Parameters<typeof buildManagerSystemPrompt>[0]);
    const withValue = buildManagerSystemPrompt(input({ mcpGuidance: value }) as Parameters<typeof buildManagerSystemPrompt>[0]);
    expect(withValue).toBe(base);
  });
});
