import { StbVorbis } from 'stb-vorbis';

function pcmWave({ channels: channelData, sampleRate }: ReturnType<typeof StbVorbis.decode>) {
  const channels = channelData.length;
  const samplesDecoded = channelData[0].length;
  const frameBytes = channels * 2;
  const dataBytes = samplesDecoded * frameBytes;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const bytes = new Uint8Array(buffer);
  const header = new DataView(buffer);
  const encoder = new TextEncoder();
  bytes.set(encoder.encode('RIFF'), 0);
  header.setUint32(4, 36 + dataBytes, true);
  bytes.set(encoder.encode('WAVEfmt '), 8);
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, channels, true);
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, sampleRate * frameBytes, true);
  header.setUint16(32, frameBytes, true);
  header.setUint16(34, 16, true);
  bytes.set(encoder.encode('data'), 36);
  header.setUint32(40, dataBytes, true);
  let offset = 44;
  for (let frame = 0; frame < samplesDecoded; frame++) {
    for (const channel of channelData) {
      const sample = Math.max(-1, Math.min(1, channel[frame]));
      header.setInt16(offset, Math.round(sample * 32767), true);
      offset += 2;
    }
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

export async function* decodeVorbis<Name extends string>(sources: ReadonlyMap<Name, string>, signal: AbortSignal) {
  await StbVorbis.ready;
  for (const [name, source] of sources) {
    if (signal.aborted) return;
    try {
      const response = await fetch(source, { signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const decoded = StbVorbis.decode(await response.arrayBuffer());
      yield { name, wave: pcmWave(decoded) };
    } catch (error) {
      if (signal.aborted) return;
      console.error(`Не удалось загрузить звук ${name}.`, error);
    }
  }
}
