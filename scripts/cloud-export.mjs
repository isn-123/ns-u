#!/usr/bin/env node
/**
 * GitHub Actions Cloud Exporter & YouTube Uploader for Novels Stream.
 * Fetches job manifest & scoped assets from the Worker API, prepares DSP audio via FFmpeg,
 * drives headless Chromium (`?cloudRender=1`) for pixel-identical HUD/Basic rendering,
 * encodes MP4 via FFmpeg (`libx264 -tune stillimage`), and uploads directly to YouTube.
 */
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const JOB_ID = (process.env.JOB_ID || '').trim();
const SITE_ORIGIN = (process.env.SITE_ORIGIN || '').trim().replace(/\/+$/, '');
const RUNNER_SECRET = (process.env.NS_EXPORT_RUNNER_SECRET || '').trim();
const DIST_DIR = path.resolve(process.cwd(), 'dist');
const WORK_DIR = '/tmp/cloud-export';
const REMOTE_DIST_CACHE_DIR = path.join(WORK_DIR, 'site-dist');
const TELEGRAM_MAX_MTPROTO_BYTES = 1_950 * 1024 * 1024;
const TELEGRAM_MAX_BOT_API_BYTES = 48 * 1024 * 1024;

export function cleanSecretValue(raw) {
  const s = String(raw || '').trim();
  if (!s || s === 'REPLACE_ME' || s === 'placeholder' || s === 'CHANGE_ME') return '';
  return s;
}

const GITHUB_RUN_ID = (process.env.GITHUB_RUN_ID || '').trim();
const GITHUB_RUN_URL =
  GITHUB_RUN_ID && process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
    : '';

let lastStatusReportAt = 0;

function runnerHeaders(extra = {}) {
  return {
    'x-cloud-export-secret': RUNNER_SECRET,
    'user-agent': 'NovelsStream-GitHubRunner/1.0',
    ...extra
  };
}

export async function assertMediaBinariesAvailable() {
  for (const bin of ['ffmpeg', 'ffprobe']) {
    try {
      await execFileAsync(bin, ['-version']);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Required media binary "${bin}" is not installed or not in PATH (${detail})`);
    }
  }
}

async function reportStatus(payload, force = true) {
  const now = Date.now();
  if (!force && now - lastStatusReportAt < 12_000) return;
  lastStatusReportAt = now;
  const pctText = typeof payload.progressPercent === 'number' ? ` ${payload.progressPercent}%` : '';
  console.log(
    `[status] ${payload.stage || ''}${pctText} - ${payload.progressDetail || ''}`.trim()
  );
  if (!JOB_ID || !RUNNER_SECRET) return;
  const res = await fetch(`${SITE_ORIGIN}/api/cloud-export/${encodeURIComponent(JOB_ID)}/status`, {
    method: 'POST',
    headers: runnerHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({
      ...(GITHUB_RUN_ID ? { githubRunId: GITHUB_RUN_ID } : {}),
      ...(GITHUB_RUN_URL ? { githubRunUrl: GITHUB_RUN_URL } : {}),
      ...payload
    })
  });
  if (res.ok) {
    const json = await res.json().catch(() => ({}));
    if (json?.cancelled) {
      throw new Error('CANCELLED_BY_ADMIN');
    }
  }
}

async function fetchManifest() {
  const res = await fetch(`${SITE_ORIGIN}/api/cloud-export/${encodeURIComponent(JOB_ID)}/manifest`, {
    headers: runnerHeaders()
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Manifest fetch failed (HTTP ${res.status}): ${txt.slice(0, 300)}`);
  }
  return res.json();
}

