'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tantra-if-runtime-'));
const replayDir = path.join(runtimeRoot, 'replay');
const keyDir = path.join(runtimeRoot, 'sarathi-keys');
const receiverDataDir = path.join(runtimeRoot, 'insightflow-data');
const executionOutputDir = path.join(runtimeRoot, 'execution-output');
const syntheticKey = 'synthetic-runtime-only-key';
const children = new Map();
const allChildren = [];
const auxiliaryServers = new Set();
const ports = {};

for (const directory of [replayDir, keyDir, receiverDataDir, executionOutputDir]) {
  fs.mkdirSync(directory, { recursive: true });
}

function getPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function childEnvironment(overrides = {}) {
  return {
    PATH: process.env.PATH || '',
    SystemRoot: process.env.SystemRoot || '',
    WINDIR: process.env.WINDIR || '',
    TEMP: runtimeRoot,
    TMP: runtimeRoot,
    NODE_ENV: 'test',
    REPLAY_STORAGE_DIR: replayDir,
    NO_PROXY: '127.0.0.1,localhost',
    ...overrides
  };
}

function serviceConfig(name) {
  const insightflow = {
    INSIGHTFLOW_ENABLED: 'true',
    INSIGHTFLOW_URL: `http://127.0.0.1:${ports.insightflow}`,
    INSIGHTFLOW_API_KEY: syntheticKey,
    INSIGHTFLOW_TIMEOUT_MS: '250'
  };
  if (name === 'bucket') return { PORT: String(ports.bucket) };
  if (name === 'sarathi') return { PORT: String(ports.sarathi), SARATHI_KEY_DIR: keyDir };
  if (name === 'insightflow') return {
    INSIGHTFLOW_PORT: String(ports.insightflow), INSIGHTFLOW_DATA_DIR: receiverDataDir
  };
  if (name === 'execution') return {
    ...insightflow,
    PORT: String(ports.execution),
    SARATHI_URL: `http://127.0.0.1:${ports.sarathi}`,
    BUCKET_URL: `http://127.0.0.1:${ports.bucket}`,
    EXECUTION_OUTPUT_DIR: executionOutputDir
  };
  if (name === 'bridge') return {
    ...insightflow,
    PORT: String(ports.bridge),
    SARATHI_URL: `http://127.0.0.1:${ports.sarathi}`,
    EXECUTION_URL: `http://127.0.0.1:${ports.execution}`
  };
  if (name === 'core') return {
    ...insightflow,
    PORT: String(ports.core),
    SARATHI_URL: `http://127.0.0.1:${ports.sarathi}`,
    BRIDGE_URL: `http://127.0.0.1:${ports.bridge}`
  };
  throw new Error(`Unknown runtime service: ${name}`);
}

function startService(name) {
  const script = name === 'insightflow' ? 'local_receiver.js' : 'app.js';
  const scriptPath = path.join(repoRoot, 'services', name, script);
  const child = spawn(process.execPath, [scriptPath], {
    cwd: runtimeRoot,
    env: childEnvironment(serviceConfig(name)),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout = `${stdout}${chunk}`.slice(-50000); });
  child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-50000); });
  const handle = { child, stdout: () => stdout, stderr: () => stderr };
  children.set(name, handle);
  allChildren.push(handle);
  return handle;
}

async function stopService(name) {
  const handle = children.get(name);
  if (!handle || handle.child.exitCode !== null) return;
  await new Promise(resolve => {
    const timeout = setTimeout(() => {
      handle.child.kill('SIGKILL');
      resolve();
    }, 4000);
    handle.child.once('exit', () => {
      clearTimeout(timeout);
      resolve();
    });
    handle.child.kill('SIGTERM');
  });
}

function baseUrl(name) {
  return `http://127.0.0.1:${ports[name]}`;
}

async function request(name, route, options = {}) {
  const response = await fetch(`${baseUrl(name)}${route}`, options);
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: response.status, body };
}

