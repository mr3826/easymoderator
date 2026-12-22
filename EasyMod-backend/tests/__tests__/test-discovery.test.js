'use strict';

/**
 * The guard that makes `npm test` mean something.
 *
 * A green unit gate is only evidence about the files the unit gate RUNS. For
 * months this repository's gate was green while jest.config.js removed 18 test
 * files — every order, shop and product suite among them — through
 * testPathIgnorePatterns. Nothing was marked `.skip`, so every audit that
 * looked for disabled tests reported none.
 *
 * This test asks jest which files each suite actually discovers and compares
 * that against what is in the repository. It fails if a tracked test has no
 * home, has two homes, was never committed, or is disabled in place.
 *
 * The logic lives in scripts/check-test-discovery.js so it can also run
 * standalone as `npm run test:discovery`.
 */

const { execFileSync } = require('child_process');
const path = require('path');
const { analyse, violations, report, SUITES, SKIP_CALL } = require('../../scripts/check-test-discovery');
const { runQuarantine } = require('../../scripts/run-quarantine');

// Each suite is a separate `jest --listTests` process (~2.5s apiece).
jest.setTimeout(60000);

describe('test discovery', () => {
    let result;

    beforeAll(() => { result = analyse(); });

    it('gives every tracked test file exactly one execution home', () => {
        const problems = violations(result);
        // The report is the useful part of the failure: it names the files.
        expect(problems.join('\n') || report(result)).toBe(report(result));
    });

    it('has no orphaned test files', () => {
        expect(result.orphans).toEqual([]);
    });

    it('has no test file claimed by two suites', () => {
        expect(result.duplicates).toEqual([]);
    });

    it('has no test file on disk that was never committed', () => {
        // The failure mode this catches: a batch of test files written, never
        // added to git, and reported as coverage by whoever wrote them.
        expect(result.untracked).toEqual([]);
    });

    it('has no configured suite that discovers nothing', () => {
        expect(result.emptySuites).toEqual([]);
    });

    it('has no disabled tests inside a suite that runs', () => {
        expect(result.skipped).toEqual([]);
    });

    it('checks every suite a backend test can belong to', () => {
        expect(SUITES.map((s) => s.name).sort())
            .toEqual(['integration', 'meta-e2e', 'quarantine', 'unit']);
    });

    it('requires every coverage-bearing suite to be a CI gate', () => {
        // If a suite stops blocking the build, a failure in it stops mattering,
        // and the tests it holds are back to being decoration. Quarantine is the
        // deliberate exception: it does not gate because it does not count.
        const notGating = SUITES.filter((s) => s.isCoverage !== false && !s.ciRequired);
        expect(notGating).toEqual([]);
    });

    describe('quarantine', () => {
        it('never counts a quarantined file as coverage', () => {
            for (const file of result.quarantined) {
                expect(result.counted).not.toContain(file);
            }
        });

        it('stays within its ceiling — the number only goes down', () => {
            expect(result.quarantineOverCeiling).toBe(false);
        });

        it('states a cause and a repair for every entry', () => {
            // Without both, this is an ignore list with extra steps.
            expect(result.quarantineUndocumented).toEqual([]);
        });

        it('lists only files that still exist in git', () => {
            expect(result.quarantineMissing).toEqual([]);
        });

        it('keeps a quarantined file out of the unit gate', () => {
            const unit = result.suites.find((s) => s.name === 'unit');
            for (const file of result.quarantined) {
                expect(unit.files).not.toContain(file);
            }
        });
    });

    describe('discovery rules on synthetic inputs (zero and nonzero path)', () => {
        const base = (overrides = {}) => {
            const tracked = ['src/unit.test.js', 'src/integration.integration.test.js', 'src/meta.test.js'];
            const bySuite = {
                unit: ['src/unit.test.js'],
                integration: ['src/integration.integration.test.js'],
                'meta-e2e': ['src/meta.test.js'],
                quarantine: [],
            };
            return analyse({
                tracked,
                onDisk: tracked,
                quarantine: { ceiling: 0, files: [] },
                securityCurated: [],
                readFile: () => '',
                discover: (suite) => bySuite[suite.name] || [],
                ...overrides,
            });
        };

        it('accepts a clean zero-quarantine repository and reports "0 quarantined"', () => {
            const result = base();
            expect(violations(result)).toEqual([]);
            expect(result.quarantined).toEqual([]);
            expect(result.emptySuites).toEqual([]);
            expect(report(result)).toContain('0 quarantined');
        });

        it('accepts a documented nonzero quarantine that is discovered only by the quarantine suite', () => {
            const tracked = ['src/unit.test.js', 'src/integration.integration.test.js', 'src/meta.test.js', 'src/q.test.js'];
            const result = base({
                tracked,
                onDisk: tracked,
                quarantine: { ceiling: 1, files: [{ file: 'src/q.test.js', cause: 'stale', repair: 'retarget' }] },
                discover: (suite) => ({
                    unit: ['src/unit.test.js'],
                    integration: ['src/integration.integration.test.js'],
                    'meta-e2e': ['src/meta.test.js'],
                    quarantine: ['src/q.test.js'],
                }[suite.name] || []),
            });
            expect(violations(result)).toEqual([]);
            expect(result.quarantined).toEqual(['src/q.test.js']);
            expect(result.counted).not.toContain('src/q.test.js');
            expect(report(result)).toContain('1 quarantined');
        });

        it('detects a tracked test accidentally excluded by every suite as an orphan', () => {
            const tracked = ['src/unit.test.js', 'src/integration.integration.test.js', 'src/meta.test.js', 'src/excluded.test.js'];
            const result = base({ tracked, onDisk: tracked });
            expect(result.orphans).toEqual(['src/excluded.test.js']);
            expect(violations(result).join('\n')).toContain('ORPHAN');
        });

        it('detects a test file claimed by two suites as a duplicate home', () => {
            const result = base({
                discover: (suite) => ({
                    unit: ['src/unit.test.js', 'src/meta.test.js'],
                    integration: ['src/integration.integration.test.js'],
                    'meta-e2e': ['src/meta.test.js'],
                    quarantine: [],
                }[suite.name] || []),
            });
            expect(result.duplicates).toEqual([{ file: 'src/meta.test.js', suites: ['unit', 'meta-e2e'] }]);
            expect(violations(result).join('\n')).toContain('DUPLICATE_HOME');
        });

        it('detects an untracked test file on disk', () => {
            const result = base({ onDisk: ['src/unit.test.js', 'src/integration.integration.test.js', 'src/meta.test.js', 'src/untracked.test.js'] });
            expect(result.untracked).toEqual(['src/untracked.test.js']);
            expect(violations(result).join('\n')).toContain('UNTRACKED');
        });

        it('flags an empty coverage suite but never an empty quarantine registry', () => {
            const result = base({
                discover: (suite) => ({
                    unit: [],
                    integration: ['src/integration.integration.test.js'],
                    'meta-e2e': ['src/meta.test.js'],
                    quarantine: [],
                }[suite.name] || []),
            });
            expect(result.emptySuites).toEqual(['unit']);
            expect(result.emptySuites).not.toContain('quarantine');
            expect(violations(result).join('\n')).toContain('DISABLED_SUITE');
        });

        it('flags quarantine ceiling, undocumented entries and stale paths', () => {
            const tracked = ['src/unit.test.js', 'src/integration.integration.test.js', 'src/meta.test.js'];
            const result = base({
                tracked,
                onDisk: tracked,
                quarantine: {
                    ceiling: 0,
                    files: [
                        { file: 'src/ghost.test.js', cause: '', repair: '' },
                    ],
                },
                discover: (suite) => ({
                    unit: ['src/unit.test.js'],
                    integration: ['src/integration.integration.test.js'],
                    'meta-e2e': ['src/meta.test.js'],
                    quarantine: ['src/ghost.test.js'],
                }[suite.name] || []),
            });
            expect(result.quarantineOverCeiling).toBe(true);
            expect(result.quarantineUndocumented).toEqual(['src/ghost.test.js']);
            expect(result.quarantineMissing).toEqual(['src/ghost.test.js']);
            const text = violations(result).join('\n');
            expect(text).toContain('QUARANTINE_GREW');
            expect(text).toContain('QUARANTINE_VAGUE');
            expect(text).toContain('QUARANTINE_STALE');
        });
    });

    describe('quarantine runner (empty vs nonempty)', () => {
        it('prints "0 quarantined" and exits cleanly without invoking Jest when the registry is empty', () => {
            const spawn = jest.fn();
            const log = jest.fn();
            expect(runQuarantine({ files: [], spawn, log })).toBe(0);
            expect(spawn).not.toHaveBeenCalled();
            expect(log).toHaveBeenCalledWith('0 quarantined');
        });

        it('runs Jest for a nonempty registry and propagates a failing exit code', () => {
            const spawn = jest.fn(() => ({ status: 3 }));
            const log = jest.fn();
            const code = runQuarantine({ files: ['src/failing.test.js'], spawn, log });
            expect(code).toBe(3);
            expect(log).toHaveBeenCalledWith('1 quarantined: src/failing.test.js');
            expect(spawn).toHaveBeenCalledTimes(1);
            const [command, args, options] = spawn.mock.calls[0];
            expect(command).toBe(process.execPath);
            expect(args[0]).toContain('jest');
            expect(args).toEqual(expect.arrayContaining(['--config', 'jest.quarantine.config.js', '--runInBand', '--forceExit']));
            expect(options).toMatchObject({ cwd: expect.any(String), stdio: 'inherit' });
        });

        it('treats a missing Jest process as a failure', () => {
            const code = runQuarantine({
                files: ['src/failing.test.js'],
                spawn: jest.fn(() => ({ error: new Error('spawn failed'), status: null })),
                log: jest.fn(),
            });
            expect(code).toBe(1);
        });

        it('the real CLI exits 0 and reports "0 quarantined" for the current registry', () => {
            const script = path.resolve(__dirname, '..', '..', 'scripts', 'run-quarantine.js');
            const output = execFileSync(process.execPath, [script], { encoding: 'utf8' });
            expect(output.trim()).toBe('0 quarantined');
        });
    });

    describe('the skip detector', () => {
        // The fixtures below are assembled from fragments on purpose. Written
        // literally, each one IS a disabled-test call site, and the scan above
        // — which reads this file like any other — would report all eight.
        // Splitting them keeps the detector free of self-exemptions; an
        // exemption list is how the original exclusions grew.
        const dot = (fn, mod) => `${fn}.${mod}("x", () => {})`;
        const pre = (fn) => `x${fn}("x", () => {})`;

        // It has to see the real call shapes, and not fire on prose — a comment
        // saying "we skip empty carts" must not be reported as a disabled test.
        it.each([
            dot('it', 'skip'),
            dot('test', 'skip'),
            dot('describe', 'skip'),
            pre('it'),
            pre('describe'),
            pre('test'),
            `${'it'}.todo("later")`,
            `    ${'it'}.skip( "indented", () => {})`,
        ])('flags %s', (line) => expect(SKIP_CALL.test(line)).toBe(true));

        it.each([
            '// we skip empty carts here',
            'const skipped = list.filter(x => x.skip);',
            'expect(res.skip).toBe(true);',
            'it("does not skip valid orders", () => {})',
            'await queue.skip();',
        ])('does not flag %s', (line) => expect(SKIP_CALL.test(line)).toBe(false));
    });
});
