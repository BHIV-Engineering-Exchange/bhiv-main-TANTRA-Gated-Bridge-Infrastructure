const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const unitDir = path.join(__dirname, 'unit');
const files = fs.readdirSync(unitDir)
  .filter(file => file.endsWith('.test.js'))
  .sort()
  .map(file => path.join(unitDir, file));

if (files.length === 0) {
  console.error('No maintained unit tests found');
  process.exit(1);
}

const replayStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tantra-unit-replay-'));
let exitCode = 1;

try {
  const result = spawnSync(
    process.execPath,
    ['--test', '--test-concurrency=1', ...files],
    {
      stdio: 'inherit',
      env: { ...process.env, REPLAY_STORAGE_DIR: replayStorageDir }
    }
  );
  exitCode = result.status ?? 1;
} finally {
  fs.rmSync(replayStorageDir, { recursive: true, force: true });
}

process.exit(exitCode);
