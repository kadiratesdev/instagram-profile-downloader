let activeTab = null;
let items = [];
const selectedIds = new Set();

const elements = {
  autoButton: document.getElementById("autoButton"),
  clearButton: document.getElementById("clearButton"),
  contextLabel: document.getElementById("contextLabel"),
  delayInput: document.getElementById("delayInput"),
  downloadAllButton: document.getElementById("downloadAllButton"),
  downloadSelectedButton: document.getElementById("downloadSelectedButton"),
  filterSelect: document.getElementById("filterSelect"),
  flatFolderCheckbox: document.getElementById("flatFolderCheckbox"),
  mediaList: document.getElementById("mediaList"),
  refreshButton: document.getElementById("refreshButton"),
  scanButton: document.getElementById("scanButton"),
  selectAllButton: document.getElementById("selectAllButton"),
  selectNoneButton: document.getElementById("selectNoneButton"),
  status: document.getElementById("status"),
  stepsInput: document.getElementById("stepsInput")
};

function queryActiveTab() {
  return new Promise((resolve) => {
    if (typeof chrome === "undefined" || !chrome.tabs || typeof chrome.tabs.query !== "function") {
      resolve(null);
      return;
    }

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve(tabs[0] || null));
  });
}

function sendToRuntime(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false, error: "Yanıt alınamadı." });
    });
  });
}

function sendToTab(message) {
  return new Promise((resolve) => {
    if (!activeTab?.id) {
      resolve({ ok: false, error: "Aktif sekme bulunamadı." });
      return;
    }

    chrome.tabs.sendMessage(activeTab.id, message, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false, error: "Content script yanıt vermedi." });
    });
  });
}

function isStoryUrl(tabUrl) {
  try {
    const url = new URL(tabUrl);
    const parts = url.pathname.split("/").filter(Boolean);
    return url.hostname.endsWith("instagram.com") && parts[0] === "stories";
  } catch {
    return false;
  }
}

function setStatus(text) {
  elements.status.textContent = text;
}

function setBusy(isBusy) {
  for (const button of document.querySelectorAll("button")) {
    button.disabled = isBusy;
  }
}

function filteredItems() {
  const filter = elements.filterSelect.value;
  if (filter === "all") {
    return items;
  }
  return items.filter((item) => item.kind === filter);
}

function syncSelectionWithItems() {
  for (const item of items) {
    if (!selectedIds.has(item.id)) {
      selectedIds.add(item.id);
    }
  }

  const validIds = new Set(items.map((item) => item.id));
  for (const id of [...selectedIds]) {
    if (!validIds.has(id)) {
      selectedIds.delete(id);
    }
  }
}

function contextText(context) {
  if (!context?.isStory) {
    return "Instagram story veya highlight sayfasında aç.";
  }

  if (context.mode === "highlight") {
    return `Highlight: ${context.highlightId}`;
  }

  return `Story: @${context.owner}`;
}

function dimensionsText(item) {
  const width = item.width || item.displayWidth;
  const height = item.height || item.displayHeight;
  return width && height ? `${width}x${height}` : "boyut yok";
}

function sanitizePathPart(value) {
  return String(value || "instagram")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 80) || "instagram";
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
    // Keep fallback below.
  }

  return item.kind === "video" ? "mp4" : "jpg";
}

function dateForItem(item) {
  const timestamp = Number(item.takenAt || 0);
  if (timestamp > 0) {
    return new Date(timestamp * 1000);
  }
  return new Date(item.firstSeen || Date.now());
}

function buildZipEntryName(item, index, extension, useFlatFolder) {
  const owner = sanitizePathPart(item.owner);
  const mode = sanitizePathPart(item.mode);
  const date = dateForItem(item).toISOString().slice(0, 10);
  const order = String(index + 1).padStart(3, "0");
  const suffix = item.highlightId ? `_${sanitizePathPart(item.highlightId)}` : "";

  if (useFlatFolder) {
    return `${order}_${owner}_${date}_${mode}${suffix}_${item.kind}.${extension}`;
  }

  return `${owner}/${date}/${order}_${mode}${suffix}_${item.kind}.${extension}`;
}

