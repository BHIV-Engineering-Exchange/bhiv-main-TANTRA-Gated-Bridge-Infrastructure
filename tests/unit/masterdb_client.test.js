const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const MasterDbClient = require('../../services/execution/masterdb_client');

test('MasterDbClient - Complete contract, auth, retrieval, and error handling suite', async (t) => {
  let recordedRequests = [];
  let mockStatusCode = 200;
  let mockResponseBody = {};
  let delayMs = 0;
  const nativeFetch = global.fetch;

  function installSarathiTokenMock(tokens, failureStatus = null, failAt = 1) {
    const requests = [];
    let tokenIndex = 0;
    global.fetch = async (url, options = {}) => {
      if (String(url).endsWith('/token')) {
        requests.push(JSON.parse(options.body));
        if (failureStatus && requests.length === failAt) {
          return { ok: false, status: failureStatus };
        }
        const token = tokens[tokenIndex++];
        if (token === undefined) throw new Error('Unexpected extra Sarathi token request');
        if (token === null) return { ok: true, json: async () => ({}) };
        return { ok: true, json: async () => ({ token }) };
      }
      return nativeFetch(url, options);
    };
    return {
      requests,
      restore() { global.fetch = nativeFetch; }
    };
  }

  const server = http.createServer(async (req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      recordedRequests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: body ? JSON.parse(body) : null
      });

      if (delayMs > 0) {
        await new Promise(r => setTimeout(r, delayMs));
      }

      res.writeHead(mockStatusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(mockResponseBody));
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const tantraBaseUrl = `${baseUrl}/tantra`;
  const client = new MasterDbClient({ baseUrl, timeoutMs: 200, applicationId: 'test-tantra-app' });

  await t.test('discoverCapabilities sends proper GET with query parameters', async () => {
    recordedRequests = [];
    mockStatusCode = 200;
    mockResponseBody = [{ capability_id: 'cap-gev-earthquake-monitoring', domain: 'seismic' }];

    const result = await client.discoverCapabilities({
      domain: 'seismic',
      status: 'ACTIVE',
      search: 'earthquake'
    });
    assert.equal(result.length, 1);
    assert.equal(result[0].capability_id, 'cap-gev-earthquake-monitoring');
    assert.equal(recordedRequests.length, 1);
    assert.equal(recordedRequests[0].method, 'GET');
    assert.equal(recordedRequests[0].url, '/capabilities?domain=seismic&status=ACTIVE&search=earthquake');
  });

  await t.test('getContract sends GET for capability contract', async () => {
    recordedRequests = [];
    mockStatusCode = 200;
    mockResponseBody = { capability_id: 'cap-mangrove-monitoring', capability_name: 'Mangrove Coverage' };

    const result = await client.getContract('cap-mangrove-monitoring', 'jwt-rs256-mock-token');
    assert.equal(result.capability_id, 'cap-mangrove-monitoring');
    assert.equal(recordedRequests[0].method, 'GET');
    assert.equal(recordedRequests[0].url, '/capabilities/cap-mangrove-monitoring/contract');
    assert.equal(recordedRequests[0].headers['authorization'], 'Bearer jwt-rs256-mock-token');
  });

  await t.test('requestAccess sends POST with Bearer token and grant request payload', async () => {
    recordedRequests = [];
    mockStatusCode = 200;
    mockResponseBody = {
      request_id: 'req-grant-101',
      access_token: 'grant-tok-xyz',
      capability_id: 'cap-mangrove-monitoring',
      authorized: true,
      status: 'GRANTED'
    };

    const result = await client.requestAccess({
      token: 'jwt-rs256-mock-token',
      capabilityId: 'cap-mangrove-monitoring',
      applicationId: 'test-tantra-app',
      capabilityVersion: '1.0.0',
      purpose: 'environmental_audit',
      requestId: 'req-idempotent-1'
    });

    assert.equal(result.access_token, 'grant-tok-xyz');
    assert.equal(recordedRequests[0].method, 'POST');
    assert.equal(recordedRequests[0].url, '/access/request');
    assert.equal(recordedRequests[0].headers['authorization'], 'Bearer jwt-rs256-mock-token');
    assert.equal(recordedRequests[0].body.application_id, 'test-tantra-app');
    assert.equal(recordedRequests[0].body.capability_id, 'cap-mangrove-monitoring');
    assert.equal(recordedRequests[0].body.capability_version, '1.0.0');
    assert.equal(recordedRequests[0].body.purpose, 'environmental_audit');
    assert.equal(recordedRequests[0].body.request_id, 'req-idempotent-1');
    assert.equal('requested_ttl_seconds' in recordedRequests[0].body, false);

    await assert.rejects(
      client.requestAccess({
        token: 'jwt-rs256-mock-token',
        capabilityId: 'cap-mangrove-monitoring'
      }),
      /purpose is required/
    );
  });

  await t.test('configuration: uses the documented application ID and timeout defaults', async () => {
    recordedRequests = [];
    mockStatusCode = 200;
    mockResponseBody = { request_id: 'req-defaults' };
    const defaultClient = new MasterDbClient({ baseUrl: tantraBaseUrl });

    assert.equal(defaultClient.timeoutMs, 30000);
    assert.equal(defaultClient.applicationId, 'TANTRA');
    await defaultClient.requestAccess({
      token: 'jwt-rs256-mock-token',
      capabilityId: 'cap-gev-earthquake-monitoring',
      purpose: 'seismic_hazard_monitoring'
    });

    assert.equal(recordedRequests[0].body.application_id, 'TANTRA');
    assert.equal(recordedRequests[0].url, '/tantra/access/request');
  });

  await t.test('retrieveData sends POST with Bearer token, grant token, and trace context', async () => {
    recordedRequests = [];
    mockStatusCode = 200;
    mockResponseBody = {
      capability_id: 'cap-mangrove-monitoring',
      records: [{ id: 1, region: 'Sundarbans' }],
      total_records: 1,
      content_digest_sha256: 'abc123sha',
      trace_id: 'tr-001',
      execution_id: 'ex-002'
    };

    const result = await client.retrieveData({
      token: 'jwt-rs256-mock-token',
      grantToken: 'grant-tok-xyz',
      capabilityId: 'cap-mangrove-monitoring',
      requestId: 'req-grant-101',
      queryParams: { region: 'Sundarbans' },
      traceId: 'tr-001',
      executionId: 'ex-002'
    });

    assert.equal(result.total_records, 1);
    assert.equal(result.content_digest_sha256, 'abc123sha');
    assert.equal(recordedRequests[0].method, 'POST');
    assert.equal(recordedRequests[0].url, '/capabilities/cap-mangrove-monitoring/retrieve');
    assert.equal(recordedRequests[0].headers['authorization'], 'Bearer jwt-rs256-mock-token');
    assert.equal(recordedRequests[0].body.access_token, 'grant-tok-xyz');
    assert.equal(recordedRequests[0].body.request_id, 'req-grant-101');
    assert.deepEqual(recordedRequests[0].body.query_params, { region: 'Sundarbans' });
    assert.equal(recordedRequests[0].body.trace_id, 'tr-001');
    assert.equal(recordedRequests[0].body.execution_id, 'ex-002');
  });

  await t.test('fail-closed: throws on HTTP 403 Forbidden', async () => {
    mockStatusCode = 403;
    mockResponseBody = { detail: 'Access grant expired or revoked' };

    await assert.rejects(
      async () => {
        await client.retrieveData({
          token: 'jwt-token',
          grantToken: 'expired-grant',
          capabilityId: 'cap-mangrove-monitoring'
        });
      },
      (err) => {
        assert.equal(err.status, 403);
        assert.match(err.message, /Access grant expired or revoked/);
        return true;
      }
    );
  });

  await t.test('fail-closed: throws on timeout', async () => {
    delayMs = 350; // client timeout is 200ms
    mockStatusCode = 200;
    mockResponseBody = {};

    await assert.rejects(
      async () => {
        await client.getContract('cap-mangrove-monitoring');
      },
      (err) => {
        assert.equal(err.status, 504);
        assert.match(err.message, /timed out/);
        return true;
      }
    );
    delayMs = 0;
  });

  await t.test('configuration: rejects invalid protocol or missing production URL', async () => {
    // Missing in production
    const origEnv = process.env.NODE_ENV;
    const origUrl = process.env.MASTERDB_URL;
    delete process.env.MASTERDB_URL;
    process.env.NODE_ENV = 'production';
    assert.throws(
      () => new MasterDbClient(),
      /MASTERDB_URL is not configured in production environment/
    );

    // Invalid protocol
    process.env.NODE_ENV = 'development';
    assert.throws(
      () => new MasterDbClient({ baseUrl: 'ftp://masterdb.local' }),
      /Invalid MASTERDB_URL/
    );

    process.env.NODE_ENV = origEnv;
    if (origUrl) process.env.MASTERDB_URL = origUrl;
  });

  await t.test('executeWorkload: honors the contract and preserves earthquake retrieval metadata', async () => {
    const { executeWorkload } = require('../../services/execution/execution_participant');
    process.env.MASTERDB_URL = tantraBaseUrl;
    recordedRequests = [];
    mockStatusCode = 200;

    const observations = Array.from({ length: 100 }, (_, index) => ({
      id: `usgs-${index + 1}`,
      magnitude: 4.1
    }));
    server.removeAllListeners('request');
    const sarathi = installSarathiTokenMock([
      'mock-rs256-contract-token',
      'mock-rs256-access-token',
      'mock-rs256-retrieval-token'
    ]);
    server.on('request', async (req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const requestBody = body ? JSON.parse(body) : null;
        recordedRequests.push({
          method: req.method,
          url: req.url,
          authorization: req.headers.authorization,
          body: requestBody
        });
        if (req.url.includes('/contract')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            capability_id: 'cap-gev-earthquake-monitoring',
            capability_name: 'Earthquake Monitoring',
            domain: 'seismic',
            dataset_id: 'dataset-gev-earthquake-monitoring',
            capability_version: '1.0.0',
            required_purpose: 'seismic_hazard_monitoring',
            contract_version: '1.0.0'
          }));
        }
        if (req.url.includes('/access/request')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            request_id: 'grant-req-999',
            access_token: 'grant-tok-999',
            authorized: true
          }));
        }
        if (req.url.includes('/retrieve')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            data: {
              count: 143,
              returned_count: 100,
              records: observations
            },
            capability: { capability_id: 'cap-gev-earthquake-monitoring' },
            contract_version: '1.0.0',
            provenance: {
              source: 'USGS',
              source_status: 'PENDING',
              validation_status: 'NOT VERIFIED',
              retrieval_timestamp: '2026-11-17T00:00:00Z'
            },
            request_id: 'grant-req-999',
            access_metadata: { application_id: 'TANTRA' },
            content_digest_sha256: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
          }));
        }
        res.writeHead(404);
        res.end();
      });
    });

    const mockContext = {
      token: 'mock-sarathi-rs256-token',
      bridgeTokenData: { aud: 'masterdb' }
    };
    let result;
    try {
      result = await executeWorkload(
        {
          capability_id: 'cap-gev-earthquake-monitoring',
          query_params: {}
        },
        'test-trace-id',
        'test-exec-id',
        mockContext
      );
    } finally {
      sarathi.restore();
    }

    assert.ok(result.governed_capability);
    assert.equal(result.governed_capability.capability_id, 'cap-gev-earthquake-monitoring');
    assert.equal(result.governed_capability.grant_id, 'grant-req-999');
    assert.equal(result.governed_capability.content_digest_sha256.length, 64);
    assert.equal(result.governed_capability.total_records, 143);
    assert.equal(result.governed_capability.returned_records, 100);
    assert.equal(result.governed_capability.records.length, 100);
    assert.equal(result.governed_capability.provenance.source, 'USGS');
    assert.equal(result.governed_capability.provenance.validation_status, 'NOT VERIFIED');

    assert.equal(
      recordedRequests[0].url,
      '/tantra/capabilities/cap-gev-earthquake-monitoring/contract'
    );
    assert.equal(recordedRequests[1].body.capability_version, '1.0.0');
    assert.equal(recordedRequests[1].body.purpose, 'seismic_hazard_monitoring');
    assert.equal(recordedRequests[1].url, '/tantra/access/request');
    assert.equal(recordedRequests[2].body.request_id, 'grant-req-999');
    assert.equal(recordedRequests[2].body.access_token, 'grant-tok-999');
    assert.deepEqual(recordedRequests[2].body.query_params, { limit: 100 });
    assert.equal(recordedRequests[2].body.trace_id, 'test-trace-id');
    assert.equal(recordedRequests[2].body.execution_id, 'test-exec-id');
    assert.equal(
      recordedRequests[2].url,
      '/tantra/capabilities/cap-gev-earthquake-monitoring/retrieve'
    );
    assert.deepEqual(recordedRequests.map(request => request.authorization), [
      'Bearer mock-rs256-contract-token',
      'Bearer mock-rs256-access-token',
      'Bearer mock-rs256-retrieval-token'
    ]);
    assert.equal(new Set(recordedRequests.map(request => request.authorization)).size, 3);
    assert.equal(sarathi.requests.length, 3);
    for (const tokenRequest of sarathi.requests) {
      assert.equal(tokenRequest.algorithm, 'RS256');
      assert.equal(tokenRequest.actor, 'tantra-execution');
      assert.equal(tokenRequest.audience, 'masterdb');
      assert.deepEqual(tokenRequest.roles, ['ecosystem-reader']);
      assert.equal(tokenRequest.trace_id, 'test-trace-id');
      assert.equal(tokenRequest.execution_id, 'test-exec-id');
    }
  });

  await t.test('executeWorkload: denied access stops before data retrieval', async () => {
    const { executeWorkload } = require('../../services/execution/execution_participant');
    process.env.MASTERDB_URL = tantraBaseUrl;
    recordedRequests = [];

    server.removeAllListeners('request');
    const sarathi = installSarathiTokenMock([
      'mock-rs256-contract-token',
      'mock-rs256-access-token'
    ]);
    server.on('request', (req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        recordedRequests.push(req.url);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url.includes('/contract')) {
          return res.end(JSON.stringify({
            capability_id: 'cap-gev-earthquake-monitoring',
            capability_name: 'Earthquake Monitoring',
            required_purpose: 'seismic_hazard_monitoring'
          }));
        }
        return res.end(JSON.stringify({
          request_id: 'denied-req',
          authorized: false,
          reason: 'Application is not approved'
        }));
      });
    });

    const mockContext = {
      token: 'mock-sarathi-rs256-token',
      bridgeTokenData: { aud: 'masterdb' }
    };

    try {
      await assert.rejects(
        executeWorkload(
          { capability_id: 'cap-gev-earthquake-monitoring' },
          'test-trace-denied',
          'test-exec-denied',
          mockContext
        ),
        /MASTERDB access request denied: Application is not approved/
      );
    } finally {
      sarathi.restore();
    }
    assert.equal(recordedRequests.length, 2);
    assert.equal(recordedRequests.some(url => url.includes('/retrieve')), false);
    assert.equal(sarathi.requests.length, 2);
  });

  await t.test('executeWorkload: upstream MASTERDB failure cannot report false success', async () => {
    const { executeWorkload } = require('../../services/execution/execution_participant');
    process.env.MASTERDB_URL = tantraBaseUrl;

    server.removeAllListeners('request');
    const sarathi = installSarathiTokenMock(['mock-rs256-contract-token']);
    server.on('request', async (req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'MASTERDB ingestion store offline' }));
    });

    const mockContext = {
      token: 'mock-sarathi-rs256-token',
      bridgeTokenData: { aud: 'masterdb' }
    };

    try {
      await assert.rejects(
        async () => {
          await executeWorkload(
            { capability_id: 'cap-mangrove-monitoring' },
            'test-trace-err',
            'test-exec-err',
            mockContext
          );
        },
        (err) => {
          assert.match(err.message, /MASTERDB request failed/);
          return true;
        }
      );
    } finally {
      sarathi.restore();
    }
  });

  await t.test('executeWorkload: token acquisition failures stop before the next MasterDB request', async () => {
    const { executeWorkload } = require('../../services/execution/execution_participant');
    process.env.MASTERDB_URL = tantraBaseUrl;
    for (const failAt of [1, 2, 3]) {
      recordedRequests = [];
      server.removeAllListeners('request');
      server.on('request', (req, res) => {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
          recordedRequests.push(req.url);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (req.url.includes('/contract')) {
            return res.end(JSON.stringify({
              capability_id: 'cap-mangrove-monitoring',
              required_purpose: 'environmental_monitoring',
              capability_version: '1.0.0'
            }));
          }
          if (req.url.includes('/access/request')) {
            return res.end(JSON.stringify({
              request_id: 'grant-req-token-fail',
              access_token: 'grant-token-token-fail',
              authorized: true
            }));
          }
          return res.end(JSON.stringify({ records: [] }));
        });
      });

      const sarathi = installSarathiTokenMock([
        'mock-rs256-contract-token',
        'mock-rs256-access-token',
        'mock-rs256-retrieval-token'
      ], 503, failAt);
      try {
        await assert.rejects(
          executeWorkload(
            { capability_id: 'cap-mangrove-monitoring' },
            `test-trace-token-fail-${failAt}`,
            `test-exec-token-fail-${failAt}`,
            { token: 'incoming-reusable-token', bridgeTokenData: { aud: 'masterdb' } }
          ),
          /Failed to obtain Sarathi RS256 token: HTTP 503/
        );
      } finally {
        sarathi.restore();
      }
      assert.equal(sarathi.requests.length, failAt);
      assert.equal(recordedRequests.length, failAt - 1);
    }

    recordedRequests = [];
    const sarathi = installSarathiTokenMock([null]);
    try {
      await assert.rejects(
        executeWorkload(
          { capability_id: 'cap-mangrove-monitoring' },
          'test-trace-token-empty',
          'test-exec-token-empty',
          { token: 'incoming-reusable-token', bridgeTokenData: { aud: 'masterdb' } }
        ),
        /Sarathi did not return an RS256 token/
      );
    } finally {
      sarathi.restore();
    }
    assert.equal(sarathi.requests.length, 1);
    assert.deepEqual(recordedRequests, []);
  });

  server.close();
});