async function waitForHealth(name) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const handle = children.get(name);
    if (handle?.child.exitCode !== null && handle?.child.exitCode !== undefined) {
      throw new Error(`${name} exited (${handle.child.exitCode}): ${handle.stderr()}`);
    }
    try {
      if ((await fetch(`${baseUrl(name)}/health`)).status === 200) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`${name} did not become healthy: ${children.get(name)?.stderr() || ''}`);
}

async function startNamedService(name) {
  startService(name);
  await waitForHealth(name);
}

async function waitForEvents(traceId, expectedCount) {
  const deadline = Date.now() + 5000;
  let last;
  while (Date.now() < deadline) {
    last = await request('insightflow', `/telemetry/${encodeURIComponent(traceId)}`);
    if (last.status === 200 && last.body.count >= expectedCount) return last;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return last;
}

function deliveryLogs(traceId) {
  const records = [];
  for (const handle of allChildren) {
    for (const line of `${handle.stdout()}\n${handle.stderr()}`.split(/\r?\n/).filter(Boolean)) {
      try {
        const parsed = JSON.parse(line);
        if (parsed.service_name === 'insightflow_delivery' && parsed.trace_id === traceId) records.push(parsed);
      } catch {}
    }
  }
  return records;
}

async function waitForDeliveryLogs(traceId, expectedCount) {
  const deadline = Date.now() + 5000;
  let records = [];
  while (Date.now() < deadline) {
    records = deliveryLogs(traceId);
    if (records.length >= expectedCount) return records;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return records;
}

async function initiate(workload) {
  return request('core', '/initiate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workload })
  });
}

async function startSlowReceiver() {
  const requests = [];
  const sockets = new Set();
  const timers = new Set();
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"healthy"}');
      return;
    }
    if (req.method !== 'POST' || req.url !== '/api/v1/telemetry') {
      res.writeHead(404);
      res.end();
      return;
    }
    req.resume();
    req.on('end', () => {
      requests.push({ authorization: req.headers.authorization });
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!res.destroyed) {
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end('{"received":true}');
        }
      }, 1000);
      timers.add(timer);
    });
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(ports.insightflow, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const handle = {
    requests,
    async close() {
      for (const timer of timers) clearTimeout(timer);
      const closed = new Promise(resolve => server.close(resolve));
      for (const socket of sockets) socket.destroy();
      await closed;
      auxiliaryServers.delete(handle);
    }
  };
  auxiliaryServers.add(handle);
  return handle;
}

test.before(async () => {
  for (const name of ['core', 'sarathi', 'bridge', 'execution', 'bucket', 'insightflow']) {
    ports[name] = await getPort();
  }
  for (const name of ['bucket', 'sarathi', 'insightflow', 'execution', 'bridge', 'core']) {
    await startNamedService(name);
  }
});

test.after(async () => {
  for (const server of auxiliaryServers) await server.close();
  for (const name of ['core', 'bridge', 'execution', 'insightflow', 'sarathi', 'bucket']) await stopService(name);
  fs.rmSync(runtimeRoot, { recursive: true, force: true });
});

