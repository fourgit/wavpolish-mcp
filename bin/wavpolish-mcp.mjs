#!/usr/bin/env node
/**
 * wavpolish-mcp — Zero-dependency offline Audio Forensics CLI & Model Context Protocol (MCP) Server.
 *
 * Features (100% local DSP, zero API key required):
 * 1. ITU-R BS.1770-4 K-weighted Integrated LUFS, 3s Short-Term Max LUFS & 4x Hermite True Peak (dBTP)
 * 2. Exact Streaming Loudness Penalty calculator (Spotify -14, YouTube -14, Apple Music -16, Podcast -16)
 * 3. Radix-2 Hann-windowed FFT Spectral Forensics: detects 16 kHz fake-lossless MP3-to-WAV transcodes
 *    and 3.8–7.2 kHz neural vocoder metallic vocal harshness.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const PKG_VERSION = '1.0.0';
const STUDIO_ORIGIN = 'https://wavpolish.com';

function taggedStudioUrl(slug = '') {
  const path = slug ? `/${slug.replace(/^\/+/, '')}` : '/';
  return `${STUDIO_ORIGIN}${path}?ref=github-mcp&utm_medium=mcp&utm_campaign=mcp`;
}

// ---------------------------------------------------------------------------
// 1. Native RIFF/WAVE Decoder (16/24/32-bit PCM & 32-bit IEEE Float + FFmpeg fallback)
// ---------------------------------------------------------------------------

export function decodeWavBuffer(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Not a valid RIFF/WAVE buffer');
  }
  let audioFormat = 1;
  let numChannels = 1;
  let sampleRate = 48000;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataLength = 0;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ' && chunkSize >= 16) {
      audioFormat = buf.readUInt16LE(bodyStart);
      numChannels = buf.readUInt16LE(bodyStart + 2);
      sampleRate = buf.readUInt32LE(bodyStart + 4);
      bitsPerSample = buf.readUInt16LE(bodyStart + 14);
      if (audioFormat === 0xfffe && chunkSize >= 40) {
        audioFormat = buf.readUInt16LE(bodyStart + 24);
      }
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataLength = Math.min(chunkSize, buf.length - bodyStart);
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || numChannels < 1) {
    throw new Error('WAV file missing fmt or data chunk');
  }

  const bytesPerSample = bitsPerSample >> 3;
  const blockAlign = numChannels * bytesPerSample;
  const totalFrames = Math.floor(dataLength / blockAlign);
  const channels = Array.from({ length: numChannels }, () => new Float32Array(totalFrames));

  let ptr = dataOffset;
  for (let i = 0; i < totalFrames; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      let sample = 0;
      if (audioFormat === 3 && bitsPerSample === 32) {
        sample = buf.readFloatLE(ptr);
      } else if (audioFormat === 1 && bitsPerSample === 16) {
        sample = buf.readInt16LE(ptr) / 32768;
      } else if (audioFormat === 1 && bitsPerSample === 24) {
        const b0 = buf[ptr];
        const b1 = buf[ptr + 1];
        const b2 = buf[ptr + 2];
        const int24 = ((b2 << 24) | (b1 << 16) | (b0 << 8)) >> 8;
        sample = int24 / 8388608;
      } else if (audioFormat === 1 && bitsPerSample === 32) {
        sample = buf.readInt32LE(ptr) / 2147483648;
      } else if (audioFormat === 1 && bitsPerSample === 8) {
        sample = (buf[ptr] - 128) / 128;
      } else {
        throw new Error(`Unsupported WAV PCM encoding (format=${audioFormat}, bits=${bitsPerSample})`);
      }
      channels[ch][i] = sample;
      ptr += bytesPerSample;
    }
  }

  return { channels, sampleRate, bitsPerSample, numChannels };
}

export function loadAudioFile(filePath) {
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    throw new Error(`Audio file not found: ${abs}`);
  }
  const raw = readFileSync(abs);
  if (raw.length >= 12 && raw.toString('ascii', 0, 4) === 'RIFF' && raw.toString('ascii', 8, 12) === 'WAVE') {
    return decodeWavBuffer(raw);
  }
  // Optional FFmpeg fallback for MP3/FLAC/M4A/OGG/AIFF if ffmpeg is installed locally
  try {
    const wavOut = execFileSync(
      'ffmpeg',
      ['-v', 'error', '-i', abs, '-f', 'wav', '-acodec', 'pcm_f32le', 'pipe:1'],
      { maxBuffer: 256 * 1024 * 1024 },
    );
    return decodeWavBuffer(wavOut);
  } catch {
    throw new Error(
      `Non-WAV container (${abs}) requires ffmpeg on PATH, or pass a 16/24/32-bit .wav file directly.`,
    );
  }
}

// ---------------------------------------------------------------------------
// 2. ITU-R BS.1770-4 Loudness, True Peak & Streaming Penalty Engine
// ---------------------------------------------------------------------------

function kWeightCoeffs(sr) {
  const f0_1 = 1681.974450955533;
  const G = 3.999843853973347;
  const Q_1 = 0.7071752369554196;
  const K1 = Math.tan((Math.PI * f0_1) / sr);
  const Vh = Math.pow(10.0, G / 20.0);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  const a0_1 = 1.0 + K1 / Q_1 + K1 * K1;
  const stage1 = {
    b0: (Vh + (Vb * K1) / Q_1 + K1 * K1) / a0_1,
    b1: (2.0 * (K1 * K1 - Vh)) / a0_1,
    b2: (Vh - (Vb * K1) / Q_1 + K1 * K1) / a0_1,
    a1: (2.0 * (K1 * K1 - 1.0)) / a0_1,
    a2: (1.0 - K1 / Q_1 + K1 * K1) / a0_1,
  };

  const f0_2 = 38.13547087602444;
  const Q_2 = 0.5003270373238773;
  const K2 = Math.tan((Math.PI * f0_2) / sr);
  const a0_2 = 1.0 + K2 / Q_2 + K2 * K2;
  const stage2 = {
    b0: 1.0 / a0_2,
    b1: -2.0 / a0_2,
    b2: 1.0 / a0_2,
    a1: (2.0 * (K2 * K2 - 1.0)) / a0_2,
    a2: (1.0 - K2 / Q_2 + K2 * K2) / a0_2,
  };
  return [stage1, stage2];
}

function applyBiquad(samples, c) {
  const out = new Float32Array(samples.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const x0 = samples[i];
    const y0 = c.b0 * x0 + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1; x1 = x0; y2 = y1; y1 = y0;
    out[i] = y0;
  }
  return out;
}

function estimateTruePeakLinear(channels) {
  let maxPeak = 1e-9;
  for (const ch of channels) {
    const len = ch.length;
    for (let i = 0; i < len; i++) {
      const a = Math.abs(ch[i]);
      if (a > maxPeak) maxPeak = a;
    }
    for (let i = 1; i < len - 2; i++) {
      if (Math.abs(ch[i]) < 0.25 && Math.abs(ch[i + 1]) < 0.25) continue;
      const y0 = ch[i - 1], y1 = ch[i], y2 = ch[i + 1], y3 = ch[i + 2];
      const c0 = y1;
      const c1 = 0.5 * (y2 - y0);
      const c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
      const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
      for (const t of [0.25, 0.5, 0.75]) {
        const interp = Math.abs(((c3 * t + c2) * t + c1) * t + c0);
        if (interp > maxPeak) maxPeak = interp;
      }
    }
  }
  return maxPeak;
}

const round1 = (n) => Math.round(n * 10) / 10;

export function computeStreamingPenalties(integratedLufs, truePeakDbtp = -1.0) {
  const lufs = round1(integratedLufs);
  const tp = round1(truePeakDbtp);
  return {
    spotifyNormalDb: round1(-14.0 - lufs),
    youtubeDb: lufs > -14.0 ? round1(-14.0 - lufs) : 0.0,
    appleMusicSoundCheckDb: round1(-16.0 - lufs),
    podcastBroadcastDb: round1(-16.0 - lufs),
    truePeakClippingRisk: tp > -1.0,
    podcastCompliancePass: lufs >= -17.5 && lufs <= -14.5 && tp <= -1.0,
    streamingCompliancePass: lufs >= -15.5 && lufs <= -12.5 && tp <= -1.0,
  };
}

export function analyzeLoudness(channels, sampleRate) {
  const numCh = Math.max(1, channels.length);
  const length = channels[0]?.length ?? 0;
  const durationSec = length / Math.max(1, sampleRate);
  const [s1, s2] = kWeightCoeffs(sampleRate);

  const kSquaredSum = new Float64Array(length);
  let rawSumSq = 0;

  for (let chIdx = 0; chIdx < numCh; chIdx++) {
    const raw = channels[chIdx];
    for (let i = 0; i < raw.length; i++) rawSumSq += raw[i] * raw[i];
    const kw = applyBiquad(applyBiquad(raw, s1), s2);
    for (let i = 0; i < kw.length; i++) kSquaredSum[i] += kw[i] * kw[i];
  }

  const blockSamples = Math.max(1, Math.round(0.4 * sampleRate));
  const hopSamples = Math.max(1, Math.round(0.1 * sampleRate));
  const csum = new Float64Array(length + 1);
  for (let i = 0; i < length; i++) csum[i + 1] = csum[i] + kSquaredSum[i];

  const blockMeanSquares = [];
  if (length <= blockSamples) {
    blockMeanSquares.push(csum[length] / Math.max(1, length));
  } else {
    for (let start = 0; start + blockSamples <= length; start += hopSamples) {
      blockMeanSquares.push((csum[start + blockSamples] - csum[start]) / blockSamples);
    }
  }

  const absGate = blockMeanSquares.filter((ms) => -0.691 + 10 * Math.log10(ms + 1e-15) > -70.0);
  let integratedLufs = -70.0;
  if (absGate.length > 0) {
    const meanAbs = absGate.reduce((a, v) => a + v, 0) / absGate.length;
    const relThresh = -0.691 + 10 * Math.log10(meanAbs + 1e-15) - 10.0;
    const relGate = absGate.filter((ms) => -0.691 + 10 * Math.log10(ms + 1e-15) > relThresh);
    const finalBlocks = relGate.length > 0 ? relGate : absGate;
    const gatedMean = finalBlocks.reduce((a, v) => a + v, 0) / finalBlocks.length;
    integratedLufs = -0.691 + 10 * Math.log10(gatedMean + 1e-15);
  }

  const stSamples = Math.min(length, Math.max(1, Math.round(3.0 * sampleRate)));
  let maxStMs = 1e-12;
  for (let start = 0; start + stSamples <= length; start += hopSamples * 2) {
    const ms = (csum[start + stSamples] - csum[start]) / stSamples;
    if (ms > maxStMs) maxStMs = ms;
  }
  const shortTermMaxLufs = -0.691 + 10 * Math.log10(maxStMs + 1e-15);

  const peakLin = estimateTruePeakLinear(channels);
  const truePeakDbtp = 20 * Math.log10(peakLin + 1e-12);
  const rmsLin = Math.sqrt(rawSumSq / Math.max(1, length * numCh) + 1e-15);
  const crestDynamicRangeDb = Math.max(0, truePeakDbtp - 20 * Math.log10(rmsLin));

  const intRounded = round1(integratedLufs);
  const tpRounded = round1(truePeakDbtp);

  return {
    durationSec: round1(durationSec),
    sampleRate,
    channels: numCh,
    integratedLufs: intRounded,
    shortTermMaxLufs: round1(shortTermMaxLufs),
    truePeakDbtp: tpRounded,
    crestDynamicRangeDb: round1(crestDynamicRangeDb),
    penalties: computeStreamingPenalties(intRounded, tpRounded),
  };
}

// ---------------------------------------------------------------------------
// 3. 1024-Point Radix-2 Hann FFT Fake-Lossless & AI Harshness Spectral Audit
// ---------------------------------------------------------------------------

function fftRadix2(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * curRe - im[i + j + half] * curIm;
        const vIm = re[i + j + half] * curIm + im[i + j + half] * curRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

export function analyzeSpectralForensics(channels, sampleRate) {
  const fftSize = 1024;
  const halfBins = fftSize >> 1;
  const mono = new Float32Array(channels[0]?.length ?? 0);
  const numCh = Math.max(1, channels.length);
  for (let c = 0; c < numCh; c++) {
    const arr = channels[c];
    for (let i = 0; i < mono.length; i++) mono[i] += arr[i] / numCh;
  }

  const hann = new Float32Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (fftSize - 1)));
  }

  const avgPower = new Float64Array(halfBins);
  const maxFrames = 240;
  const step = Math.max(fftSize, Math.floor(Math.max(0, mono.length - fftSize) / maxFrames));
  let frames = 0;
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);

  for (let start = 0; start + fftSize <= mono.length; start += step) {
    for (let i = 0; i < fftSize; i++) {
      re[i] = mono[start + i] * hann[i];
      im[i] = 0;
    }
    fftRadix2(re, im);
    for (let b = 1; b < halfBins; b++) {
      avgPower[b] += re[b] * re[b] + im[b] * im[b];
    }
    frames++;
  }

  if (frames === 0) {
    return {
      nyquistKhz: round1(sampleRate / 2000),
      effectiveCutoffKhz: 0,
      verdict: 'empty_or_too_short',
      isFakeLosslessSuspect: false,
      aiHarshnessBandRatioDb: 0,
      isAiHarshnessSuspect: false,
    };
  }

  let totalEnergy = 0;
  for (let b = 1; b < halfBins; b++) totalEnergy += avgPower[b];

  let cum = 0;
  let cutoffBin = halfBins - 1;
  for (let b = 1; b < halfBins; b++) {
    cum += avgPower[b];
    if (cum >= totalEnergy * 0.995) {
      cutoffBin = b;
      break;
    }
  }

  const binHz = sampleRate / fftSize;
  const effectiveCutoffKhz = round1((cutoffBin * binHz) / 1000);
  const nyquistKhz = round1(sampleRate / 2000);

  // Compare 3.8–7.2 kHz vocoder harsh zone vs 1.0–3.5 kHz warm mid reference
  let midSum = 1e-12, midCount = 0;
  let harshSum = 1e-12, harshCount = 0;
  for (let b = 1; b < halfBins; b++) {
    const hz = b * binHz;
    if (hz >= 1000 && hz <= 3500) {
      midSum += avgPower[b];
      midCount++;
    } else if (hz >= 3800 && hz <= 7200) {
      harshSum += avgPower[b];
      harshCount++;
    }
  }
  const midMean = midSum / Math.max(1, midCount);
  const harshMean = harshSum / Math.max(1, harshCount);
  const aiHarshnessBandRatioDb = round1(10 * Math.log10(harshMean / midMean));

  const isFakeLosslessSuspect = sampleRate >= 44100 && effectiveCutoffKhz > 0 && effectiveCutoffKhz <= 16.6;
  const isAiHarshnessSuspect = aiHarshnessBandRatioDb >= -2.5;

  let verdict = 'true_full_bandwidth';
  if (isFakeLosslessSuspect) {
    verdict = 'fake_lossless_mp3_transcode_cutoff';
  } else if (sampleRate >= 44100 && effectiveCutoffKhz <= 19.6) {
    verdict = 'lossy_320kbps_or_rolled_off_shelf';
  }

  return {
    nyquistKhz,
    effectiveCutoffKhz,
    verdict,
    isFakeLosslessSuspect,
    aiHarshnessBandRatioDb,
    isAiHarshnessSuspect,
  };
}

// ---------------------------------------------------------------------------
// 4. MCP Tools & JSON-RPC 2.0 Stdio Server (Supports both Content-Length & NDJSON)
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: 'audit_audio_loudness',
    description:
      'Measure local WAV/audio file ITU-R BS.1770-4 Integrated LUFS, 3s Short-Term Max LUFS, 4x True Peak (dBTP), Dynamic Range, and exact Spotify (-14), YouTube (-14), Apple Music (-16), and Podcast (-16) loudness penalties.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: 'Path to a local .wav file (or MP3/FLAC/M4A when ffmpeg is installed locally).',
        },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'detect_fake_lossless_and_ai_harshness',
    description:
      'Run 1024-point Hann FFT spectral forensics on a local audio file to detect 16 kHz fake-lossless MP3 transcode brickwalls and 3.8-7.2 kHz AI vocoder metallic harshness.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: 'Path to a local .wav or audio file to inspect.',
        },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'calculate_streaming_penalty',
    description:
      'Zero-file loudness calculator: given Integrated LUFS and True Peak dBTP, compute exact playback gain changes and compliance pass/fail across Spotify, YouTube, Apple Music, and Podcasts.',
    inputSchema: {
      type: 'object',
      properties: {
        integrated_lufs: {
          type: 'number',
          description: 'Measured Integrated Loudness in LUFS (e.g. -9.2 or -18.5).',
        },
        true_peak_dbtp: {
          type: 'number',
          description: 'Measured True Peak in dBTP (default -1.0).',
        },
      },
      required: ['integrated_lufs'],
    },
  },
  {
    name: 'recommend_mastering_chain',
    description:
      'Recommend concrete EQ, de-harshing, compression, and True Peak limiter targets for music streaming, AI-generated songs, EDM/Club, or spoken-word podcasts.',
    inputSchema: {
      type: 'object',
      properties: {
        use_case: {
          type: 'string',
          enum: ['streaming_music', 'ai_song_deharsh', 'podcast_spoken_word', 'club_edm', 'fake_lossless_restore'],
          description: 'Target mastering or restoration scenario.',
        },
      },
      required: ['use_case'],
    },
  },
];

function executeTool(name, args = {}) {
  if (name === 'audit_audio_loudness') {
    const decoded = loadAudioFile(String(args.file_path || ''));
    const report = analyzeLoudness(decoded.channels, decoded.sampleRate);
    return {
      ...report,
      bitsPerSample: decoded.bitsPerSample,
      interactiveBrowserMeterUrl: taggedStudioUrl('loudness-penalty'),
    };
  }
  if (name === 'detect_fake_lossless_and_ai_harshness') {
    const decoded = loadAudioFile(String(args.file_path || ''));
    const spec = analyzeSpectralForensics(decoded.channels, decoded.sampleRate);
    const lufs = analyzeLoudness(decoded.channels, decoded.sampleRate);
    return {
      ...spec,
      integratedLufs: lufs.integratedLufs,
      truePeakDbtp: lufs.truePeakDbtp,
      recommendedStudioToolUrl: spec.isFakeLosslessSuspect
        ? taggedStudioUrl('ai-audio-restoration')
        : spec.isAiHarshnessSuspect
          ? taggedStudioUrl('suno-mastering')
          : taggedStudioUrl('audio-spectrogram'),
    };
  }
  if (name === 'calculate_streaming_penalty') {
    const lufs = Number(args.integrated_lufs);
    const tp = args.true_peak_dbtp !== undefined ? Number(args.true_peak_dbtp) : -1.0;
    return {
      inputIntegratedLufs: lufs,
      inputTruePeakDbtp: tp,
      ...computeStreamingPenalties(lufs, tp),
      interactiveSimulatorUrl: taggedStudioUrl('loudness-penalty'),
    };
  }
  if (name === 'recommend_mastering_chain') {
    const chains = {
      streaming_music: {
        targetLufs: -14.0,
        truePeakCeilingDbtp: -1.0,
        chain: 'M/S Sub-Bass Mono (<110 Hz) -> -1.8 dB 260 Hz Mud Cut -> 2.2:1 Glue Comp -> +1.6 dB 12 kHz Silk Shelf -> 2-Pass ITU-R BS.1770-4 True Peak Limiter',
        studioUrl: taggedStudioUrl(''),
      },
      ai_song_deharsh: {
        targetLufs: -14.0,
        truePeakCeilingDbtp: -1.0,
        chain: 'Dynamic -4.2 dB Surgical Notch at 3.8-7.2 kHz (vocoder ringing) -> -2.8 dB 260 Hz Mud Cut -> <110 Hz Sub Mono -> Harmonic Air Reconstruction -> 24-Bit / 48 kHz PCM WAV',
        studioUrl: taggedStudioUrl('suno-mastering'),
      },
      podcast_spoken_word: {
        targetLufs: -16.0,
        truePeakCeilingDbtp: -1.5,
        chain: 'Neural Late-Reflection De-Reverb -> 80 Hz High-Pass -> -3.0 dB Boxiness Cut -> 3.0:1 Broadcast Leveler -> -16.0 LUFS / -1.5 dBTP Stereo',
        studioUrl: taggedStudioUrl('remove-reverb-from-audio'),
      },
      club_edm: {
        targetLufs: -9.5,
        truePeakCeilingDbtp: -0.8,
        chain: 'Tight <120 Hz Mono Sub Anchor -> -2.2 dB Low-Mid Cleanup -> 3.4:1 Punch Bus Comp -> -9.5 LUFS Club Limiter',
        studioUrl: taggedStudioUrl(''),
      },
      fake_lossless_restore: {
        targetLufs: -14.0,
        truePeakCeilingDbtp: -1.0,
        chain: 'Phase-Coherent >15.8 kHz Harmonic Bandwidth Extension -> De-Harshing -> 24-Bit / 48 kHz WAV Export',
        studioUrl: taggedStudioUrl('ai-audio-restoration'),
      },
    };
    return chains[args.use_case] || chains.streaming_music;
  }
  throw new Error(`Unknown MCP tool: ${name}`);
}

function handleJsonRpc(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return null; // notification

  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: { name: 'wavpolish-mcp', version: PKG_VERSION },
        },
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }
    if (method === 'tools/call') {
      const out = executeTool(params?.name, params?.arguments || {});
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
        },
      };
    }
    if (method === 'resources/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resources: [
            {
              uri: 'wavpolish://standards/streaming-loudness-targets',
              name: 'Streaming & Podcast Loudness Delivery Matrix (ITU-R BS.1770-4)',
              mimeType: 'application/json',
            },
          ],
        },
      };
    }
    if (method === 'resources/read') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri: params?.uri || 'wavpolish://standards/streaming-loudness-targets',
              mimeType: 'application/json',
              text: JSON.stringify(
                {
                  spotify_youtube_tidal: { integratedLufs: -14.0, maxTruePeakDbtp: -1.0 },
                  apple_music: { integratedLufs: -16.0, maxTruePeakDbtp: -1.0 },
                  apple_spotify_podcasts: { integratedLufs: -16.0, maxTruePeakDbtp: -1.5 },
                  club_dj_soundcloud: { integratedLufs: -9.5, maxTruePeakDbtp: -0.8 },
                  referenceUrl: taggedStudioUrl('loudness-penalty'),
                },
                null,
                2,
              ),
            },
          ],
        },
      };
    }
    if (method === 'prompts/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          prompts: [
            {
              name: 'audit-release-master',
              description: 'Audit a WAV file for streaming loudness penalties, True Peak clipping, and fake-lossless MP3 cutoffs before release.',
              arguments: [{ name: 'file_path', description: 'Local path to WAV/audio file', required: true }],
            },
          ],
        },
      };
    }
    if (method === 'prompts/get') {
      const fp = params?.arguments?.file_path || './master.wav';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Please call audit_audio_loudness and detect_fake_lossless_and_ai_harshness on "${fp}", then summarize whether it passes Spotify (-14 LUFS / -1.0 dBTP) and whether it is genuine lossless audio.`,
              },
            },
          ],
        },
      };
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        content: [{ type: 'text', text: String(err?.message || err) }],
      },
    };
  }
}

function startMcpStdio() {
  let buffer = Buffer.alloc(0);
  let useContentLength = false;

  function send(resp) {
    if (!resp) return;
    const json = JSON.stringify(resp);
    if (useContentLength) {
      process.stdout.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length > 0) {
      const headerMatch = /^Content-Length:\s*(\d+)\r?\n\r?\n/i.exec(buffer.toString('utf8', 0, Math.min(buffer.length, 128)));
      if (headerMatch) {
        useContentLength = true;
        const headerBytes = Buffer.byteLength(headerMatch[0], 'utf8');
        const bodyBytes = Number(headerMatch[1]);
        if (buffer.length < headerBytes + bodyBytes) break;
        const rawJson = buffer.subarray(headerBytes, headerBytes + bodyBytes).toString('utf8');
        buffer = buffer.subarray(headerBytes + bodyBytes);
        try {
          send(handleJsonRpc(JSON.parse(rawJson)));
        } catch {}
        continue;
      }
      const nl = buffer.indexOf(0x0a);
      if (nl === -1) break;
      const line = buffer.subarray(0, nl).toString('utf8').trim();
      buffer = buffer.subarray(nl + 1);
      if (!line) continue;
      try {
        send(handleJsonRpc(JSON.parse(line)));
      } catch {}
    }
  });
}

// ---------------------------------------------------------------------------
// 5. CLI Entrypoint (`wavpolish-mcp audit <file.wav>` vs MCP stdio server)
// ---------------------------------------------------------------------------

const cliArgs = process.argv.slice(2);
if (cliArgs[0] === '--help' || cliArgs[0] === '-h') {
  console.log(`wavpolish-mcp v${PKG_VERSION} — Offline Audio LUFS & Fake-Lossless Forensics CLI + MCP Server

Usage:
  wavpolish-mcp                          Start Model Context Protocol (MCP) stdio server
  wavpolish-mcp audit <file.wav>         Run local ITU-R BS.1770-4 LUFS, True Peak & 16kHz FFT audit
  wavpolish-mcp penalty <lufs> [dbtp]    Compute Spotify / YouTube / Apple / Podcast dB adjustments

Web Studio (0 upload browser meter): ${taggedStudioUrl('loudness-penalty')}`);
  process.exit(0);
} else if (cliArgs[0] === 'audit' && cliArgs[1]) {
  const decoded = loadAudioFile(cliArgs[1]);
  const loudness = analyzeLoudness(decoded.channels, decoded.sampleRate);
  const spectral = analyzeSpectralForensics(decoded.channels, decoded.sampleRate);
  console.log(JSON.stringify({ file: resolve(cliArgs[1]), loudness, spectral }, null, 2));
  process.exit(0);
} else if (cliArgs[0] === 'penalty' && cliArgs[1] !== undefined) {
  const lufs = Number(cliArgs[1]);
  const tp = cliArgs[2] !== undefined ? Number(cliArgs[2]) : -1.0;
  console.log(JSON.stringify(computeStreamingPenalties(lufs, tp), null, 2));
  process.exit(0);
} else if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('wavpolish-mcp')) {
  startMcpStdio();
}