function buildZipFilename(selectedItems) {
  const first = selectedItems[0] || {};
  const owner = sanitizePathPart(first.owner);
  const date = dateForItem(first).toISOString().slice(0, 10);
  return `InstagramBulkStories_${owner}_${date}.zip`;
}

function asciiSlice(bytes, start, end) {
  return String.fromCharCode(...bytes.slice(start, end));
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

  if (item.kind === "image") {
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
    const isPng = bytes[0] === 0x89 && asciiSlice(bytes, 1, 4) === "PNG";
    const isWebp = asciiSlice(bytes, 0, 4) === "RIFF" && asciiSlice(bytes, 8, 12) === "WEBP";
    const isGif = asciiSlice(bytes, 0, 3) === "GIF";

    if (isJpeg || isPng || isWebp || isGif) {
      return { ok: true, extension: extensionForItem(item, contentType) };
    }

    return { ok: false, error: "geçerli görsel başlangıcı bulunamadı" };
  }

  return { ok: false, error: "bilinmeyen medya tipi" };
}

async function fetchItemBytes(item) {
  const response = await fetch(item.url, {
    credentials: "include",
    cache: "no-store"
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
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { dosTime, dosDate };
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

function downloadBlob(url, filename) {
  return new Promise((resolve) => {
    chrome.downloads.download({
      url,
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

function render() {
  const visibleItems = filteredItems();
  elements.mediaList.textContent = "";

  if (!visibleItems.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "Henüz medya yok. Story açıkken Tara veya Otomatik topla kullan.";
    elements.mediaList.append(empty);
    return;
  }

  const fragment = document.createDocumentFragment();

  visibleItems.forEach((item, index) => {
    const card = document.createElement("article");
    card.className = "mediaCard";

    const preview = document.createElement("div");
    preview.className = "preview";

    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = item.kind === "video" ? "video" : "görsel";
    preview.append(badge);

    if (item.kind === "video") {
      const video = document.createElement("video");
      video.src = item.url;
      video.muted = true;
      video.controls = true;
      video.preload = "metadata";
      preview.append(video);
    } else {
      const image = document.createElement("img");
      image.src = item.url;
      image.alt = "Story görseli";
      image.loading = "lazy";
      preview.append(image);
    }

    const footer = document.createElement("div");
    footer.className = "cardFooter";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = selectedIds.has(item.id);
    checkbox.setAttribute("aria-label", `${index + 1}. medyayı seç`);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        selectedIds.add(item.id);
      } else {
        selectedIds.delete(item.id);
      }
    });

    const meta = document.createElement("div");
    meta.className = "meta";

    const title = document.createElement("strong");
    title.textContent = `${index + 1}. ${item.kind === "video" ? "Video" : "Görsel"}`;

    const detail = document.createElement("span");
    detail.textContent = `${dimensionsText(item)} · ${item.sources?.join("+") || item.source}`;

    meta.append(title, detail);
    footer.append(checkbox, meta);
    card.append(preview, footer);
    fragment.append(card);
  });

  elements.mediaList.append(fragment);
}

async function refreshItems() {
  if (!activeTab?.id) {
    return;
  }

  const response = await sendToRuntime({
    type: "IG_BULK_GET_ITEMS",
    tabId: activeTab.id
  });

  if (!response.ok) {
    setStatus(response.error || "Liste alınamadı.");
    return;
  }

  items = response.items || [];
  syncSelectionWithItems();
  elements.contextLabel.textContent = contextText(response.context);
  setStatus(`${items.length} medya yakalandı, ${filteredItems().length} tanesi filtrede görünüyor.`);
  render();
}

async function scanNow() {
  setBusy(true);
  setStatus("Taranıyor...");

  const response = await sendToTab({ type: "IG_BULK_SCAN_NOW" });
  if (!response.ok) {
    setStatus(response.error || "Tarama başarısız oldu.");
  }

  await refreshItems();
  setBusy(false);
}

async function autoCollect() {
  setBusy(true);
  const steps = Math.min(Math.max(Number(elements.stepsInput.value) || 50, 1), 250);
  const delay = Math.min(Math.max(Number(elements.delayInput.value) || 1800, 800), 8000);

  setStatus("Otomatik toplama çalışıyor. Story sekmesini açık bırak.");
  const response = await sendToTab({
    type: "IG_BULK_AUTO_COLLECT",
    steps,
    delay
  });

  if (!response.ok) {
    setStatus(response.error || "Otomatik toplama başarısız oldu.");
  } else {
    setStatus(`Otomatik toplama bitti. ${response.moved || 0} ilerleme denendi.`);
  }

  await refreshItems();
  setBusy(false);
}

async function downloadItems(scope) {
  const visibleItems = filteredItems();
  const selectedItems = scope === "selected"
    ? visibleItems.filter((item) => selectedIds.has(item.id))
    : visibleItems;

  if (!selectedItems.length) {
    setStatus("İndirilecek medya seçili değil.");
    return;
  }

  setBusy(true);
  const useFlatFolder = elements.flatFolderCheckbox.checked;
  const zipEntries = [];
  const failures = [];

  for (let index = 0; index < selectedItems.length; index += 1) {
    const item = selectedItems[index];
    setStatus(`${index + 1}/${selectedItems.length} medya alınıyor...`);
    try {
      const fetched = await fetchItemBytes(item);
      zipEntries.push({
        name: buildZipEntryName(item, index, fetched.extension, useFlatFolder),
        bytes: fetched.bytes,
        date: dateForItem(item)
      });
    } catch (error) {
      failures.push({
        item,
        error: error?.message || String(error)
      });
    }
  }

  if (!zipEntries.length) {
    const firstError = failures[0]?.error ? ` İlk hata: ${failures[0].error}` : "";
    setStatus(`ZIP oluşturulmadı; geçerli medya alınamadı.${firstError}`);
    setBusy(false);
    return;
  }

  setStatus(`${zipEntries.length} dosya ZIP'e yazılıyor...`);
  const zipBytes = createZip(zipEntries);
  const blobUrl = URL.createObjectURL(new Blob([zipBytes], { type: "application/zip" }));
  const response = await downloadBlob(blobUrl, buildZipFilename(selectedItems));
  window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);

  if (!response.ok) {
    setStatus(response.error || "ZIP indirme başlatılamadı.");
  } else {
    const skipped = failures.length ? ` ${failures.length} geçersiz medya atlandı.` : "";
    setStatus(`${zipEntries.length} dosya tek ZIP olarak indirildi.${skipped}`);
  }

  setBusy(false);
}

async function clearItems() {
  await sendToRuntime({
    type: "IG_BULK_CLEAR",
    tabId: activeTab.id
  });
  items = [];
  selectedIds.clear();
  setStatus("Liste temizlendi.");
  render();
}

async function init() {
  activeTab = await queryActiveTab();

  if (!activeTab || !isStoryUrl(activeTab.url || "")) {
    elements.contextLabel.textContent = "Bu eklenti Instagram story/highlight sayfasında çalışır.";
    setStatus("Önce bir /stories/ sayfası aç.");
    render();
    return;
  }

  elements.scanButton.addEventListener("click", scanNow);
  elements.refreshButton.addEventListener("click", refreshItems);
  elements.autoButton.addEventListener("click", autoCollect);
  elements.downloadAllButton.addEventListener("click", () => downloadItems("all"));
  elements.downloadSelectedButton.addEventListener("click", () => downloadItems("selected"));
  elements.clearButton.addEventListener("click", clearItems);
  elements.filterSelect.addEventListener("change", () => {
    setStatus(`${items.length} medya yakalandı, ${filteredItems().length} tanesi filtrede görünüyor.`);
    render();
  });
  elements.selectAllButton.addEventListener("click", () => {
    for (const item of filteredItems()) {
      selectedIds.add(item.id);
    }
    render();
  });
  elements.selectNoneButton.addEventListener("click", () => {
    for (const item of filteredItems()) {
      selectedIds.delete(item.id);
    }
    render();
  });

  await scanNow();
}

init().catch((error) => {
  setStatus(error?.message || String(error));
});
