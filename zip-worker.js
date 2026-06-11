const WORKER_SOURCE = "IG_BULK_ZIP_WORKER";

function sanitizePathPart(value) {
  return String(value || "instagram")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 80) || "instagram";
}

function asciiSlice(bytes, start, end) {
  return String.fromCharCode(...bytes.slice(start, end));
}

function contentTypeExtension(contentType, kind) {
  const normalized = String(contentType || "").split(";")[0].trim().toLowerCase();
  const map = {
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/avif": "avif",
    "video/mp4": "mp4",
    "video/quicktime": "mov"
  };

  if (map[normalized]) {
    return map[normalized];
  }

  if (normalized) {
    return kind === "video" ? "mp4" : "jpg";
  }

  return "";
}

function extensionForItem(item, contentType = "") {
  const fromType = contentTypeExtension(contentType, item.kind);
  if (fromType) {
    return fromType;
  }

  try {
    const pathname = new URL(item.url).pathname;
    const match = pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (match) {
      return match[1].toLowerCase();
    }
  } catch {
    // Use fallback below.
  }

  return item.kind === "video" ? "mp4" : "jpg";
}

function dateForItem(item) {
  const timestamp = Number(item.takenAt || 0);
  if (timestamp > 0) {
    return new Date(timestamp * 1000);
  }
  return new Date();
}

function buildZipEntryName(item, index, extension, useFlatFolder) {
  const owner = sanitizePathPart(item.owner);
  const mode = sanitizePathPart(item.mode || "post");
  const date = dateForItem(item).toISOString().slice(0, 10);
  const order = String(index + 1).padStart(4, "0");
  const highlight = item.highlightTitle ? `_${sanitizePathPart(item.highlightTitle)}` : "";
  const carousel = item.subIndex ? `_part${String(item.subIndex).padStart(2, "0")}` : "";

  if (useFlatFolder) {
    return `${order}_${owner}_${date}_${mode}${highlight}${carousel}_${item.kind}.${extension}`;
  }

  return `${owner}/${date}/${order}_${mode}${highlight}${carousel}_${item.kind}.${extension}`;
}

function buildZipFilename(items, owner) {
  const date = new Date().toISOString().slice(0, 10);
  const safeOwner = sanitizePathPart(owner || items[0]?.owner || "instagram");
  return `InstagramBulk_${safeOwner}_${date}.zip`;
}

function validateBytes(item, bytes, contentType) {
  if (!bytes.length) {
    return { ok: false, error: "boş dosya" };
  }

  if (/text\/html|application\/json/i.test(contentType || "")) {
    return { ok: false, error: `medya yerine ${contentType} döndü` };
  }

  if (item.kind === "video") {
    if (bytes.length >= 12 && asciiSlice(bytes, 4, 8) === "ftyp") {
      return { ok: true, extension: "mp4" };
    }
    if (bytes.length >= 8 && asciiSlice(bytes, 4, 8) === "moof") {
      return { ok: false, error: "parçalı MP4 segmenti, tam video değil" };
    }
    return { ok: false, error: "geçerli MP4 başlangıcı bulunamadı" };
  }

  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const isPng = bytes[0] === 0x89 && asciiSlice(bytes, 1, 4) === "PNG";
  const isWebp = asciiSlice(bytes, 0, 4) === "RIFF" && asciiSlice(bytes, 8, 12) === "WEBP";
  const isGif = asciiSlice(bytes, 0, 3) === "GIF";

  if (item.kind === "image" && (isJpeg || isPng || isWebp || isGif)) {
    return { ok: true, extension: extensionForItem(item, contentType) };
  }

  return { ok: false, error: "geçerli medya başlangıcı bulunamadı" };
}

