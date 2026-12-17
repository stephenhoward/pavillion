import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { parse as parseYaml } from 'yaml';

/**
 * Guards .github/workflows/offsite_b2.ci.yaml, the one workflow that holds
 * real provider keys: they must never reach a pull request, a step other than
 * the suite's, or the run's public logs. Deliberately narrow: it checks only
 * the changes that would expose the keys, not workflow style in general.
 */

const PROJECT_ROOT = path.resolve(__dirname, '../../../..');
const WORKFLOW_PATH = path.join(PROJECT_ROOT, '.github/workflows/offsite_b2.ci.yaml');

const ENVIRONMENT = 'offsite-b2';
const TEST_COMMAND = 'npm run test:offsite-s3';
const FORBIDDEN_TRIGGERS = ['pull_request', 'pull_request_target', 'schedule'];

/** A reference to a secret, in either expression syntax. */
const SECRET_REFERENCE = /\bsecrets\s*[.[]/;

/** Strings that dump, debug or upload what a step can see. */
const FORBIDDEN_TEXT: [string, RegExp][] = [
  ['toJSON(secrets)', /toJSON\s*\(\s*secrets\s*\)/i],
  ['toJSON(env)', /toJSON\s*\(\s*env\s*\)/i],
  ['set -x', /\bset\s+-[a-wyz]*x/],
  ['printenv', /\bprintenv\b/],
  ['ACTIONS_STEP_DEBUG', /ACTIONS_STEP_DEBUG/],
  ['ACTIONS_RUNNER_DEBUG', /ACTIONS_RUNNER_DEBUG/],
  ['actions/upload-artifact', /actions\/upload-artifact/],
];

type Node = Record<string, any>;

/** Every key and string value in the document, with the path to it. */
function* walk(node: unknown, at: (string | number)[] = []): Generator<{ at: (string | number)[]; text: string }> {
  if (typeof node === 'string') {
    yield { at, text: node };
  }
  else if (Array.isArray(node)) {
    for (const [index, child] of node.entries()) {
      yield* walk(child, [...at, index]);
    }
  }
  else if (typeof node === 'object' && node !== null) {
    for (const [key, child] of Object.entries(node)) {
      yield { at: [...at, key], text: key };
      yield* walk(child, [...at, key]);
    }
  }
}

function triggersOf(workflow: Node): string[] {
  // yaml parses a bare `on:` key as the string "on", but guard against the
  // YAML 1.1 boolean reading too.
  const on = workflow.on ?? workflow.true;
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) return on;
  return Object.keys(on ?? {});
}

/** What makes the workflow unsafe to hold keys; empty when it is safe. */
function violations(workflow: Node): string[] {
  const found: string[] = [];

  for (const trigger of triggersOf(workflow)) {
    if (FORBIDDEN_TRIGGERS.includes(trigger)) {
      found.push(`trigger ${trigger}`);
    }
  }

  const jobs = Object.entries<Node>(workflow.jobs ?? {});
  if (jobs.length === 0) {
    found.push('no job');
  }
  for (const [name, job] of jobs) {
    const environment = typeof job.environment === 'object' ? job.environment?.name : job.environment;
    if (environment !== ENVIRONMENT) {
      found.push(`job ${name} is not on environment ${ENVIRONMENT}`);
    }
    for (const [index, step] of ((job.steps ?? []) as Node[]).entries()) {
      if (typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@')
        && step.with?.['persist-credentials'] !== false) {
        found.push(`job ${name} step ${index}: checkout without persist-credentials: false`);
      }
      if (typeof step.run === 'string' && /\bnpm ci\b/.test(step.run) && step.env !== undefined) {
        found.push(`job ${name} step ${index}: npm ci has an env`);
      }
    }
  }

  for (const { at, text } of walk(workflow)) {
    // The only place a secret may be named: a variable in the env of the step
    // that runs the suite.
    const [jobsKey, jobName, stepsKey, stepIndex, envKey] = at;
    const step = jobsKey === 'jobs' && stepsKey === 'steps'
      ? workflow.jobs?.[jobName]?.steps?.[stepIndex]
      : undefined;
    const inTestStepEnv = at.length === 6 && envKey === 'env' && step?.run === TEST_COMMAND;
    if (SECRET_REFERENCE.test(text) && !inTestStepEnv) {
      found.push(`secret referenced at ${at.join('.')}`);
    }
    if (at[at.length - 1] === 'secrets' && text === 'secrets') {
      found.push(`secrets key at ${at.join('.')}`);
    }
    for (const [label, pattern] of FORBIDDEN_TEXT) {
      if (pattern.test(text)) {
        found.push(`${label} at ${at.join('.')}`);
      }
    }
  }

  return found;
}

