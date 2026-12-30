'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const repoRoot = path.resolve(__dirname, '..', '..');
const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tantra-if-delivery-'));
const syntheticKey = 'synthetic-delivery-test-key';
const payloadMarker = 'payload-must-not-appear-in-delivery-log';
const children = new Set();
const servers = new Set();

function makeServer() {
  const requests = [];
  let mode = 'success';
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      let parsed;
      try { parsed = JSON.parse(body); } catch { parsed = null; }
      requests.push({ authorization: req.headers.authorization, body: parsed });
      if (mode === 'timeout') {
        setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(201, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ received: true, timestamp: new Date().toISOString() }));
          }
        }, 250);
        return;
      }
      if (mode === 'http_503') {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'synthetic test failure' }));
        return;
      }
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ received: true, timestamp: new Date().toISOString() }));
    });
  });
  return {
    server,
    requests,
    setMode(value) { mode = value; }
  };
}

async function startServer(target) {
  target.server.listen(0, '127.0.0.1');
  await once(target.server, 'listening');
  servers.add(target);
  return `http://127.0.0.1:${target.server.address().port}`;
}

async function stopServer(target) {
  if (!target.server.listening) return;
  await new Promise(resolve => target.server.close(resolve));
  servers.delete(target);
}

function runEmitter({ enabled = true, url, timeout = '100', traceId, rejectForward = false }) {
  const replayDir = path.join(runtimeRoot, traceId);
  fs.mkdirSync(replayDir, { recursive: true });
  const script = `
    const emitter = require(${JSON.stringify(path.join(repoRoot, 'services', 'observability', 'telemetry_emitter.js'))});
    ${rejectForward ? `const adapter = require(${JSON.stringify(path.join(repoRoot, 'services', 'insightflow', 'adapter.js'))}); adapter.forward = () => Promise.reject(new Error('rejected with ${syntheticKey} and ${payloadMarker}'));` : ''}
    emitter.emitExecutionTelemetry({
      trace_id: ${JSON.stringify(traceId)},
      execution_id: ${JSON.stringify(`execution-${traceId}`)},
      service: 'execution',
      event_type: 'delivery_probe',
      status: 'completed',
      payload: { marker: ${JSON.stringify(payloadMarker)} }
    });
  `;
  const child = spawn(process.execPath, ['-e', script], {
    cwd: runtimeRoot,
    env: {
      PATH: process.env.PATH || '',
      SystemRoot: process.env.SystemRoot || '',
      WINDIR: process.env.WINDIR || '',
      TEMP: runtimeRoot,
      TMP: runtimeRoot,
      NO_PROXY: '127.0.0.1,localhost',
      REPLAY_STORAGE_DIR: replayDir,
      INSIGHTFLOW_ENABLED: enabled ? 'true' : 'false',
      INSIGHTFLOW_URL: url || 'http://127.0.0.1:1',
      INSIGHTFLOW_API_KEY: syntheticKey,
      INSIGHTFLOW_TIMEOUT_MS: timeout
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  children.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`emitter child timed out: ${stderr}`));
    }, 5000);
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', code => {
      clearTimeout(timer);
      children.delete(child);
      if (code !== 0) return reject(new Error(`emitter child exited ${code}: ${stderr}`));
      const entries = stdout.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
      resolve({ entries, raw: `${stdout}\n${stderr}` });
    });
  });
}

test.after(async () => {
  for (const child of children) child.kill();
  for (const target of servers) await stopServer(target);
  fs.rmSync(runtimeRoot, { recursive: true, force: true });
});

