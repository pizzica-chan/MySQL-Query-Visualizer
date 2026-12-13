// MySQL 版と Oracle 版で中身を同じに保つファイル（shared-files.txt に並べたもの）を比べ、写す。
//
//   node scripts/shared-files.mjs check [--sibling <dir>]
//     このリポジトリと、もう片方のリポジトリの、一覧のファイルを比べる。違えば終了コード 1
//   node scripts/shared-files.mjs sync [--sibling <dir>] [--force]
//     このリポジトリの一覧のファイルを、もう片方のリポジトリに写す
//     もう片方で直したファイル（このリポジトリのどのコミットにも無い中身）は上書きせずに止まる。--force で上書きする
//
// もう片方のリポジトリの場所は、--sibling か、package.json の sharedFiles.sibling（このリポジトリからの相対パス）で決める。
// 改行コード（LF と CRLF）の違いは比べない。git の autocrlf で、取り出した環境によって変わるため
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIST_FILE = 'shared-files.txt';

/** shared-files.txt の、空行と # で始まる行を除いたパスの一覧 */
function readSharedList(dir) {
  return readFileSync(join(dir, LIST_FILE), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

function normalized(path) {
  return readFileSync(path).toString('utf8').replace(/\r\n/g, '\n');
}

/** 一覧のファイルのうち、片方に無いものと、中身が違うもの */
function compareShared(dir, siblingDir) {
  const missing = [];
  const differing = [];
  for (const path of readSharedList(dir)) {
    const here = join(dir, path);
    const there = join(siblingDir, path);
    if (!existsSync(here) || !existsSync(there)) missing.push(path);
    else if (normalized(here) !== normalized(there)) differing.push(path);
  }
  return { missing, differing };
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  let sibling;
  let force = false;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--sibling') sibling = rest[++i];
    else if (rest[i] === '--force') force = true;
    else throw new Error(`知らない引数です: ${rest[i]}`);
  }
  return { command, sibling, force };
}

function siblingFromPackageJson() {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const sibling = pkg.sharedFiles?.sibling;
  if (typeof sibling !== 'string' || !sibling) {
    throw new Error('package.json に sharedFiles.sibling（もう片方のリポジトリの相対パス）がありません');
  }
  return resolve(root, sibling);
}

/**
 * このリポジトリで path が過去に持った中身（git の blob の id）。git の外なら null（比べられない）
 */
function blobsInHistory(path) {
  if (!existsSync(join(root, '.git'))) return null;
  const out = execFileSync('git', ['log', '--all', '--no-abbrev', '--raw', '--format=', '--', path], {
    cwd: root,
    encoding: 'utf8',
  });
  const blobs = new Set();
  for (const line of out.split('\n')) {
    // :100644 100644 <変更前の blob> <変更後の blob> M\t<path>
    const match = /^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) /.exec(line);
    if (match) blobs.add(match[1]).add(match[2]);
  }
  return blobs;
}

/**
 * 写し先の中身がこのリポジトリの過去のコミットのどれかにあった中身か。
 * そうなら写し先は古いだけなので、上書きしても誰かの変更は消えない。
 * どのコミットにも無い中身なら、写し先で直したもの（コミット済みでも、直しかけでも）なので、上書きするとその変更が消える。
 * 写し先の中身はこのリポジトリの設定（autocrlf）で blob の id にする。改行コードの違いで別の中身と見なさないため
 */
function siblingIsOlderCopy(path, siblingFile) {
  const blobs = blobsInHistory(path);
  if (blobs === null) return true;
  const id = execFileSync('git', ['hash-object', `--path=${path}`, siblingFile], { cwd: root, encoding: 'utf8' }).trim();
  return blobs.has(id);
}

function main() {
  const { command, sibling, force } = parseArgs(process.argv.slice(2));
  const siblingDir = sibling ? resolve(sibling) : siblingFromPackageJson();
  // sync は一覧ごと写すので、もう片方にまだ一覧が無くてもよい
  const required = command === 'sync' ? 'package.json' : LIST_FILE;
  if (!existsSync(join(siblingDir, required))) {
    console.error(`[shared-files] もう片方のリポジトリに ${required} がありません: ${siblingDir}`);
    process.exit(1);
  }

  if (command === 'check') {
    const { missing, differing } = compareShared(root, siblingDir);
    if (missing.length === 0 && differing.length === 0) {
      console.log(`[shared-files] 共有する ${readSharedList(root).length} ファイルは、${siblingDir} と同じです。`);
      return;
    }
    console.error(`[shared-files] 共有するファイルが ${siblingDir} と食い違っています。`);
    for (const path of differing) console.error(`  中身が違う: ${path}`);
    for (const path of missing) console.error(`  片方に無い: ${path}`);
    console.error('  直した側のリポジトリで npm run sync:shared を実行して、もう片方に写してください。');
    console.error('  方言ごとに違えてよいファイルなら、両方の shared-files.txt から外してください。');
    process.exit(1);
  }

  if (command === 'sync') {
    const list = readSharedList(root);
    const { missing, differing } = compareShared(root, siblingDir);
    const targets = [...differing, ...missing.filter((path) => existsSync(join(root, path)))];
    if (targets.length === 0) {
      console.log('[shared-files] 写すファイルはありません。');
      return;
    }
    const changedThere = targets.filter((path) => {
      const siblingFile = join(siblingDir, path);
      return existsSync(siblingFile) && !siblingIsOlderCopy(path, siblingFile);
    });
    if (changedThere.length > 0 && !force) {
      console.error('[shared-files] もう片方のリポジトリで直したファイルがあるので、写しません。');
      console.error('  このリポジトリのどのコミットにも無い中身なので、写すと、もう片方で直した内容が消えます。');
      for (const path of changedThere) console.error(`  ${path}`);
      console.error('  もう片方で直したのなら、もう片方のリポジトリで npm run sync:shared を実行してください。');
      console.error('  両方で直したのなら、手で 1 つにまとめてから写してください。');
      console.error('  上書きしてよければ --force を付けてください（npm run sync:shared -- --force）。');
      process.exit(1);
    }
    for (const path of targets) {
      mkdirSync(dirname(join(siblingDir, path)), { recursive: true });
      copyFileSync(join(root, path), join(siblingDir, path));
      console.log(`  写した: ${path}`);
    }
    const listChanged = targets.includes(LIST_FILE);
    console.log(`[shared-files] ${targets.length} ファイルを ${siblingDir} に写しました（一覧は ${list.length} ファイル）。`);
    if (listChanged) console.log(`  ${LIST_FILE} も写したので、もう一度 npm run check:shared を実行してください。`);
    return;
  }

  console.error('使い方: node scripts/shared-files.mjs check|sync [--sibling <dir>] [--force]');
  process.exit(1);
}

// 「直接実行されたときだけ」の判定（process.argv[1] と import.meta.url の比較）は置かない。
// ジャンクションやシンボリックリンクを通して実行すると 2 つのパスが食い違い、何も比べずに終了コード 0 で終わる
try {
  main();
} catch (error) {
  console.error(`[shared-files] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