async function downloadToFile(url, outPath) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers: runnerHeaders() });
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status} downloading ${url}`);
      }
      await fsp.mkdir(path.dirname(outPath), { recursive: true });
      const out = fs.createWriteStream(outPath);
      await pipeline(Readable.fromWeb(res.body), out);
      return outPath;
    } catch (err) {
      lastErr = err;
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 1500));
    }
  }
  throw lastErr;
}

function buildAtempoFilters(speed) {
  let rem = Math.min(2.0, Math.max(0.5, Number(speed) || 1.0));
  if (Math.abs(rem - 1.0) <= 0.005) return [];
  const filters = [];
  while (rem > 2.0) {
    filters.push('atempo=2.0');
    rem /= 2.0;
  }
  while (rem < 0.5) {
    filters.push('atempo=0.5');
    rem /= 0.5;
  }
  filters.push(`atempo=${rem.toFixed(4)}`);
  return filters;
}

async function probeDurationSec(filePath) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'csv=p=0',
    filePath
  ]);
  const parsed = Number.parseFloat((stdout || '').trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

async function probeAudioStreamInfo(filePath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'a:0',
      '-show_entries',
      'stream=codec_name,channels,sample_rate',
      '-of',
      'json',
      filePath
    ]);
    const parsed = JSON.parse(stdout || '{}');
    const st = Array.isArray(parsed.streams) ? parsed.streams[0] : null;
    if (!st) return null;
    return {
      codec: String(st.codec_name || '').toLowerCase(),
      channels: Number(st.channels || 0),
      sampleRate: Number(st.sample_rate || 0)
    };
  } catch {
    return null;
  }
}

function formatYtTimestamp(secRaw) {
  const totalSec = Math.max(0, Math.floor(secRaw || 0));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function formatFfmetaValue(raw) {
  return String(raw ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/([=;#\\])/g, '\\$1');
}

function sanitizeArtifactBaseName(raw) {
  const cleaned = String(raw || 'NovelsStream-Volume')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || 'NovelsStream-Volume').slice(0, 120);
}

function formatOggChapterTagTimestamp(secRaw) {
  const totalMs = Math.max(0, Math.round((Number.isFinite(secRaw) ? secRaw : 0) * 1000));
  const hrs = Math.floor(totalMs / 3_600_000);
  const mins = Math.floor((totalMs % 3_600_000) / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

async function prepareChapterAudio(manifest, workDir) {
  const { clips, bundles, options } = manifest;
  const isAudioVolume = options.mediaKind === 'audio';
  const rawAudioFmt = String(options.format || (isAudioVolume ? 'opus' : 'mp4')).toLowerCase();
  const audioFmt = isAudioVolume && ['opus', 'ogg', 'm4b', 'mp3', 'm4a'].includes(rawAudioFmt) ? rawAudioFmt : 'm4a';
  const validBitrates = new Set(['copy', '64k', '96k', '128k', '192k']);
  const targetBitrate = isAudioVolume && validBitrates.has(String(options.audioBitrate || ''))
    ? String(options.audioBitrate)
    : isAudioVolume
      ? audioFmt === 'opus' || audioFmt === 'ogg'
        ? 'copy'
        : '64k'
      : '192k';

  const isOpusContainer = audioFmt === 'opus' || audioFmt === 'ogg';
  const chExt = audioFmt === 'mp3' ? 'mp3' : isOpusContainer ? 'ogg' : 'm4a';
  const sampleRate = audioFmt === 'mp3' ? 44100 : 48000;
  const streamInfoByRelease = new Map();
  let lockedCopyChannels = 0;
  let lockedCopySampleRate = 0;
  const sourceAudioByRelease = new Map();
  const remainingUsesByRelease = new Map();
  for (const clip of clips) {
    remainingUsesByRelease.set(clip.releaseId, (remainingUsesByRelease.get(clip.releaseId) || 0) + 1);
  }

  const playbackRate = Math.min(2.0, Math.max(0.5, Number(options.playbackRate) || 1.0));
  const volume = Math.min(2.0, Math.max(0, Number(options.volume ?? 1.0)));
  const voiceClarityEq = Boolean(options.voiceClarityEq);
  const introSkipSec = Math.max(0, Number(options.introSkipSec || 0));
  const outroSkipSec = Math.max(0, Number(options.outroSkipSec || 0));
  const previewLimitSec = Math.max(0, Number(options.previewLimitSec || 0));
  const trailerDurationSec = Math.min(90, Math.max(5, Number(options.trailerDurationSec || 30)));
  const ambientMode = typeof options.ambientSound === 'string' ? options.ambientSound : 'off';
  const ambientVol = Math.min(1.0, Math.max(0.02, Number(options.ambientVolume ?? 0.25)));

  let ambientPath = '';
  if (ambientMode.startsWith('custom:') && options.customAmbientAudioUrl) {
    const ambUrl = options.customAmbientAudioUrl.startsWith('http')
      ? options.customAmbientAudioUrl
      : `${SITE_ORIGIN}${options.customAmbientAudioUrl}`;
    ambientPath = path.join(workDir, 'ambient.bin');
    try {
      await downloadToFile(ambUrl, ambientPath);
    } catch (err) {
      console.warn('Ambient SFX download failed, continuing without ambient:', err?.message);
      ambientPath = '';
    }
  }

  const preparedClips = [];
  const concatLines = [];
  let cumulativeSec = 0;
  const pctStart = isAudioVolume ? 10 : 8;
  const pctSpan = isAudioVolume ? 72 : 14;

  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    const bundle = bundles[clip.releaseId];
    if (!bundle) {
      throw new Error(`Bundle missing for release ${clip.releaseId}`);
    }

    const pct = pctStart + Math.round(((i + 0.3) / clips.length) * pctSpan);
    await reportStatus(
      {
        status: 'rendering',
        stage: 'audio',
        progressPercent: pct,
        progressDetail: `Preparing chapter ${i + 1}/${clips.length}: ${clip.chapterLabel}`
      },
      i === 0 || i === clips.length - 1 || i % 10 === 0
    );

    let srcAudioPath = sourceAudioByRelease.get(clip.releaseId) || '';
    let srcDurationSec = Number(bundle.durationSec || 0);
    if (bundle.hasAudio && bundle.audioEndpoint && !srcAudioPath) {
      srcAudioPath = path.join(workDir, `src_${sourceAudioByRelease.size}.bin`);
      const fullUrl = bundle.audioEndpoint.startsWith('http')
        ? bundle.audioEndpoint
        : `${SITE_ORIGIN}${bundle.audioEndpoint}`;
      await downloadToFile(fullUrl, srcAudioPath);
      sourceAudioByRelease.set(clip.releaseId, srcAudioPath);
      const probed = await probeDurationSec(srcAudioPath).catch(() => 0);
      if (probed > 0) srcDurationSec = probed;
    } else if (srcAudioPath) {
      const probed = await probeDurationSec(srcAudioPath).catch(() => 0);
      if (probed > 0) srcDurationSec = probed;
    }

    const baseStart = Math.max(0, Number(clip.startSec || 0));
    const baseEnd =
      clip.endSec > baseStart
        ? clip.endSec
        : srcDurationSec > baseStart
          ? srcDurationSec
          : baseStart + Math.max(10, Number(bundle.durationSec || 60));

    let trimStart = Math.min(Math.max(baseStart, baseStart + introSkipSec), Math.max(baseStart, baseEnd - 0.5));
    let trimEnd = Math.max(trimStart + 0.5, baseEnd - outroSkipSec);
    if (clip.isTrailer) {
      const strategy = options.trailerStrategy || 'auto_peak';
      if (strategy === 'custom') {
        trimStart = Math.min(
          Math.max(trimStart, trimStart + Number(options.trailerCustomOffsetSec || 0)),
          Math.max(trimStart, trimEnd - 1)
        );
      } else if (strategy === 'middle' || strategy === 'auto_peak') {
        const span = Math.max(0, trimEnd - trimStart - trailerDurationSec * playbackRate);
        trimStart = trimStart + span * (strategy === 'middle' ? 0.45 : 0.25);
      }
      trimEnd = Math.min(trimEnd, trimStart + trailerDurationSec * playbackRate);
    } else if (previewLimitSec > 0) {
      trimEnd = Math.min(trimEnd, trimStart + previewLimitSec * playbackRate);
    }

    const rawSliceDur = Math.max(0.5, trimEnd - trimStart);
    const outChunk = path.join(workDir, `ch_${i}.${chExt}`);

    let srcInfo = streamInfoByRelease.get(clip.releaseId) || null;
    if (srcAudioPath && !srcInfo) {
      srcInfo = await probeAudioStreamInfo(srcAudioPath);
      if (srcInfo) streamInfoByRelease.set(clip.releaseId, srcInfo);
    }

    const dryAudio =
      !voiceClarityEq &&
      Math.abs(playbackRate - 1.0) <= 0.01 &&
      Math.abs(volume - 1.0) <= 0.01 &&
      !ambientPath;
    const canTryDirectOpusCopy =
      isAudioVolume &&
      isOpusContainer &&
      targetBitrate === 'copy' &&
      dryAudio &&
      Boolean(srcAudioPath) &&
      srcInfo?.codec === 'opus' &&
      srcInfo.sampleRate === 48000 &&
      (srcInfo.channels === 1 || srcInfo.channels === 2) &&
      (lockedCopyChannels === 0 || srcInfo.channels === lockedCopyChannels) &&
      (lockedCopySampleRate === 0 || srcInfo.sampleRate === lockedCopySampleRate);

    if (canTryDirectOpusCopy && srcInfo) {
      lockedCopyChannels = srcInfo.channels;
      lockedCopySampleRate = srcInfo.sampleRate;
      const copyArgs = ['-y'];
      if (trimStart > 0.05 || clip.endSec > 0 || clip.isTrailer || previewLimitSec > 0 || introSkipSec > 0 || outroSkipSec > 0) {
        copyArgs.push('-ss', trimStart.toFixed(3), '-t', rawSliceDur.toFixed(3));
      }
      copyArgs.push(
        '-i',
        srcAudioPath,
        '-vn',
        '-sn',
        '-dn',
        '-map',
        '0:a:0',
        '-map_metadata',
        '-1',
        '-avoid_negative_ts',
        'make_zero',
        '-c:a',
        'copy',
        '-f',
        'ogg',
        outChunk
      );
      await execFileAsync('ffmpeg', copyArgs, { maxBuffer: 8 * 1024 * 1024 });
    } else {
      const targetChannels = lockedCopyChannels || 2;
      const channelLayout = targetChannels === 1 ? 'mono' : 'stereo';
      const voiceFilters = [
        ...buildAtempoFilters(playbackRate),
        ...(voiceClarityEq
          ? ['highpass=f=85', 'equalizer=f=3000:t=q:w=1.2:g=3', 'acompressor=threshold=-20dB:ratio=2.5:attack=15:release=180']
          : []),
        ...(Math.abs(volume - 1.0) > 0.01 ? [`volume=${volume.toFixed(3)}`] : []),
        `aresample=${sampleRate}`,
        `aformat=sample_fmts=fltp:channel_layouts=${channelLayout}`
      ];

      const ffArgs = ['-y'];
      if (srcAudioPath) {
        ffArgs.push('-ss', trimStart.toFixed(3), '-t', rawSliceDur.toFixed(3), '-i', srcAudioPath);
      } else {
        ffArgs.push(
          '-f',
          'lavfi',
          '-t',
          (rawSliceDur / playbackRate).toFixed(3),
          '-i',
          `anullsrc=channel_layout=${channelLayout}:sample_rate=${sampleRate}`
        );
      }

      if (ambientPath) {
        ffArgs.push('-stream_loop', '-1', '-i', ambientPath);
        const vChain = `[0:a:0]${voiceFilters.join(',')}[v]`;
        const aChain = `[1:a:0]aresample=${sampleRate},aformat=sample_fmts=fltp:channel_layouts=${channelLayout},volume=${ambientVol.toFixed(3)}[amb]`;
        ffArgs.push('-filter_complex', `${vChain};${aChain};[v][amb]amix=inputs=2:duration=first:dropout_transition=0[aout]`);
        ffArgs.push('-map', '[aout]');
      } else {
        if (srcAudioPath) {
          ffArgs.push('-map', '0:a:0');
        }
        ffArgs.push('-af', voiceFilters.join(','));
      }

      const codecName = audioFmt === 'mp3' ? 'libmp3lame' : isOpusContainer ? 'libopus' : 'aac';
      const encodeBitrate = targetBitrate === 'copy' ? '64k' : targetBitrate;
      ffArgs.push(
        '-vn',
        '-sn',
        '-dn',
        '-map_metadata',
        '-1',
        '-c:a',
        codecName,
        '-b:a',
        encodeBitrate,
        '-ar',
        String(sampleRate),
        '-ac',
        String(targetChannels)
      );
      if (chExt === 'ogg') {
        ffArgs.push('-f', 'ogg');
      }
      ffArgs.push(outChunk);
      await execFileAsync('ffmpeg', ffArgs, { maxBuffer: 8 * 1024 * 1024 });
    }

    const remainingUses = (remainingUsesByRelease.get(clip.releaseId) || 1) - 1;
    remainingUsesByRelease.set(clip.releaseId, remainingUses);
    if (remainingUses <= 0 && srcAudioPath) {
      await fsp.rm(srcAudioPath, { force: true }).catch(() => {});
      sourceAudioByRelease.delete(clip.releaseId);
    }

    const actualDur = Math.max(0.5, await probeDurationSec(outChunk));
    preparedClips.push({
      ...clip,
      bundle,
      actualSourceStartSec: trimStart,
      rawSourceDurationSec: actualDur * playbackRate,
      outputStartSec: cumulativeSec,
      outputDurationSec: actualDur
    });
    cumulativeSec += actualDur;
    concatLines.push(`file '${outChunk.replace(/'/g, "'\\''")}'`);
  }

  for (const tmpPath of sourceAudioByRelease.values()) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
  }
  if (ambientPath) {
    await fsp.rm(ambientPath, { force: true }).catch(() => {});
  }

  const concatTxt = path.join(workDir, 'concat.txt');
  const combinedAudioPath = path.join(workDir, `combined_audio.${chExt}`);
  await fsp.writeFile(concatTxt, concatLines.join('\n'), 'utf8');
  await execFileAsync('ffmpeg', [
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    concatTxt,
    '-vn',
    '-sn',
    '-dn',
    '-c:a',
    'copy',
    combinedAudioPath
  ]);

  const totalAudioDur = Math.max(1, await probeDurationSec(combinedAudioPath));
  return {
    preparedClips,
    combinedAudioPath,
    totalDurationSec: totalAudioDur
  };
}

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

