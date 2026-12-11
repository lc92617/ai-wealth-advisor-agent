import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Request, RequestHandler, Response } from 'express';
import { config } from './config.js';
import { internalHealthOnly, requireAgentAccess, standaloneOnly, verifyGatewayIdentity } from './gateway-access.js';

function result(handler: RequestHandler, headers: Record<string, string>, path = '/api/agent/chat') {
  let status = 200;
  const req = {
    method: 'GET',
    path,
    get: (name: string) => headers[name.toLowerCase()],
  } as Request;
  const res = {
    sendStatus(value: number) {
      status = value;
    },
  } as Response;
  handler(req, res, () => {});
  return status;
}

const proxyKey = 'test-gateway-key-for-agent-0123456789';

test('managed mode checks gateway identity and keeps health private', (context) => {
  const original = config.proxyKey;
  config.proxyKey = proxyKey;
  context.after(() => { config.proxyKey = original; });
  const headers = {
    'x-wealth-advisor-proxy-key': proxyKey,
    'x-tenant-id': '0',
    'x-user-id': '17',
  };

  assert.equal(result(verifyGatewayIdentity, {}), 403);
  assert.equal(result(verifyGatewayIdentity, { ...headers, 'x-user-id': '0' }), 403);
  assert.equal(result(verifyGatewayIdentity, headers), 200);
  assert.equal(result(verifyGatewayIdentity, {}, '/api/agent/health'), 200);
  assert.equal(result(internalHealthOnly, {}, '/api/agent/health'), 200);
  assert.equal(result(internalHealthOnly, headers, '/api/agent/health'), 404);
  assert.equal(result(internalHealthOnly, headers, '/api/agent/health/'), 404);
  assert.equal(result(standaloneOnly, headers), 404);
});

test('managed chat requires the Agent tab and integrations also require administrator access', (context) => {
  const original = config.proxyKey;
  config.proxyKey = proxyKey;
  context.after(() => { config.proxyKey = original; });

  const grants = { 'x-wealth-advisor-tabs': 'research,agent' };
  assert.equal(result(requireAgentAccess(), { 'x-wealth-advisor-tabs': 'research' }), 403);
  assert.equal(result(requireAgentAccess(), grants), 200);
  assert.equal(result(requireAgentAccess(true), grants), 403);
  assert.equal(result(requireAgentAccess(true), { ...grants, 'x-wealth-advisor-admin': 'true' }), 200);
});

test('standalone mode keeps the original Agent and integration access', (context) => {
  const original = config.proxyKey;
  config.proxyKey = '';
  context.after(() => { config.proxyKey = original; });

  assert.equal(result(verifyGatewayIdentity, {}), 200);
  assert.equal(result(requireAgentAccess(true), {}), 200);
  assert.equal(result(standaloneOnly, {}), 200);
});
