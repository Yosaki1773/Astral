const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const PACKAGE_DIRS = { backend: '.', frontend: 'frontend', tauri: 'tauri' };
const VERSION_FILES = [
    'package.json', 'package-lock.json',
    'frontend/package.json', 'frontend/package-lock.json',
    'tauri/package.json', 'tauri/package-lock.json',
    'tauri/src-tauri/tauri.conf.json', 'tauri/src-tauri/Cargo.toml',
];


function git(args, root) {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe', maxBuffer: 16 * 1024 * 1024 });
}


function changedFiles(root, base) {
    const commands = [
        ['diff', '--no-renames', '--name-only', '-z'],
        ['diff', '--cached', '--no-renames', '--name-only', '-z', 'HEAD'],
        ['ls-files', '--others', '--exclude-standard', '-z'],
    ];
    if (base) {
        const commit = git(['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`], root).trim();
        const ancestor = git(['merge-base', commit, 'HEAD'], root).trim();
        commands.push(['diff', '--no-renames', '--name-only', '-z', ancestor, 'HEAD']);
    }
    return [...new Set(commands.flatMap(args => git(args, root).split('\0').filter(Boolean)))].sort();
}


function owner(file) {
    if (file.startsWith('frontend/')) return 'frontend';
    if (file.startsWith('tauri/')) return 'tauri';
    return 'backend';
}


function packageDependencies(root) {
    const manifests = Object.entries(PACKAGE_DIRS).map(([name, dir]) => ({
        name, dir, manifest: JSON.parse(fs.readFileSync(path.join(root, dir, 'package.json'), 'utf8')),
    }));
    return Object.fromEntries(manifests.map(pkg => {
        const dependencies = { ...pkg.manifest.dependencies, ...pkg.manifest.devDependencies };
        return [pkg.name, manifests.filter(other => other.name !== pkg.name &&
            Object.entries(dependencies).some(([name, spec]) => name === other.manifest.name ||
                (spec.startsWith('file:') && path.resolve(root, pkg.dir, spec.slice(5)) === path.resolve(root, other.dir))
            )).map(other => other.name)];
    }));
}


function planChecks(files, dependencies = {}) {
    const affected = new Set();
    for (const file of files) {
        if (/\.(?:[cm]?[jt]sx?|vue|rs)$/.test(file) ||
            /(?:^|\/)(?:package(?:-lock)?\.json|tsconfig[^/]*\.json|Cargo\.(?:toml|lock))$/.test(file)) {
            affected.add(owner(file));
        }
    }
    // Check local dependencies and consumers too; each type checker follows its own project references.
    let previousSize;
    do {
        previousSize = affected.size;
        for (const [pkg, deps] of Object.entries(dependencies)) {
            if (affected.has(pkg)) deps.forEach(dep => affected.add(dep));
            if (deps.some(dep => affected.has(dep))) affected.add(pkg);
        }
    } while (affected.size !== previousSize);
    return {
        packages: [...affected].sort(),
        frontendLint: files.filter(file => file.startsWith('frontend/') && /\.(?:[cm]?[jt]sx?|vue)$/.test(file)),
        backendLint: files.filter(file => !file.startsWith('frontend/') && /\.(?:[cm]?[jt]sx?)$/.test(file)),
        nodeTests: files.filter(file => file.startsWith('script/') && /\.test\.[cm]?js$/.test(file)),
        backendTests: files.filter(file => /^(?:tests|src)\/.*\.test\.ts$/.test(file)),
        frontendTests: files.filter(file => /^frontend\/src\/.*\.test\.ts$/.test(file)),
    };
}


function checkText(files, root) {
    for (const file of files) {
        const buffer = fs.readFileSync(path.join(root, file));
        if (buffer.includes(0)) continue;
        const lines = buffer.toString('utf8').split(/\r?\n/);
        if (lines.some(line => /^(?:<{7}|={7}|>{7})(?: |$)/.test(line))) {
            throw new Error(`Unresolved conflict marker: ${file}`);
        }
    }
}


function checkConsistency(files, root) {
    const readJson = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
    for (const file of files.filter(file => file.endsWith('.json') && fs.existsSync(path.join(root, file)))) readJson(file);
    for (const dir of Object.values(PACKAGE_DIRS)) {
        const manifestFile = path.posix.join(dir, 'package.json');
        const lockFile = path.posix.join(dir, 'package-lock.json');
        if (!files.includes(manifestFile) && !files.includes(lockFile)) continue;
        const manifest = readJson(manifestFile);
        const lock = readJson(lockFile);
        const lockRoot = lock.packages?.[''];
        if (!lockRoot) throw new Error(`Missing root package metadata: ${lockFile}`);
        for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
            const declared = manifest[field] || {};
            const locked = lockRoot[field] || {};
            if (Object.keys(declared).length !== Object.keys(locked).length ||
                Object.keys(declared).some(name => declared[name] !== locked[name])) {
                throw new Error(`${manifestFile} and ${lockFile}: ${field} declarations differ`);
            }
        }
    }
    if (files.some(file => VERSION_FILES.includes(file))) {
        const versions = VERSION_FILES.map(file => [file, file.endsWith('.toml')
            ? require('smol-toml').parse(fs.readFileSync(path.join(root, file), 'utf8')).package.version
            : readJson(file).version]);
        const expected = versions[0][1];
        if (versions.some(([, version]) => !version || version !== expected)) {
            throw new Error(`Version mismatch:\n${versions.map(([file, version]) => `${file}: ${version}`).join('\n')}`);
        }
        for (const dir of Object.values(PACKAGE_DIRS)) {
            if (readJson(path.posix.join(dir, 'package-lock.json')).packages?.['']?.version !== expected) {
                throw new Error(`Lock root version mismatch: ${dir}/package-lock.json`);
            }
        }
    }
}


async function lintFiles(files, root, cwd = root) {
    const frontendRequire = createRequire(path.join(root, 'frontend/package.json'));
    const { ESLint } = frontendRequire('eslint');
    const eslint = new ESLint({
        cwd,
        overrideConfig: { languageOptions: { parserOptions: { tsconfigRootDir: cwd } } },
    });
    const results = await eslint.lintFiles(files.map(file => path.join(root, file)));
    console.log((await eslint.loadFormatter('stylish')).format(results));
    if (results.some(result => result.errorCount > 0)) throw new Error('ESLint errors found');
}


async function main(args = process.argv.slice(2), root = ROOT) {
    let base;
    let dryRun = false;
    for (let index = 0; index < args.length; index++) {
        if (args[index] === '--base' && args[index + 1] && !args[index + 1].startsWith('--')) base = args[++index];
        else if (args[index] === '--dry-run') dryRun = true;
        else throw new Error('Usage: npm run check:quick -- [--base <ref>] [--dry-run]');
    }
    const files = changedFiles(root, base);
    if (!files.length) {
        console.log('No changed files; no checks or tests to run.');
        return;
    }
    const existing = files.filter(file => fs.existsSync(path.join(root, file)) && fs.statSync(path.join(root, file)).isFile());
    const plan = planChecks(files, packageDependencies(root));
    console.log(`Changed files (${files.length}):\n${files.join('\n')}`);
    console.log(`Affected packages: ${plan.packages.join(', ') || 'none'}`);
    let failures = 0;
    const step = async (label, action) => {
        console.log(`\n[quick-check] ${label}`);
        if (dryRun) return;
        try {
            await action();
        } catch (error) {
            failures++;
            console.error(error.message);
        }
    };
    const run = (command, commandArgs, cwd = root, env = {}) => {
        const result = spawnSync(command, commandArgs, { cwd, env: { ...process.env, ...env }, stdio: 'inherit' });
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error(`${command} failed (${result.status ?? result.signal})`);
    };
    const cli = (file, commandArgs, cwd = root, env = {}) => run(process.execPath, [path.join(root, file), ...commandArgs], cwd, env);
    await step('Formatting / whitespace / conflict markers', () => {
        run('git', ['diff', '--check']);
        run('git', ['diff', '--cached', '--check', 'HEAD']);
        if (base) {
            const commit = git(['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`], root).trim();
            run('git', ['diff', '--check', git(['merge-base', commit, 'HEAD'], root).trim(), 'HEAD']);
        }
        checkText(existing, root);
        const untracked = git(['ls-files', '--others', '--exclude-standard', '-z'], root).split('\0');
        for (const file of existing.filter(file => untracked.includes(file))) {
            const buffer = fs.readFileSync(path.join(root, file));
            if (!buffer.includes(0) && buffer.toString('utf8').split(/\r?\n/).some(line => /[\t ]+$/.test(line))) {
                throw new Error(`Trailing whitespace in new file: ${file}`);
            }
        }
    });
    for (const [key, cwd] of [['backendLint', root], ['frontendLint', path.join(root, 'frontend')]]) {
        const targets = plan[key].filter(file => existing.includes(file));
        if (!targets.length) continue;
        await step(`ESLint: ${targets.join(', ')}`, () => lintFiles(targets, root, cwd));
    }
    for (const file of existing.filter(file => file.endsWith('.sh') || file.endsWith('/pre-commit'))) {
        await step(`Shell syntax: ${file}`, () => run('bash', ['-n', file]));
    }
    const pythonFiles = existing.filter(file => file.endsWith('.py'));
    if (pythonFiles.length) {
        await step(`Python syntax: ${pythonFiles.join(', ')}`, () => run('python', ['-I', '-c',
            'import ast,pathlib,sys; [ast.parse(pathlib.Path(f).read_bytes(), filename=f) for f in sys.argv[1:]]',
            ...pythonFiles,
        ]));
    }
    const rustFiles = existing.filter(file => file.endsWith('.rs'));
    if (rustFiles.length) {
        await step(`Rust formatting: ${rustFiles.join(', ')}`, () => run('rustfmt', [
            '--check', '--edition', '2021', '--config', 'skip_children=true', ...rustFiles,
        ]));
    }
    for (const pkg of plan.packages) {
        await step(`Type check: ${pkg} (including project references and imports)`, () => {
            if (pkg === 'backend') cli('node_modules/typescript/bin/tsc', ['--noEmit', '-p', 'tsconfig.json']);
            if (pkg === 'frontend') cli('frontend/node_modules/vue-tsc/bin/vue-tsc.js', ['-b'], path.join(root, 'frontend'));
            if (pkg === 'tauri') {
                if (files.some(file => file.startsWith('tauri/src-tauri/') && (/\.(?:rs|toml)$/.test(file) || file.endsWith('Cargo.lock')))) {
                    run('cargo', ['check', '--tests', '--locked'], path.join(root, 'tauri/src-tauri'));
                } else {
                    console.log('Tauri CLI package has no TypeScript project; no Rust/Cargo changes to check.');
                }
            }
        });
    }
    for (const [key, tool, cwd, env] of [
        ['nodeTests', null, root, {}],
        ['backendTests', 'node_modules/vitest/vitest.mjs', root, { TEST_MODE: 'node', TEST_REAL_API: 'false' }],
        ['frontendTests', 'frontend/node_modules/vitest/vitest.mjs', path.join(root, 'frontend'), {}],
    ]) {
        const targets = plan[key].filter(file => existing.includes(file));
        if (!targets.length) continue;
        await step(`Changed tests only: ${targets.join(', ')}`, () => {
            if (!tool) run(process.execPath, ['--test', ...targets]);
            else cli(tool, ['run', '--config', 'vitest.config.ts', ...targets.map(file => path.relative(cwd, path.join(root, file)).replaceAll('\\', '/'))], cwd, env);
        });
    }
    const rustTests = existing.filter(file => /^tauri\/src-tauri\/tests\/[^/]+\.rs$/.test(file));
    for (const file of rustTests) {
        await step(`Changed Rust integration test: ${file}`, () => run('cargo', [
            'test', '--locked', '--test', path.basename(file, '.rs'),
        ], path.join(root, 'tauri/src-tauri')));
    }
    await step('Cross-file checks: JSON, manifest/lock declarations, release versions', () => checkConsistency(files, root));
    console.log('\nReview runtime contracts not covered by types: API consumers, migrations/models, dynamic imports and runtime configuration. Run only the relevant regression cases if needed; full suites stay in CI.');
    if (failures) throw new Error(`${failures} quick-check step(s) failed`);
    console.log(dryRun ? '\nDry run only; checks were not executed.' : '\nQuick checks passed. Full test suites were not run.');
}


module.exports = { changedFiles, planChecks, checkConsistency, lintFiles, main };

if (require.main === module) {
    main().catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
