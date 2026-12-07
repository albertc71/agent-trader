import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  acceptedEfforts,
  assertModelAllowed,
  BUILT_IN_FAMILY,
  cliModels,
  isSubscriptionCli,
  ModelPolicyError,
  parseEffort,
  PROVIDERS,
  registeredRates,
} from './models.ts';
import type { Effort, ModelRates, Provider } from './models.ts';

export const DEFAULT_LLM_CONFIG_PATH = fileURLToPath(new URL('../../config/llm.json', import.meta.url));

export const AUTHOR_ROLE = 'strategyAuthor';
export const VALIDATOR_ROLE = 'adversarialValidator';

export const DEFAULT_BASE_URLS = Object.freeze({
  openai: 'https://api.openai.com/v1',
  xai: 'https://api.x.ai/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta',
});
export type HttpProvider = keyof typeof DEFAULT_BASE_URLS;

export interface Endpoint {
  baseUrl: string;
  family: string;
  needsKey: boolean;
  prices: Record<string, ModelRates>;
}

export interface Route {
  role: string;
  provider: Provider;
  model: string;
  effort: Effort;
  maxOutputTokens: number;
  endpoint?: string;
  family: string;
  needsKey: boolean;
  // Null only for the subscription CLI routes, which run on the person's own plan and cost nothing per call.
  rates: ModelRates | null;
  baseUrl?: string;
}

export interface LlmConfig {
  allowFableModels: boolean;
  baseUrls: Record<HttpProvider, string>;
  endpoints: Record<string, Endpoint>;
  roles: Record<string, Route>;
}

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/;
const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const ROLE_NAME = /^[A-Za-z][A-Za-z0-9-]{0,39}$/;
const FAMILY = /^[a-z][a-z0-9-]{0,29}$/;

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function onlyKeys(obj: Record<string, unknown>, allowed: string[], label: string) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new TypeError(`Unknown ${label} setting ${key}`);
  }
}

// A key is sent to this address, so it must be TLS, or plain HTTP only to this computer.
function parseBaseUrl(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new TypeError(`${label} must be a URL`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`${label} must be a URL`);
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) {
    throw new RangeError(`${label} must use https, or http only on 127.0.0.1 or localhost`);
  }
  if (url.username || url.password || url.search || url.hash) throw new RangeError(`${label} must not carry credentials, a query or a fragment`);
  return value.replace(/\/+$/, '');
}

function price(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1000) {
    throw new RangeError(`${label} must be a number of US dollars per 1M tokens from 0 to 1000`);
  }
  return value;
}

function parseEndpoint(name: string, value: unknown): Endpoint {
  const label = `endpoints.${name}`;
  const obj = asObject(value, label);
  onlyKeys(obj, ['baseUrl', 'family', 'needsKey', 'prices'], label);
  if (typeof obj.family !== 'string' || !FAMILY.test(obj.family)) {
    throw new RangeError(`${label}.family must name the model vendor in lowercase, such as meta or mistral`);
  }
  if (typeof obj.needsKey !== 'boolean') throw new TypeError(`${label}.needsKey must be a boolean`);
  const prices: Record<string, ModelRates> = {};
  for (const [model, raw] of Object.entries(asObject(obj.prices, `${label}.prices`))) {
    if (!MODEL_NAME.test(model)) throw new RangeError(`${label}.prices has an invalid model name ${model}`);
    const p = asObject(raw, `${label}.prices.${model}`);
    onlyKeys(p, ['inputPerMillionUsd', 'outputPerMillionUsd', 'cacheReadPerMillionUsd'], `${label}.prices.${model}`);
    const input = price(p.inputPerMillionUsd, `${label}.prices.${model}.inputPerMillionUsd`);
    prices[model] = {
      inputPerMillionUsd: input,
      outputPerMillionUsd: price(p.outputPerMillionUsd, `${label}.prices.${model}.outputPerMillionUsd`),
      cacheReadPerMillionUsd: p.cacheReadPerMillionUsd === undefined ? input : price(p.cacheReadPerMillionUsd, `${label}.prices.${model}.cacheReadPerMillionUsd`),
      cacheWritePerMillionUsd: input,
    };
  }
  return { baseUrl: parseBaseUrl(obj.baseUrl, `${label}.baseUrl`), family: obj.family, needsKey: obj.needsKey, prices };
}

