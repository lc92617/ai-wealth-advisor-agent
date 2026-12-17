import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Request, RequestHandler, Response } from 'express';
const proxyKey = 'test-gateway-key-for-agent-0123456789';
process.env.WEALTH_ADVISOR_PROXY_KEY = proxyKey;
process.env.WEALTH_ADVISOR_GATEWAY_URL = 'http://gateway';
process.env.LUMINA_PI_RUNTIME_AGENT_ID = '99';
process.env.LUMINA_PI_DB_HOST = 'mysql';
process.env.LUMINA_PI_DB_USER = 'pi-database';

const { loadConfig } = await import('./config.js');
const { internalHealthOnly, requireAgentAccess, verifyGatewayIdentity } = await import('./gateway-access.js');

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

test('chat checks gateway identity and keeps health private', () => {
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
});

test('chat requires the Agent tab and integrations also require administrator access', () => {

  const grants = { 'x-wealth-advisor-tabs': 'research,agent' };
  assert.equal(result(requireAgentAccess(), { 'x-wealth-advisor-tabs': 'research' }), 403);
  assert.equal(result(requireAgentAccess(), grants), 200);
  assert.equal(result(requireAgentAccess(true), grants), 403);
  assert.equal(result(requireAgentAccess(true), { ...grants, 'x-wealth-advisor-admin': 'true' }), 200);
});

test('configuration requires gateway identity and a Lumina database', (context) => {
  context.after(() => {
    process.env.WEALTH_ADVISOR_PROXY_KEY = proxyKey;
    process.env.LUMINA_PI_DB_USER = 'pi-database';
  });
  delete process.env.WEALTH_ADVISOR_PROXY_KEY;
  assert.throws(loadConfig, /WEALTH_ADVISOR_PROXY_KEY/);
  process.env.WEALTH_ADVISOR_PROXY_KEY = proxyKey;
  delete process.env.LUMINA_PI_DB_USER;
  assert.throws(loadConfig, /database configuration/);
});
