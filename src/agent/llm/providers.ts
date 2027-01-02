// The AI services the assistant can sign in to, how each signs in, and which of an account's models it starts with.
import { AnthropicAdapter } from './anthropic';
import { GeminiAdapter } from './gemini';
import { newestFirst, type Adapter, type ModelInfo } from './llm';
import { OpenAIAdapter } from './openai';
import { OpenAIResponsesAdapter } from './responses';

export type ProviderId = 'anthropic' | 'openai' | 'gemini' | 'xai' | 'openrouter' | 'compatible';

export interface Provider {
  id: ProviderId;
  label: string;
  /** One line under the name. */
  blurb: string;
  baseUrl: string;
  /** `key`: an API key; `oauth`: a sign-in page (a key can be pasted too); `optional`: local servers may not need one. */
  auth: 'key' | 'oauth' | 'optional';
  /** Where to make a key. */
  keyUrl?: string;
  keyPlaceholder: string;
  /** Picks the model a new account starts with, from the ones it can use (newest first where versions say). */
  pickModel(models: ModelInfo[]): ModelInfo | undefined;
}

/** The newest model whose id matches the first pattern that matches any. */
function prefer(...patterns: RegExp[]): (models: ModelInfo[]) => ModelInfo | undefined {
  return (models) => {
    for (const p of patterns) {
      const ids = newestFirst(models.map((m) => m.id).filter((id) => p.test(id)));
      if (ids.length) return models.find((m) => m.id === ids[0]);
    }
    return models[0];
  };
}

export const PROVIDERS: readonly Provider[] = [
  {
    id: 'anthropic',
    label: 'Anthropic',
    blurb: 'Claude models, with an API key from the Claude Developer Platform',
    baseUrl: 'https://api.anthropic.com',
    auth: 'key',
    keyUrl: 'https://platform.claude.com/settings/keys',
    keyPlaceholder: 'sk-ant-…',
    pickModel: prefer(/^claude-opus-[\d-]+$/, /^claude-sonnet-[\d-]+$/),
  },
  {
    id: 'openai',
    label: 'OpenAI',
    blurb: 'GPT models, with an API key from the OpenAI Platform',
    baseUrl: 'https://api.openai.com/v1',
    auth: 'key',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyPlaceholder: 'sk-…',
    // Sol is the mid-priced line of the newer generations; the older ones were plain numbers.
    pickModel: prefer(/^gpt-\d+(\.\d+)?-sol$/, /^gpt-\d+(\.\d+)?$/, /^gpt-\d+(\.\d+)?-mini$/, /^gpt-/),
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    blurb: 'Gemini models, with an API key from Google AI Studio',
    baseUrl: 'https://generativelanguage.googleapis.com',
    auth: 'key',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyPlaceholder: 'AIza…',
    pickModel: prefer(/^gemini-[\d.]+-neon$/, /^gemini-[\d.]+-pro$/, /^gemini-[\d.]+-flash$/, /^gemini-/),
  },
  {
    id: 'xai',
    label: 'xAI',
    blurb: 'Grok models, with an API key from the xAI Console',
    baseUrl: 'https://api.x.ai/v1',
    auth: 'key',
    keyUrl: 'https://console.x.ai',
    keyPlaceholder: 'xai-…',
    pickModel: prefer(/^grok-\d+(\.\d+)?$/, /^grok-\d/),
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    blurb: 'Sign in with your OpenRouter account to use models from many providers',
    baseUrl: 'https://openrouter.ai/api/v1',
    auth: 'oauth',
    keyUrl: 'https://openrouter.ai/settings/keys',
    keyPlaceholder: 'sk-or-v1-…',
    pickModel: prefer(/^anthropic\/claude-opus/, /^anthropic\/claude-sonnet/, /^openai\/gpt-/, /^google\/gemini/),
  },
  {
    id: 'compatible',
    label: 'Local or compatible server',
    blurb: 'Ollama, LM Studio, vLLM or any OpenAI-compatible endpoint',
    baseUrl: 'http://localhost:11434/v1',
    auth: 'optional',
    keyPlaceholder: 'Optional',
    pickModel: (models) => models[0],
  },
];

export const provider = (id: ProviderId): Provider => PROVIDERS.find((p) => p.id === id)!;

/** The client for an account. */
export function adapterFor(id: ProviderId, key: string, baseUrl?: string): Adapter {
  const p = provider(id);
  const base = (baseUrl?.trim() || p.baseUrl).replace(/\/+$/, '');
  switch (id) {
    case 'anthropic':
      return new AnthropicAdapter(key, base);
    case 'gemini':
      return new GeminiAdapter(key, base);
    case 'openai':
      return new OpenAIResponsesAdapter(key, base, { service: 'OpenAI' });
    case 'xai':
      return new OpenAIAdapter(key, base, { service: 'xAI', streamUsage: true, xai: true });
    case 'openrouter':
      return new OpenAIAdapter(key, base, {
        service: 'OpenRouter',
        streamUsage: true,
        openRouter: true,
        headers: { 'X-Title': 'Messier' },
      });
    case 'compatible':
      return new OpenAIAdapter(key, base, { service: `the server at ${base}` });
  }
}
