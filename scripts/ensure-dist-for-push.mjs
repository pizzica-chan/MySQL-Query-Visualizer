import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function gitOutput(args) {
  return execSync(['git', ...args].join(' '), {
    cwd: root,
    encoding: 'utf8',
    stdio: ['inherit', 'pipe', 'pipe'],
  }).trim();
}

function buildOfflineDist() {
  const env = { ...process.env };
  delete env.GITHUB_PAGES;
  execSync('npm run build', { cwd: root, stdio: 'inherit', env });
}

// もう片方の版（MySQL 版と Oracle 版）と共有するファイルが食い違っていないか。
// もう片方のリポジトリを手元に取り出していなければ比べられないので、そう書いて先へ進む（CI でも比べている）
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const siblingDir = pkg.sharedFiles?.sibling ? resolve(root, pkg.sharedFiles.sibling) : null;
if (siblingDir && existsSync(join(siblingDir, 'shared-files.txt'))) {
  console.log('[ensure-dist] もう片方の版と共有するファイルを比べます...');
  try {
    execSync('node scripts/shared-files.mjs check', { cwd: root, stdio: 'inherit' });
  } catch {
    process.exit(1);
  }
} else {
  console.log(`[ensure-dist] もう片方の版のリポジトリ（${siblingDir ?? 'package.json の sharedFiles.sibling'}）が無いので、共有するファイルは比べません。`);
}

console.log('[ensure-dist] オフライン配布向け dist/ を再ビルドします（GITHUB_PAGES は無効）...');
buildOfflineDist();

console.log('[ensure-dist] file:// 直開き向けの不変条件を検証します...');
execSync('npm run verify-dist-offline', { cwd: root, stdio: 'inherit' });

const changed = gitOutput(['diff', '--name-only', 'HEAD', '--', 'dist/']);
const untracked = gitOutput(['ls-files', '--others', '--exclude-standard', '--', 'dist/']);

if (changed || untracked) {
  const files = [...new Set([...changed.split('\n').filter(Boolean), ...untracked.split('\n').filter(Boolean)])];
  console.error('');
  console.error('[ensure-dist] dist/ が最新ビルドと一致していません。');
  console.error('  差分:', files.join(', '));
  console.error('  npm run build の結果を dist/ にコミットしてから push してください。');
  console.error('  ※ GitHub Pages 向けビルド（GITHUB_PAGES=true）は dist/ にコミットしないでください。');
  process.exit(1);
}

console.log('[ensure-dist] dist/ は最新のオフライン配布向けビルドと一致しています。');
