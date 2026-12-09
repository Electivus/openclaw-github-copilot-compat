import test from 'node:test';
import assert from 'node:assert/strict';
import { entry, subjectPath } from './subject.mjs';

test('plugin entry registers exactly the github-copilot-compat provider (' + subjectPath.split('/').slice(-2).join('/') + ')', () => {
  const providers = [];
  const hooks = [];
  entry.register({ pluginConfig: {}, registerProvider: p => providers.push(p), on: (name, handler) => hooks.push([name, typeof handler]) });
  assert.deepEqual(providers.map(p => p.id), ['github-copilot-compat']);
  // Fusion routes a session again after OpenClaw compacts it.
  assert.deepEqual(hooks, [['after_compaction', 'function']]);
  const [p] = providers;
  for (const hook of ['catalog', 'prepareDynamicModel', 'resolveDynamicModel', 'prepareRuntimeAuthV2', 'createStreamFn', 'wrapStreamFn']) assert.ok(p[hook], hook);
  assert.equal(p.createStreamFn({ provider: p.id, modelId: 'claude-haiku-4.5', model: { api: 'openai-completions' } }), undefined);
});