async function readRequestBody(req) {
  const chunks = [];
  for await (const ch of req) {
    chunks.push(ch);
  }
  return Buffer.concat(chunks);
}

export function sanitizeRemoteHtmlShell(rawHtml) {
  return String(rawHtml || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (block) =>
      /(?:challenge-platform|cloudflareinsights|__CF\$cv\$params|cdn-cgi\/challenge-platform)/i.test(block)
        ? ''
        : block
    )
    .replace(/<link\b[^>]*?\brel=["']?manifest["']?[^>]*?>/gi, '');
}

export async function serveFrontendAsset(pathnameRaw, opts = {}) {
  const origin = String(opts.siteOrigin || SITE_ORIGIN || '').trim().replace(/\/+$/, '');
  const cacheDir = opts.cacheDir || REMOTE_DIST_CACHE_DIR;
  const relPath = pathnameRaw === '/' ? '/index.html' : decodeURIComponent(pathnameRaw);
  const hasLocalDist = fs.existsSync(path.join(DIST_DIR, 'index.html'));
  if (hasLocalDist) {
    const safePath = path.normalize(path.join(DIST_DIR, relPath));
    if (!safePath.startsWith(DIST_DIR)) {
      return { status: 403, contentType: 'text/plain', bytes: Buffer.from('Forbidden') };
    }
    let targetFile = safePath;
    if (!fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
      targetFile = path.join(DIST_DIR, 'index.html');
    }
    const ext = path.extname(targetFile).toLowerCase();
    return {
      status: 200,
      contentType: MIME_BY_EXT[ext] || 'application/octet-stream',
      bytes: await fsp.readFile(targetFile)
    };
  }

  // Dummy runner repo without local src/dist: proxy built frontend assets directly from SITE_ORIGIN
  const cleanRel = relPath.startsWith('/') ? relPath : `/${relPath}`;
  if (cleanRel.startsWith('/cdn-cgi/')) {
    return { status: 204, contentType: 'application/javascript; charset=utf-8', bytes: Buffer.alloc(0) };
  }
  const safeCache = path.normalize(path.join(cacheDir, cleanRel));
  if (!safeCache.startsWith(cacheDir)) {
    return { status: 403, contentType: 'text/plain', bytes: Buffer.from('Forbidden') };
  }
  if (fs.existsSync(safeCache) && fs.statSync(safeCache).isFile()) {
    const ext = path.extname(safeCache).toLowerCase();
    return {
      status: 200,
      contentType: MIME_BY_EXT[ext] || 'application/octet-stream',
      bytes: await fsp.readFile(safeCache)
    };
  }
  const fetchUrl =
    cleanRel === '/index.html' ? `${origin}/?cloudRender=1` : `${origin}${cleanRel}`;
  const up = await fetch(fetchUrl, { headers: { 'user-agent': 'NovelsStream-GitHubRunner/1.0' } });
  const ext = path.extname(cleanRel).toLowerCase();
  if (!up.ok) {
    // Only fall back to HTML shell for extensionless SPA routes, NEVER for JS/CSS/fonts/images
    if (cleanRel !== '/index.html' && !ext) {
      const htmlRes = await fetch(`${origin}/?cloudRender=1`, {
        headers: { 'user-agent': 'NovelsStream-GitHubRunner/1.0' }
      });
      if (htmlRes.ok) {
        const cleaned = sanitizeRemoteHtmlShell(await htmlRes.text());
        return { status: 200, contentType: 'text/html; charset=utf-8', bytes: Buffer.from(cleaned, 'utf8') };
      }
    }
    return { status: up.status, contentType: 'text/plain', bytes: Buffer.from(`Upstream asset ${up.status}`) };
  }
  let bytes = Buffer.from(await up.arrayBuffer());
  let ct = up.headers.get('content-type') || MIME_BY_EXT[ext] || 'application/octet-stream';
  if (cleanRel === '/index.html' || ct.includes('text/html')) {
    bytes = Buffer.from(sanitizeRemoteHtmlShell(bytes.toString('utf8')), 'utf8');
    ct = 'text/html; charset=utf-8';
  }
  await fsp.mkdir(path.dirname(safeCache), { recursive: true });
  await fsp.writeFile(safeCache, bytes);
  return {
    status: 200,
    contentType: MIME_BY_EXT[ext] || ct,
    bytes
  };
}

export async function renderAndMuxVideo({
  manifest,
  preparedClips,
  combinedAudioPath,
  totalDurationSec,
  workDir,
  siteOrigin = SITE_ORIGIN,
  outMp4Path: outMp4PathOverride,
  onProgress
}) {
  const effectiveOrigin = String(siteOrigin || SITE_ORIGIN || '').trim().replace(/\/+$/, '');
  const { options, customFonts, siteFontId } = manifest;
  const fps = Math.min(30, Math.max(8, Math.round(Number(options.fps) || 10)));
  const outMp4Path = outMp4PathOverride || path.join(workDir, 'out.mp4');
  const thumbJpgPath = path.join(workDir, 'thumb.jpg');
  const cacheDir = path.join(workDir, 'site-dist');
  const sendStatus = onProgress || reportStatus;

  const ffmpegArgs = [
    '-y',
    '-f',
    'image2pipe',
    '-vcodec',
    'mjpeg',
    '-framerate',
    String(fps),
    '-i',
    'pipe:0',
    '-i',
    combinedAudioPath,
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-tune',
    'stillimage',
    '-crf',
    '22',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'copy',
    '-shortest',
    '-movflags',
    '+faststart',
    outMp4Path
  ];

  let ffProc = null;
  let ffStderr = '';
  let ffExitErr = null;
  let ffExited = false;
  let ffExitPromise = null;
  let lastFrameBuf = null;
  let server = null;
  let browser = null;

  try {
    server = http.createServer(async (req, res) => {
      try {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (req.method === 'POST' && u.pathname === '/frame') {
          if (ffExitErr) {
            res.writeHead(500);
            res.end('ffmpeg failed');
            return;
          }
          const reuse = req.headers['x-reuse-prev'] === '1';
          const buf = reuse && lastFrameBuf ? lastFrameBuf : await readRequestBody(req);
          if (!buf || buf.length === 0) {
            res.writeHead(400);
            res.end('empty frame');
            return;
          }
          lastFrameBuf = buf;
          if (!ffProc?.stdin?.write(buf)) {
            await once(ffProc.stdin, 'drain');
          }
          res.writeHead(200);
          res.end('ok');
          return;
        }
        if (req.method === 'POST' && u.pathname === '/thumb') {
          const buf = await readRequestBody(req);
          if (buf && buf.length > 0) {
            await fsp.writeFile(thumbJpgPath, buf);
          }
          res.writeHead(200);
          res.end('ok');
          return;
        }
        if (u.pathname === '/local-asset') {
          const targetRel = u.searchParams.get('url') || '';
          const fullUrl = targetRel.startsWith('http') ? targetRel : `${effectiveOrigin}${targetRel}`;
          const up = await fetch(fullUrl, { headers: runnerHeaders() });
          if (!up.ok) {
            res.writeHead(up.status);
            res.end('upstream error');
            return;
          }
          const arr = Buffer.from(await up.arrayBuffer());
          res.writeHead(200, {
            'Content-Type': up.headers.get('content-type') || 'application/octet-stream',
            'Cache-Control': 'no-store'
          });
          res.end(arr);
          return;
        }

        const asset = await serveFrontendAsset(u.pathname || '/', {
          siteOrigin: effectiveOrigin,
          cacheDir
        });
        res.writeHead(asset.status, { 'Content-Type': asset.contentType });
        res.end(asset.bytes);
      } catch (err) {
        res.writeHead(500);
        res.end(err instanceof Error ? err.message : 'server error');
      }
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const localOrigin = `http://127.0.0.1:${addr.port}`;

    const { chromium } = await import('playwright-core');
    const sysChrome = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) =>
      fs.existsSync(p)
    );
    browser = await chromium.launch({
      ...(sysChrome ? { executablePath: sysChrome } : {}),
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
    });
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    const browserErrors = [];
    page.on('pageerror', (err) => {
      const m = err instanceof Error ? err.message : String(err);
      browserErrors.push(m);
      console.error('[cloudRender pageerror]', m);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const txt = msg.text();
        browserErrors.push(txt);
        console.error('[cloudRender console.error]', txt);
      }
    });
    page.on('requestfailed', (req) => {
      const txt = `${req.url()} (${req.failure()?.errorText || 'failed'})`;
      console.warn('[cloudRender requestfailed]', txt);
    });

    await page.goto(`${localOrigin}/?cloudRender=1`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    try {
      await page.waitForFunction(() => Boolean(window.__nsCloudRender?.ready), { timeout: 60_000 });
    } catch (waitErr) {
      const extra = browserErrors.length ? ` | Browser errors: ${browserErrors.slice(0, 3).join('; ')}` : '';
      throw new Error(
        `CloudRender browser harness did not become ready (${waitErr instanceof Error ? waitErr.message : String(waitErr)})${extra}`
      );
    }

    await page.evaluate(
      ({ fonts, proxyPrefix }) => window.__nsCloudRender.registerFonts(fonts, proxyPrefix),
      { fonts: customFonts || [], proxyPrefix: `${localOrigin}/local-asset?url=` }
    );

    // Spawn FFmpeg only AFTER browser harness & fonts are confirmed ready
    ffProc = spawn('ffmpeg', ffmpegArgs, { stdio: ['pipe', 'ignore', 'pipe'] });
    ffProc.stderr.on('data', (chunk) => {
      ffStderr = (ffStderr + chunk.toString('utf8')).slice(-6000);
    });
    ffExitPromise = new Promise((resolve, reject) => {
      ffProc.once('error', (e) => {
        ffExited = true;
        ffExitErr = e;
        reject(e);
      });
      ffProc.once('close', (code) => {
        ffExited = true;
        if (code === 0) resolve();
        else {
          const err = new Error(`ffmpeg exited with code ${code}: ${ffStderr.slice(-800)}`);
          ffExitErr = err;
          reject(err);
        }
      });
    });
    // Prevent unhandled rejection if Playwright throws after FFmpeg spawns and finally closes stdin
    ffExitPromise.catch(() => {});

    const totalFrames = Math.max(1, Math.round(totalDurationSec * fps));
    const batchFrames = Math.max(fps * 8, fps * 15);
    const thumbTargetFrame = Math.min(totalFrames - 1, Math.max(0, Math.round(preparedClips[0].outputDurationSec * 0.15 * fps)));

    await sendStatus({
      status: 'rendering',
      stage: 'render',
      progressPercent: 24,
      progressDetail: `Rendering ${preparedClips.length} chapter(s) at ${options.resolution || '1080p'} ${fps}fps...`
    });

    for (let i = 0; i < preparedClips.length; i++) {
      const clip = preparedClips[i];
      const clipStartFrame = Math.round(clip.outputStartSec * fps);
      const clipEndFrame =
        i === preparedClips.length - 1
          ? totalFrames - 1
          : Math.max(clipStartFrame, Math.round((clip.outputStartSec + clip.outputDurationSec) * fps) - 1);

      const coverEndpoint = clip.bundle.coverEndpoint
        ? options.coverSource && options.coverSource !== 'auto'
          ? `${clip.bundle.coverEndpoint}?source=${encodeURIComponent(options.coverSource)}`
          : clip.bundle.coverEndpoint
        : '';

      await page.evaluate(
        (payload) => window.__nsCloudRender.prepareChapter(payload),
        {
          unitId: clip.unitId,
          bundle: clip.bundle,
          chapterLabel: clip.chapterLabel,
          chapterTitle: clip.chapterTitle,
          actualStartSec: clip.actualSourceStartSec,
          rawSourceDurationSec: clip.rawSourceDurationSec,
          durationSec: clip.outputDurationSec,
          isTrailer: Boolean(clip.isTrailer),
          localCoverUrl: coverEndpoint ? `${localOrigin}/local-asset?url=${encodeURIComponent(coverEndpoint)}` : '',
          options: {
            ...options,
            publicWebsiteUrl: options.publicWebsiteUrl || effectiveOrigin
          },
          customFonts: customFonts || [],
          siteFontId: siteFontId || ''
        }
      );

      for (let f = clipStartFrame; f <= clipEndFrame; f += batchFrames) {
        if (ffExitErr) throw ffExitErr;
        const endF = Math.min(clipEndFrame, f + batchFrames - 1);
        await page.evaluate(
          (p) => window.__nsCloudRender.renderBatch(p),
          {
            startFrame: f,
            endFrame: endF,
            fps,
            chapterStartSec: clip.outputStartSec,
            isFinalClip: i === preparedClips.length - 1,
            postUrl: `${localOrigin}/frame`,
            thumbPostUrl: `${localOrigin}/thumb`,
            thumbFrameIndex: thumbTargetFrame
          }
        );
        const pct = Math.min(72, Math.round(24 + ((endF + 1) / totalFrames) * 48));
        await sendStatus(
          {
            status: 'rendering',
            stage: 'render',
            progressPercent: pct,
            progressDetail: `Rendering Ch ${i + 1}/${preparedClips.length} (${clip.chapterLabel}) — ${pct}%`
          },
          f === clipStartFrame
        );
      }
    }

    ffProc.stdin.end();
    await ffExitPromise;

    const stat = await fsp.stat(outMp4Path);
    return {
      outMp4Path,
      thumbJpgPath: fs.existsSync(thumbJpgPath) ? thumbJpgPath : '',
      sizeBytes: stat.size
    };
  } finally {
    if (ffProc && !ffExited) {
      try {
        ffProc.stdin.destroy();
      } catch {
        // ignore
      }
    }
    if (browser) await browser.close().catch(() => {});
    if (server) server.close();
  }
}

export async function getYoutubeAccessToken({ clientId, clientSecret, refreshToken }) {
  const form = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token'
  });
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString()
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`YouTube OAuth token refresh failed (${res.status}): ${JSON.stringify(data).slice(0, 260)}`);
  }
  return data.access_token;
}

