import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createManagerConversationPlan } from '../features/manager/conversationPlan.js';

const read = (language: 'ja' | 'en'): string =>
  readFileSync(join(process.cwd(), 'builtins', language, 'facets', 'policies', 'manager.md'), 'utf8');

const EXPECTATIONS = {
  en: {
    tools: [/search_knowledge/u, /propose_knowledge/u],
    trigger: [/goal.*complet/iu, /recover/iu],
    rules: [/duplicate/iu, /rationale|evidence/iu, /guess|speculat|assum/iu, /secret/iu, /environment-specific|environment specific/iu, /not (?:configured|set up)|disabled|unavailable/iu],
  },
  ja: {
    tools: [/search_knowledge/u, /propose_knowledge/u],
    trigger: [/ゴール.*完成|完成.*ゴール/u, /復旧/u],
    rules: [/重複/u, /根拠/u, /推測/u, /秘密/u, /環境固有/u, /未設定|無効/u],
  },
} as const;

describe.each(['ja', 'en'] as const)('manager policy knowledge-saving rules (%s)', (language) => {
  it('names the two search/save tools and both triggers', () => {
    const text = read(language);
    for (const pattern of [...EXPECTATIONS[language].tools, ...EXPECTATIONS[language].trigger]) {
      expect(text).toMatch(pattern);
    }
  });

  it('states duplicate check, rationale, exclusion of guesses, secrets and environment values, and no saving when knowledge is unavailable', () => {
    const text = read(language);
    for (const pattern of EXPECTATIONS[language].rules) {
      expect(text).toMatch(pattern);
    }
  });

  it('never grants deprecate_knowledge to the manager', () => {
    const text = read(language);
    for (const line of text.split('\n').filter((entry) => entry.includes('deprecate_knowledge'))) {
      expect(line).toMatch(/not|never|ない|使わ|与え|不可|禁止/iu);
    }
  });

  it('reaches the manager system prompt through the conversation plan', () => {
    const prompt = createManagerConversationPlan(process.cwd(), { language }).strategy.systemPrompt;
    expect(prompt).toContain('propose_knowledge');
    expect(prompt).toContain('search_knowledge');
  });
});
