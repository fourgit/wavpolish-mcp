import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  analyzeLoudness,
  analyzeSpectralForensics,
  computeStreamingPenalties,
  decodeWavBuffer,
} from '../bin/wavpolish-mcp.mjs';

function buildStereoSineWav(freqHz, ampLinear, sampleRate = 48000, durationSec = 1.5) {
  const frames = Math.floor(sampleRate * durationSec);
  const numChannels = 2;
  const bytesPerSample = 2;
  const dataSize = frames * numChannels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * numChannels * bytesPerSample, 28);
  buf.writeUInt16LE(numChannels * bytesPerSample, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  let ptr = 44;
  for (let i = 0; i < frames; i++) {
    const val = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * ampLinear;
    const s16 = Math.max(-32768, Math.min(32767, Math.round(val * 32767)));
    buf.writeInt16LE(s16, ptr);
    buf.writeInt16LE(s16, ptr + 2);
    ptr += 4;
  }
  return buf;
}

test('ITU-R BS.1770-4 vector: full-scale 997 Hz stereo WAV decodes cleanly and reads ~0.0 LUFS / 0.0 dBTP', () => {
  const wav = buildStereoSineWav(997, 1.0, 48000, 1.5);
  const decoded = decodeWavBuffer(wav);
  const res = analyzeLoudness(decoded.channels, decoded.sampleRate);
  assert.ok(Math.abs(res.integratedLufs - 0.0) <= 0.2, `Expected ~0.0 LUFS, got ${res.integratedLufs}`);
  assert.ok(Math.abs(res.truePeakDbtp - 0.0) <= 0.2, `Expected ~0.0 dBTP, got ${res.truePeakDbtp}`);
  assert.equal(res.penalties.spotifyNormalDb, -14.0);
});

test('Spectral FFT detector flags 15 kHz cutoff as fake_lossless_mp3_transcode_cutoff vs 21 kHz full bandwidth', () => {
  const fakeWav = decodeWavBuffer(buildStereoSineWav(12000, 0.5, 48000, 1.0));
  const fakeSpec = analyzeSpectralForensics(fakeWav.channels, fakeWav.sampleRate);
  assert.equal(fakeSpec.isFakeLosslessSuspect, true);
  assert.equal(fakeSpec.verdict, 'fake_lossless_mp3_transcode_cutoff');

  const hiWav = decodeWavBuffer(buildStereoSineWav(20500, 0.5, 48000, 1.0));
  const hiSpec = analyzeSpectralForensics(hiWav.channels, hiWav.sampleRate);
  assert.equal(hiSpec.isFakeLosslessSuspect, false);
  assert.equal(hiSpec.verdict, 'true_full_bandwidth');
});

test('MCP JSON-RPC stdio server responds to initialize, tools/list, and tools/call audit_audio_loudness', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'wp-mcp-'));
  const wavPath = join(tmp, 'sample.wav');
  writeFileSync(wavPath, buildStereoSineWav(997, 0.25, 48000, 1.2));

  const binPath = resolve('packages/wavpolish-mcp/bin/wavpolish-mcp.mjs');
  const child = spawn(process.execPath, [binPath], { stdio: ['pipe', 'pipe', 'pipe'] });

  const responses = [];
  await new Promise((resolveDone, rejectDone) => {
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const ln of lines) {
        if (ln.trim()) responses.push(JSON.parse(ln));
      }
      if (responses.length >= 3) {
        child.kill();
        resolveDone();
      }
    });
    child.on('error', rejectDone);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'audit_audio_loudness', arguments: { file_path: wavPath } },
      }) + '\n',
    );
  });

  rmSync(tmp, { recursive: true, force: true });
  assert.equal(responses[0].result.serverInfo.name, 'wavpolish-mcp');
  assert.equal(responses[1].result.tools.length, 4);
  const toolPayload = JSON.parse(responses[2].result.content[0].text);
  assert.equal(toolPayload.sampleRate, 48000);
  assert.ok(toolPayload.interactiveBrowserMeterUrl.includes('ref=github-mcp'));
});