function buildYoutubeDescription(youtubeSpec, preparedClips, options) {
  const lines = [];
  const baseDesc = (youtubeSpec.description || '').trim();
  if (baseDesc) {
    lines.push(baseDesc, '');
  }
  if (preparedClips.length >= 2) {
    lines.push('Chapters:');
    for (let i = 0; i < preparedClips.length; i++) {
      const ch = preparedClips[i];
      const ts = i === 0 ? '0:00' : formatYtTimestamp(ch.outputStartSec);
      const label =
        ch.chapterTitle && ch.chapterTitle !== ch.chapterLabel
          ? `${ch.chapterLabel} — ${ch.chapterTitle}`
          : ch.chapterLabel;
      lines.push(`${ts} ${label}`);
    }
    lines.push('');
  }
  lines.push(`Listen online: ${options.publicWebsiteUrl || SITE_ORIGIN}`);
  return lines.join('\n').slice(0, 4900);
}

async function initiateYoutubeResumableUpload(accessToken, metadata, fileSizeBytes) {
  const res = await fetch(
    'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(fileSizeBytes),
        'X-Upload-Content-Type': 'video/mp4'
      },
      body: JSON.stringify(metadata)
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`YouTube upload init failed (${res.status}): ${errText.slice(0, 320)}`);
    err.status = res.status;
    throw err;
  }
  const location = res.headers.get('location');
  if (!location) throw new Error('YouTube upload init did not return upload Location header.');
  return location;
}

