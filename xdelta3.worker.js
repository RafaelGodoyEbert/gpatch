import createXdelta3Module from './xdelta3.js';

const bufferSize = 1024 * 1024;
const cacheSize = 4;

let mod = undefined;
const state = {
  sourceFile: undefined,
  patchFile: undefined,
  errorMessage: undefined,
};

const reader = new FileReaderSync();

function readSource(buffer, offset, size) {
  return readFile(state.sourceFile, buffer, Number(offset), size);
}

let lastReportTime = 0;
function readPatch(buffer, offset, size) {
  const now = Date.now();
  if (now - lastReportTime > 100) {
    lastReportTime = now;
    const offNum = Number(offset);
    const pct = state.patchFile.size > 0 ? Math.min(99, Math.round((offNum / state.patchFile.size) * 100)) : 0;
    postMessage({ type: 'progress', pct, current: offNum, total: state.patchFile.size });
  }
  return readFile(state.patchFile, buffer, Number(offset), size);
}

function readFile(file, buffer, offset, size) {
  const end = Math.min(file.size, offset + size);
  if (offset >= file.size) return 0;
  const blob = file.slice(offset, end);
  const read = end - offset;
  const data = reader.readAsArrayBuffer(blob);
  mod.HEAP8.set(new Uint8Array(data), buffer);
  return read;
}

const outputParts = [];
const staging = new Uint8Array(1024 * 1024);
let used = 0;

function outputFile(buffer, size) {
  const bytes = new Uint8Array(mod.HEAP8.buffer, buffer, size);
  let pos = 0;
  while (pos < size) {
    const n = Math.min(size - pos, staging.length - used);
    staging.set(bytes.subarray(pos, pos + n), used);
    pos += n;
    used += n;
    if (used === staging.length) {
      const part = new Blob([staging]);
      // Let the browser finish backing this Blob before producing another MiB.
      reader.readAsArrayBuffer(part.slice(0, 1));
      outputParts.push(part);
      used = 0;
    }
  }
}

function reportError(buffer) {
  state.errorMessage = mod.UTF8ToString(buffer);
}

onmessage = async function (event) {
  if (!event.data) return;
  const { command, sourceFile, patchFile, disableChecksum, wasmBinary } = event.data;
  if (command !== 'start') return;

  state.sourceFile = sourceFile;
  state.patchFile = patchFile;
  state.errorMessage = undefined;

  try {
    const opts = {};
    if (wasmBinary) {
      opts.wasmBinary = wasmBinary;
    }
    opts.locateFile = (path) => path;

    mod = await createXdelta3Module(opts);
    mod.readPatch = readPatch;
    mod.readSource = readSource;
    mod.outputFile = outputFile;
    mod.reportError = reportError;

    const noVer = disableChecksum ? 'true' : 'false';
    const result = mod.callMain([bufferSize.toString(), cacheSize.toString(), noVer]);
    if (result !== 0) {
      postMessage({ type: 'done', error: true, errorCode: result, errorMessage: state.errorMessage || 'Código de erro xdelta: ' + result });
    } else {
      if (used) outputParts.push(new Blob([staging.subarray(0, used)]));
      const blob = new Blob(outputParts, { type: 'application/octet-stream' });
      postMessage({ type: 'done', error: false, blob });
    }
  } catch (err) {
    postMessage({ type: 'done', error: true, errorMessage: err.message || String(err) });
  } finally {
    mod = undefined;
    outputParts.length = 0;
    used = 0;
  }
};
