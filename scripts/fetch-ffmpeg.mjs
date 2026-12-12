#!/usr/bin/env node
/**
 * Download pinned static ffmpeg + ffprobe binaries into vendor/ffmpeg/<os>-<arch>/
 * using pure Node 24 stdlib (fetch + zlib.gunzipSync + tiny ustar tar extractor).
 *
 * Usage:
 *   node scripts/fetch-ffmpeg.mjs [--platform win|mac|all] [--force]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

const projectRoot = path.dirname(import.meta.dirname);
const vendorRoot = path.join(projectRoot, 'vendor', 'ffmpeg');
const MIN_BINARY_BYTES = 1024 * 1024; // > 1 MiB

const TARGETS = {
  'win-x64': {
    id: 'win-x64',
    os: 'win',
    arch: 'x64',
    binaries: [
      {
        filename: 'ffmpeg.exe',
        url: 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-win32-x64',
      },
      {
        filename: 'ffprobe.exe',
        url: 'https://registry.npmjs.org/@ffprobe-installer/win32-x64/-/win32-x64-5.1.0.tgz',
        tarEntry: 'package/ffprobe.exe',
      },
    ],
  },
  'mac-arm64': {
    id: 'mac-arm64',
    os: 'mac',
    arch: 'arm64',
    binaries: [
      {
        filename: 'ffmpeg',
        url: 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-darwin-arm64',
      },
      {
        filename: 'ffprobe',
        url: 'https://registry.npmjs.org/@ffprobe-installer/darwin-arm64/-/darwin-arm64-5.0.1.tgz',
        tarEntry: 'package/ffprobe',
      },
    ],
  },
  'mac-x64': {
    id: 'mac-x64',
    os: 'mac',
    arch: 'x64',
    binaries: [
      {
        filename: 'ffmpeg',
        url: 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-darwin-x64',
      },
      {
        filename: 'ffprobe',
        url: 'https://registry.npmjs.org/@ffprobe-installer/darwin-x64/-/darwin-x64-5.0.1.tgz',
        tarEntry: 'package/ffprobe',
      },
    ],
  },
};

const MACHO_MAGICS = new Set([
  0xfeedfacf, // MH_MAGIC_64 (BE)
  0xcffaedfe, // MH_CIGAM_64 (LE)
  0xfeedface, // MH_MAGIC (BE)
  0xcefaedfe, // MH_CIGAM (LE)
  0xcafebabe, // FAT_MAGIC
  0xbebafeca, // FAT_CIGAM
  0xcafebabf, // FAT_MAGIC_64
  0xbfbafeca, // FAT_CIGAM_64
]);

function parseArgs(argv) {
  let platform = null;
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--force') {
      force = true;
    } else if (arg === '--platform') {
      platform = argv[++i] ?? '';
    } else if (arg.startsWith('--platform=')) {
      platform = arg.slice('--platform='.length);
    } else if (arg === '-h' || arg === '--help') {
      console.log('Usage: node scripts/fetch-ffmpeg.mjs [--platform win|mac|all] [--force]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!platform) {
    platform = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'all';
  }
  if (!['win', 'mac', 'all'].includes(platform)) {
    throw new Error(`Invalid --platform "${platform}". Expected: win, mac, or all.`);
  }
  return { platform, force };
}

function isValidBinaryBuffer(buf, targetOs) {
  if (!Buffer.isBuffer(buf) || buf.length <= MIN_BINARY_BYTES) return false;
  if (targetOs === 'win') {
    return buf[0] === 0x4d && buf[1] === 0x5a; // 'MZ'
  }
  if (targetOs === 'mac') {
    if (buf.length < 4) return false;
    return MACHO_MAGICS.has(buf.readUInt32BE(0));
  }
  return false;
}

function isValidBinaryFile(filePath, targetOs) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= MIN_BINARY_BYTES) return false;
    const fd = fs.openSync(filePath, 'r');
    try {
      const header = Buffer.alloc(4);
      const read = fs.readSync(fd, header, 0, 4, 0);
      if (read < 4) return false;
      if (targetOs === 'win') return header[0] === 0x4d && header[1] === 0x5a;
      if (targetOs === 'mac') return MACHO_MAGICS.has(header.readUInt32BE(0));
      return false;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function parseTarSize(slice) {
  // Support GNU base-256 size encoding if high bit is set, otherwise standard ASCII octal.
  if ((slice[0] & 0x80) !== 0) {
    let value = 0;
    for (let i = 1; i < slice.length; i++) {
      value = value * 256 + slice[i];
    }
    return value;
  }
  const text = slice.toString('ascii').replace(/\0.*$/, '').trim();
  if (!text) return 0;
  const parsed = Number.parseInt(text, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid tar entry size: "${text}"`);
  }
  return parsed;
}

function readTarString(slice) {
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8');
}

function extractTarEntry(tarBuf, wantedPath) {
  const normalizedWanted = wantedPath.replace(/^\.\//, '');
  let offset = 0;
  let gnuLongName = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    // Two zero blocks signal end-of-archive.
    if (header.every(b => b === 0)) break;

    const name = readTarString(header.subarray(0, 100));
    const prefix = readTarString(header.subarray(345, 500));
    const typeFlag = String.fromCharCode(header[156] || 0x30);
    const size = parseTarSize(header.subarray(124, 136));
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBuf.length) {
      throw new Error('Truncated tar archive while reading entry.');
    }

    if (typeFlag === 'L') {
      gnuLongName = readTarString(tarBuf.subarray(dataStart, dataEnd));
    } else {
      const fullName = (gnuLongName ?? (prefix ? `${prefix}/${name}` : name)).replace(/^\.\//, '');
      gnuLongName = null;
      if ((typeFlag === '0' || typeFlag === '\0') && fullName === normalizedWanted) {
        return Buffer.from(tarBuf.subarray(dataStart, dataEnd));
      }
    }

    offset = dataStart + Math.ceil(size / 512) * 512;
  }

  throw new Error(`Tar entry "${wantedPath}" not found in archive.`);
}

async function downloadBuffer(url, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        headers: { 'User-Agent': 'phuket-agent-fetch-ffmpeg/1.0' },
        signal: AbortSignal.timeout(180_000),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastError = err;
      if (attempt < attempts) {
        const waitMs = 1500 * attempt;
        console.warn(`[fetch-ffmpeg] attempt ${attempt}/${attempts} failed for ${url}: ${err.message}; retrying in ${waitMs}ms...`);
        await new Promise(r => setTimeout(r, waitMs));
      }
    }
  }
  throw new Error(`Failed to download ${url}: ${lastError?.message ?? lastError}`);
}

function hostMatchesTarget(target) {
  if (process.platform === 'win32') {
    return target.os === 'win' && target.arch === process.arch;
  }
  if (process.platform === 'darwin') {
    return target.os === 'mac' && target.arch === process.arch;
  }
  return false;
}

function finalizeAndVerifyBinary(dest, target) {
  if (process.platform === 'darwin' && target.os === 'mac') {
    fs.chmodSync(dest, 0o755);
    execFileSync('codesign', ['--force', '--sign', '-', dest], { stdio: 'inherit' });
  } else if (process.platform !== 'win32' && target.os === 'mac') {
    fs.chmodSync(dest, 0o755);
  }

  if (hostMatchesTarget(target)) {
    const out = execFileSync(dest, ['-version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
      windowsHide: true,
    });
    const firstLine = out.split(/\r?\n/, 1)[0]?.trim() || 'ok';
    console.log(`[fetch-ffmpeg] verified ${path.relative(projectRoot, dest)}: ${firstLine}`);
  }
}

async function ensureBinary(target, spec, force) {
  const outDir = path.join(vendorRoot, target.id);
  fs.mkdirSync(outDir, { recursive: true });
  const dest = path.join(outDir, spec.filename);
  const rel = path.relative(projectRoot, dest);

  if (!force && isValidBinaryFile(dest, target.os)) {
    try {
      finalizeAndVerifyBinary(dest, target);
      console.log(`[fetch-ffmpeg] up-to-date: ${rel}`);
      return;
    } catch (err) {
      console.warn(`[fetch-ffmpeg] existing ${rel} failed verification (${err.message}); re-downloading...`);
    }
  }

  console.log(`[fetch-ffmpeg] downloading ${rel} from ${spec.url}`);
  const downloaded = await downloadBuffer(spec.url);
  const binaryBuf = spec.tarEntry ? extractTarEntry(gunzipSync(downloaded), spec.tarEntry) : downloaded;

  if (!isValidBinaryBuffer(binaryBuf, target.os)) {
    throw new Error(
      `Invalid binary payload for ${rel} (size=${binaryBuf.length} bytes, magic=${binaryBuf.subarray(0, 4).toString('hex')}).`,
    );
  }

  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, binaryBuf, { mode: target.os === 'mac' ? 0o755 : 0o644 });
    fs.renameSync(tmp, dest);
  } finally {
    fs.rmSync(tmp, { force: true });
  }

  finalizeAndVerifyBinary(dest, target);
  const mb = (binaryBuf.length / (1024 * 1024)).toFixed(1);
  console.log(`[fetch-ffmpeg] ready: ${rel} (${mb} MiB)`);
}

async function main() {
  const { platform, force } = parseArgs(process.argv.slice(2));
  const selected =
    platform === 'win'
      ? [TARGETS['win-x64']]
      : platform === 'mac'
        ? [TARGETS['mac-arm64'], TARGETS['mac-x64']]
        : [TARGETS['win-x64'], TARGETS['mac-arm64'], TARGETS['mac-x64']];

  for (const target of selected) {
    for (const spec of target.binaries) {
      await ensureBinary(target, spec, force);
    }
  }
}

main().catch(err => {
  console.error(`[fetch-ffmpeg] ERROR: ${err?.stack || err}`);
  process.exit(1);
});