test('delivery diagnostics cover success, outage, timeout, HTTP error, disablement, and recovery without retries', async () => {
  const receiver = makeServer();
  const url = await startServer(receiver);

  const success = await runEmitter({ url, traceId: 'delivery-success' });
  assert.equal(receiver.requests.length, 1, 'one emitter call produces one outbound POST');
  assert.equal(receiver.requests[0].authorization, `Bearer ${syntheticKey}`);
  assert.equal(receiver.requests[0].body.trace_id, 'delivery-success');
  assert.equal(receiver.requests[0].body.execution_id, 'execution-delivery-success');
  assert.equal(success.entries.length, 1);
  assert.deepEqual(success.entries[0], {
    timestamp: success.entries[0].timestamp,
    trace_id: 'delivery-success',
    execution_id: 'execution-delivery-success',
    service_name: 'insightflow_delivery',
    status: 'info',
    emitting_service: 'execution',
    event_type: 'telemetry:delivery_probe',
    delivery_status: 'delivered',
    http_status: 201,
    timeout: false,
    error_category: null,
    failure_reason: null,
    retry_count: 0
  });
  assert.ok(success.entries[0].timestamp.endsWith('Z'));
  assert.ok(!success.raw.includes(syntheticKey));
  assert.ok(!success.raw.includes(payloadMarker));

  receiver.setMode('http_503');
  const httpError = await runEmitter({ url, traceId: 'delivery-http-error' });
  assert.equal(receiver.requests.length, 2, 'HTTP 503 is not retried');
  assert.equal(httpError.entries[0].delivery_status, 'failed');
  assert.equal(httpError.entries[0].http_status, 503);
  assert.equal(httpError.entries[0].error_category, 'http_error');
  assert.equal(httpError.entries[0].failure_reason, 'http_error');
  assert.equal(httpError.entries[0].retry_count, 0);
  assert.ok(!httpError.raw.includes(syntheticKey));
  assert.ok(!httpError.raw.includes(payloadMarker));

  receiver.setMode('timeout');
  const timedOut = await runEmitter({ url, timeout: '75', traceId: 'delivery-timeout' });
  assert.equal(receiver.requests.length, 3, 'timed out POST is not retried');
  assert.equal(timedOut.entries[0].delivery_status, 'failed');
  assert.equal(timedOut.entries[0].http_status, null);
  assert.equal(timedOut.entries[0].timeout, true);
  assert.equal(timedOut.entries[0].error_category, 'timeout');
  assert.equal(timedOut.entries[0].failure_reason, 'timeout');
  assert.equal(timedOut.entries[0].retry_count, 0);
  assert.ok(!timedOut.raw.includes(syntheticKey));
  assert.ok(!timedOut.raw.includes(payloadMarker));

  const unavailable = makeServer();
  const unavailableUrl = await startServer(unavailable);
  await stopServer(unavailable);
  const down = await runEmitter({ url: unavailableUrl, traceId: 'delivery-unavailable' });
  assert.equal(down.entries[0].delivery_status, 'failed');
  assert.equal(down.entries[0].http_status, null);
  assert.equal(down.entries[0].timeout, false);
  assert.equal(down.entries[0].error_category, 'connection_refused');
  assert.equal(down.entries[0].failure_reason, 'connection_refused');
  assert.equal(down.entries[0].retry_count, 0);
  assert.ok(!down.raw.includes(syntheticKey));
  assert.ok(!down.raw.includes(payloadMarker));

  const disabled = await runEmitter({ enabled: false, url, traceId: 'delivery-disabled' });
  assert.equal(disabled.entries.length, 0);
  assert.equal(receiver.requests.length, 3, 'disabled telemetry makes no request');

  const rejected = await runEmitter({ url, traceId: 'delivery-rejected-promise', rejectForward: true });
  assert.equal(rejected.entries.length, 1);
  assert.equal(rejected.entries[0].delivery_status, 'failed');
  assert.equal(rejected.entries[0].failure_reason, 'adapter_error');
  assert.equal(rejected.entries[0].retry_count, 0);
  assert.equal(receiver.requests.length, 3, 'rejected adapter promise does not send or retry a POST');
  assert.ok(!rejected.raw.includes(syntheticKey));
  assert.ok(!rejected.raw.includes(payloadMarker));

  receiver.setMode('success');
  const recovered = await runEmitter({ url, traceId: 'delivery-recovered' });
  assert.equal(receiver.requests.length, 4, 'recovery creates one subsequent POST, without replaying failures');
  assert.equal(recovered.entries[0].delivery_status, 'delivered');
  assert.equal(recovered.entries[0].http_status, 201);
  assert.equal(recovered.entries[0].retry_count, 0);

  await stopServer(receiver);
});
