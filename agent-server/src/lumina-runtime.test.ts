import assert from 'node:assert/strict';
import { createCipheriv, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import mysql from 'mysql2/promise';
import type { Request, Response as ExpressResponse } from 'express';

function modelResponse(step: number): Response {
  const chunk = (delta: object, reason: string | null, usage?: object) => ({
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'test-model',
    choices: [{ index: 0, delta, finish_reason: reason }],
    usage,
  });
  const first = step === 0 ? {
    tool_calls: [{
      index: 0, id: 'call_finance', type: 'function',
      function: { name: 'finance_data', arguments: '{"query":"示例"}' },
    }],
  } : { content: step === 1 ? '首轮回答' : '第二轮回答' };
  const frames = [
    chunk(first, null),
    chunk({}, step === 0 ? 'tool_calls' : 'stop', { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 }),
  ];
  return new Response(frames.map(value => 'data: ' + JSON.stringify(value) + '\n\n').join('') + 'data: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

test('Pi 仅通过数据库访问 Lumina 并原子提交轮次、消息和用量', async t => {
  process.env.WEALTH_ADVISOR_PROXY_KEY = 'a'.repeat(32);
  process.env.LUMINA_PI_TOOL_URL_FINANCE_TEST = 'https://data.example/api';
  process.env.LUMINA_PI_DB_HOST = 'mysql';
  process.env.LUMINA_PI_DB_USER = 'pi-database';
  const encryptionKey = 'test-shared-crypto-key';
  process.env.LUMINA_CRYPTO_KEY = encryptionKey;
  let providerApiKey = 'provider-model-key';
  function encryptedCredential() {
    const iv = Buffer.alloc(12, 1);
    const key = createHash('sha256').update(encryptionKey).digest();
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    return Buffer.concat([iv, cipher.update(providerApiKey, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
  }

  type Turn = {
    turn_id: string; status: string; live: number; user_message: string; tool_names: string;
    checkpoint: string | null; inputTokens?: number; outputTokens?: number; memoryMessageId?: string;
  };
  const turns: Turn[] = [];
  const messages: { role: string; content: string; tokens: number }[] = [];
  const toolUsages: unknown[][] = [];
  const events: string[] = [];
  const queries: string[] = [];
  const actor = { agentId: '99', tenantId: '9', userId: '12', tabs: ['agent'] };
  let conversationUuid: string;
  let promptVersion = 0;
  let messageCount = 0;
  let cancelledChecks = 0;
  let modelCalls = 0;
  let toolCalls = 0;
  const modelMessages: string[] = [];

  const connection = {
    beginTransaction: async () => {},
    query: async (sql: string) => {
      queries.push(sql);
      return sql.includes('LAST_INSERT_ID') ? [[{ id: String(messages.length) }]] : [[]];
    },
    execute: async (sql: string, parameters: unknown[]) => {
      queries.push(sql);
      if (sql.includes('FROM lumina_agent')) {
        assert.match(sql, /PI_RUNTIME/);
        if (!sql.includes('SELECT external_config')) {
          assert.match(sql, /tenant_id = 0 AND runtime_key = \?/);
          assert.deepEqual(parameters, ['wealth-workbench']);
          return [[{ id: '99' }]];
        }
        const [id, tenant, workspaceKey] = parameters;
        assert.equal(workspaceKey, 'wealth-workbench');
        if (id !== '99' && !(tenant === '9' && id === '1001')) return [[]];
        const dedicated = id === '99';
        return [[{
          external_config: JSON.stringify({
            protocol: 'PI_RUNTIME', runtimePromptName: 'advisor', runtimeProviderId: dedicated ? undefined : '7',
          }),
          llm_config: dedicated ? JSON.stringify({
            modelType: 'openai', modelName: 'test-model', baseUrl: 'https://model.example/v1', temperature: 0.2, maxTokens: 2048,
          }) : null,
          api_key_enc: dedicated ? encryptedCredential() : null,
          tools: 'finance_data',
          config_tenant_id: '0',
        }]];
      }
      if (sql.includes('FROM lumina_llm_provider')) {
        assert.deepEqual(parameters, ['7', '0']);
        assert.match(sql, /api_key_enc/);
        return [[{ default_model: 'test-model', base_url: 'https://model.example/v1',
          default_params: '{"temperature":0.2,"maxTokens":2048}', api_key_enc: encryptedCredential() }]];
      }
      if (sql.includes('FROM lumina_tool_definition')) {
        assert.deepEqual(parameters, ['0', '0']);
        return [[{
          name: 'finance_data', label: '金融数据', description: '查询金融数据', kind: 'FLOW', enabled: 1,
          parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
          config: { endpointEnv: 'LUMINA_PI_TOOL_URL_FINANCE_TEST', flows: { search: '1' }, requiredTab: 'agent' },
        }]];
      }
      if (sql.includes('FROM lumina_prompt')) {
        assert.deepEqual(parameters, ['advisor', '0', '0']);
        promptVersion++;
        return [[{ id: '11', version: promptVersion, content: `第${promptVersion}版提示词` }]];
      }
      if (sql.includes('INSERT INTO lumina_conversation')) {
        assert.deepEqual(parameters.slice(1, 4), ['9', '99', '12']);
        conversationUuid = String(parameters[0]);
        return [{}];
      }
      if (sql.includes('SELECT CAST(conversation_id')) {
        const [uuid, tenant, agent, user] = parameters;
        return [uuid === conversationUuid && tenant === '9' && agent === '99' && user === '12' ? [{ id: '100' }] : []];
      }
      if (sql.includes('ORDER BY id DESC LIMIT 1 FOR UPDATE')) {
        assert.deepEqual(parameters, ['100', '9']);
        return [turns.slice(-1)];
      }
      if (sql.includes('INSERT INTO lumina_pi_runtime_turn')) {
        assert.deepEqual(parameters.slice(1, 3), ['9', '100']);
        assert.deepEqual(parameters.slice(4), ['0', 'test-model', `11:${promptVersion}`, 'finance_data']);
        turns.push({ turn_id: String(parameters[0]), status: 'RUNNING', live: 1,
          user_message: String(parameters[3]), tool_names: String(parameters[7]), checkpoint: null });
        return [{}];
      }
      if (sql.includes('FROM lumina_long_term_memory')) {
        assert.deepEqual(parameters, ['9', '12', '99', 20]);
        return [[{ content: '历史偏好' }]];
      }
      if (sql.includes('FROM lumina_message')) return [[...messages].reverse()];
      if (sql.includes('JOIN lumina_conversation')) {
        cancelledChecks++;
        const [id, uuid, tenant, agent, user] = parameters;
        return [uuid === conversationUuid && tenant === '9' && agent === '99' && user === '12'
          ? turns.filter(turn => turn.turn_id === id) : []];
      }
      if (sql.includes('SELECT status') && sql.includes('FROM lumina_pi_runtime_turn')) {
        assert.deepEqual(parameters.slice(1), ['100', '9']);
        return [turns.filter(turn => turn.turn_id === parameters[0])];
      }
      if (sql.includes('INSERT INTO lumina_message')) {
        assert.equal(parameters[0], '100');
        messages.push({ role: sql.includes("'assistant'") ? 'assistant' : 'user',
          content: String(parameters[1]), tokens: Number(parameters[2]) });
        return [{}];
      }
      if (sql.includes('SET status = ?, input_tokens')) {
        const target = turns.find(turn => turn.turn_id === parameters[6]);
        assert.ok(target);
        target.status = String(parameters[0]);
        target.inputTokens = Number(parameters[1]);
        target.outputTokens = Number(parameters[2]);
        target.checkpoint = parameters[3] as string | null;
        target.memoryMessageId = parameters[4] as string | undefined;
        return [{}];
      }
      if (sql.includes('SET checkpoint = NULL')) {
        turns.filter(turn => turn.turn_id !== parameters[2]).forEach(turn => { turn.checkpoint = null; });
        return [{}];
      }
      if (sql.includes('SET message_count =')) {
        messageCount += Number(parameters[0]);
        return [{}];
      }
      if (sql.includes('INSERT INTO lumina_tool_usage')) {
        toolUsages.push(parameters);
        return [{}];
      }
      if (sql.includes("SET status = 'CANCELLING'")) {
        const turn = turns.find(item => item.turn_id === parameters[0]);
        assert.ok(turn);
        turn.status = 'CANCELLING';
        return [{}];
      }
      throw new Error('Unexpected SQL: ' + sql);
    },
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  };
  t.mock.method(mysql, 'createPool', () => ({ getConnection: async () => connection, execute: connection.execute }));

  t.mock.method(globalThis, 'fetch', async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const upstream = new globalThis.Request(input, init);
    const url = new URL(upstream.url);
    assert.equal(upstream.headers.get('X-Pi-Runtime-Key'), null);
    if (url.hostname === 'model.example') {
      assert.equal(url.pathname, '/v1/chat/completions');
      assert.equal(upstream.headers.get('Authorization'), 'Bearer ' + providerApiKey);
      const body = await upstream.json() as { model: string; messages: unknown[]; temperature: number };
      assert.equal(body.model, 'test-model');
      assert.equal(body.temperature, 0.2);
      modelMessages.push(JSON.stringify(body.messages));
      return modelResponse(modelCalls++);
    }
    assert.equal(url.hostname, 'data.example', 'Pi calls the configured data provider directly');
    assert.equal(url.pathname, '/api');
    assert.equal(upstream.headers.get('Authorization'), null);
    assert.equal(url.searchParams.get('flowId'), '1');
    assert.deepEqual(JSON.parse(url.searchParams.get('inputVariableValue')!), { query: '示例' });
    toolCalls++;
    return Response.json({ code: 0, data: { text: '工具结果' } });
  });

  const { runLuminaChat } = await import('./routes/lumina-chat.js');
  const store = await import('./lumina-turn-store.js');
  const { getWorkspaceAgent } = await import('./lumina-metadata.js');
  assert.deepEqual(await getWorkspaceAgent('wealth-workbench'), { id: '99' });
  await assert.rejects(getWorkspaceAgent('another-workbench'), { statusCode: 404 });
  const runtime = await import('./lumina-runtime.js');
  const headers: Record<string, string> = {
    'X-Tenant-Id': actor.tenantId, 'X-User-Id': actor.userId, 'X-Wealth-Advisor-Tabs': 'agent',
  };
  const request = { get: (name: string) => headers[name] } as Request;
  function response(): ExpressResponse {
    return Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      writeHead: () => {},
      write: (frame: string) => {
        if (frame.startsWith('data: ')) {
          const parsed = JSON.parse(frame.slice(6));
          assert.notEqual(parsed.event, 'error', parsed.error);
          if (parsed.event === 'done') assert.equal(turns.at(-1)?.status, 'COMPLETED');
          events.push(parsed.event);
        }
      },
      end: () => {},
    }) as unknown as ExpressResponse;
  }

  await runLuminaChat(request, response(), actor.agentId, '第一轮问题');
  providerApiKey = 'rotated-model-key';
  await runLuminaChat(request, response(), actor.agentId, '第二轮问题', conversationUuid!);
  assert.equal(toolCalls, 1);
  assert.equal(modelCalls, 3);
  assert.match(modelMessages[0], /第1版提示词/);
  assert.match(modelMessages[2], /第2版提示词/);
  assert.match(modelMessages[2], /历史偏好/);
  assert.match(modelMessages[2], /首轮回答/);
  assert.deepEqual(messages.map(message => message.content), ['第一轮问题', '首轮回答', '第二轮问题', '第二轮回答']);
  assert.equal(turns[0].inputTokens, 14);
  assert.equal(turns[0].memoryMessageId, '2');
  assert.equal(turns[1].memoryMessageId, '4');
  assert.equal(turns[0].checkpoint, null);
  assert.equal(JSON.parse(turns[1].checkpoint!).runtime, 'pi');
  assert.equal(toolUsages.length, 1);
  assert.equal(messageCount, 4);
  assert.equal(events.filter(event => event === 'done').length, 2);

  const third = await runtime.beginTurn(actor, '第三轮问题', conversationUuid!);
  await assert.rejects(runtime.beginTurn(actor, '重复发送', conversationUuid!), { statusCode: 409 });
  await assert.rejects(runtime.beginTurn({ ...actor, userId: '13' }, '越权续聊', conversationUuid!), { statusCode: 404 });
  await assert.rejects(runtime.beginTurn({ ...actor, agentId: '1001' }, '切换 Agent 后续用旧会话', conversationUuid!),
    { statusCode: 404 });
  await assert.rejects(store.cancelTurn({ ...actor, agentId: '1001' }, conversationUuid!), { statusCode: 404 });
  await assert.rejects(runtime.beginTurn({ ...actor, agentId: '1001', tenantId: '19' }, '跨租户选择普通 Agent'),
    { statusCode: 403 });
  await assert.rejects(runtime.beginTurn({ ...actor, tenantId: '19' }, '跨租户续聊工作台 Agent', conversationUuid!),
    { statusCode: 404 });
  assert.equal(await store.cancelTurn(actor, conversationUuid!), true);
  assert.equal(await store.isTurnCancelled(actor, third.context), true);
  assert.equal(cancelledChecks, 1);
  await store.commitTurn(actor, third.context, { answer: '部分回答', status: 'COMPLETED', inputTokens: 10 });
  await store.commitTurn(actor, third.context, { answer: '部分回答', status: 'COMPLETED', inputTokens: 10 });
  assert.equal(turns[2].status, 'INTERRUPTED');
  assert.equal(turns[2].memoryMessageId, null);
  assert.equal(messageCount, 6);
  assert.equal(messages.length, 6);
  assert.ok(queries.includes('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY'));
});
