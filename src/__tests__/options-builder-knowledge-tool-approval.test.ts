import { describe, expect, it } from 'vitest';
import { OptionsBuilder } from '../core/workflow/engine/OptionsBuilder.js';
import type { WorkflowStep } from '../core/models/types.js';
import type { WorkflowEngineOptions } from '../core/workflow/types.js';
import { resolveKnowledgeToolApproval } from '../features/knowledge/knowledgeToolApproval.js';

const approval = resolveKnowledgeToolApproval(
  { url: 'https://kb.example.com/mcp', tokenEnv: 'TAKT_TEST_OPTIONS_BUILDER_TOKEN' },
  'https://kb.example.com/mcp',
)!;

const step = {
  name: 'implement',
  kind: 'agent',
  persona: 'coder',
  personaDisplayName: 'coder',
  instruction: 'Implement the feature',
  passPreviousResponse: true,
} as WorkflowStep;

function createBuilder(engineOverrides: Partial<WorkflowEngineOptions>): OptionsBuilder {
  return new OptionsBuilder(
    { projectCwd: '/project', provider: 'mock', providerSource: 'project', ...engineOverrides } as WorkflowEngineOptions,
    () => '/project',
    () => '/project',
    () => undefined,
    () => '.takt/runs/knowledge/reports',
    () => 'en',
    () => 'knowledge-tool-approval',
    () => undefined,
    () => 'task',
    () => ({ kind: 'not_a_git_repository' as const }),
  );
}

describe('OptionsBuilder knowledge tool approval', () => {
  it('hands the run approval to the agent options of Phase 1 and of the report phase', () => {
    const builder = createBuilder({ knowledgeToolApproval: approval });

    expect(builder.buildAgentOptions(step).knowledgeToolApproval).toEqual(approval);
    expect(builder.buildNewSessionReportOptions(step, {}).knowledgeToolApproval).toEqual(approval);
  });

  it('hands over nothing when the run has no approval', () => {
    const builder = createBuilder({});

    expect(builder.buildAgentOptions(step).knowledgeToolApproval).toBeUndefined();
    expect(builder.buildNewSessionReportOptions(step, {}).knowledgeToolApproval).toBeUndefined();
  });
});
