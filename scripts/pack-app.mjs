// Packs dist/ for the Android and Windows apps, signs it and tells the relays about it.
//
//   node scripts/pack-app.mjs keygen <private-key-file>   once: writes the private key there and update-key.pub here
//   node scripts/pack-app.mjs pack [out-dir]              build, pack, sign; nothing is uploaded
//   node scripts/pack-app.mjs update                      sign release/latest.json anew and send it to the relays
//
// The private key file is update-private.pem in this folder, or the file named by CAOS_UPDATE_KEY.
//
// latest.json = { version, sha256, zip: [address, ...], signature }. The signature (RSA, PKCS#1 v1.5, SHA-256)
// covers "<version>\n<sha256>\n<address>\n<address>...", so a signed archive cannot be replayed under another
// version number and nobody can change where it is fetched from.
//
// The relays carry latest.json as the content of a Nostr event (kind 30083, d-tag UPDATE). Its Nostr key is
// computed from the private key file; the public part is "nostr" in update-key.pub.

import { spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { finalizeEvent, getPublicKey, verifyEvent } from 'nostr-tools';

const RELEASES = 'https://github.com/worldpeaceenginelabs/CLOUD-ATLAS.OS/releases';
/** Where the archive is fetched from: the latest release, and the pre-release with the tag "preview". */
const ZIP_FOLDERS = [`${RELEASES}/latest/download`, `${RELEASES}/download/preview`];
const PUBLIC_KEY_FILE = 'update-key.pub';
const PRIVATE_KEY_FILE = 'update-private.pem';
const RELAYS_FILE = 'update/relays.json';
const DIST = 'dist';
const OUT = 'release';
/** Marks the events of the app; nostr.ts writes it the same way. */
const LABEL = JSON.parse(readFileSync('package.json', 'utf8')).label;
const UPDATE_KIND = 30083;
const RELAY_KIND = 30082;
/** How long one relay has to connect and answer. */
const RELAY_TIMEOUT_MS = 10_000;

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

// ─── keys ───

/** The secret of the Nostr key that sends the update events: the same private key file always gives the same one. */
function nostrSecret(privateKey) {
  const der = privateKey.export({ type: 'pkcs8', format: 'der' });
  return new Uint8Array(createHash('sha256').update('caos-update').update(der).digest());
}

/** update-key.pub as the apps read it: the RSA key that signs and the Nostr key that sends. */
function publicKeyText(privateKey) {
  const { n, e } = createPublicKey(privateKey).export({ format: 'jwk' });
  return JSON.stringify({ n, e, nostr: getPublicKey(nostrSecret(privateKey)) }) + '\n';
}

/** The private key, after checking that update-key.pub belongs to it; adds the Nostr part there if it is missing. */
function ownKey() {
  const keyFile = process.env.CAOS_UPDATE_KEY ?? PRIVATE_KEY_FILE;
  if (!existsSync(keyFile)) throw new Error(`No private key file: put ${PRIVATE_KEY_FILE} in this folder or set CAOS_UPDATE_KEY to the file.`);
  const privateKey = createPrivateKey(readFileSync(keyFile));
  const published = JSON.parse(readFileSync(PUBLIC_KEY_FILE, 'utf8'));
  const text = publicKeyText(privateKey);
  const own = JSON.parse(text);
  if (own.n !== published.n || own.e !== published.e) throw new Error(`${PUBLIC_KEY_FILE} does not belong to this private key.`);
  if (own.nostr !== published.nostr) {
    writeFileSync(PUBLIC_KEY_FILE, text);
    console.log(`${PUBLIC_KEY_FILE} now holds the Nostr key: commit it and build the Android and Windows apps anew.`);
  }
  return privateKey;
}

// ─── latest.json ───

function writeManifest(outDir, version, sha256, zipAddresses, privateKey) {
  if (!zipAddresses.length || !zipAddresses.every((address) => /^https:\/\/\S+$/.test(address))) {
    throw new Error('Every ZIP address must start with https:// and contain no spaces.');
  }
  const signature = sign('sha256', Buffer.from([version, sha256, ...zipAddresses].join('\n')), privateKey).toString('base64');
  const manifest = { version, sha256, zip: zipAddresses, signature };
  writeFileSync(join(outDir, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

// ─── relays ───

/** One relay, one connection: sends `message` and hands every answer to `done` until it returns true. */
function talk(url, message, done) {
  return new Promise((resolve) => {
    const socket = new WebSocket(url);
    let over = false;
    const end = () => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      socket.close();
      resolve();
    };
    const timer = setTimeout(end, RELAY_TIMEOUT_MS);
    socket.onopen = () => socket.send(JSON.stringify(message));
    socket.onmessage = ({ data }) => {
      let answer;
      try {
        answer = JSON.parse(data);
      } catch {
        return;
      }
      if (done(answer)) end();
    };
    socket.onerror = socket.onclose = end;
  });
}

/** The start relays plus every relay that a relay event of the start relays names and that has not expired. */
async function allRelays(now) {
  const start = JSON.parse(readFileSync(RELAYS_FILE, 'utf8')).map(([url]) => url);
  const relays = new Set(start);
  await Promise.allSettled(start.map((url) => talk(url, ['REQ', 'relays', { kinds: [RELAY_KIND], '#t': [LABEL] }], ([type, , event]) => {
    if (type === 'EVENT' && verifyEvent(event)) {
      const tag = (name) => event.tags.find((t) => t[0] === name)?.[1];
      if (Number(tag('expiration')) > now && /^wss:\/\/\S+$/.test(tag('d'))) relays.add(tag('d'));
    }
    return type === 'EOSE' || type === 'CLOSED';
  })));
  return [...relays];
}

// ─── commands ───

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed`);
}

function keygen(privateKeyFile) {
  if (!privateKeyFile) throw new Error('Usage: keygen <private-key-file>');
  if (existsSync(privateKeyFile) || existsSync(PUBLIC_KEY_FILE)) throw new Error('A key file exists already; nothing was overwritten.');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 4096 });
  writeFileSync(privateKeyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(PUBLIC_KEY_FILE, publicKeyText(privateKey));
  console.log(`Private key: ${privateKeyFile} (keep it on two media, never upload it)`);
  console.log(`Public key: ${PUBLIC_KEY_FILE} (goes into both apps)`);
}

function pack(outDir) {
  const privateKey = ownKey();

  run('npx', ['vite', 'build']);
  const archive = zip(DIST);
  const sha256 = createHash('sha256').update(archive).digest('hex');
  const file = `app-${sha256.slice(0, 12)}.zip`;
  const version = Math.floor(Date.now() / 1000);

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, file), archive);
  writeManifest(outDir, version, sha256, ZIP_FOLDERS.map((folder) => `${folder}/${file}`), privateKey);
  console.log(`${file}: ${(statSync(join(outDir, file)).size / 1048576).toFixed(1)} MB, version ${version}`);
}

async function update() {
  const privateKey = ownKey();
  // The ZIP addresses may have been changed by hand; version and checksum stay.
  const { version, sha256, zip: zipAddresses } = JSON.parse(readFileSync(join(OUT, 'latest.json'), 'utf8'));
  const manifest = writeManifest(OUT, version, sha256, zipAddresses, privateKey);

  const now = Math.floor(Date.now() / 1000);
  const relays = await allRelays(now);
  const event = finalizeEvent(
    { kind: UPDATE_KIND, created_at: now, tags: [['d', 'UPDATE'], ['t', LABEL]], content: JSON.stringify(manifest) },
    nostrSecret(privateKey),
  );
  let accepted = 0;
  await Promise.allSettled(relays.map((url) => talk(url, ['EVENT', event], ([type, id, ok]) => {
    if (type !== 'OK' || id !== event.id) return false;
    if (ok) accepted++;
    return true;
  })));
  console.log(`Version ${version}: accepted by ${accepted} of ${relays.length} relays.`);
  if (!accepted) process.exitCode = 1;
}

const [command, argument] = process.argv.slice(2);
if (command === 'keygen') keygen(argument);
else if (command === 'pack') pack(argument ?? OUT);
else if (command === 'update') await update();
else throw new Error('Usage: keygen <private-key-file> | pack [out-dir] | update');