function loadWorkflow(): Node {
  return parseYaml(fs.readFileSync(WORKFLOW_PATH, 'utf-8'));
}

/** The workflow's index of the step matching a predicate, in its one job. */
function stepIndex(workflow: Node, match: (step: Node) => boolean): [string, number] {
  const [jobName, job] = Object.entries<Node>(workflow.jobs)[0];
  const index = (job.steps as Node[]).findIndex(match);
  expect(index).toBeGreaterThanOrEqual(0);
  return [jobName, index];
}

describe('offsite_b2.ci.yaml', () => {
  it('should hold the B2 keys only where no pull request or log can reach them', () => {
    expect(violations(loadWorkflow())).toEqual([]);
  });

  it('should run the suite and install dependencies in separate steps', () => {
    const workflow = loadWorkflow();
    stepIndex(workflow, (step) => step.run === TEST_COMMAND);
    stepIndex(workflow, (step) => typeof step.run === 'string' && /\bnpm ci\b/.test(step.run));
  });

  // Each forbidden change, applied to the real workflow, must be caught.
  const testStep = (workflow: Node): Node => {
    const [job, index] = stepIndex(workflow, (step) => step.run === TEST_COMMAND);
    return workflow.jobs[job].steps[index];
  };
  const npmCiStep = (workflow: Node): Node => {
    const [job, index] = stepIndex(workflow, (step) => typeof step.run === 'string' && /\bnpm ci\b/.test(step.run));
    return workflow.jobs[job].steps[index];
  };
  const checkoutStep = (workflow: Node): Node => {
    const [job, index] = stepIndex(workflow, (step) => String(step.uses).startsWith('actions/checkout@'));
    return workflow.jobs[job].steps[index];
  };
  const firstJob = (workflow: Node): Node => Object.values<Node>(workflow.jobs)[0];

  const mutations: [string, (workflow: Node) => void][] = [
    ['a pull_request trigger', (w) => { w.on.pull_request = { branches: ['main'] }; }],
    ['a pull_request_target trigger', (w) => { w.on.pull_request_target = null; }],
    ['a schedule trigger', (w) => { w.on.schedule = [{ cron: '0 3 * * *' }]; }],
    ['no environment', (w) => { delete firstJob(w).environment; }],
    ['another environment', (w) => { firstJob(w).environment = 'production'; }],
    ['a secret in the workflow env', (w) => { w.env = { KEY: '${{ secrets.OFFSITE_S3_WRITER_SECRET_KEY }}' }; }],
    ['a secret in the job env', (w) => { firstJob(w).env = { KEY: '${{ secrets.OFFSITE_S3_WRITER_SECRET_KEY }}' }; }],
    ['a secret in the test step run', (w) => { testStep(w).run = 'echo ${{ secrets.OFFSITE_S3_WRITER_SECRET_KEY }}'; }],
    ['a secret in another step', (w) => { npmCiStep(w).run = 'npm ci --token ${{ secrets["NPM_TOKEN"] }}'; }],
    ['checkout persisting credentials', (w) => { delete checkoutStep(w).with['persist-credentials']; }],
    ['an env on npm ci', (w) => { npmCiStep(w).env = { NODE_ENV: 'test' }; }],
    ['secrets: inherit', (w) => { firstJob(w).secrets = 'inherit'; }],
    ['toJSON(secrets)', (w) => { testStep(w).env.ALL = '${{ toJSON(secrets) }}'; }],
    ['toJSON(env)', (w) => { npmCiStep(w).run = 'echo \'${{ toJSON(env) }}\''; }],
    ['set -x', (w) => { testStep(w).run = `set -x\n${TEST_COMMAND}`; }],
    ['set -ex', (w) => { testStep(w).run = `set -ex\n${TEST_COMMAND}`; }],
    ['printenv', (w) => { npmCiStep(w).run = 'printenv && npm ci'; }],
    ['ACTIONS_STEP_DEBUG', (w) => { w.env = { ACTIONS_STEP_DEBUG: 'true' }; }],
    ['ACTIONS_RUNNER_DEBUG', (w) => { firstJob(w).env = { ACTIONS_RUNNER_DEBUG: 'true' }; }],
    ['actions/upload-artifact', (w) => { firstJob(w).steps.push({ uses: 'actions/upload-artifact@v4' }); }],
  ];

  it.each(mutations)('should catch %s', (_label, mutate) => {
    const workflow = loadWorkflow();
    mutate(workflow);
    expect(violations(workflow)).not.toEqual([]);
  });
});
