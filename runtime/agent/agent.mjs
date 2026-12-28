import { Agent } from '@earendil-works/pi-agent-core';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { readFileSync, writeFileSync, renameSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Fault, Waiting } from './queue.mjs';
import { capabilities } from './tools.mjs';
import { voiceEnabled, voiceCapabilities } from './voice.mjs';

const prompt = readFileSync(new URL('./AGENTS.md', import.meta.url), 'utf8');

export class AgentPreferences {
  constructor(home) {
    this.path = join(home, '.interva', 'agent.json');
    this.values = { prompt: '', timeout: 180, max_tokens: 1024 };
    try {
      this.values = this.validate(JSON.parse(readFileSync(this.path, 'utf8')));
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Fault('agent_config_unreadable');
    }
  }
  validate({ prompt, timeout, max_tokens }) {
    if (
      typeof prompt !== 'string' ||
      [...prompt].length > 2000 ||
      !Number.isInteger(timeout) ||
      timeout < 30 ||
      timeout > 600 ||
      !Number.isInteger(max_tokens) ||
      max_tokens < 128 ||
      max_tokens > 4096
    )
      throw new Fault('invalid_agent_settings');
    return { prompt: prompt.trim(), timeout, max_tokens };
  }
  save(input) {
    const values = this.validate(input);
    const tmp = this.path + '.new';
    rmSync(tmp, { force: true });
    writeFileSync(tmp, JSON.stringify(values), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, this.path);
    this.values = values;
    return values;
  }
}

