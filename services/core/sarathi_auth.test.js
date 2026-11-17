const test = require('node:test');
const assert = require('node:assert/strict');
const { requestSarathiToken } = require('./sarathi_auth');

test('Sarathi token request uses the TANTRA Core RS256 principal and MasterDB audience', async () => {
  const calls = [];
  const axios = {
    post: async (...args) => {
      calls.push(args);
      return { data: { token: 'test-token' } };
    }
  };

  const token = await requestSarathiToken({
    axios,
    sarathiUrl: 'http://sarathi.test'
  });

  assert.equal(token, 'test-token');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'http://sarathi.test/token');
  assert.deepEqual(calls[0][1], {
    trace_id: calls[0][1].trace_id,
    execution_id: calls[0][1].execution_id,
    algorithm: 'RS256',
    actor: 'tantra-core',
    audience: 'masterdb',
    roles: ['ecosystem-reader']
  });
  assert.match(calls[0][1].trace_id, /^[0-9a-f-]{36}$/i);
  assert.match(calls[0][1].execution_id, /^[0-9a-f-]{36}$/i);
  assert.equal(calls[0][2].timeout, 15000);
});

test('Sarathi token request fails when the authority URL is missing', async () => {
  await assert.rejects(
    requestSarathiToken({ axios: {}, sarathiUrl: '' }),
    /SARATHI_URL is not configured/
  );
});

test('Sarathi token request fails when the authority returns no token', async () => {
  await assert.rejects(
    requestSarathiToken({
      axios: { post: async () => ({ data: {} }) },
      sarathiUrl: 'http://sarathi.test'
    }),
    /Sarathi did not return an RS256 token/
  );
});