async function uploadVideoToYoutube({ manifest, preparedClips, outMp4Path, thumbJpgPath, sizeBytes }) {
  const clientId = (process.env.YOUTUBE_CLIENT_ID || manifest.youtubeAuth?.clientId || '').trim();
  const clientSecret = (process.env.YOUTUBE_CLIENT_SECRET || manifest.youtubeAuth?.clientSecret || '').trim();
  const refreshToken = (process.env.YOUTUBE_REFRESH_TOKEN || manifest.youtubeAuth?.refreshToken || '').trim();
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error(
      'YouTube OAuth credentials missing. Set YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, YOUTUBE_REFRESH_TOKEN in GitHub Repository Secrets (or Admin Settings).'
    );
  }

  const accessToken = await getYoutubeAccessToken({ clientId, clientSecret, refreshToken });
  const ytSpec = manifest.youtube;
  const description = buildYoutubeDescription(ytSpec, preparedClips, manifest.options || {});
  const tags = Array.isArray(ytSpec.tags) ? ytSpec.tags.filter(Boolean).slice(0, 25) : [];

  const buildMeta = (privacy) => ({
    snippet: {
      title: (ytSpec.title || manifest.job?.title || 'NovelsStream Audiobook').slice(0, 100),
      description,
      ...(tags.length > 0 ? { tags } : {}),
      categoryId: ytSpec.categoryId || '22'
    },
    status: {
      privacyStatus: privacy,
      selfDeclaredMadeForKids: false
    }
  });

  let warningMessage = '';
  let uploadUrl = '';
  try {
    uploadUrl = await initiateYoutubeResumableUpload(
      accessToken,
      buildMeta(ytSpec.privacyStatus || 'private'),
      sizeBytes
    );
  } catch (err) {
    if ((ytSpec.privacyStatus || 'private') !== 'private') {
      warningMessage = `Requested privacy "${ytSpec.privacyStatus}" was rejected by YouTube API; fell back to Private.`;
      uploadUrl = await initiateYoutubeResumableUpload(accessToken, buildMeta('private'), sizeBytes);
    } else {
      throw err;
    }
  }

  const chunkSize = 16 * 1024 * 1024; // 16 MiB
  const handle = await fsp.open(outMp4Path, 'r');
  let offset = 0;
  let videoResponse = null;

  try {
    while (offset < sizeBytes) {
      const len = Math.min(chunkSize, sizeBytes - offset);
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await handle.read(buf, 0, len, offset);
      const slice = bytesRead === len ? buf : buf.subarray(0, bytesRead);
      const endByte = offset + slice.length - 1;

      let chunkRes = null;
      for (let attempt = 1; attempt <= 4; attempt++) {
        chunkRes = await fetch(uploadUrl, {
          method: 'PUT',
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': String(slice.length),
            'Content-Range': `bytes ${offset}-${endByte}/${sizeBytes}`
          },
          body: slice
        });
        if (chunkRes.status === 308 || chunkRes.status === 200 || chunkRes.status === 201) {
          break;
        }
        if (chunkRes.status >= 500 && attempt < 4) {
          await new Promise((r) => setTimeout(r, attempt * 2500));
          continue;
        }
        const errBody = await chunkRes.text().catch(() => '');
        throw new Error(`YouTube chunk upload failed (${chunkRes.status}): ${errBody.slice(0, 300)}`);
      }

      offset += slice.length;
      const pct = Math.min(96, Math.round(74 + (offset / sizeBytes) * 22));
      await reportStatus(
        {
          status: 'uploading',
          stage: 'youtube',
          progressPercent: pct,
          progressDetail: `Uploading to YouTube (${Math.round((offset / (1024 * 1024)))} / ${Math.round(sizeBytes / (1024 * 1024))} MB)...`
        },
        offset >= sizeBytes
      );

      if (chunkRes && (chunkRes.status === 200 || chunkRes.status === 201)) {
        videoResponse = await chunkRes.json();
        break;
      }
    }
  } finally {
    await handle.close();
  }

  const videoId = videoResponse?.id || '';
  if (!videoId) {
    throw new Error('YouTube upload completed without returning a video ID.');
  }

  if (ytSpec.uploadThumbnail !== false && thumbJpgPath) {
    try {
      const thumbBytes = await fsp.readFile(thumbJpgPath);
      const thRes = await fetch(
        `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}&uploadType=media`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'image/jpeg'
          },
          body: thumbBytes
        }
      );
      if (!thRes.ok) {
        const msg = await thRes.text().catch(() => '');
        warningMessage = [warningMessage, `Thumbnail upload skipped (${thRes.status}): ${msg.slice(0, 120)}`]
          .filter(Boolean)
          .join(' ');
      }
    } catch {
      // Non-fatal
    }
  }

  if (ytSpec.playlistId) {
    try {
      await fetch('https://www.googleapis.com/youtube/v3/playlistItems?part=snippet', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          snippet: {
            playlistId: ytSpec.playlistId,
            resourceId: { kind: 'youtube#video', videoId }
          }
        })
      });
    } catch {
      // Non-fatal
    }
  }

  return {
    videoId,
    youtubeUrl: `https://youtu.be/${videoId}`,
    warningMessage
  };
}