export class Gateway {
  constructor(home) {
    const dir = join(home, '.interva');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.path = join(dir, 'gateway.json');
    try {
      this.config = JSON.parse(readFileSync(this.path, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Fault('gateway_config_unreadable');
    }
    this.state = this.config ? 'configured' : 'unconfigured';
  }
  set({ base_url, model, api_key = '' }) {
    let url;
    try {
      url = new URL(base_url);
    } catch {
      throw new Fault('invalid_gateway');
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      typeof model !== 'string' ||
      !/^[a-zA-Z0-9_.:/@+-]{1,160}$/.test(model) ||
      typeof api_key !== 'string' ||
      api_key.length > 8192 ||
      /[\r\n]/.test(api_key)
    )
      throw new Fault('invalid_gateway');
    const config = { base_url: url.href.replace(/\/+$/, ''), model, api_key };
    const tmp = this.path + '.new';
    rmSync(tmp, { force: true });
    writeFileSync(tmp, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, this.path);
    this.config = config;
    this.state = 'configured';
  }
  publicConfig() {
    return { ...this.status(), base_url: this.config?.base_url || '', has_key: !!this.config?.api_key };
  }
  configure({ base_url, model, key_mode, api_key }) {
    if (key_mode === 'keep') {
      let normalized;
      try {
        normalized = new URL(base_url).href.replace(/\/+$/, '');
      } catch {
        throw new Fault('invalid_gateway');
      }
      if (!this.config || normalized !== this.config.base_url) throw new Fault('gateway_key_required');
      api_key = this.config.api_key;
    } else if (key_mode === 'none') api_key = '';
    else if (key_mode !== 'replace' || typeof api_key !== 'string' || !api_key.trim())
      throw new Fault('invalid_key');
    this.set({ base_url, model, api_key });
    return this.publicConfig();
  }
  clear() {
    rmSync(this.path, { force: true });
    this.config = undefined;
    this.state = 'unconfigured';
  }
  status() {
    return { model: this.config?.model || '', model_state: this.state };
  }
}

export function chatModel(config, preferences) {
  return {
    id: config.model,
    name: config.model,
    provider: 'interva',
    api: 'openai-completions',
    baseUrl: config.base_url,
    reasoning: false,
    input: ['text'],
    contextWindow: 32768,
    maxTokens: Math.max(2048, preferences.max_tokens ?? 1024),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      maxTokensField: 'max_tokens',
    },
  };
}

export async function runPi({
  gateway,
  text,
  files,
  event = () => {},
  signal,
  check = false,
  requireTools = [],
  grounded = false,
  audio = false,
  preferences = {},
}) {
  const config = gateway.config;
  if (!config) throw new Waiting('model_required');
  const model = chatModel(config, preferences);
  const allowed = check ? {} : capabilities(files);
  if (audio && !check) {
    if (!voiceEnabled) throw new Waiting('voice_not_enabled');
    Object.assign(allowed, voiceCapabilities());
  }
  const completed = new Set();
  let blocked,
    toolError,
    requests = 0,
    calls = 0;
  const tools = Object.entries(allowed).map(([name, [description, properties, execute]]) => ({
    name,
    label: name,
    description,
    parameters: {
      type: 'object',
      properties,
      required: Object.keys(properties),
      additionalProperties: false,
    },
    async execute(_id, args, toolSignal) {
      if (blocked) throw blocked;
      if (++calls > 12) throw new Fault('tool_limit');
      try {
        const data = await execute(args, toolSignal);
        completed.add(name);
        return { content: [{ type: 'text', text: JSON.stringify(data) }], details: {} };
      } catch (err) {
        // Never pass stderr, credentials, local filenames or stack traces to a provider.
        if (err instanceof Waiting) blocked = err;
        toolError = err instanceof Fault ? err : new Fault('tool_failed');
        throw toolError;
      }
    },
  }));
  const agent = new Agent({
    initialState: {
      systemPrompt: check
        ? 'Answer only with OK.'
        : prompt + (preferences.prompt ? '\nOperator preferences:\n' + preferences.prompt : ''),
      model,
      tools,
      thinkingLevel: 'off',
    },
    toolExecution: 'sequential',
    streamFn: (m, context, opts) => {
      if (++requests > 8) throw new Fault('turn_limit');
      const required = requireTools.find((name) => !completed.has(name));
      const toolChoice = required ? { type: 'function', function: { name: required } } : undefined;
      event('model_request');
      return streamSimple(m, context, {
        ...opts,
        toolChoice,
        // Restrict the current turn to the explicitly requested tool. The SDK still
        // validates its arguments, and actual success is verified independently.
        onPayload: (body) => {
          if (!required) return body;
          return {
            ...body,
            parallel_tool_calls: false,
            tools: body.tools.filter((tool) => tool.function.name === required),
          };
        },
        apiKey: config.api_key || 'interva-local',
        maxTokens: preferences.max_tokens ?? 1024,
        maxRetries: 0,
        fetch: (url, params) => fetch(url, { ...params, redirect: 'error' }),
      });
    },
    finishTurn: () => (blocked || calls > 12 ? { action: 'end' } : undefined),
  });
  agent.subscribe((e) => {
    if (e.type === 'turn_start') event('turn');
    if (e.type === 'tool_execution_start' && Object.hasOwn(allowed, e.toolName))
      event('tool_start', e.toolName);
    if (e.type === 'tool_execution_end') {
      if (e.isError) toolError ??= new Fault('invalid_tool_call');
      event(e.isError ? 'tool_failed' : 'tool_ok', Object.hasOwn(allowed, e.toolName) ? e.toolName : null);
    }
    if (
      e.type === 'message_end' &&
      e.message.role === 'assistant' &&
      !['aborted', 'error'].includes(e.message.stopReason)
    )
      event('model_response');
  });
  const abort = () => agent.abort();
  signal.throwIfAborted();
  signal.addEventListener('abort', abort, { once: true });
  try {
    await agent.prompt(text);
    if (blocked) throw blocked;
    signal.throwIfAborted();
    const last = agent.state.messages.at(-1);
    if (last?.stopReason === 'length') throw new Fault('model_output_limit');
    if (agent.state.errorMessage || last?.role !== 'assistant' || last.stopReason !== 'stop')
      throw new Fault('model_failed');
    if (toolError) throw toolError;
    if ((grounded && !completed.size) || requireTools.some((name) => !completed.has(name)))
      throw new Fault('missing_tool_evidence');
    const answer = last.content
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('\n')
      .trim();
    if (!answer) throw new Fault('empty_response');
    if (gateway.config === config) gateway.state = 'verified';
    return answer.slice(0, 16384);
  } catch (e) {
    if (e instanceof Waiting || e === toolError || e.message === 'missing_tool_evidence' || signal.aborted)
      throw e;
    if (gateway.config === config && !(e instanceof Fault && e.message === 'model_output_limit'))
      gateway.state = 'error';
    throw e instanceof Fault ? e : new Fault('model_failed');
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
