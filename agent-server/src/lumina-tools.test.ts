import assert from 'node:assert/strict';
import test from 'node:test';
import type { ToolDefinition } from './lumina-tools.js';

process.env.WEALTH_ADVISOR_PROXY_KEY = 'a'.repeat(32);
process.env.LUMINA_PI_RUNTIME_AGENT_ID = '99';
process.env.LUMINA_PI_DB_HOST = 'mysql';
process.env.LUMINA_PI_DB_USER = 'pi-database';

const { buildLuminaTools } = await import('./lumina-tools.js');

const parameters = { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] };

test('共享目录提供已授权的工具，工作流顺序渲染已发布提示词', async () => {
  const definition: ToolDefinition = {
    name: 'analysis', label: '分析', description: '分析并总结', kind: 'WORKFLOW', parameters,
    config: {
      input: 'query', requiredTab: 'research',
      steps: [{ prompt: 'analyze', output: 'analysis' }, { prompt: 'report', output: 'answer' }],
    },
  };
  const prompts = new Map([['analyze', '分析 {user_query}'], ['report', '总结 {analysis}']]);
  const calls: string[] = [];
  const complete = async (prompt: string) => {
    calls.push(prompt);
    return calls.length === 1 ? '分析结果' : '报告正文';
  };

  assert.deepEqual(buildLuminaTools([definition], prompts, ['agent'], complete).toolNames, []);
  const { tools } = buildLuminaTools([definition], prompts, ['agent', 'research'], complete);
  const result = await tools[0].execute('call', { query: '主题' }, undefined, undefined, {} as Parameters<typeof tools[0]['execute']>[4]);
  assert.deepEqual(calls, ['分析 主题', '总结 分析结果']);
  assert.deepEqual(result.content, [{ type: 'text', text: '报告正文' }]);
});

test('智眸工具直接换取凭据并读取 SSE 结果', async t => {
  process.env.LUMINA_PI_TOOL_SECRET_KB_TEST_ID = 'test-client';
  process.env.LUMINA_PI_TOOL_SECRET_KB_TEST_KEY = 'test-key';
  process.env.LUMINA_PI_TOOL_SECRET_KB_TEST_USER = 'test-user';

  const definition: ToolDefinition = {
    name: 'wealth_kb', label: '财富知识库', description: '查询资料', kind: 'KNOWLEDGE', parameters,
    config: {
      endpoint: 'https://knowledge.example/api', clientIdEnv: 'LUMINA_PI_TOOL_SECRET_KB_TEST_ID',
      clientSecretEnv: 'LUMINA_PI_TOOL_SECRET_KB_TEST_KEY', userNameEnv: 'LUMINA_PI_TOOL_SECRET_KB_TEST_USER',
      kbIds: [8], prompt: 'summarize',
    },
  };
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    paths.push(input.pathname);
    assert.equal(input.hostname, 'knowledge.example');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('X-User-Name'), 'test-user');
    if (input.pathname === '/api/kb-api/auth/token') {
      assert.equal(headers.get('Authorization'), 'Basic ' + Buffer.from('test-client:test-key').toString('base64'));
      return Response.json({ code: 0, data: { access_token: 'test-token' } });
    }
    assert.equal(headers.get('Authorization'), 'Bearer test-token');
    assert.deepEqual(JSON.parse(String(init.body)), {
      kbIds: [8], message: [{ role: 'user', content: '基金规则' }],
      reasonIncluded: false, saveChatHistory: false,
    });
    const frame = JSON.stringify({ data: Buffer.from('资料原文').toString('base64') });
    return new Response('data: ' + frame + '\r\n\r\ndata: [DONE]\n\n');
  });
  const { tools } = buildLuminaTools([definition], new Map([['summarize', '归纳资料']]), ['agent'], async (prompt, task) => {
    assert.equal(prompt, '归纳资料');
    assert.match(task, /资料原文/);
    return '知识库摘要';
  });
  const result = await tools[0].execute('call', { query: '基金规则' }, undefined, undefined, {} as Parameters<typeof tools[0]['execute']>[4]);
  assert.deepEqual(paths, ['/api/kb-api/auth/token', '/api/kb-api/v1/chat/create']);
  assert.deepEqual(result.content, [{ type: 'text', text: '知识库摘要' }]);
});
