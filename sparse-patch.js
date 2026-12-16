// GPatch v3 stores byte ranges grouped by 2048-byte sectors.
const GP_SECTOR = 2048;
const GP_BLOCK = 256 * 1024;

async function readGPHeader(file) {
  const head = new DataView(await file.slice(0, 8).arrayBuffer());
  const metaEnd = 8 + head.getUint32(4, true);
  if (metaEnd + 4 > file.size) throw new Error('Cabeçalho GPatch incompleto.');
  const meta = JSON.parse(await file.slice(8, metaEnd).text());
  const flag = head.getUint8(3);
  if (flag > 1) throw new Error('Compressão GPatch desconhecida.');
  const sizeField = new DataView(await file.slice(metaEnd, metaEnd + 4).arrayBuffer()).getUint32(0, true);
  // Older raw patches exist both with and without the uncompressed-length field.
  const hasSize = flag === 1 || (sizeField >= 4 && sizeField === file.size - metaEnd - 4);
  return { meta, compressed: flag === 1, payload: file.slice(metaEnd + (hasSize ? 4 : 0)) };
}

async function applySparsePatch(orig, header, progress) {
  let stream = header.payload.stream();
  if (header.compressed) {
    if (typeof DecompressionStream === 'undefined') throw new Error('Atualize o navegador para abrir este GPatch comprimido.');
    // A small compressed chunk can expand by more than a thousand times.
    const split = new TransformStream({
      transform(bytes, controller) {
        for (let i = 0; i < bytes.length; i += 8192) controller.enqueue(bytes.subarray(i, i + 8192));
      }
    });
    stream = stream.pipeThrough(split).pipeThrough(new DecompressionStream('deflate'));
  }
  const reader = stream.getReader();
  let chunk = new Uint8Array(0);
  let cursor = 0;
  async function take(size) {
    if (size <= chunk.length - cursor) {
      cursor += size;
      return chunk.subarray(cursor - size, cursor);
    }
    const bytes = new Uint8Array(size);
    let filled = 0;
    while (filled < size) {
      if (cursor === chunk.length) {
        const next = await reader.read();
        if (next.done) throw new Error('Dados do GPatch incompletos.');
        chunk = next.value;
        cursor = 0;
      }
      const n = Math.min(size - filled, chunk.length - cursor);
      bytes.set(chunk.subarray(cursor, cursor + n), filled);
      cursor += n;
      filled += n;
    }
    return bytes;
  }
  const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const blocks = new Map();
  let blockStart = -1;
  let original, edited;
  let first, last;
  async function finishBlock() {
    if (!edited) return;
    const written = new Blob([edited.subarray(first, last)]);
    // Wait for the browser to accept this block before producing another.
    await written.slice(0, 1).arrayBuffer();
    const previous = blocks.get(blockStart) || orig.slice(blockStart, blockStart + GP_BLOCK);
    const gap = Math.max(0, first - previous.size);
    blocks.set(blockStart, new Blob([previous.slice(0, first), new Uint8Array(gap), written, previous.slice(last)]));
  }
  let maxEnd = orig.size;
  const target = header.meta.modifiedSize;
  if (target != null && (!Number.isSafeInteger(target) || target < 0)) throw new Error('Tamanho da ISO inválido.');
  let count;
  try {
    count = view(await take(4)).getUint32(0, true);
    for (let i = 0; i < count; i++) {
      const record = view(await take(6));
      const pos = record.getUint32(0, true) * GP_SECTOR;
      if (target != null && pos >= target) throw new Error('Setor fora da ISO de destino.');
      const start = Math.floor(pos / GP_BLOCK) * GP_BLOCK;
      if (blockStart !== start) {
        await finishBlock();
        blockStart = start;
        original = new Uint8Array(await orig.slice(start, start + GP_BLOCK).arrayBuffer());
        edited = new Uint8Array(GP_BLOCK);
        const previous = blocks.get(start);
        edited.set(previous ? new Uint8Array(await previous.arrayBuffer()) : original);
        first = GP_BLOCK;
        last = 0;
      }
      const offset = pos - start;
      first = Math.min(first, offset);
      last = Math.max(last, offset + GP_SECTOR);
      // Repeated sector records replace the previous record in older patches.
      edited.fill(0, offset, offset + GP_SECTOR);
      edited.set(original.subarray(offset, offset + GP_SECTOR), offset);
      const runs = record.getUint16(4, true);
      for (let r = 0; r < runs; r++) {
        const run = view(await take(4));
        const from = run.getUint16(0, true), len = run.getUint16(2, true);
        if (from + len > GP_SECTOR) throw new Error('Delta fora do setor.');
        edited.set(await take(len), offset + from);
      }
      maxEnd = Math.max(maxEnd, pos + GP_SECTOR);
      if (i % 512 === 0) progress(i, count);
    }
    if (cursor < chunk.length || !(await reader.read()).done) throw new Error('Dados excedentes no GPatch.');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  await finishBlock();

  const size = target ?? maxEnd;
  let base = orig;
  if (size > orig.size) {
    let zeros = new Blob([new Uint8Array(GP_BLOCK)]);
    while (zeros.size < size - orig.size) zeros = new Blob([zeros, zeros]);
    base = new Blob([orig, zeros.slice(0, size - orig.size)]);
  }
  const parts = [];
  let end = 0;
  for (const start of Array.from(blocks.keys()).sort((a, b) => a - b)) {
    if (end < start) parts.push(base.slice(end, start));
    const block = blocks.get(start).slice(0, size - start);
    parts.push(block);
    end = start + block.size;
  }
  if (end < size) parts.push(base.slice(end, size));
  return { blob: new Blob(parts, { type: 'application/octet-stream' }), numSectors: count };
}

function encodeSectorBatch(entries) {
  let length = 0;
  for (const { runs } of entries) {
    length += 6;
    for (const run of runs) length += 4 + run.l;
  }
  const bytes = new Uint8Array(length);
  const view = new DataView(bytes.buffer);
  let pos = 0;
  for (const { idx, runs } of entries) {
    view.setUint32(pos, idx, true);
    view.setUint16(pos + 4, runs.length, true);
    pos += 6;
    for (const run of runs) {
      view.setUint16(pos, run.o, true);
      view.setUint16(pos + 2, run.l, true);
      pos += 4;
      bytes.set(run.d, pos);
      pos += run.l;
    }
  }
  return new Blob([bytes]);
}
