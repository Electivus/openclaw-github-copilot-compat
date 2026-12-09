// The module under test: the TypeScript entry by default, or the built bundle with
// PLUGIN_UNDER_TEST=dist/index.js (paths are relative to the repository root).
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const root = new URL('../../', import.meta.url);
const target = process.env.PLUGIN_UNDER_TEST
  ? pathToFileURL(resolve(root.pathname, process.env.PLUGIN_UNDER_TEST)).href
  : new URL('index.ts', root).href;
const mod = await import(target);
export const { createCopilotProvider, routeOf, modelDefinition, fusionDefinition, createFusionRouter, FusionRouteError, costFromBilling, fusionAfterCompaction, routingPrompt } = mod;
export const entry = mod.default;
export const subjectPath = target;