async function fetchItemBytes(item) {
  const response = await fetch(item.url, {
    cache: "no-store",
    credentials: "omit"
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const contentType = response.headers.get("content-type") || "";
  const bytes = new Uint8Array(await response.arrayBuffer());
  const validation = validateBytes(item, bytes, contentType);
  if (!validation.ok) {
    throw new Error(validation.error);
  }

  return {
    bytes,
    extension: validation.extension || extensionForItem(item, contentType)
  };
}

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosTimeDate(date) {
  const year = Math.max(date.getFullYear(), 1980);
  return {
    dosTime: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    dosDate: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  };
}

function writeUint16(view, offset, value) {
  view.setUint16(offset, value, true);
}

function writeUint32(view, offset, value) {
  view.setUint32(offset, value >>> 0, true);
}

function makeHeader(length) {
  const bytes = new Uint8Array(length);
  return { bytes, view: new DataView(bytes.buffer) };
}

function concatBytes(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

function createZip(entries) {
  const encoder = new TextEncoder();
  const chunks = [];
  const centralDirectory = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const checksum = crc32(entry.bytes);
    const { dosTime, dosDate } = dosTimeDate(entry.date || new Date());

    const local = makeHeader(30);
    writeUint32(local.view, 0, 0x04034b50);
    writeUint16(local.view, 4, 20);
    writeUint16(local.view, 6, 0x0800);
    writeUint16(local.view, 8, 0);
    writeUint16(local.view, 10, dosTime);
    writeUint16(local.view, 12, dosDate);
    writeUint32(local.view, 14, checksum);
    writeUint32(local.view, 18, entry.bytes.length);
    writeUint32(local.view, 22, entry.bytes.length);
    writeUint16(local.view, 26, nameBytes.length);
    writeUint16(local.view, 28, 0);
    chunks.push(local.bytes, nameBytes, entry.bytes);

    const central = makeHeader(46);
    writeUint32(central.view, 0, 0x02014b50);
    writeUint16(central.view, 4, 20);
    writeUint16(central.view, 6, 20);
    writeUint16(central.view, 8, 0x0800);
    writeUint16(central.view, 10, 0);
    writeUint16(central.view, 12, dosTime);
    writeUint16(central.view, 14, dosDate);
    writeUint32(central.view, 16, checksum);
    writeUint32(central.view, 20, entry.bytes.length);
    writeUint32(central.view, 24, entry.bytes.length);
    writeUint16(central.view, 28, nameBytes.length);
    writeUint16(central.view, 30, 0);
    writeUint16(central.view, 32, 0);
    writeUint16(central.view, 34, 0);
    writeUint16(central.view, 36, 0);
    writeUint32(central.view, 38, 0);
    writeUint32(central.view, 42, offset);
    centralDirectory.push(central.bytes, nameBytes);

    offset += local.bytes.length + nameBytes.length + entry.bytes.length;
  }

  const centralOffset = offset;
  const centralBytes = concatBytes(centralDirectory);
  const end = makeHeader(22);
  writeUint32(end.view, 0, 0x06054b50);
  writeUint16(end.view, 4, 0);
  writeUint16(end.view, 6, 0);
  writeUint16(end.view, 8, entries.length);
  writeUint16(end.view, 10, entries.length);
  writeUint32(end.view, 12, centralBytes.length);
  writeUint32(end.view, 16, centralOffset);
  writeUint16(end.view, 20, 0);

  return concatBytes([...chunks, centralBytes, end.bytes]);
}

function downloadBlob(blobUrl, filename) {
  return new Promise((resolve) => {
    if (!globalThis.chrome?.downloads?.download) {
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = filename;
      link.style.display = "none";
      document.documentElement.append(link);
      link.click();
      link.remove();
      resolve({ ok: true, downloadId: null });
      return;
    }

    chrome.downloads.download({
      url: blobUrl,
      filename,
      conflictAction: "uniquify",
      saveAs: false
    }, (downloadId) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve({ ok: true, downloadId });
    });
  });
}

async function runZipJob(records, options, progress) {
  const zipEntries = [];
  const failures = [];

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    progress(`Medya indiriliyor: ${index + 1}/${records.length}`);
    try {
      const fetched = await fetchItemBytes(record);
      zipEntries.push({
        name: buildZipEntryName(record, index, fetched.extension, options.flatFolder),
        bytes: fetched.bytes,
        date: dateForItem(record)
      });
    } catch (error) {
      failures.push({ id: record.mediaId || record.url, error: error?.message || String(error) });
    }
  }

  if (!zipEntries.length) {
    const firstError = failures[0]?.error ? ` İlk hata: ${failures[0].error}` : "";
    throw new Error(`ZIP oluşturulmadı; geçerli medya alınamadı.${firstError}`);
  }

  progress(`${zipEntries.length} dosya ZIP'e yazılıyor...`);
  const zipBytes = createZip(zipEntries);
  const blobUrl = URL.createObjectURL(new Blob([zipBytes], { type: "application/zip" }));

  try {
    const result = await downloadBlob(blobUrl, buildZipFilename(records, options.owner));
    if (!result.ok) {
      throw new Error(result.error || "ZIP indirme başlatılamadı.");
    }
    return { saved: zipEntries.length, failed: failures.length, downloadId: result.downloadId };
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
  }
}

window.addEventListener("message", (event) => {
  const message = event.data;
  if (!message || message.type !== "IG_BULK_ZIP_START") {
    return;
  }

  const requestId = message.requestId;
  const reply = (payload) => {
    event.source?.postMessage({
      source: WORKER_SOURCE,
      requestId,
      ...payload
    }, event.origin || "*");
  };

  runZipJob(message.records || [], message.options || {}, (status) => {
    reply({ type: "IG_BULK_ZIP_PROGRESS", status });
  })
    .then((result) => reply({ type: "IG_BULK_ZIP_DONE", result }))
    .catch((error) => reply({ type: "IG_BULK_ZIP_ERROR", error: error?.message || String(error) }));
});
