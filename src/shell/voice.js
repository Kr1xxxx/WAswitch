// 语音转文字前的解码：主进程把下载好的客户语音（OGG/Opus）发过来，这里解码成 16 kHz 单声道 16 位再还回去。
// 主进程没有 Opus 解码器，Chromium 自带，不加依赖。音频只在内存里。
(function () {
  const RATE = 16000;
  const MAX_S = 301; // 只转前 5 分钟（见 floatcore.js 的 VOICE_MAX_S），多留 1 秒
  const MAX_CHANNELS = 2;
  const MAX_PAGES = 50000;
  const MAX_ZERO_PAGES = 4096; // 防 0-granule 空包炸弹拖垮扫描

  // 解码前校验 OGG/OpusHead 的声道数（<= 2）、页结构与空包炸弹；
  // 超过 MAX_S（如 >5 分钟语音）不拒收，改为在首次达到 MAX_S 的完整 OGG 页末尾记录 cutOffset 截断，
  // 既防超长包全量展开 OOM，又保留“只转前 5 分钟”能力。
  function inspectOggOpus(bytes, { maxSeconds = MAX_S, maxChannels = MAX_CHANNELS, maxZeroPages = MAX_ZERO_PAGES } = {}) {
    const u = bytes instanceof Uint8Array
      ? bytes
      : ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null;
    if (!u || u.byteLength < 27) return { ok: false, reason: 'too_short' };
    if (u[0] !== 0x4f || u[1] !== 0x67 || u[2] !== 0x67 || u[3] !== 0x53) return { ok: false, reason: 'not_ogg' };
    const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
    let pos = 0;
    let pages = 0;
    let zeroPages = 0;
    let foundOpus = false;
    let channels = 0;
    let preSkip = 0;
    let maxGranule = 0n;
    let seconds = 0;
    let cutOffset = u.byteLength;
    let truncated = false;
    while (pos < u.byteLength && pages < MAX_PAGES) {
      if (pos + 27 > u.byteLength) return { ok: false, reason: 'truncated_header' };
      if (u[pos] !== 0x4f || u[pos + 1] !== 0x67 || u[pos + 2] !== 0x67 || u[pos + 3] !== 0x53) {
        return { ok: false, reason: 'bad_magic' };
      }
      const segCount = u[pos + 26];
      const headerLen = 27 + segCount;
      if (pos + headerLen > u.byteLength) return { ok: false, reason: 'truncated_segments' };
      let dataLen = 0;
      for (let i = 0; i < segCount; i += 1) dataLen += u[pos + 27 + i];
      const payloadStart = pos + headerLen;
      const nextPos = payloadStart + dataLen;
      if (nextPos > u.byteLength) return { ok: false, reason: 'truncated_payload' };

      const granule = dv.getBigInt64(pos + 6, true);
      if (granule < -1n) return { ok: false, reason: 'bad_granule' };
      if (granule > maxGranule) {
        maxGranule = granule;
        zeroPages = 0;
      } else {
        zeroPages += 1;
        if (zeroPages > maxZeroPages) return { ok: false, reason: 'too_many_empty_pages' };
      }

      if (!foundOpus && dataLen >= 19
        && u[payloadStart] === 0x4f && u[payloadStart + 1] === 0x70 && u[payloadStart + 2] === 0x75 && u[payloadStart + 3] === 0x73
        && u[payloadStart + 4] === 0x48 && u[payloadStart + 5] === 0x65 && u[payloadStart + 6] === 0x61 && u[payloadStart + 7] === 0x64) {
        foundOpus = true;
        channels = u[payloadStart + 9];
        preSkip = dv.getUint16(payloadStart + 10, true);
        if (channels < 1 || channels > maxChannels) return { ok: false, reason: 'bad_channels', channels };
      }
      pos = nextPos;
      pages += 1;
      if (foundOpus && maxGranule > 0n) {
        const samples = maxGranule > BigInt(preSkip) ? maxGranule - BigInt(preSkip) : 0n;
        seconds = Number(samples) / 48000;
        if (!Number.isFinite(seconds)) return { ok: false, reason: 'bad_granule' };
        if (seconds >= maxSeconds) {
          cutOffset = nextPos;
          truncated = nextPos < u.byteLength;
          break;
        }
      }
    }
    if (!truncated && pos !== u.byteLength) return { ok: false, reason: 'too_many_pages' };
    return { ok: true, channels, seconds, cutOffset, truncated };
  }

  window.VoiceDecode = { inspectOggOpus };

  async function decode(bytes) {
    const u = bytes instanceof Uint8Array
      ? bytes
      : ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
    let slice = u;
    if (u.byteLength >= 4 && u[0] === 0x4f && u[1] === 0x67 && u[2] === 0x67 && u[3] === 0x53) {
      const check = inspectOggOpus(u);
      if (!check.ok) throw new Error(check.reason || 'bad_ogg');
      if (Number.isInteger(check.cutOffset) && check.cutOffset > 0 && check.cutOffset < u.byteLength) {
        slice = u.subarray(0, check.cutOffset);
      }
    }
    const ab = slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
    // 解码时自动重采样成这个环境的采样率（16 kHz）
    const buf = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(ab);
    const n = Math.min(buf.length, MAX_S * RATE);
    const pcm = new Int16Array(n);
    const chs = [];
    for (let c = 0; c < buf.numberOfChannels; c += 1) chs.push(buf.getChannelData(c));
    // 5 分钟的语音一次转完要 80 毫秒左右：每 4 秒音频让出一下，界面不卡
    const STEP = RATE * 4;
    for (let at = 0; at < n; at += STEP) {
      if (at) await new Promise((r) => setTimeout(r, 0));
      const end = Math.min(n, at + STEP);
      for (let i = at; i < end; i += 1) {
        let v = 0;
        for (const ch of chs) v += ch[i];
        v /= chs.length || 1;
        pcm[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
      }
    }
    return pcm;
  }
  if (!window.wa || !window.wa.onVoiceDecode) return;
  window.wa.onVoiceDecode(async ({ n, bytes } = {}) => {
    try { window.wa.voiceDecoded(n, { pcm: await decode(bytes) }); } catch { window.wa.voiceDecoded(n, { error: true }); }
  });
}());
