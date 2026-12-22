'use strict';

/**
 * Runs the quarantine registry.
 *
 * With zero entries this must NOT invoke Jest with an empty testMatch and fail
 * with "No tests found": the debt register is paid off, so it reports
 * "0 quarantined" and exits 0.
 *
 * With entries it runs the existing quarantine Jest config with inherited
 * stdio and returns Jest's exit code unchanged (failures always propagate).
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const BACKEND_DIR = path.resolve(__dirname, '..');

function loadFiles() {
    const registry = JSON.parse(fs.readFileSync(path.join(BACKEND_DIR, 'tests', 'quarantine.json'), 'utf8'));
    return Array.isArray(registry.files) ? registry.files.map((entry) => entry.file) : [];
}

function runQuarantine({ files = loadFiles(), spawn = spawnSync, log = (line) => process.stdout.write(`${line}\n`) } = {}) {
    if (!Array.isArray(files) || files.length === 0) {
        log('0 quarantined');
        return 0;
    }
    log(`${files.length} quarantined: ${files.join(', ')}`);
    const result = spawn(
        process.execPath,
        [require.resolve('jest/bin/jest'), '--config', 'jest.quarantine.config.js', '--runInBand', '--forceExit'],
        { cwd: BACKEND_DIR, stdio: 'inherit' },
    );
    if (result.error) {
        process.stderr.write(`quarantine runner failed to start: ${result.error.message}\n`);
        return 1;
    }
    return typeof result.status === 'number' ? result.status : 1;
}

module.exports = { runQuarantine, loadFiles };

if (require.main === module) {
    process.exit(runQuarantine());
}