export function resolveTelegramCreds(manifest = {}) {
  const apiIdStr = cleanSecretValue(process.env.TELEGRAM_API_ID) || cleanSecretValue(manifest.telegramAuth?.apiId);
  const apiIdNum = Number.parseInt(apiIdStr, 10);
  const apiHash = cleanSecretValue(process.env.TELEGRAM_API_HASH) || cleanSecretValue(manifest.telegramAuth?.apiHash);
  const botToken = cleanSecretValue(process.env.TELEGRAM_BOT_TOKEN) || cleanSecretValue(manifest.telegramAuth?.botToken);
  const chatId = cleanSecretValue(process.env.TELEGRAM_CHAT_ID) || cleanSecretValue(manifest.telegramAuth?.chatId);
  return {
    apiId: Number.isFinite(apiIdNum) && apiIdNum > 0 ? apiIdNum : 0,
    apiHash,
    botToken,
    chatId
  };
}

async function prepareTelegramThumb(srcThumbPath, workDir) {
  if (!srcThumbPath || !fs.existsSync(srcThumbPath)) return '';
  const outThumb = path.join(workDir, 'tg-thumb.jpg');
  try {
    await execFileAsync('ffmpeg', [
      '-y',
      '-i',
      srcThumbPath,
      '-vf',
      "scale='min(320,iw)':'min(320,ih)':force_original_aspect_ratio=decrease",
      '-q:v',
      '4',
      outThumb
    ]);
    const st = await fsp.stat(outThumb).catch(() => null);
    if (st && st.size > 0 && st.size <= 200 * 1024) {
      return outThumb;
    }
  } catch {
    // non-fatal thumbnail resize skip
  }
  return '';
}

export async function sendTelegramBotText(creds, text) {
  if (!creds.botToken || !creds.chatId) return false;
  const res = await fetch(`https://api.telegram.org/bot${creds.botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: creds.chatId,
      text: String(text || '').slice(0, 4000),
      disable_web_page_preview: false
    })
  });
  return res.ok;
}

async function sendFileViaTelegramBotHttp(creds, { filePath, method, fieldName, caption, thumbPath, mimeType }) {
  const form = new FormData();
  form.set('chat_id', creds.chatId);
  if (caption) form.set('caption', caption.slice(0, 1020));
  const bytes = await fsp.readFile(filePath);
  form.set(fieldName, new Blob([bytes], { type: mimeType || 'application/octet-stream' }), path.basename(filePath));
  if (thumbPath && fs.existsSync(thumbPath)) {
    const thumbBytes = await fsp.readFile(thumbPath);
    form.set('thumbnail', new Blob([thumbBytes], { type: 'image/jpeg' }), 'thumb.jpg');
  }
  const res = await fetch(`https://api.telegram.org/bot${creds.botToken}/${method}`, {
    method: 'POST',
    body: form
  });
  if (!res.ok) {
    const errTxt = await res.text().catch(() => '');
    throw new Error(`Telegram Bot API upload failed (${res.status}): ${errTxt.slice(0, 260)}`);
  }
}

export async function deliverExportToTelegram({
  manifest,
  filePath,
  timestampsPath,
  thumbJpgPath,
  mediaKind,
  fmt,
  title,
  performer,
  totalDurationSec,
  chapterCount,
  videoDims,
  workDir
}) {
  const creds = resolveTelegramCreds(manifest);
  if (!creds.botToken || !creds.chatId) {
    throw new Error(
      'Telegram credentials missing. Set TELEGRAM_API_ID, TELEGRAM_API_HASH, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID in GitHub Repository Secrets (or Admin Settings).'
    );
  }

  const stat = await fsp.stat(filePath);
  const sizeBytes = stat.size;
  const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1);
  const tgThumbPath = await prepareTelegramThumb(thumbJpgPath, workDir);
  const caption = `${title}\nChapters: ${chapterCount} • Runtime: ${formatYtTimestamp(totalDurationSec)} • Size: ${sizeMb} MB`;

  const hasMtproto = Boolean(creds.apiId > 0 && creds.apiHash);
  if (!hasMtproto) {
    if (sizeBytes > TELEGRAM_MAX_BOT_API_BYTES) {
      throw new Error(
        `File is ${sizeMb} MB (>48 MB Bot HTTP cap). Set TELEGRAM_API_ID and TELEGRAM_API_HASH for MTProto uploads up to 1.95 GB.`
      );
    }
    await reportStatus({
      status: 'uploading',
      stage: 'telegram',
      progressPercent: 80,
      progressDetail: `Uploading ${sizeMb} MB to Telegram...`
    });
    await sendFileViaTelegramBotHttp(creds, {
      filePath,
      method: mediaKind === 'video' ? 'sendVideo' : fmt === 'm4b' ? 'sendDocument' : 'sendAudio',
      fieldName: mediaKind === 'video' ? 'video' : fmt === 'm4b' ? 'document' : 'audio',
      caption,
      thumbPath: tgThumbPath,
      mimeType: mediaKind === 'video' ? 'video/mp4' : 'audio/ogg'
    });
    if (timestampsPath && fs.existsSync(timestampsPath)) {
      await sendFileViaTelegramBotHttp(creds, {
        filePath: timestampsPath,
        method: 'sendDocument',
        fieldName: 'document',
        caption: `${title} — Timestamps`,
        mimeType: 'text/plain'
      });
    }
    return { sizeMb, method: 'bot_http' };
  }

  if (sizeBytes > TELEGRAM_MAX_MTPROTO_BYTES) {
    throw new Error(
      `Output size ${sizeMb} MB exceeds Telegram 1.95 GB single-file limit; split chapter range into smaller batches.`
    );
  }

  const tgMod = await import('telegram');
  const tgPkg = tgMod.default || tgMod;
  const { TelegramClient, sessions, Api } = tgPkg;
  const client = new TelegramClient(new sessions.StringSession(''), creds.apiId, creds.apiHash, {
    connectionRetries: 5
  });
  let lastPct = 74;
  try {
    await reportStatus({
      status: 'uploading',
      stage: 'telegram',
      progressPercent: 75,
      progressDetail: `Connecting to Telegram MTProto (${sizeMb} MB)...`
    });
    await client.start({ botAuthToken: creds.botToken });

    // Warm peer metadata for bot sessions when targeting numeric chat/channel IDs
    const isNumericChat = /^-?\d+$/.test(creds.chatId);
    if (isNumericChat) {
      await fetch(
        `https://api.telegram.org/bot${creds.botToken}/getChat?chat_id=${encodeURIComponent(creds.chatId)}`
      ).catch(() => {});
    }
    const peerTarget = isNumericChat ? BigInt(creds.chatId) : creds.chatId;
    const inputEntity = await client.getInputEntity(peerTarget);

    const fileName = path.basename(filePath);
    const attributes =
      mediaKind === 'video'
        ? [
            new Api.DocumentAttributeVideo({
              duration: Math.max(1, Math.round(totalDurationSec || 1)),
              w: Math.max(320, Number(videoDims?.w || 1920)),
              h: Math.max(240, Number(videoDims?.h || 1080)),
              supportsStreaming: true
            }),
            new Api.DocumentAttributeFilename({ fileName })
          ]
        : [
            new Api.DocumentAttributeAudio({
              duration: Math.max(1, Math.round(totalDurationSec || 1)),
              title: String(title || fileName).slice(0, 120),
              performer: String(performer || 'NovelsStream').slice(0, 80)
            }),
            new Api.DocumentAttributeFilename({ fileName })
          ];

    await client.sendFile(inputEntity, {
      file: filePath,
      caption: caption.slice(0, 1020),
      attributes,
      thumb: tgThumbPath || undefined,
      forceDocument: mediaKind === 'audio' && fmt === 'm4b',
      supportsStreaming: mediaKind === 'video',
      workers: 4,
      progressCallback: (progress) => {
        const pct = Math.min(97, Math.max(76, 76 + Math.round(Number(progress || 0) * 21)));
        if (pct - lastPct >= 4) {
          lastPct = pct;
          void reportStatus(
            {
              status: 'uploading',
              stage: 'telegram',
              progressPercent: pct,
              progressDetail: `Uploading to Telegram (${sizeMb} MB): ${Math.round(Number(progress || 0) * 100)}%`
            },
            false
          ).catch(() => {});
        }
      }
    });

    if (timestampsPath && fs.existsSync(timestampsPath)) {
      await client.sendFile(inputEntity, {
        file: timestampsPath,
        caption: `${String(title || '').slice(0, 900)} — Chapter Timestamps`,
        forceDocument: true
      });
    }
    return { sizeMb, method: 'mtproto' };
  } finally {
    await client.disconnect().catch(() => {});
    await client.destroy().catch(() => {});
  }
}

