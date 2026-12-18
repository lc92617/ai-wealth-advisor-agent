import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  type SessionManager,
} from '@earendil-works/pi-coding-agent';
import type { BuiltTools } from './lumina-tools.js';

let modelRuntime: Promise<ModelRuntime> | undefined;
let agentDir: string | undefined;

/** 每个进程使用隔离的 Pi 配置目录，供应商凭据随会话从部署环境注入。 */
export function getModelRuntime(): Promise<ModelRuntime> {
  modelRuntime ??= initializeModelRuntime().catch(error => {
    modelRuntime = undefined;
    throw error;
  });
  return modelRuntime;
}

async function initializeModelRuntime(): Promise<ModelRuntime> {
  agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-agent-'));
  return ModelRuntime.create({ modelsPath: null, authPath: path.join(agentDir, 'auth.json') });
}

function samplingParams(parameters: Record<string, unknown>): Record<string, number> {
  const result: Record<string, number> = {};
  const aliases: Record<string, string> = {
    temperature: 'temperature', top_p: 'top_p', topP: 'top_p',
    presence_penalty: 'presence_penalty', presencePenalty: 'presence_penalty',
    frequency_penalty: 'frequency_penalty', frequencyPenalty: 'frequency_penalty', seed: 'seed',
  };
  for (const [name, key] of Object.entries(aliases)) {
    const value = parameters[name];
    if (typeof value === 'number' && Number.isFinite(value)) result[key] = value;
  }
  return result;
}

interface ModelOptions {
  model: string;
  baseUrl: string;
  providerId: string;
  apiKey: string;
  parameters: Record<string, unknown>;
}

export async function resolveWealthModel(options: ModelOptions) {
  const runtime = await getModelRuntime();
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([options.model, options.baseUrl, options.parameters, options.apiKey]))
    .digest('hex').slice(0, 16);
  const provider = `lumina-${options.providerId}-${fingerprint}`;
  const maxTokens = options.parameters.maxTokens ?? options.parameters.max_tokens
    ?? options.parameters.max_completion_tokens;

  if (!runtime.getProvider(provider)) {
    runtime.registerProvider(provider, {
      api: 'openai-completions',
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      models: [{
        id: options.model,
        name: options.model,
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: typeof maxTokens === 'number' && Number.isSafeInteger(maxTokens) && maxTokens > 0 ? maxTokens : 8192,
        samplingParams: samplingParams(options.parameters),
      }],
    });
  }
  const model = runtime.getModel(provider, options.model);
  if (!model) throw new Error('Lumina 配置的投顾模型注册失败');

  return { runtime, model };
}

interface CreateWealthSessionOptions {
  sessionManager: SessionManager;
  prompt: string;
  tools: BuiltTools;
  resolved: Awaited<ReturnType<typeof resolveWealthModel>>;
}

export async function createWealthAgentSession(options: CreateWealthSessionOptions) {
  const { runtime, model } = options.resolved;
  const cwd = process.cwd();
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: agentDir ?? cwd,
    systemPromptOverride: () => options.prompt,
    appendSystemPromptOverride: () => [],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();

  const built = options.tools;
  const { session } = await createAgentSession({
    cwd,
    agentDir: agentDir ?? cwd,
    model,
    thinkingLevel: 'off',
    modelRuntime: runtime,
    resourceLoader: loader,
    tools: built.toolNames,
    customTools: built.tools,
    sessionManager: options.sessionManager,
  });

  return { session, built };
}
