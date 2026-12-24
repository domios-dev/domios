import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pythonInterpreter } from './ci-runner-paths.mjs';

const python = pythonInterpreter(process.platform, process.env);
const env = { ...process.env, DOMIOS_SOURCE_REPOSITORY: 'domios-dev/domios', GITHUB_REPOSITORY: 'domios-dev/domios' };

function contract(args, files) {
  const dir = mkdtempSync(join(tmpdir(), 'issue-contract-'));
  try {
    const paths = Object.fromEntries(Object.entries(files).map(([name, value]) => {
      const file = join(dir, name);
      writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
      return [name, file];
    }));
    const argv = args.map(arg => paths[arg] ?? arg);
    const result = spawnSync(python, ['scripts/release_issue_contract.py', ...argv], { encoding: 'utf8', env });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The resolution `included` runs at publication: master PR bodies may carry generated closing lines.
function resolveReleasePr(body) {
  return contract(['resolve', '--commits-file', 'commits.json', '--prs-file', 'prs.json'], {
    'commits.json': [],
    'prs.json': [{ number: 799, url: 'https://github.com/domios-dev/domios/pull/799', base_ref: 'master', body }],
  });
}

test('a declared issue restated by its generated closing line is one reference', () => {
  const result = resolveReleasePr('Release notes.\n\nRepository-Issue: domios-dev/domios#788\n\nCloses #788\n');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).repository_issues.map(issue => issue.reference), ['domios-dev/domios#788']);
});

test('commit plan keys close nothing and malformed repository metadata still fails', () => {
  const sha = 'a'.repeat(40);
  const resolveCommit = body => contract(['resolve', '--commits-file', 'commits.json', '--prs-file', 'prs.json'], {
    'commits.json': [{ sha, url: `https://github.com/domios-dev/domios/commit/${sha}`, body }],
    'prs.json': [],
  });
  const internal = resolveCommit('Repository-Issue: COD-3843');
  assert.equal(internal.status, 0, internal.stderr);
  assert.deepEqual(JSON.parse(internal.stdout).repository_issues, []);

  const malformed = resolveCommit('Repository-Issue: COD-3843extra');
  assert.equal(malformed.status, 2);
  assert.match(malformed.stderr, /malformed Repository-Issue metadata/);
});

test('a genuinely repeated declaration or closing line still fails', () => {
  for (const body of ['Repository-Issue: domios-dev/domios#788\nRepository-Issue: domios-dev/domios#788\n',
    'Closes #788\nCloses #788\n', 'Repository-Issue: domios-dev/domios#788\nCloses #788\nCloses #788\n']) {
    const result = resolveReleasePr(body);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /duplicate domios-dev\/domios#788/);
  }
});

test('the final release PR body is checked as published: closing lines pass, owner chat is refused', () => {
  const clean = contract(['public-text', '--body-file', 'body.md'], {
    'body.md': '## Domios 1.24.3\n\nRepository-Issue: domios-dev/domios#788\nCloses #788\n',
  });
  assert.equal(clean.status, 0, clean.stderr);
  assert.deepEqual(JSON.parse(clean.stdout).repository_issues, ['domios-dev/domios#788']);
  const quoted = contract(['public-text', '--body-file', 'body.md'], {
    'body.md': '## Domios 1.24.3\n\nOwner said: релизьте\n',
  });
  assert.equal(quoted.status, 2);
  assert.match(quoted.stderr, /line 3: Cyrillic text in public release text; the owner's chat is never quoted/);
  const closes = contract(['repository-closes', '--body-file', 'body.md'], {
    'body.md': 'Repository-Issue: domios-dev/domios#1\nпривет\n',
  });
  assert.equal(closes.status, 2);
  assert.match(closes.stderr, /Cyrillic text/);
});
