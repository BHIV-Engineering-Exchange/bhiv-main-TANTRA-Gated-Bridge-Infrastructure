const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const MasterDbClient = require('./masterdb_client');
const VajraClient = require('./vajra_client');

const OUTPUT_DIR = process.env.EXECUTION_OUTPUT_DIR || path.join(__dirname, 'outputs');

if (!fs.existsSync(OUTPUT_DIR)) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
}

async function obtainSarathiToken(trace_id, execution_id) {
  const sarathiUrl = process.env.SARATHI_URL || 'http://localhost:3001';
  const response = await fetch(`${sarathiUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      trace_id,
      execution_id,
      algorithm: 'RS256',
      actor: 'tantra-execution',
      audience: 'masterdb',
      roles: ['ecosystem-reader']
    })
  });
  if (!response.ok) {
    throw new Error(`Failed to obtain Sarathi RS256 token: HTTP ${response.status}`);
  }
  const data = await response.json();
  if (!data || typeof data.token !== 'string' || !data.token.trim()) {
    throw new Error('Sarathi did not return an RS256 token');
  }
  return data.token;
}

async function executeWorkload(workload, trace_id, execution_id, context = {}) {
  let result = {
    workload,
    output: typeof workload === 'string' ? `Processed ${workload}` : `Processed ${JSON.stringify(workload)}`,
    trace_id,
    execution_id
  };

  let capabilityId = null;
  let purpose = null;
  let applicationId = process.env.MASTERDB_APPLICATION_ID || 'TANTRA';

  if (typeof workload === 'object' && workload !== null) {
    if (workload.capability_id) capabilityId = workload.capability_id;
    if (workload.purpose) purpose = workload.purpose;
    if (workload.application_id) applicationId = workload.application_id;
  } else if (typeof workload === 'string' && workload.startsWith('cap-')) {
    capabilityId = workload;
  } else if (process.env.MASTERDB_AUTO_RETRIEVE === 'true') {
    capabilityId = process.env.MASTERDB_CAPABILITY_ID || 'cap-mangrove-monitoring';
  }

  if (capabilityId) {
    const client = new MasterDbClient();

    const contractToken = await obtainSarathiToken(trace_id, execution_id);
    const contract = await client.getContract(capabilityId, contractToken);
    const accessPurpose = purpose || contract.required_purpose || process.env.MASTERDB_PURPOSE;
    if (!accessPurpose) {
      throw new Error(`MASTERDB contract did not provide a required purpose for ${capabilityId}`);
    }

    const accessToken = await obtainSarathiToken(trace_id, execution_id);
    const grant = await client.requestAccess({
      token: accessToken,
      capabilityId,
      applicationId,
      capabilityVersion: contract.capability_version,
      purpose: accessPurpose
    });

    if (!grant || grant.authorized !== true) {
      const reason = grant && typeof grant.reason === 'string' ? `: ${grant.reason}` : '';
      throw new Error(`MASTERDB access request denied${reason}`);
    }

    const grantToken = grant.access_token || grant.grant_token;
    if (!grantToken) {
      throw new Error('MASTERDB access grant did not include an access token');
    }

    const suppliedQueryParams = typeof workload === 'object' && workload !== null
      ? workload.query_params
      : undefined;
    if (
      suppliedQueryParams !== undefined
      && (!suppliedQueryParams || typeof suppliedQueryParams !== 'object' || Array.isArray(suppliedQueryParams))
    ) {
      throw new Error('MASTERDB query_params must be an object');
    }
    const queryParams = suppliedQueryParams && Object.keys(suppliedQueryParams).length > 0
      ? suppliedQueryParams
      : { limit: 100 };
    const retrievalToken = await obtainSarathiToken(trace_id, execution_id);
    const retrieval = await client.retrieveData({
      token: retrievalToken,
      grantToken,
      capabilityId,
      requestId: grant.request_id,
      applicationId,
      queryParams,
      traceId: trace_id,
      executionId: execution_id
    });

    if (!retrieval || typeof retrieval !== 'object' || Array.isArray(retrieval)) {
      throw new Error('MASTERDB retrieval response must be an object');
    }
    const retrievalData = retrieval.data !== undefined ? retrieval.data : retrieval;
    const retrievalDataObject = retrievalData && typeof retrievalData === 'object'
      ? retrievalData
      : {};
    const records = Array.isArray(retrieval.records)
      ? retrieval.records
      : Array.isArray(retrievalDataObject.records)
        ? retrievalDataObject.records
        : undefined;
    const totalRecords = retrievalDataObject.count !== undefined
      ? retrievalDataObject.count
      : retrieval.total_records;
    const returnedRecords = retrievalDataObject.returned_count !== undefined
      ? retrievalDataObject.returned_count
      : Array.isArray(records)
        ? records.length
        : undefined;
    const contentDigest = retrieval.content_digest_sha256 || retrievalDataObject.content_digest_sha256;
    const retrievalProvenance = retrieval.provenance && typeof retrieval.provenance === 'object'
      ? retrieval.provenance
      : {};
    const retrievalTimestamp = retrieval.retrieval_timestamp
      || retrieval.retrieved_at
      || retrievalDataObject.retrieval_timestamp
      || retrievalDataObject.retrieved_at
      || retrievalProvenance.retrieval_timestamp
      || retrievalProvenance.retrieved_at;

    result.governed_capability = {
      ...retrieval,
      capability_id: capabilityId,
      contract_name: contract.capability_name,
      domain: contract.domain,
      grant_id: grant.request_id,
      records,
      total_records: totalRecords,
      returned_records: returnedRecords,
      content_digest_sha256: contentDigest,
      retrieval_timestamp: retrievalTimestamp
    };

    // Optional VAJRA TrustStore provenance recording (fails open if disabled/unavailable)
    const vajraClient = new VajraClient();
    if (vajraClient.isEnabled()) {
      try {
        const provenanceReceipt = await vajraClient.recordRetrievalProvenance({
          trace_id,
          actor_id: context.actor || 'tantra-execution',
          capability_id: capabilityId,
          dataset_id: (contract && contract.dataset_id) ? contract.dataset_id : capabilityId,
          access_grant_ref: grant.request_id || grant.grant_id || 'unassigned_grant_ref',
          workflow_id: execution_id,
          record_count: returnedRecords,
          content_digest: contentDigest,
          retrieval_outcome: 'SUCCESS'
        });
        result.vajra_provenance = provenanceReceipt;
      } catch (vajraErr) {
        result.vajra_provenance = {
          recorded: false,
          error: vajraErr.message
        };
      }
    }
  }

  const outputFile = path.join(OUTPUT_DIR, `${execution_id}.json`);
  fs.writeFileSync(outputFile, JSON.stringify(result, null, 2));

  const hash = crypto.createHash('sha256').update(JSON.stringify(result)).digest('hex');

  return {
    ...result,
    hash,
    output_file: outputFile
  };
}

function getExecutionOutput(executionId) {
  const outputFile = path.join(OUTPUT_DIR, `${executionId}.json`);
  if (!fs.existsSync(outputFile)) return null;
  return JSON.parse(fs.readFileSync(outputFile, 'utf-8'));
}

function getAllOutputs() {
  if (!fs.existsSync(OUTPUT_DIR)) return [];
  return fs.readdirSync(OUTPUT_DIR)
    .filter(f => f.endsWith('.json'))
    .map(f => ({
      execution_id: f.replace('.json', ''),
      path: path.join(OUTPUT_DIR, f)
    }));
}

module.exports = { executeWorkload, getExecutionOutput, getAllOutputs, obtainSarathiToken };
