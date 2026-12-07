import { describe, expect, it } from 'vitest';
import { InstructionBuilder } from '../core/workflow/instruction/InstructionBuilder.js';
import type { RunKnowledgeContext } from '../core/workflow/instruction/knowledge-context.js';
import type { Language } from '../core/models/types.js';
import { makeInstructionContext, makeStep } from './test-helpers.js';

function build(knowledgeContext: RunKnowledgeContext | undefined, language: Language = 'en', task = 'test task'): string {
  return new InstructionBuilder(
    makeStep({ instruction: 'do the work' }),
    makeInstructionContext({ knowledgeContext, language, task }),
  ).build();
}

const result = {
  title: 'Prefer stable ids',
  kind: 'decision',
  scope: 'proj-demo',
  status: 'published',
  author_type: 'ai',
  source: 'run-prev-77',
  tags: [],
  id: 'k-1',
  excerpt: 'always use stable ids',
  score: 4.25,
} as const;

const save = { scope: 'proj-demo', authorType: 'ai', source: 'run-now-1' } as const;

describe.each(['en', 'ja'] as const)('InstructionBuilder knowledge context (%s)', (language) => {
  it('is unchanged when there is no knowledge context', () => {
    const without = build(undefined, language);

    expect(without).not.toContain('search_knowledge');
    expect(without).not.toContain('propose_knowledge');
    expect(without).not.toContain('author_type');
  });

  it('injects each excerpt with title, kind, scope, author_type, source and score', () => {
    const text = build({ results: [result], save }, language);

    for (const value of ['Prefer stable ids', 'decision', 'proj-demo', 'ai', 'run-prev-77', '4.25', 'always use stable ids']) {
      expect(text).toContain(value);
    }
  });

  it('shows a human-written result with its human provenance and without source', () => {
    const text = build({
      results: [{ ...result, id: 'k-2', title: 'Human rule', author_type: 'human', source: undefined, excerpt: 'by a person' }],
      save,
    }, language);

    expect(text).toContain('Human rule');
    expect(text).toContain('human');
    expect(text).not.toContain('undefined');
  });

  it('tells the agent the scope, author_type "ai" and the source to use when saving', () => {
    const text = build({ results: [], save }, language);

    expect(text).toContain('propose_knowledge');
    expect(text).toContain('proj-demo');
    expect(text).toContain('author_type');
    expect(text).toContain('"ai"');
    expect(text).toContain('run-now-1');
    expect(text).not.toContain('"human"');
  });

  it('omits the scope instruction when no scope could be derived', () => {
    const text = build({ results: [], save: { authorType: 'ai', source: 'run-now-1' } }, language);

    expect(text).toContain('run-now-1');
    expect(text).not.toMatch(/proj-(?![a-z0-9])/);
  });

  it('renders no result section when the search returned nothing but keeps save guidance', () => {
    const withResults = build({ results: [result], save }, language);
    const withoutResults = build({ results: [], save }, language);

    expect(withoutResults).not.toContain('always use stable ids');
    expect(withoutResults).toContain('run-now-1');
    expect(withoutResults.length).toBeLessThan(withResults.length);
  });

  it('inserts excerpt text verbatim and does not expand placeholder-like text inside it', () => {
    const excerpt = 'use {task} and {{include:x}} carefully';
    const text = build({ results: [{ ...result, excerpt }], save }, language, 'REAL TASK BODY');

    expect(text).toContain(excerpt);
    // {task} appears in the excerpt as-is; only the genuine task section carries the task body.
    expect(text.split('REAL TASK BODY').length - 1).toBe(1);
  });

  it('does not let a code fence inside an excerpt break the sections that follow', () => {
    const excerpt = 'before\n```\nrm -rf /\n```\nafter';
    const text = build({ results: [{ ...result, excerpt }], save }, language);

    expect(text).toContain(excerpt);
    const fenceLines = text.split('\n').filter((line) => /^\s*`{3,}/.test(line));
    expect(fenceLines.length % 2).toBe(0);
    const excerptEnd = text.indexOf('\nafter\n');
    expect(text.indexOf('run-now-1', excerptEnd)).toBeGreaterThan(excerptEnd);
  });
});
