// Everything scripts/eval.mjs uses, bundled once so the engine's singletons exist once.
export * from '../src/cli/index';
export { TASKS } from './tasks';
export { referenceAdapter, runTrial } from './trial';
export { compare, report } from './report';
export { PROVIDERS, adapterFor, provider } from '../src/agent/llm/providers';
