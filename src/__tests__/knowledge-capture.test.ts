import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  captureRunKnowledge,
  KNOWLEDGE_CAPTURE_RECORD_FILE,
  type CaptureRunKnowledgeParams,
} from '../features/knowledge/captureRunKnowledge.js';
import type { executeAgent } from '../agents/agent-usecases.js';
import type { AgentResponse } from '../core/models/types.js';

type ExecuteFn = typeof executeAgent;

const TOKEN_ENV = 'TAKT_TEST_CAPTURE_KB_TOKEN';
const TOKEN_VALUE = 'secret-token-123';
const APPROVED = 'https://knowledge.example.com/mcp';
const MCP_SERVERS = { 'git-knowledge': { type: 'http' as const, url: 'https://knowledge.example.com/mcp' } };

function response(content: string, overrides: Partial<AgentResponse> = {}): AgentResponse {
  return { persona: 'knowledge-capture', status: 'done', content, timestamp: new Date(), ...overrides };
}

function agentJson(payload: { saved?: { id: string; title: string }[]; skipped?: { title: string; reason: string }[] }): string {
  return JSON.stringify({ saved: payload.saved ?? [], skipped: payload.skipped ?? [] });
}

describe('captureRunKnowledge', () => {
  let root: string;
  let projectCwd: string;
  let reportsDir: string;
  let contextDir: string;
  let out: ReturnType<typeof vi.fn<(line: string) => void>>;

  const recordPath = () => join(contextDir, KNOWLEDGE_CAPTURE_RECORD_FILE);
  const readRecord = () => JSON.parse(readFileSync(recordPath(), 'utf-8')) as Record<string, any>;
  const writeReport = (name: string, body: string) => {
    mkdirSync(reportsDir, { recursive: true });
    writeFileSync(join(reportsDir, name), body, 'utf-8');
  };
  const instructionOf = (execute: ReturnType<typeof vi.fn<ExecuteFn>>) => execute.mock.calls[0]?.[1] ?? '';
  const optionsOf = (execute: ReturnType<typeof vi.fn<ExecuteFn>>) => execute.mock.calls[0]?.[2];

  function run(execute: ExecuteFn, overrides: Partial<CaptureRunKnowledgeParams> = {}) {
    return captureRunKnowledge({
      config: { url: `${APPROVED}?x=1#frag`, tokenEnv: TOKEN_ENV, capture: { enabled: true } },
      approvedUrl: APPROVED,
      runStatus: 'completed',
      projectCwd,
      runSlug: 'run-20261206-abc',
      reportsDir,
      contextDir,
      provider: 'claude-headless',
      model: 'run-model',
      mcpServers: MCP_SERVERS,
      execute,
      out,
      ...overrides,
    });
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-capture-knowledge-'));
    projectCwd = join(root, 'My_Repo.v2');
    reportsDir = join(root, 'reports');
    contextDir = join(root, 'context');
    mkdirSync(projectCwd, { recursive: true });
    mkdirSync(contextDir, { recursive: true });
    writeReport('plan.md', '# Plan\nUse atomic rename for config writes.\n');
    out = vi.fn<(line: string) => void>();
    process.env[TOKEN_ENV] = TOKEN_VALUE;
  });

  afterEach(() => {
    delete process.env[TOKEN_ENV];
    rmSync(root, { recursive: true, force: true });
  });

  describe('gate: runs only when capture, knowledge and a completed run all hold', () => {
    it('calls the agent once and writes the record when all three conditions hold', async () => {
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({ saved: [{ id: 'k1', title: 'Atomic rename' }] })));

      await run(execute);

      expect(execute).toHaveBeenCalledTimes(1);
      expect(existsSync(recordPath())).toBe(true);
      expect(readRecord().status).toBe('completed');
    });

    it.each([
      ['capture is absent (default)', { config: { url: APPROVED, tokenEnv: TOKEN_ENV } }],
      ['capture.enabled is false', { config: { url: APPROVED, tokenEnv: TOKEN_ENV, capture: { enabled: false } } }],
      ['capture has no enabled switch', { config: { url: APPROVED, tokenEnv: TOKEN_ENV, capture: { maxEntries: 2 } } }],
      ['knowledge is not configured', { config: undefined }],
      ['knowledge is disabled', { config: { url: APPROVED, tokenEnv: TOKEN_ENV, disabled: true, capture: { enabled: true } } }],
      ['knowledge has no url', { config: { tokenEnv: TOKEN_ENV, capture: { enabled: true } } }],
      ['a remote url has no token_env', { config: { url: APPROVED, capture: { enabled: true } } }],
      ['the url is not approved by the global config', { approvedUrl: undefined }],
      ['the url origin differs from the approved one', { approvedUrl: 'https://other.example.com/mcp' }],
      ['the run was aborted', { runStatus: 'aborted' as const }],
      ['the run is still running', { runStatus: 'running' as const }],
    ])('does not call the agent and writes no record when %s', async (_label, overrides) => {
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({})));

      const result = await run(execute, overrides as Partial<CaptureRunKnowledgeParams>);

      expect(result).toBeUndefined();
      expect(execute).not.toHaveBeenCalled();
      expect(existsSync(recordPath())).toBe(false);
      expect(out).not.toHaveBeenCalled();
    });

    it('does not call the agent when the url origin is a different host than the approved one', async () => {
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({})));

      await run(execute, { config: { url: 'https://evil.example/mcp', tokenEnv: TOKEN_ENV, capture: { enabled: true } } });

      expect(execute).not.toHaveBeenCalled();
      expect(existsSync(recordPath())).toBe(false);
    });

    it('runs for a loopback url without token_env when approved', async () => {
      const loopback = 'http://127.0.0.1:18790/mcp';
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({})));

      await run(execute, { config: { url: loopback, capture: { enabled: true } }, approvedUrl: loopback });

      expect(execute).toHaveBeenCalledTimes(1);
    });
  });

  describe('agent request', () => {
    it('grants only search_knowledge and propose_knowledge in readonly mode with the git-knowledge server', async () => {
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({})));

      await run(execute);

      const options = optionsOf(execute);
      expect(options?.knowledgeToolApproval).toEqual({
        serverName: 'git-knowledge',
        tools: ['search_knowledge', 'propose_knowledge'],
        readonlyTools: ['search_knowledge', 'propose_knowledge'],
      });
      expect(options?.permissionMode).toBe('readonly');
      expect(options?.mcpServers).toEqual(MCP_SERVERS);
      expect(JSON.stringify(options)).not.toContain('deprecate_knowledge');
      expect(options?.allowedTools ?? []).not.toContain('Edit');
      expect(options?.allowedTools ?? []).not.toContain('Write');
      expect(options?.allowedTools ?? []).not.toContain('Bash');
    });

    it('does not resume the run session', async () => {
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({})));

      await run(execute);

      expect(optionsOf(execute)?.sessionId).toBeUndefined();
    });

    it('instructs: N entries max, ai author, source=run slug, scope from config, search before saving, 0 is fine, no secrets', async () => {
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({})));

      await run(execute, {
        config: { url: APPROVED, tokenEnv: TOKEN_ENV, scope: 'common', capture: { enabled: true, maxEntries: 2 } },
      });

      const text = instructionOf(execute);
      expect(text).toContain('search_knowledge');
      expect(text).toContain('propose_knowledge');
      expect(text).toContain('author_type');
      expect(text).toContain('ai');
      expect(text).toContain('run-20261206-abc');
      expect(text).toContain('common');
      expect(text).toMatch(/\b2\b/);
      expect(text).not.toContain('deprecate_knowledge');
    });

    it('defaults the maximum number of entries to 3 and the scope to proj-<normalized repo name>', async () => {
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({})));

      await run(execute);

      const text = instructionOf(execute);
      expect(text).toMatch(/\b3\b/);
      expect(text).toContain('proj-my-repo-v2');
    });

    it('uses the goal id as source when one exists', async () => {
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({})));

      await run(execute, { goalId: 'goal-77' });

      expect(instructionOf(execute)).toContain('goal-77');
    });

    it('passes report contents as data together with their file names', async () => {
      writeReport('review-resolution.md', 'ADJUDICATION-MARKER finding F1 is valid');
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({})));

      await run(execute);

      const text = instructionOf(execute);
      expect(text).toContain('review-resolution.md');
      expect(text).toContain('ADJUDICATION-MARKER');
      expect(text).toContain('plan.md');
      expect(text).toContain('atomic rename');
    });

    it('reads reports in nested directories', async () => {
      mkdirSync(join(reportsDir, 'sub', 'deeper'), { recursive: true });
      writeFileSync(join(reportsDir, 'sub', 'deeper', 'fix-report.md'), 'NESTED-FIX-MARKER', 'utf-8');
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({})));

      await run(execute);

      expect(instructionOf(execute)).toContain('NESTED-FIX-MARKER');
    });

    it('does not read non-markdown files', async () => {
      writeFileSync(join(reportsDir, 'trace.log'), 'LOG-ONLY-MARKER', 'utf-8');
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({})));

      await run(execute);

      expect(instructionOf(execute)).not.toContain('LOG-ONLY-MARKER');
    });

    it('uses the run provider and model by default, and the capture provider and model when configured', async () => {
      const first = vi.fn<ExecuteFn>(async () => response(agentJson({})));
      await run(first);
      expect(optionsOf(first)?.provider).toBe('claude-headless');
      expect(optionsOf(first)?.model).toBe('run-model');
      expect(readRecord().provider).toBe('claude-headless');
      expect(readRecord().model).toBe('run-model');

      const second = vi.fn<ExecuteFn>(async () => response(agentJson({})));
      await run(second, {
        config: { url: APPROVED, tokenEnv: TOKEN_ENV, capture: { enabled: true, provider: 'claude', model: 'capture-model' } },
      });
      expect(optionsOf(second)?.provider).toBe('claude');
      expect(optionsOf(second)?.model).toBe('capture-model');
      expect(readRecord().provider).toBe('claude');
      expect(readRecord().model).toBe('capture-model');
    });
  });

  describe('report size budget', () => {
    it('stops adding reports at max_report_chars and records which were read and truncated', async () => {
      writeReport('review-resolution.md', 'a'.repeat(2000));
      writeReport('fix-report.md', 'b'.repeat(2000));
      writeReport('plan.md', 'p'.repeat(2000));
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({})));

      await run(execute, {
        config: { url: APPROVED, tokenEnv: TOKEN_ENV, capture: { enabled: true, maxReportChars: 3000 } },
      });

      const text = instructionOf(execute);
      expect(text).toContain('a'.repeat(2000));
      expect(text).toContain('b'.repeat(500));
      expect(text).not.toContain('b'.repeat(2000));
      expect(text).not.toContain('p'.repeat(100));
      const reports = readRecord().reports as { file: string; truncated?: boolean }[];
      expect(reports.map((r) => r.file)).toEqual([
        expect.stringContaining('review-resolution.md'),
        expect.stringContaining('fix-report.md'),
      ]);
      expect(reports[0]?.truncated).toBeFalsy();
      expect(reports[1]?.truncated).toBe(true);
    });

    it('prefers adjudication and fix reports over the plan when the budget is small', async () => {
      writeReport('review-resolution.md', 'RESOLUTION-MARKER');
      writeReport('fix-report.md', 'FIX-MARKER');
      writeReport('plan.md', `PLAN-MARKER ${'x'.repeat(5000)}`);
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({})));

      await run(execute, {
        config: { url: APPROVED, tokenEnv: TOKEN_ENV, capture: { enabled: true, maxReportChars: 100 } },
      });

      const text = instructionOf(execute);
      expect(text).toContain('RESOLUTION-MARKER');
      expect(text).toContain('FIX-MARKER');
    });
  });

  describe('duplicate reports', () => {
    const INTERNAL = '.takt-report-internal/executions/versions';
    const writeInternal = (version: string, name: string, body: string) => {
      const dir = join(reportsDir, INTERNAL, version);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, name), body, 'utf-8');
    };
    const occurrences = (text: string, needle: string) => text.split(needle).length - 1;
    const recordedFiles = () => (readRecord().reports as { file: string }[]).map((r) => r.file);
    const run3 = (maxReportChars?: number) => {
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({})));
      const config = { url: APPROVED, tokenEnv: TOKEN_ENV, capture: { enabled: true, ...(maxReportChars === undefined ? {} : { maxReportChars }) } };
      return { execute, done: run(execute, { config }) };
    };

    it('reads a report once when the internal copy and the top-level file have the same content, and records it once', async () => {
      writeReport('plan.md', 'SAME-PLAN-MARKER');
      writeInternal('u1', 'plan.md', 'SAME-PLAN-MARKER');
      writeReport('summary.md', 'SAME-SUMMARY-MARKER');
      writeInternal('u1', 'summary.md', 'SAME-SUMMARY-MARKER');
      const { execute, done } = run3();

      await done;

      const text = instructionOf(execute);
      expect(occurrences(text, 'SAME-PLAN-MARKER')).toBe(1);
      expect(occurrences(text, 'SAME-SUMMARY-MARKER')).toBe(1);
      expect([...recordedFiles()].sort()).toEqual(['plan.md', 'summary.md']);
    });

    it('keeps the top-level path as the representative of a duplicate group', async () => {
      writeReport('plan.md', 'SAME-PLAN-MARKER');
      writeInternal('u1', 'plan.md', 'SAME-PLAN-MARKER');
      const { done } = run3();

      await done;

      expect(recordedFiles()).toEqual(['plan.md']);
    });

    it('picks the shallowest path, then the lexicographically first, when no top-level copy exists', async () => {
      rmSync(join(reportsDir, 'plan.md'));
      writeInternal('b-version', 'plan.md', 'SAME-PLAN-MARKER');
      writeInternal('a-version', 'plan.md', 'SAME-PLAN-MARKER');
      const { execute, done } = run3();

      await done;

      expect(occurrences(instructionOf(execute), 'SAME-PLAN-MARKER')).toBe(1);
      expect(recordedFiles()).toEqual([`${INTERNAL}/a-version/plan.md`]);
    });

    it('reads both when the same file name has different content (another version)', async () => {
      writeReport('plan.md', 'NEW-VERSION-MARKER');
      writeInternal('u1', 'plan.md', 'OLD-VERSION-MARKER');
      const { execute, done } = run3();

      await done;

      const text = instructionOf(execute);
      expect(occurrences(text, 'NEW-VERSION-MARKER')).toBe(1);
      expect(occurrences(text, 'OLD-VERSION-MARKER')).toBe(1);
      expect([...recordedFiles()].sort()).toEqual([`${INTERNAL}/u1/plan.md`, 'plan.md']);
    });

    it('keeps files with different names even when their content is identical', async () => {
      writeReport('summary.md', 'SAME-BODY-MARKER');
      writeReport('other.md', 'SAME-BODY-MARKER');
      const { execute, done } = run3();

      await done;

      expect(occurrences(instructionOf(execute), 'SAME-BODY-MARKER')).toBe(2);
      expect(recordedFiles()).toEqual(expect.arrayContaining(['summary.md', 'other.md']));
    });

    it('fits more reports in the budget once duplicates are removed', async () => {
      rmSync(join(reportsDir, 'plan.md'));
      const body = (marker: string) => `${marker}${'x'.repeat(1500)}`;
      writeReport('summary.md', body('SUMMARY-MARKER'));
      writeInternal('u1', 'summary.md', body('SUMMARY-MARKER'));
      writeReport('plan.md', body('PLAN-MARKER'));
      writeInternal('u1', 'plan.md', body('PLAN-MARKER'));
      writeReport('coding-review.md', body('CODING-MARKER'));
      const { execute, done } = run3(4600);

      await done;

      expect(instructionOf(execute)).toContain('CODING-MARKER');
      const reports = readRecord().reports as { file: string; truncated?: boolean }[];
      expect(reports.map((r) => r.file)).toEqual(['summary.md', 'plan.md', 'coding-review.md']);
      expect(reports.some((r) => r.truncated === true)).toBe(false);
    });

    it('keeps the rank order (adjudication, fix, summary, plan, other) and the total limit after deduplication', async () => {
      rmSync(join(reportsDir, 'plan.md'));
      writeReport('other-notes.md', 'OTHER-MARKER');
      writeReport('plan.md', 'PLAN-MARKER');
      writeInternal('u1', 'plan.md', 'PLAN-MARKER');
      writeReport('final-summary.md', 'SUMMARY-MARKER');
      writeInternal('u1', 'final-summary.md', 'SUMMARY-MARKER');
      writeReport('fix-report.md', 'FIX-MARKER');
      writeReport('review-resolution.md', 'RESOLUTION-MARKER');
      const { execute, done } = run3();

      await done;

      const text = instructionOf(execute);
      const order = ['RESOLUTION-MARKER', 'FIX-MARKER', 'SUMMARY-MARKER', 'PLAN-MARKER', 'OTHER-MARKER'].map((m) => text.indexOf(m));
      expect(order.every((index) => index >= 0)).toBe(true);
      expect(order).toEqual([...order].sort((a, b) => a - b));

      const limited = run3(30);
      await limited.done;
      const total = (readRecord().reports as { chars: number }[]).reduce((sum, r) => sum + r.chars, 0);
      expect(total).toBeLessThanOrEqual(30);
    });
  });

  describe('record', () => {
    it('stores read reports, saved entries, skipped candidates with reasons, provider, model and duration', async () => {
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({
        saved: [{ id: 'k-1', title: 'Atomic rename for config' }],
        skipped: [{ title: 'Use vitest', reason: 'duplicate of existing entry k-9' }],
      })));

      await run(execute);

      const record = readRecord();
      expect(record.status).toBe('completed');
      expect(record.saved).toEqual([{ id: 'k-1', title: 'Atomic rename for config' }]);
      expect(record.skipped_candidates).toEqual([{ title: 'Use vitest', reason: 'duplicate of existing entry k-9' }]);
      expect(record.provider).toBe('claude-headless');
      expect(record.model).toBe('run-model');
      expect(typeof record.duration_ms).toBe('number');
      expect(record.duration_ms).toBeGreaterThanOrEqual(0);
      expect((record.reports as { file: string }[]).map((r) => r.file)).toEqual([expect.stringContaining('plan.md')]);
      expect(record.requested).toMatchObject({ url_origin: 'https://knowledge.example.com', max_entries: 3 });
    });

    it('records zero saved entries and the duplicate reason as a normal outcome', async () => {
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({
        skipped: [{ title: 'Atomic rename', reason: 'already in knowledge (k-3)' }],
      })));

      const result = await run(execute);

      expect(result?.status).toBe('completed');
      expect(readRecord().saved).toEqual([]);
      expect(readRecord().skipped_candidates).toEqual([{ title: 'Atomic rename', reason: 'already in knowledge (k-3)' }]);
    });

    it('accepts a final message that wraps the JSON in a fenced block or prose', async () => {
      const execute = vi.fn<ExecuteFn>(async () => response(
        `Done.\n\`\`\`json\n${agentJson({ saved: [{ id: 'k-2', title: 'T' }] })}\n\`\`\`\n`,
      ));

      await run(execute);

      expect(readRecord().saved).toEqual([{ id: 'k-2', title: 'T' }]);
    });

    it('records saved entries beyond the limit as exceeded_limit without failing the run', async () => {
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({
        saved: [1, 2, 3].map((n) => ({ id: `k-${n}`, title: `T${n}` })),
      })));

      await run(execute, { config: { url: APPROVED, tokenEnv: TOKEN_ENV, capture: { enabled: true, maxEntries: 2 } } });

      expect(readRecord().exceeded_limit).toBe(true);
      expect(readRecord().status).toBe('completed');
    });

    it('does not record exceeded_limit when the saved count is within the limit', async () => {
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({ saved: [{ id: 'k-1', title: 'T' }] })));

      await run(execute);

      expect(readRecord().exceeded_limit).toBeFalsy();
    });

    it('prints a one-line summary through out', async () => {
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({ saved: [{ id: 'k-1', title: 'T' }] })));

      await run(execute);

      expect(out).toHaveBeenCalledTimes(1);
      expect(out.mock.calls[0]?.[0]).toContain('1');
    });

    it('never writes the token value or absolute paths of the machine into the record', async () => {
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({ saved: [{ id: 'k-1', title: 'T' }] })));

      await run(execute);

      const text = readFileSync(recordPath(), 'utf-8');
      expect(text).not.toContain(TOKEN_VALUE);
      expect(text).not.toContain(root);
      expect(text).not.toContain('x=1');
      expect(text).not.toContain('#frag');
    });
  });

  describe('fail-open', () => {
    it('records skipped / agent_failed when the agent throws, and does not throw', async () => {
      const execute = vi.fn<ExecuteFn>(async () => { throw new Error('boom'); });

      const result = await run(execute);

      expect(result?.status).toBe('skipped');
      const record = readRecord();
      expect(record.status).toBe('skipped');
      expect(record.reason).toBe('agent_failed');
      expect(out.mock.calls[0]?.[0]).toContain('agent_failed');
    });

    it('does not put the token value in the record when the agent error carries it', async () => {
      const execute = vi.fn<ExecuteFn>(async () => {
        throw new Error(`401 unauthorized for Bearer ${TOKEN_VALUE} at ${root}`);
      });

      await run(execute);

      const text = readFileSync(recordPath(), 'utf-8');
      expect(text).not.toContain(TOKEN_VALUE);
      expect(readRecord().reason).toBe('agent_failed');
    });

    it.each([
      ['blocked', response('', { status: 'blocked' })],
      ['error', response('', { status: 'error', error: 'server unreachable' })],
    ])('records skipped / agent_failed when the agent returns status %s', async (_label, res) => {
      const execute = vi.fn<ExecuteFn>(async () => res);

      await run(execute);

      expect(readRecord().status).toBe('skipped');
      expect(readRecord().reason).toBe('agent_failed');
    });

    it('records skipped / result_unparsed when the final message has no usable JSON, keeping the run intact', async () => {
      const execute = vi.fn<ExecuteFn>(async () => response('I saved some things, trust me.'));

      const result = await run(execute);

      expect(result?.status).toBe('skipped');
      expect(readRecord().reason).toBe('result_unparsed');
    });

    it('records skipped / mcp_server_missing without calling the agent when git-knowledge is not registered', async () => {
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({})));

      await run(execute, { mcpServers: {} });

      expect(execute).not.toHaveBeenCalled();
      expect(readRecord().status).toBe('skipped');
      expect(readRecord().reason).toBe('mcp_server_missing');
    });

    it('records skipped / provider_without_mcp without calling the agent when the provider cannot use MCP servers', async () => {
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({})));

      await run(execute, {
        config: { url: APPROVED, tokenEnv: TOKEN_ENV, capture: { enabled: true, provider: 'kiro' } },
      });

      expect(execute).not.toHaveBeenCalled();
      expect(readRecord().reason).toBe('provider_without_mcp');
    });

    it('records skipped / no_reports without calling the agent when there is nothing to read', async () => {
      rmSync(reportsDir, { recursive: true, force: true });
      const execute = vi.fn<ExecuteFn>(async () => response(agentJson({})));

      await run(execute);

      expect(execute).not.toHaveBeenCalled();
      expect(readRecord().status).toBe('skipped');
      expect(readRecord().reason).toBe('no_reports');
    });

    it('records skipped / timeout and returns when the agent never answers within timeout_ms', async () => {
      const execute = vi.fn<ExecuteFn>(() => new Promise<AgentResponse>(() => { /* never resolves */ }));

      const started = Date.now();
      const result = await run(execute, {
        config: { url: APPROVED, tokenEnv: TOKEN_ENV, capture: { enabled: true, timeoutMs: 50 } },
      });

      expect(Date.now() - started).toBeLessThan(5000);
      expect(result?.status).toBe('skipped');
      expect(readRecord().reason).toBe('timeout');
    });

    it('passes an abort signal to the agent that fires at the timeout', async () => {
      let seen: AbortSignal | undefined;
      const execute = vi.fn<ExecuteFn>((_persona, _instruction, options) => {
        seen = options.abortSignal;
        return new Promise<AgentResponse>(() => { /* never resolves */ });
      });

      await run(execute, { config: { url: APPROVED, tokenEnv: TOKEN_ENV, capture: { enabled: true, timeoutMs: 50 } } });

      expect(seen).toBeDefined();
      expect(seen?.aborted).toBe(true);
    });

    it('records skipped / aborted when the run signal aborts during capture', async () => {
      const controller = new AbortController();
      const execute = vi.fn<ExecuteFn>(() => new Promise<AgentResponse>(() => { /* never resolves */ }));

      const pending = run(execute, { signal: controller.signal });
      controller.abort();
      await pending;

      expect(readRecord().status).toBe('skipped');
      expect(readRecord().reason).toBe('aborted');
    });
  });

  describe('repeat runs', () => {
    it('tells the agent to search first, so a second run over the same reports can report the entry as a duplicate instead of saving again', async () => {
      const store: { id: string; title: string }[] = [];
      const execute = vi.fn<ExecuteFn>(async (_persona, instruction) => {
        expect(instruction.indexOf('search_knowledge')).toBeGreaterThanOrEqual(0);
        if (store.some((e) => e.title === 'Atomic rename')) {
          return response(agentJson({ skipped: [{ title: 'Atomic rename', reason: 'duplicate of k-1' }] }));
        }
        store.push({ id: 'k-1', title: 'Atomic rename' });
        return response(agentJson({ saved: [{ id: 'k-1', title: 'Atomic rename' }] }));
      });

      await run(execute);
      expect(readRecord().saved).toHaveLength(1);
      await run(execute);

      expect(readRecord().saved).toEqual([]);
      expect(store).toHaveLength(1);
    });
  });
});
