import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(process.env.KERNEL_SOURCE_ROOT ?? process.cwd());
const fixture = join(root, 'test/fixtures/ts-consumer');
const staging = await mkdtemp(join(tmpdir(), 'agent-kernel-ts-consumer-'));
const consumer = join(staging, 'consumer');

try {
  await mkdir(join(consumer, 'src'), { recursive: true });
  await cp(join(fixture, 'src'), join(consumer, 'src'), { recursive: true });
  const packageFiles = [];
  for (const packageDir of ['bindings/node', 'bindings/host']) {
    const output = execFileSync('npm', ['pack', '--pack-destination', staging, '--json'], {
      cwd: join(root, packageDir),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const [{ filename }] = JSON.parse(output);
    packageFiles.push(join(staging, filename));
  }
  await writeFile(
    join(consumer, 'package.json'),
    JSON.stringify(
      {
        name: 'agent-kernel-ts-consumer-run',
        private: true,
        type: 'module',
        devDependencies: {
          // Use the lockfile-installed declaration package without asking the
          // clean consumer to reach the registry in offline CI checks.
          '@types/node': join(root, 'node_modules/@types/node'),
        },
        dependencies: {
          '@shiluyuan/agent-kernel-client': packageFiles[0],
          '@shiluyuan/agent-host': packageFiles[1],
        },
      },
      null,
      2,
    ) + '\n',
  );
  await cp(join(fixture, 'tsconfig.json'), join(consumer, 'tsconfig.json'));

  execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: consumer,
    stdio: 'inherit',
  });
  execFileSync(join(root, 'node_modules/.bin/tsc'), ['--project', 'tsconfig.json', '--noEmit'], {
    cwd: consumer,
    stdio: 'inherit',
  });
  execFileSync(join(root, 'node_modules/.bin/tsc'), ['--project', 'tsconfig.json', '--noEmit', 'false'], {
    cwd: consumer,
    stdio: 'inherit',
  });
  execFileSync(process.execPath, ['dist/src/runtime.mjs'], { cwd: consumer, stdio: 'inherit' });
  console.log('TypeScript consumer checks passed');
} finally {
  await rm(staging, { recursive: true, force: true });
}
