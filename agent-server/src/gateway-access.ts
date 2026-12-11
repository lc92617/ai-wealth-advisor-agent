import { timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { config } from './config.js';

export const verifyGatewayIdentity: RequestHandler = (req, res, next) => {
  const proxyKey = config.proxyKey;
  if (!proxyKey) {
    next();
    return;
  }

  const supplied = req.get('X-Wealth-Advisor-Proxy-Key');
  if (supplied === undefined && req.method === 'GET' && req.path === '/api/agent/health') {
    next();
    return;
  }

  const expected = Buffer.from(proxyKey);
  const received = Buffer.from(supplied ?? '');
  if (expected.length !== received.length || !timingSafeEqual(expected, received)
      || !/^\d+$/.test(req.get('X-Tenant-Id') ?? '') || !/^[1-9]\d*$/.test(req.get('X-User-Id') ?? '')) {
    res.sendStatus(403);
    return;
  }
  next();
};

export function requireAgentAccess(administrator = false): RequestHandler {
  return (req, res, next) => {
    if (config.proxyKey && (!req.get('X-Wealth-Advisor-Tabs')?.split(',').includes('agent')
        || (administrator && req.get('X-Wealth-Advisor-Admin') !== 'true'))) {
      res.sendStatus(403);
      return;
    }
    next();
  };
}

export const standaloneOnly: RequestHandler = (_req, res, next) => {
  if (config.proxyKey) res.sendStatus(404);
  else next();
};

export const internalHealthOnly: RequestHandler = (req, res, next) => {
  if (config.proxyKey && req.get('X-Wealth-Advisor-Proxy-Key') !== undefined) res.sendStatus(404);
  else next();
};