async function appendGithubOutput(kv) {
  const outFile = process.env.GITHUB_OUTPUT;
  if (!outFile) return;
  const lines = Object.entries(kv).map(([k, v]) => `${k}=${String(v ?? '').replace(/\r?\n/g, ' ')}`);
  await fsp.appendFile(outFile, `${lines.join('\n')}\n`, 'utf8').catch(() => {});
}

export async function buildAudiobookVolumeArtifact({ manifest, preparedClips, combinedAudioPath, totalDurationSec, workDir }) {
  const options = manifest.options || {};
  const rawFmt = String(options.format || 'opus').toLowerCase();
  const fmt = ['opus', 'ogg', 'm4b', 'mp3', 'm4a'].includes(rawFmt) ? rawFmt : 'opus';
  const isOpusOgg = fmt === 'opus' || fmt === 'ogg';
  const volumeTitle = (manifest.job?.title || manifest.job?.novelTitle || 'Audiobook Volume').trim();
  const novelTitle = (manifest.job?.novelTitle || volumeTitle).trim();
  const artist = (options.author || preparedClips[0]?.bundle?.author || 'NovelsStream').trim();
  const safeBase = sanitizeArtifactBaseName(volumeTitle);

  const artifactDir = path.join(workDir, 'artifact');
  await fsp.mkdir(artifactDir, { recursive: true });
  const outAudioPath = path.join(artifactDir, `${safeBase}.${fmt}`);
  const outTimestampsPath = path.join(artifactDir, `${safeBase}_Timestamps.txt`);
  const ffmetaPath = path.join(workDir, 'ffmetadata.txt');

  await reportStatus({
    status: 'rendering',
    stage: 'finalizing',
    progressPercent: 86,
    progressDetail: `Embedding ${preparedClips.length} chapter marker(s) & packaging ${fmt.toUpperCase()}...`
  });

  // Build FFMETADATA1 (global tags + chapters for M4B/M4A/MP3, or Vorbis CHAPTERxxx for OGG)
  const metaLines = [
    ';FFMETADATA1',
    `title=${formatFfmetaValue(volumeTitle)}`,
    `album=${formatFfmetaValue(volumeTitle)}`,
    `artist=${formatFfmetaValue(artist)}`,
    `album_artist=${formatFfmetaValue(novelTitle)}`,
    'genre=Audiobook'
  ];

  const timestampLines = [
    volumeTitle,
    `By ${artist}`,
    `Total Runtime: ${formatYtTimestamp(totalDurationSec)} • Chapters: ${preparedClips.length}`,
    '',
    'Chapter Timestamps:'
  ];

  if (isOpusOgg) {
    preparedClips.forEach((ch, idx) => {
      const label =
        ch.chapterTitle && ch.chapterTitle !== ch.chapterLabel
          ? `${ch.chapterLabel} — ${ch.chapterTitle}`
          : ch.chapterLabel || `Chapter ${idx + 1}`;
      const num = String(idx).padStart(3, '0');
      metaLines.push(`CHAPTER${num}=${formatOggChapterTagTimestamp(ch.outputStartSec)}`);
      metaLines.push(`CHAPTER${num}NAME=${formatFfmetaValue(label)}`);
      timestampLines.push(`${idx === 0 ? '0:00' : formatYtTimestamp(ch.outputStartSec)} ${label}`);
    });
  } else {
    metaLines.push('');
    preparedClips.forEach((ch, idx) => {
      const label =
        ch.chapterTitle && ch.chapterTitle !== ch.chapterLabel
          ? `${ch.chapterLabel} — ${ch.chapterTitle}`
          : ch.chapterLabel || `Chapter ${idx + 1}`;
      const startMs = Math.max(0, Math.round(ch.outputStartSec * 1000));
      const endMs = Math.max(startMs + 500, Math.round((ch.outputStartSec + ch.outputDurationSec) * 1000));
      metaLines.push('[CHAPTER]', 'TIMEBASE=1/1000', `START=${startMs}`, `END=${endMs}`, `title=${formatFfmetaValue(label)}`, '');
      timestampLines.push(`${idx === 0 ? '0:00' : formatYtTimestamp(ch.outputStartSec)} ${label}`);
    });
  }

  await fsp.writeFile(ffmetaPath, metaLines.join('\n'), 'utf8');
  await fsp.writeFile(outTimestampsPath, `${timestampLines.join('\n')}\n`, 'utf8');

  let coverJpgPath = '';
  const embedCover = options.embedCover !== false;
  const firstCoverEndpoint = preparedClips.find((c) => c.bundle?.coverEndpoint)?.bundle?.coverEndpoint || '';
  if (embedCover && firstCoverEndpoint) {
    const coverSrcMode = options.coverSource && options.coverSource !== 'auto' ? options.coverSource : 'novel';
    const coverUrl = firstCoverEndpoint.startsWith('http')
      ? firstCoverEndpoint
      : `${SITE_ORIGIN}${firstCoverEndpoint}?source=${encodeURIComponent(coverSrcMode)}`;
    const rawCoverPath = path.join(workDir, 'cover_raw.bin');
    const convertedCoverPath = path.join(workDir, 'cover.jpg');
    try {
      await downloadToFile(coverUrl, rawCoverPath);
      await execFileAsync('ffmpeg', [
        '-y',
        '-i',
        rawCoverPath,
        '-vf',
        "scale='min(1200,iw)':-2",
        '-q:v',
        '3',
        convertedCoverPath
      ]);
      if (fs.existsSync(convertedCoverPath)) coverJpgPath = convertedCoverPath;
    } catch {
      coverJpgPath = '';
    } finally {
      await fsp.rm(rawCoverPath, { force: true }).catch(() => {});
    }
  }

  const pkgArgs = ['-y', '-i', combinedAudioPath, '-i', ffmetaPath];
  if (coverJpgPath && !isOpusOgg) {
    pkgArgs.push('-i', coverJpgPath);
  }
  pkgArgs.push('-map', '0:a:0');
  if (coverJpgPath && !isOpusOgg) {
    pkgArgs.push(
      '-map',
      '2:v:0',
      '-c:v',
      'mjpeg',
      '-disposition:v:0',
      'attached_pic',
      '-metadata:s:v',
      'title=Album cover',
      '-metadata:s:v',
      'comment=Cover (front)'
    );
  }
  pkgArgs.push('-map_metadata', '1');
  if (!isOpusOgg) {
    pkgArgs.push('-map_chapters', '1');
  }
  pkgArgs.push('-vn', '-c:a', 'copy');
  if (fmt === 'mp3') {
    pkgArgs.push('-id3v2_version', '3');
  } else if (fmt === 'm4b' || fmt === 'm4a') {
    pkgArgs.push('-movflags', '+faststart', '-f', 'mp4');
  } else if (isOpusOgg) {
    pkgArgs.push('-f', 'ogg');
  }
  pkgArgs.push(outAudioPath);

  await execFileAsync('ffmpeg', pkgArgs, { maxBuffer: 8 * 1024 * 1024 });

  const stat = await fsp.stat(outAudioPath);
  return {
    artifactDir,
    outAudioPath,
    outTimestampsPath,
    coverJpgPath,
    title: volumeTitle,
    artist,
    fmt,
    sizeBytes: stat.size
  };
}

