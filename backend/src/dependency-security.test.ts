import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

// hono only reaches the app through @modelcontextprotocol/node, so resolve it from there.
const fromMcp = createRequire(require.resolve('@modelcontextprotocol/node'));
const fromNodeServer = createRequire(fromMcp.resolve('@hono/node-server'));

test('hono Lambda adapter rejects a Host header that rewrites the path (GHSA-fchq-xxfc-3c5m)', async () => {
  const { Hono } = fromNodeServer('hono');
  const { handle } = fromNodeServer('hono/aws-lambda');
  const app = new Hono().get('/admin', (c: { text(body: string): Response }) => c.text('admin'));

  const response = await handle(app)({
    httpMethod: 'GET',
    path: '/public',
    headers: { host: 'x/admin#' },
    requestContext: { elb: { targetGroupArn: 'test' } },
    body: null,
    isBase64Encoded: false,
  });

  assert.equal(response.statusCode, 400);
});
