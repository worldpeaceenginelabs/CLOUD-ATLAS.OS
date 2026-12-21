// Packs dist/ for the Android and Windows apps and publishes it as a GitHub release.
//
//   node scripts/pack-app.mjs keygen <private-key-file>   once: writes the private key there and update-key.pub here
//   node scripts/pack-app.mjs release                      build, pack, sign, publish
//   node scripts/pack-app.mjs pack <out-dir>               build, pack, sign, no publishing
//
// The private key file is update-private.pem in this folder, or the file named by CAOS_UPDATE_KEY.
//
// latest.json = { version, file, sha256, signature }. The signature (RSA, PKCS#1 v1.5, SHA-256) covers
// "<version>\n<file>\n<sha256>", so a signed archive cannot be replayed under another version number.
import { spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { deflateRawSync } from 'node:zlib';

const REPO = 'worldpeaceenginelabs/CLOUD-ATLAS.OS';
const PUBLIC_KEY_FILE = 'update-key.pub';
const PRIVATE_KEY_FILE = 'update-private.pem';
const DIST = 'dist';
const OUT = 'release';

// ─── zip (deterministic: sorted names, fixed time, so the same dist gives the same bytes) ───

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function listFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}

function zip(dir) {
  const names = listFiles(dir).map((path) => relative(dir, path).split(sep).join('/')).sort();
  const DOS_TIME = 0;
  const DOS_DATE = (1 << 5) | 1; // 1980-01-01
  const parts = [];
  const central = [];
  let offset = 0;
  for (const name of names) {
    const data = readFileSync(join(dir, ...name.split('/')));
    const packed = deflateRawSync(data, { level: 9 });
    const nameBytes = Buffer.from(name, 'utf8');
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6); // names are UTF-8
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(DOS_TIME, 10);
    header.writeUInt16LE(DOS_DATE, 12);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(packed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    parts.push(header, nameBytes, packed);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt16LE(DOS_TIME, 12);
    entry.writeUInt16LE(DOS_DATE, 14);
    entry.writeUInt32LE(crc32(data), 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    offset += header.length + nameBytes.length + packed.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBytes, end]);
}

// ─── commands ───

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed`);
}

function keygen(privateKeyFile) {
  if (!privateKeyFile) throw new Error('Usage: keygen <private-key-file>');
  if (existsSync(privateKeyFile) || existsSync(PUBLIC_KEY_FILE)) throw new Error('A key file exists already; nothing was overwritten.');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 4096 });
  writeFileSync(privateKeyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const { n, e } = publicKey.export({ format: 'jwk' });
  writeFileSync(PUBLIC_KEY_FILE, JSON.stringify({ n, e }) + '\n');
  console.log(`Private key: ${privateKeyFile} (keep it on two media, never upload it)`);
  console.log(`Public key: ${PUBLIC_KEY_FILE} (goes into both apps)`);
}

function pack(outDir) {
  const keyFile = process.env.CAOS_UPDATE_KEY ?? PRIVATE_KEY_FILE;
  if (!existsSync(keyFile)) throw new Error(`No private key file: put ${PRIVATE_KEY_FILE} in this folder or set CAOS_UPDATE_KEY to the file.`);
  const privateKey = createPrivateKey(readFileSync(keyFile));
  const published = JSON.parse(readFileSync(PUBLIC_KEY_FILE, 'utf8'));
  const own = createPublicKey(privateKey).export({ format: 'jwk' });
  if (own.n !== published.n || own.e !== published.e) throw new Error(`${PUBLIC_KEY_FILE} does not belong to this private key.`);

  run('npx', ['vite', 'build']);
  const archive = zip(DIST);
  const sha256 = createHash('sha256').update(archive).digest('hex');
  const file = `app-${sha256.slice(0, 12)}.zip`;
  const version = Math.floor(Date.now() / 1000);
  const signature = sign('sha256', Buffer.from(`${version}\n${file}\n${sha256}`), privateKey).toString('base64');

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, file), archive);
  writeFileSync(join(outDir, 'latest.json'), JSON.stringify({ version, file, sha256, signature }, null, 2) + '\n');
  console.log(`${file}: ${(statSync(join(outDir, file)).size / 1048576).toFixed(1)} MB, version ${version}`);
  return { version, file };
}

const [command, argument] = process.argv.slice(2);
if (command === 'keygen') keygen(argument);
else if (command === 'pack') pack(argument ?? OUT);
else if (command === 'release') {
  const { version, file } = pack(OUT);
  run('gh', ['release', 'create', `v${version}`, join(OUT, file), join(OUT, 'latest.json'),
    '--repo', REPO, '--title', `App ${new Date(version * 1000).toISOString()}`, '--notes', '']);
} else throw new Error('Usage: keygen <private-key-file> | pack [out-dir] | release');
