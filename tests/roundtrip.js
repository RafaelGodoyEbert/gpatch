// Load this script in the GPatch page, then run await runPatchChecks().
async function runPatchChecks() {
  const MiB = 1024 * 1024;
  const zero = new Blob([new Uint8Array(MiB)]);
  const pattern = Uint8Array.from({ length: MiB }, (_, i) => (i % 2) * 205);
  const block = new Blob([pattern]);
  const source = new File(Array(64).fill(zero), 'original.iso');
  const modified = new File([...Array(64).fill(block), 'tail'], 'modified.iso');
  const results = [];
  async function roundtrip(mode, original, expected) {
    await loadFile('createOrig', { files: [original] });
    await loadFile('createMod', { files: [expected] });
    setCreateMode(mode);
    await runCreate();
    if (!currentDownloadBlob) throw Error(document.getElementById('createResult').textContent);
    const patch = new File([currentDownloadBlob], currentDownloadName);
    await loadFile('applyISO', { files: [original] });
    await loadFile('applyPatch', { files: [patch] });
    await runApply();
    const output = currentDownloadBlob;
    if (!output) throw Error(document.getElementById('applyResult').textContent);
    if (output.size !== expected.size) throw Error(mode + ': tamanho incorreto ' + output.size);
    for (let i = 0; i < output.size; i += MiB) {
      const a = new Uint8Array(await output.slice(i, i + MiB).arrayBuffer());
      const b = new Uint8Array(await expected.slice(i, i + MiB).arrayBuffer());
      if (!a.every((v, j) => v === b[j])) throw Error(mode + ': divergência no bloco ' + i);
    }
    results.push({ mode, size: output.size, patch: patch.size });
  }
  await roundtrip('binary', source, modified);
  await roundtrip('xdelta', source, modified);
  const short = new File([modified.slice(0, MiB + 3)], 'short.iso');
  await roundtrip('binary', modified, short);
  const compression = window.CompressionStream;
  try {
    window.CompressionStream = undefined;
    await roundtrip('binary', short, new File([short, 'extra'], 'long.iso'));
  } finally {
    window.CompressionStream = compression;
  }

  // A minimal ISO 9660 volume with one multi-megabyte changed file.
  const prefix = new Uint8Array(20 * 2048);
  const view = new DataView(prefix.buffer);
  const pvd = 16 * 2048, dir = 18 * 2048;
  prefix.set([1, 67, 68, 48, 48, 49], pvd);
  view.setUint32(pvd + 158, 18, true);
  view.setUint32(pvd + 166, 2048, true);
  prefix[dir] = 40;
  view.setUint32(dir + 2, 20, true);
  view.setUint32(dir + 10, 4 * MiB, true);
  prefix[dir + 32] = 5;
  prefix.set(new TextEncoder().encode('A.BIN'), dir + 33);
  await roundtrip('auto', new File([prefix, ...Array(4).fill(zero)], 'a.iso'),
    new File([prefix, ...Array(4).fill(block)], 'b.iso'));

  // Legacy raw GPatch with a length field and sectors in reverse order.
  const image = new File(Array(2049).fill(zero), 'large.iso');
  const meta = new TextEncoder().encode(JSON.stringify({ modifiedSize: image.size }));
  const head = new Uint8Array(12 + meta.length);
  head.set([0x47, 0x50, 3, 0]);
  const dv = new DataView(head.buffer);
  dv.setUint32(4, meta.length, true);
  head.set(meta, 8);
  const records = new Uint8Array(4 + 11 * 2);
  const fields = new DataView(records.buffer);
  fields.setUint32(0, 2, true);
  [image.size / 2048 - 1, 0].forEach((sector, i) => {
    const pos = 4 + 11 * i;
    fields.setUint32(pos, sector, true);
    fields.setUint16(pos + 4, 1, true);
    fields.setUint16(pos + 6, 2047, true);
    fields.setUint16(pos + 8, 1, true);
    records[pos + 10] = 99;
  });
  dv.setUint32(8 + meta.length, records.length, true);
  const patch = new File([head, records], 'old-raw.gpatch');
  await loadFile('applyISO', { files: [image] });
  await loadFile('applyPatch', { files: [patch] });
  await runApply();
  const out = currentDownloadBlob;
  if (out?.size !== image.size) throw Error('Large ISO size');
  for (const [at, value] of [[2047, 99], [2 ** 31, 0], [out.size - 1, 99]]) {
    if (new Uint8Array(await out.slice(at, at + 1).arrayBuffer())[0] !== value) throw Error('Large ISO at ' + at);
  }
  results.push({ mode: 'legacy raw, sampled', size: out.size });
  return results;
}