function parseRoute(role: string, value: unknown, config: Omit<LlmConfig, 'roles'>): Route {
  const label = `roles.${role}`;
  const obj = asObject(value, label);
  onlyKeys(obj, ['provider', 'model', 'effort', 'maxOutputTokens', 'endpoint'], label);
  if (typeof obj.provider !== 'string' || !(PROVIDERS as readonly string[]).includes(obj.provider)) {
    throw new TypeError(`${label}.provider must be one of ${PROVIDERS.join(', ')}`);
  }
  const provider = obj.provider as Provider;
  if (typeof obj.model !== 'string' || !MODEL_NAME.test(obj.model)) throw new RangeError(`${label}.model must be a model name`);
  const model = obj.model;
  assertModelAllowed(provider, model, config.allowFableModels);
  const effort = parseEffort(obj.effort, label);
  const max = obj.maxOutputTokens;
  if (typeof max !== 'number' || !Number.isInteger(max) || max < 64 || max > 65_536) {
    throw new RangeError(`${label}.maxOutputTokens must be a whole number from 64 to 65536`);
  }

  if (provider === 'openai-compatible') {
    if (typeof obj.endpoint !== 'string' || !Object.hasOwn(config.endpoints, obj.endpoint)) {
      throw new RangeError(`${label}.endpoint must name an entry of endpoints`);
    }
    const endpoint = config.endpoints[obj.endpoint];
    const rates = Object.hasOwn(endpoint.prices, model) ? endpoint.prices[model] : null;
    if (!rates) throw new ModelPolicyError(`${label}: model ${model} has no price in endpoints.${obj.endpoint}.prices`);
    return { role, provider, model, effort, maxOutputTokens: max, endpoint: obj.endpoint, family: endpoint.family, needsKey: endpoint.needsKey, rates, baseUrl: endpoint.baseUrl };
  }
  if (obj.endpoint !== undefined) throw new TypeError(`${label}.endpoint applies only to openai-compatible`);

  const family = BUILT_IN_FAMILY[provider];
  if (provider === 'claude-cli') return { role, provider, model, effort, maxOutputTokens: max, family, needsKey: false, rates: null };
  if (isSubscriptionCli(provider)) {
    const efforts = acceptedEfforts(provider, model) ?? [];
    if (efforts.length === 0) throw new ModelPolicyError(`${label}: ${provider} offers ${cliModels(provider).join(', ')}, not ${model}`);
    if (!efforts.includes(effort)) throw new ModelPolicyError(`${label}: ${provider} ${model} takes effort ${efforts.join(', ')}, not ${effort}`);
    return { role, provider, model, effort, maxOutputTokens: max, family, needsKey: false, rates: null };
  }
  const rates = registeredRates(provider, model);
  if (!rates) throw new ModelPolicyError(`${label}: ${provider} model ${model} is not in the price registry, so its spend cannot be capped`);
  const efforts = acceptedEfforts(provider, model);
  if (efforts && !efforts.includes(effort)) {
    throw new ModelPolicyError(efforts.length
      ? `${label}: ${provider} ${model} takes effort ${efforts.join(', ')}, not ${effort}`
      : `${label}: ${provider} ${model} cannot turn reasoning off, and its output limit does not cap reasoning tokens, so its spend cannot be capped`);
  }
  const baseUrl = provider === 'anthropic-api' ? undefined : config.baseUrls[provider];
  return { role, provider, model, effort, maxOutputTokens: max, family, needsKey: true, rates, ...(baseUrl ? { baseUrl } : {}) };
}

export function parseLlmConfig(value: unknown): LlmConfig {
  const obj = asObject(value, 'LLM config');
  onlyKeys(obj, ['allowFableModels', 'baseUrls', 'endpoints', 'roles'], 'LLM config');
  if (typeof obj.allowFableModels !== 'boolean') throw new TypeError('allowFableModels must be a boolean');

  const baseUrls: Record<HttpProvider, string> = { ...DEFAULT_BASE_URLS };
  if (obj.baseUrls !== undefined) {
    const raw = asObject(obj.baseUrls, 'baseUrls');
    onlyKeys(raw, Object.keys(DEFAULT_BASE_URLS), 'baseUrls');
    for (const [provider, url] of Object.entries(raw)) baseUrls[provider as HttpProvider] = parseBaseUrl(url, `baseUrls.${provider}`);
  }

  const endpoints: Record<string, Endpoint> = {};
  for (const [name, raw] of Object.entries(asObject(obj.endpoints ?? {}, 'endpoints'))) {
    if (!NAME.test(name)) throw new RangeError(`Endpoint name ${name} must be lowercase letters, digits and hyphens`);
    endpoints[name] = parseEndpoint(name, raw);
  }

  const base = { allowFableModels: obj.allowFableModels, baseUrls, endpoints };
  const roles: Record<string, Route> = {};
  for (const [role, raw] of Object.entries(asObject(obj.roles, 'roles'))) {
    if (!ROLE_NAME.test(role)) throw new RangeError(`Role name ${role} must be letters, digits and hyphens`);
    roles[role] = parseRoute(role, raw, base);
  }

  const author = roles[AUTHOR_ROLE];
  const validator = roles[VALIDATOR_ROLE];
  if (author && validator && author.family === validator.family) {
    throw new ModelPolicyError(`${AUTHOR_ROLE} and ${VALIDATOR_ROLE} both use the ${author.family} family; the Validator must come from a different provider family`);
  }
  return { ...base, roles };
}

export function loadLlmConfig(path = DEFAULT_LLM_CONFIG_PATH): LlmConfig {
  return parseLlmConfig(JSON.parse(readFileSync(path, 'utf8')));
}

export function requireRoutes(config: LlmConfig, roles: readonly string[]): Record<string, Route> {
  const out: Record<string, Route> = {};
  for (const role of roles) {
    if (!Object.hasOwn(config.roles, role)) throw new RangeError(`config/llm.json has no route for role ${role}`);
    out[role] = config.roles[role];
  }
  return out;
}