test('Core → Sarathi → Bridge → Execution delivers each lifecycle event once and remains non-blocking on delivery failures', async () => {
  const online = await initiate(`insightflow-runtime-online-${crypto.randomUUID()}`);
  assert.equal(online.status, 200);
  assert.equal(online.body.status, 'completed');

  const records = await waitForEvents(online.body.trace_id, 10);
  assert.equal(records.status, 200);
  assert.equal(records.body.count, 10);
  assert.ok(records.body.events.every(event => event.trace_id === online.body.trace_id));
  assert.ok(records.body.events.every(event => event.execution_id === online.body.execution_id));
  assert.ok(records.body.events.every(event => event.payload.passive === true));
  assert.deepEqual(records.body.events.reduce((counts, event) => {
    counts[event.source] = (counts[event.source] || 0) + 1;
    return counts;
  }, {}), { bridge: 4, core: 2, execution: 4 });
  assert.deepEqual(records.body.events.map(event => `${event.source}:${event.event_type}:${event.status}`).sort(), [
    'bridge:telemetry:execution_transition:completed',
    'bridge:telemetry:execution_transition:forwarding',
    'bridge:telemetry:response_sent:completed',
    'bridge:telemetry:response_sent:completed',
    'core:telemetry:workflow_transition:completed',
    'core:telemetry:workflow_transition:started',
    'execution:telemetry:execution_transition:completed',
    'execution:telemetry:execution_transition:processing',
    'execution:telemetry:execution_transition:storing',
    'execution:telemetry:execution_transition:validated'
  ]);

  const successfulDeliveries = await waitForDeliveryLogs(online.body.trace_id, 10);
  assert.equal(successfulDeliveries.length, 10);
  assert.ok(successfulDeliveries.every(entry => entry.delivery_status === 'delivered'));
  assert.ok(successfulDeliveries.every(entry => entry.http_status === 201));
  assert.ok(successfulDeliveries.every(entry => entry.retry_count === 0));

  await stopService('insightflow');
  const unavailableFlow = await initiate(`insightflow-runtime-down-${crypto.randomUUID()}`);
  assert.equal(unavailableFlow.status, 200);
  assert.equal(unavailableFlow.body.status, 'completed');
  const unavailableLogs = await waitForDeliveryLogs(unavailableFlow.body.trace_id, 10);
  assert.equal(unavailableLogs.length, 10);
  assert.ok(unavailableLogs.every(entry => entry.delivery_status === 'failed'));
  assert.ok(unavailableLogs.every(entry => entry.failure_reason === 'connection_refused'));
  assert.ok(unavailableLogs.every(entry => entry.retry_count === 0));

  await startNamedService('insightflow');
  const onlinePersisted = await request('insightflow', `/telemetry/${encodeURIComponent(online.body.trace_id)}`);
  assert.equal(onlinePersisted.body.count, 10, 'receiver restart preserves previously acknowledged events');
  const unavailableNotQueued = await request('insightflow', `/telemetry/${encodeURIComponent(unavailableFlow.body.trace_id)}`);
  assert.equal(unavailableNotQueued.body.count, 0, 'failed events are not queued for replay');

  const recovered = await initiate(`insightflow-runtime-recovered-${crypto.randomUUID()}`);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.status, 'completed');
  const recoveredRecords = await waitForEvents(recovered.body.trace_id, 10);
  assert.equal(recoveredRecords.body.count, 10);
  assert.ok(recoveredRecords.body.events.every(event => event.trace_id === recovered.body.trace_id));
  assert.ok(recoveredRecords.body.events.every(event => event.execution_id === recovered.body.execution_id));
  const recoveredLogs = await waitForDeliveryLogs(recovered.body.trace_id, 10);
  assert.equal(recoveredLogs.length, 10);
  assert.ok(recoveredLogs.every(entry => entry.delivery_status === 'delivered' && entry.http_status === 201));

  await stopService('insightflow');
  const slow = await startSlowReceiver();
  const timedOutFlow = await initiate(`insightflow-runtime-timeout-${crypto.randomUUID()}`);
  assert.equal(timedOutFlow.status, 200);
  assert.equal(timedOutFlow.body.status, 'completed', 'delivery timeout does not change execution outcome');
  const timeoutLogs = await waitForDeliveryLogs(timedOutFlow.body.trace_id, 10);
  assert.equal(timeoutLogs.length, 10);
  assert.ok(timeoutLogs.every(entry => entry.timeout === true && entry.failure_reason === 'timeout'));
  assert.ok(timeoutLogs.every(entry => entry.retry_count === 0));
  assert.equal(slow.requests.length, 10, 'exactly one outbound request per intended lifecycle event');
  assert.ok(slow.requests.every(entry => entry.authorization === `Bearer ${syntheticKey}`));
  await slow.close();

  assert.ok(!JSON.stringify([...unavailableLogs, ...timeoutLogs]).includes(syntheticKey));
});