async function main() {
  if (!JOB_ID || !SITE_ORIGIN || !RUNNER_SECRET) {
    console.error('Missing required env vars: JOB_ID, SITE_ORIGIN, NS_EXPORT_RUNNER_SECRET');
    process.exit(1);
  }
  await assertMediaBinariesAvailable();
  await fsp.rm(WORK_DIR, { recursive: true, force: true }).catch(() => {});
  await fsp.mkdir(WORK_DIR, { recursive: true });

  await reportStatus({
    status: 'rendering',
    stage: 'loading',
    progressPercent: 6,
    progressDetail: 'Fetching cloud export job manifest...'
  });

  const manifest = await fetchManifest();
  const { preparedClips, combinedAudioPath, totalDurationSec } = await prepareChapterAudio(manifest, WORK_DIR);

  if (manifest.options?.mediaKind === 'audio') {
    const res = await buildAudiobookVolumeArtifact({
      manifest,
      preparedClips,
      combinedAudioPath,
      totalDurationSec,
      workDir: WORK_DIR
    });
    const tgRes = await deliverExportToTelegram({
      manifest,
      filePath: res.outAudioPath,
      timestampsPath: res.outTimestampsPath,
      thumbJpgPath: res.coverJpgPath,
      mediaKind: 'audio',
      fmt: res.fmt,
      title: res.title,
      performer: res.artist,
      totalDurationSec,
      chapterCount: manifest.clips.length,
      workDir: WORK_DIR
    });
    await reportStatus({
      status: 'completed',
      stage: 'completed',
      progressPercent: 100,
      progressDetail: `Sent ${tgRes.sizeMb} MB ${res.fmt.toUpperCase()} (${manifest.clips.length} chapters) + Timestamps to Telegram.`
    });
    await appendGithubOutput({
      upload_artifact: 'false',
      video_size_mb: tgRes.sizeMb
    });
    return;
  }

  const { outMp4Path, thumbJpgPath, sizeBytes } = await renderAndMuxVideo({
    manifest,
    preparedClips,
    combinedAudioPath,
    totalDurationSec,
    workDir: WORK_DIR
  });

  const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1);
  if (manifest.youtube?.enabled) {
    await reportStatus({
      status: 'uploading',
      stage: 'youtube',
      progressPercent: 74,
      progressDetail: `Rendered ${sizeMb} MB MP4 — uploading to YouTube...`
    });
    const ytRes = await uploadVideoToYoutube({
      manifest,
      preparedClips,
      outMp4Path,
      thumbJpgPath,
      sizeBytes
    });
    const tgCreds = resolveTelegramCreds(manifest);
    if (tgCreds.botToken && tgCreds.chatId) {
      await sendTelegramBotText(
        tgCreds,
        `YouTube Upload Complete\n${manifest.youtube.title || manifest.job?.title || 'NovelsStream Video'}\nChapters: ${manifest.clips.length} (${sizeMb} MB)\n${ytRes.youtubeUrl}`
      ).catch(() => {});
    }
    await reportStatus({
      status: 'completed',
      stage: 'completed',
      progressPercent: 100,
      progressDetail: `Uploaded ${sizeMb} MB video (${manifest.clips.length} chapters) to YouTube!`,
      youtubeVideoId: ytRes.videoId,
      youtubeUrl: ytRes.youtubeUrl,
      warningMessage: ytRes.warningMessage
    });
    await appendGithubOutput({
      upload_artifact: 'false',
      youtube_url: ytRes.youtubeUrl,
      video_size_mb: sizeMb
    });
  } else {
    const outTimestampsPath = path.join(WORK_DIR, 'video_timestamps.txt');
    const tsLines = preparedClips.map((ch, idx) => {
      const label =
        ch.chapterTitle && ch.chapterTitle !== ch.chapterLabel
          ? `${ch.chapterLabel} — ${ch.chapterTitle}`
          : ch.chapterLabel || `Chapter ${idx + 1}`;
      return `${idx === 0 ? '0:00' : formatYtTimestamp(ch.outputStartSec)} ${label}`;
    });
    await fsp.writeFile(outTimestampsPath, `${tsLines.join('\n')}\n`, 'utf8');
    const is4k = manifest.options?.resolution === '4k';
    const is720 = manifest.options?.resolution === '720p';
    const videoDims = is4k ? { w: 3840, h: 2160 } : is720 ? { w: 1280, h: 720 } : { w: 1920, h: 1080 };
    const tgRes = await deliverExportToTelegram({
      manifest,
      filePath: outMp4Path,
      timestampsPath: outTimestampsPath,
      thumbJpgPath,
      mediaKind: 'video',
      fmt: 'mp4',
      title: (manifest.youtube?.title || manifest.job?.title || 'NovelsStream Video').trim(),
      performer: manifest.job?.novelTitle || 'NovelsStream',
      totalDurationSec,
      chapterCount: manifest.clips.length,
      videoDims,
      workDir: WORK_DIR
    });
    await reportStatus({
      status: 'completed',
      stage: 'completed',
      progressPercent: 100,
      progressDetail: `Sent ${tgRes.sizeMb} MB MP4 (${manifest.clips.length} chapters) to Telegram!`
    });
    await appendGithubOutput({
      upload_artifact: 'false',
      video_size_mb: tgRes.sizeMb
    });
  }
}

const isMainCli =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainCli) {
  main().catch(async (err) => {
    const msg = err instanceof Error ? err.message : String(err || 'Unknown cloud export error');
    console.error('Cloud export failed:', msg);
    if (msg !== 'CANCELLED_BY_ADMIN') {
      await reportStatus({
        status: 'failed',
        stage: 'failed',
        errorMessage: msg.slice(0, 480),
        progressDetail: `Failed: ${msg.slice(0, 180)}`
      }).catch(() => {});
    }
    process.exit(1);
  });
}
