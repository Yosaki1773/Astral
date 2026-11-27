const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const quickCheck = require('./quick-check.js');


function repository(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'astral-quick-check-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    git('init', '-q');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Quick check test');
    git('config', 'core.autocrlf', 'false');
    const write = (file, content) => {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), content);
    };
    write('source.ts', 'export default 1;\n');
    write('removed.test.ts', 'export default 1;\n');
    git('add', '.');
    const commit = (...parents) => {
        const tree = git('write-tree').trim();
        const hash = git('commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', 'Fixture').trim();
        git('update-ref', 'HEAD', hash);
    };
    commit();
    return { root, git, write, commit };
}


test('includes staged, unstaged, untracked and deleted files without splitting special names', t => {
    const { root, git, write } = repository(t);
    write('source.ts', 'export default 2;\n');
    git('add', 'source.ts');
    write('source.ts', 'export default 1;\n'); // Staged and working changes cancel versus HEAD.
    write('file with spaces.test.ts', 'export default 1;\n');
    write('unicode-测试.ts', 'export default 1;\n');
    fs.unlinkSync(path.join(root, 'removed.test.ts'));
    assert.deepEqual(quickCheck.changedFiles(root), [
        'file with spaces.test.ts', 'removed.test.ts', 'source.ts', 'unicode-测试.ts',
    ]);
});


test('base adds committed branch changes without omitting current work', t => {
    const { root, git, write, commit } = repository(t);
    const base = git('rev-parse', 'HEAD').trim();
    git('mv', 'source.ts', 'renamed.ts');
    commit(base);
    write('new.ts', 'export default 3;\n');
    assert.deepEqual(quickCheck.changedFiles(root, base), ['new.ts', 'renamed.ts', 'source.ts']);
    assert.throws(() => quickCheck.changedFiles(root, 'missing-ref'));
});


test('documentation-only changes never schedule types, UI tests or backend tests', () => {
    const plan = quickCheck.planChecks(['GEMINI.md', 'AGENTS.md', 'doc/dev/TestManual.md']);
    assert.deepEqual(plan.packages, []);
    assert.deepEqual(plan.backendTests, []);
    assert.deepEqual(plan.frontendTests, []);
    assert.deepEqual(plan.nodeTests, []);
});


test('source changes schedule package types but do not expand to related tests', () => {
    const plan = quickCheck.planChecks(['src/service/cacheService.ts', 'frontend/src/views/Record/List.vue']);
    assert.deepEqual(plan.packages, ['backend', 'frontend']);
    assert.deepEqual(plan.backendTests, []);
    assert.deepEqual(plan.frontendTests, []);
});


test('selects only changed tests and follows local package dependencies and consumers', () => {
    const plan = quickCheck.planChecks([
        'tests/unit/service/cacheService.test.ts',
        'script/quick-check.test.js',
        'frontend/src/utils/listResponse.test.ts',
    ], { backend: [], frontend: ['backend'], tauri: ['frontend'] });
    assert.deepEqual(plan.packages, ['backend', 'frontend', 'tauri']);
    assert.deepEqual(plan.backendTests, ['tests/unit/service/cacheService.test.ts']);
    assert.deepEqual(plan.frontendTests, ['frontend/src/utils/listResponse.test.ts']);
    assert.deepEqual(plan.nodeTests, ['script/quick-check.test.js']);
});


test('deleted source files still require package type checking', () => {
    assert.deepEqual(quickCheck.planChecks(['frontend/src/types/removed.ts']).packages, ['frontend']);
});


test('rejects malformed JSON, stale dependency declarations and cross-package version drift', t => {
    const { root, write } = repository(t);
    for (const dir of ['', 'frontend/', 'tauri/']) {
        write(`${dir}package.json`, JSON.stringify({ version: '1.0.0', dependencies: { example: '^1.0.0' } }));
        write(`${dir}package-lock.json`, JSON.stringify({
            version: '1.0.0', packages: { '': { version: '1.0.0', dependencies: { example: '^1.0.0' } } },
        }));
    }
    write('tauri/src-tauri/tauri.conf.json', JSON.stringify({ version: '1.0.0' }));
    write('tauri/src-tauri/Cargo.toml', '[package]\nversion = "1.0.0"\n');
    assert.doesNotThrow(() => quickCheck.checkConsistency(['package.json'], root));
    write('package.json', JSON.stringify({ version: '1.0.0', dependencies: { example: '^2.0.0' } }));
    assert.throws(() => quickCheck.checkConsistency(['package.json'], root), /declarations differ/);
    write('package.json', JSON.stringify({ version: '1.0.0', dependencies: { example: '^1.0.0' } }));
    write('frontend/package.json', JSON.stringify({ version: '2.0.0', dependencies: { example: '^1.0.0' } }));
    assert.throws(() => quickCheck.checkConsistency(['frontend/package.json'], root), /Version mismatch/);
    write('broken.json', '{');
    assert.throws(() => quickCheck.checkConsistency(['broken.json'], root), SyntaxError);
    fs.unlinkSync(path.join(root, 'tauri/src-tauri/tauri.conf.json'));
    assert.throws(() => quickCheck.checkConsistency(['tauri/src-tauri/tauri.conf.json'], root), /ENOENT/);
});


test('backend and frontend lint configurations can run successively without parser state leaking', async () => {
    const root = path.resolve(__dirname, '..');
    await quickCheck.lintFiles(['eslint.config.js'], root);
    await quickCheck.lintFiles(['frontend/src/types/system.ts'], root, path.join(root, 'frontend'));
});


test('a clean working tree exits without requiring installed tools or package manifests', async t => {
    const { root } = repository(t);
    await quickCheck.main([], root);
});


test('reports failures in more than one check without starting tests for documentation changes', async t => {
    const { root, git, write, commit } = repository(t);
    for (const dir of ['', 'frontend/', 'tauri/']) {
        write(`${dir}package.json`, JSON.stringify({ name: dir || 'backend' }));
    }
    git('add', '.');
    commit(git('rev-parse', 'HEAD').trim());
    write('notes.md', 'Text with trailing whitespace \n');
    write('broken.json', '{');
    await assert.rejects(() => quickCheck.main([], root), /2 quick-check step\(s\) failed/);
});
