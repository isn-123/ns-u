#!/usr/bin/env node
/**
 * Self-diagnostic runner for Cloud Video Export, Combined Audio & Telegram MTProto Delivery.
 * Validates FFmpeg/FFprobe, Secrets, Site /api/health, Runner Secret auth, Playwright + CloudRender
 * synthetic MP4 encoding, YouTube OAuth token refresh, and Telegram Bot / MTProto upload without
 * publishing any YouTube video or touching production releases.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  assertMediaBinariesAvailable,
  cleanSecretValue,
  deliverExportToTelegram,
  getYoutubeAccessToken,
  renderAndMuxVideo,
  resolveTelegramCreds,
  serveFrontendAsset
} from './cloud-export.mjs';

const execFileAsync = promisify(execFile);
const SITE_ORIGIN = (process.env.SITE_ORIGIN || 'https://novelstream.site').trim().replace(/\/+$/, '');
const SEND_TELEGRAM_TEST = String(process.env.SEND_TELEGRAM_TEST || 'true').trim().toLowerCase() === 'true';
const TEST_WORK_DIR = '/tmp/cloud-export-selftest';

const results = [];

function record(name, status, detail) {
  results.push({ name, status, detail });
  const tag = status === 'PASS' ? '[PASS]' : status === 'SKIP' ? '[SKIP]' : '[FAIL]';
  console.log(`${tag} ${name}: ${detail}`);
}

async function runCheck(name, fn) {
  try {
    const out = await fn();
    record(name, out?.status || 'PASS', out?.detail || 'OK');
  } catch (err) {
    record(name, 'FAIL', err instanceof Error ? err.message : String(err));
  }
}

async function writeGithubSummary() {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  const lines = [
    '## Cloud Export Runner Self-Test Results',
    '',
    `Target Site: \`${SITE_ORIGIN}\``,
    '',
    '| Check | Status | Details |',
    '|---|---|---|',
    ...results.map((r) => {
      const icon = r.status === 'PASS' ? '✅ PASS' : r.status === 'SKIP' ? '⚠️ SKIP' : '❌ FAIL';
      return `| ${r.name} | ${icon} | ${String(r.detail || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')} |`;
    }),
    ''
  ];
  await fsp.appendFile(summaryPath, lines.join('\n'), 'utf8').catch(() => {});
}

async function main() {
  await fsp.rm(TEST_WORK_DIR, { recursive: true, force: true }).catch(() => {});
  await fsp.mkdir(TEST_WORK_DIR, { recursive: true });

  // 1. FFmpeg & FFprobe
  await runCheck('1. FFmpeg & FFprobe Binaries', async () => {
    await assertMediaBinariesAvailable();
    const { stdout } = await execFileAsync('ffmpeg', ['-version']);
    return { status: 'PASS', detail: stdout.split('\n')[0]?.trim() || 'ffmpeg available' };
  });

  // 2. GitHub Secrets Audit (never prints secret values)
  await runCheck('2. Repository Secrets Audit', async () => {
    const names = [
      'NS_EXPORT_RUNNER_SECRET',
      'YOUTUBE_CLIENT_ID',
      'YOUTUBE_CLIENT_SECRET',
      'YOUTUBE_REFRESH_TOKEN',
      'TELEGRAM_API_ID',
      'TELEGRAM_API_HASH',
      'TELEGRAM_BOT_TOKEN',
      'TELEGRAM_CHAT_ID'
    ];
    const summary = names.map((n) => {
      const raw = String(process.env[n] || '').trim();
      if (!raw) return `${n}=MISSING`;
      if (raw === 'REPLACE_ME' || raw === 'placeholder' || raw === 'CHANGE_ME') return `${n}=REPLACE_ME`;
      return `${n}=SET(${raw.length}ch)`;
    });
    const runnerVal = cleanSecretValue(process.env.NS_EXPORT_RUNNER_SECRET);
    if (!runnerVal || runnerVal.length < 16) {
      throw new Error(`NS_EXPORT_RUNNER_SECRET invalid or still placeholder (${summary.join(', ')})`);
    }
    return { status: 'PASS', detail: summary.join(', ') };
  });

  // 3. Site /api/health
  await runCheck('3. Live Site Health (/api/health)', async () => {
    const res = await fetch(`${SITE_ORIGIN}/api/health`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body?.ok) {
      throw new Error(`HTTP ${res.status}: ${JSON.stringify(body)}`);
    }
    return { status: 'PASS', detail: `HTTP 200 (novels=${body.novels ?? '?'})` };
  });

  // 4. Runner Secret Verification against Live Site Worker
  await runCheck('4. Runner Secret Auth Match vs Site', async () => {
    const runnerSecret = cleanSecretValue(process.env.NS_EXPORT_RUNNER_SECRET);
    if (!runnerSecret) {
      throw new Error('NS_EXPORT_RUNNER_SECRET is empty or still REPLACE_ME');
    }
    const res = await fetch(`${SITE_ORIGIN}/api/cloud-export/__self_test_check__/manifest`, {
      headers: { 'x-cloud-export-secret': runnerSecret, 'user-agent': 'NovelsStream-SelfTest/1.0' }
    });
    if (res.status === 404) {
      return { status: 'PASS', detail: 'Secret accepted by Worker (HTTP 404 non-existent test job)' };
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `HTTP ${res.status}: GitHub NS_EXPORT_RUNNER_SECRET does not match Admin -> YouTube & Cloud -> Runner Secret`
      );
    }
    throw new Error(`Unexpected HTTP ${res.status}`);
  });

  // 5. Remote CloudRender HTML Shell Check
  await runCheck('5. Remote CloudRender Shell Proxy', async () => {
    const asset = await serveFrontendAsset('/', {
      siteOrigin: SITE_ORIGIN,
      cacheDir: path.join(TEST_WORK_DIR, 'site-dist')
    });
    if (asset.status !== 200) throw new Error(`HTTP ${asset.status}`);
    const html = asset.bytes.toString('utf8');
    if (!html.includes('/assets/index-')) {
      throw new Error('Fetched HTML shell does not reference /assets/index-*.js');
    }
    if (html.includes('challenge-platform') || html.includes('ns-edge-ads')) {
      throw new Error('HTML shell still contains Cloudflare challenge or ad script');
    }
    return { status: 'PASS', detail: `Fetched clean shell (${html.length} bytes)` };
  });

  // 6. Playwright Chromium + CloudRender + FFmpeg Synthetic MP4 Mux Test
  const testAudioPath = path.join(TEST_WORK_DIR, 'silence.ogg');
  let renderedMp4Path = '';
  await runCheck('6. Playwright CloudRender + FFmpeg MP4 Render', async () => {
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo',
      '-t',
      '2',
      '-c:a',
      'libopus',
      '-b:a',
      '48k',
      testAudioPath
    ]);

    const mockManifest = {
      job: { id: 'selftest', title: 'Cloud Runner Self-Test', novelTitle: 'Self-Test Verification' },
      options: {
        fps: 8,
        resolution: '720p',
        playbackRate: 1,
        coverSource: 'auto',
        readingFont: 'auto'
      },
      customFonts: [],
      siteFontId: ''
    };
    const mockClip = {
      unitId: 'selftest_ch1',
      releaseId: 'selftest_rel',
      bundle: {
        releaseId: 'selftest_rel',
        title: 'Self-Test Verification Chapter 1',
        chapterLabel: 'Chapter 1',
        novelTitle: 'Self-Test Verification',
        author: 'NovelsStream',
        coverEndpoint: '',
        subtitlesKind: 'srt',
        subtitlesText: '1\n00:00:00,000 --> 00:00:02,000\nCloudRender Playwright & FFmpeg test frame\n'
      },
      chapterLabel: 'Chapter 1',
      chapterTitle: 'Self-Test Chapter',
      actualSourceStartSec: 0,
      rawSourceDurationSec: 2,
      outputStartSec: 0,
      outputDurationSec: 2,
      isTrailer: false
    };

    const renderRes = await renderAndMuxVideo({
      manifest: mockManifest,
      preparedClips: [mockClip],
      combinedAudioPath: testAudioPath,
      totalDurationSec: 2,
      workDir: TEST_WORK_DIR,
      siteOrigin: SITE_ORIGIN,
      outMp4Path: path.join(TEST_WORK_DIR, 'selftest_out.mp4'),
      onProgress: async (p) => {
        console.log(`[selftest-render] ${p.progressPercent ?? 0}% ${p.progressDetail || ''}`);
      }
    });

    if (!fs.existsSync(renderRes.outMp4Path) || renderRes.sizeBytes <= 0) {
      throw new Error('Rendered MP4 missing or empty');
    }
    renderedMp4Path = renderRes.outMp4Path;
    const { stdout: probeOut } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type,codec_name,width,height',
      '-of',
      'json',
      renderedMp4Path
    ]);
    const parsed = JSON.parse(probeOut);
    const hasVideo = (parsed.streams || []).some((s) => s.codec_type === 'video' && s.codec_name === 'h264');
    const hasAudio = (parsed.streams || []).some((s) => s.codec_type === 'audio');
    if (!hasVideo || !hasAudio) {
      throw new Error(`Invalid MP4 streams: ${probeOut}`);
    }
    return {
      status: 'PASS',
      detail: `Rendered valid 720p H.264 MP4 (${(renderRes.sizeBytes / 1024).toFixed(1)} KB)`
    };
  });

  // 7. YouTube OAuth Token Refresh Check
  await runCheck('7. YouTube OAuth Token Refresh', async () => {
    const clientId = cleanSecretValue(process.env.YOUTUBE_CLIENT_ID);
    const clientSecret = cleanSecretValue(process.env.YOUTUBE_CLIENT_SECRET);
    const refreshToken = cleanSecretValue(process.env.YOUTUBE_REFRESH_TOKEN);
    if (!clientId || !clientSecret || !refreshToken) {
      return {
        status: 'SKIP',
        detail: 'Not all YOUTUBE_* secrets set in GitHub (may still be supplied by Admin D1 at runtime)'
      };
    }
    const token = await getYoutubeAccessToken({ clientId, clientSecret, refreshToken });
    if (!token) throw new Error('Empty YouTube access_token returned');
    return { status: 'PASS', detail: 'OAuth refresh_token exchanged successfully for access_token' };
  });

  // 8. Telegram Bot API + MTProto Check (and optional sample clip delivery)
  await runCheck('8. Telegram Bot + MTProto Delivery', async () => {
    const creds = resolveTelegramCreds({});
    if (!creds.botToken || !creds.chatId) {
      return {
        status: 'SKIP',
        detail: 'TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID missing / still REPLACE_ME'
      };
    }

    const meRes = await fetch(`https://api.telegram.org/bot${creds.botToken}/getMe`);
    const meJson = await meRes.json().catch(() => ({}));
    if (!meRes.ok || !meJson.ok) {
      throw new Error(`Bot getMe failed: ${JSON.stringify(meJson)}`);
    }
    const chatRes = await fetch(
      `https://api.telegram.org/bot${creds.botToken}/getChat?chat_id=${encodeURIComponent(creds.chatId)}`
    );
    const chatJson = await chatRes.json().catch(() => ({}));
    if (!chatRes.ok || !chatJson.ok) {
      throw new Error(`Bot getChat(${creds.chatId}) failed: ${chatJson.description || chatRes.status}`);
    }

    if (!(creds.apiId > 0 && creds.apiHash)) {
      throw new Error(
        `Bot @${meJson.result?.username} connected to chat, but TELEGRAM_API_ID / TELEGRAM_API_HASH are missing or invalid for 1.95 GB MTProto uploads`
      );
    }

    const tgMod = await import('telegram');
    const tgPkg = tgMod.default || tgMod;
    const { TelegramClient, sessions } = tgPkg;
    const client = new TelegramClient(new sessions.StringSession(''), creds.apiId, creds.apiHash, {
      connectionRetries: 3
    });
    try {
      await client.start({ botAuthToken: creds.botToken });
      const peerTarget = /^-?\d+$/.test(creds.chatId) ? BigInt(creds.chatId) : creds.chatId;
      await client.getInputEntity(peerTarget);
    } finally {
      await client.disconnect().catch(() => {});
      await client.destroy().catch(() => {});
    }

    if (SEND_TELEGRAM_TEST && fs.existsSync(testAudioPath)) {
      const tsFile = path.join(TEST_WORK_DIR, 'selftest_timestamps.txt');
      await fsp.writeFile(tsFile, '0:00 Cloud Runner Self-Test Passed\n', 'utf8');
      await deliverExportToTelegram({
        manifest: {},
        filePath: testAudioPath,
        timestampsPath: tsFile,
        thumbJpgPath: '',
        mediaKind: 'audio',
        fmt: 'ogg',
        title: 'NovelsStream Cloud Runner Self-Test',
        performer: 'SelfTest',
        totalDurationSec: 2,
        chapterCount: 1,
        workDir: TEST_WORK_DIR
      });
      return {
        status: 'PASS',
        detail: `MTProto bot @${meJson.result?.username} delivered test audio + timestamps to chat`
      };
    }

    return {
      status: 'PASS',
      detail: `MTProto bot @${meJson.result?.username} verified against chat`
    };
  });

  await writeGithubSummary();
  const failed = results.filter((r) => r.status === 'FAIL');
  console.log(`\nSelf-test complete: ${results.length - failed.length}/${results.length} passed/skipped, ${failed.length} failed.`);
  if (failed.length > 0) {
    process.exit(1);
  }
}

main().catch(async (err) => {
  record('Runner Exception', 'FAIL', err instanceof Error ? err.message : String(err));
  await writeGithubSummary();
  process.exit(1);
});
