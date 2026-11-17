const crypto = require('crypto');

async function requestSarathiToken({ axios, sarathiUrl }) {
  if (!sarathiUrl) throw new Error('SARATHI_URL is not configured');

  const response = await axios.post(
    `${sarathiUrl}/token`,
    {
      trace_id: crypto.randomUUID(),
      execution_id: crypto.randomUUID(),
      algorithm: 'RS256',
      actor: 'tantra-core',
      audience: 'masterdb',
      roles: ['ecosystem-reader']
    },
    { timeout: 15000 }
  );
  const token = response.data && response.data.token;
  if (!token) throw new Error('Sarathi did not return an RS256 token');
  return token;
}

module.exports = { requestSarathiToken };
