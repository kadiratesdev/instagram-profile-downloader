const MESSAGE_PREFIX = "IG_BULK_";
const MAX_ITEMS_PER_TAB = 400;
const tabItems = new Map();
const tabContexts = new Map();

function parseInstagramContext(pageUrl) {
  try {
    const url = new URL(pageUrl);
    if (!url.hostname.endsWith("instagram.com")) {
      return { isStory: false, pageUrl };
    }

    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] !== "stories") {
      return { isStory: false, pageUrl };
    }

    if (parts[1] === "highlights" && parts[2]) {
      return {
        isStory: true,
        mode: "highlight",
        owner: "highlight",
        highlightId: parts[2],
        key: `highlight-${parts[2]}`,
        pageUrl
      };
    }

    if (parts[1]) {
      return {
        isStory: true,
        mode: "story",
        owner: parts[1],
        key: `story-${parts[1]}`,
        pageUrl
      };
    }

    return { isStory: false, pageUrl };
  } catch {
    return { isStory: false, pageUrl };
  }
}

function inferKind(url, requestType) {
  const pathname = getUrlPathname(url);
  if (requestType === "media" || /\.(mp4|mov|m4v)(?:$|\?)/i.test(pathname)) {
    return "video";
  }
  if (requestType === "image" || /\.(jpe?g|png|webp|gif|avif)(?:$|\?)/i.test(pathname)) {
    return "image";
  }
  return "unknown";
}

function getUrlPathname(rawUrl) {
  try {
    return new URL(rawUrl).pathname;
  } catch {
    return rawUrl || "";
  }
}

function isInstagramCdnUrl(rawUrl) {
  if (!rawUrl || rawUrl.startsWith("blob:") || rawUrl.startsWith("data:")) {
    return false;
  }

  try {
    const url = new URL(rawUrl);
    const host = url.hostname.toLowerCase();
    return host.endsWith("cdninstagram.com") || host.endsWith("fbcdn.net");
  } catch {
    return false;
  }
}

function looksLikeDownloadableMedia(rawUrl, requestType) {
  if (!isInstagramCdnUrl(rawUrl)) {
    return false;
  }

  const kind = inferKind(rawUrl, requestType);
  if (kind === "video" && isLikelyFragmentUrl(rawUrl)) {
    return false;
  }
  return kind === "image" || kind === "video";
}

function isLikelyFragmentUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const params = url.searchParams;
    return params.has("bytestart")
      || params.has("byteend")
      || params.has("range")
      || /(^|[?&])(bytestart|byteend|range)=/i.test(rawUrl);
  } catch {
    return /(^|[?&])(bytestart|byteend|range)=/i.test(rawUrl || "");
  }
}

function makeItemId(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return `${url.hostname}${url.pathname}`.toLowerCase();
  } catch {
    return rawUrl;
  }
}

function normalizeRecord(record, fallbackContext, source) {
  if (!record || !looksLikeDownloadableMedia(record.url, record.requestType)) {
    return null;
  }

  const itemSource = record.source || source;
  const kind = record.kind && record.kind !== "unknown"
    ? record.kind
    : inferKind(record.url, record.requestType);

  if (kind !== "image" && kind !== "video") {
    return null;
  }

  const context = record.context && record.context.isStory ? record.context : fallbackContext;
  const now = Date.now();

  return {
    id: makeItemId(record.url),
    url: record.url,
    kind,
    source: itemSource,
    sources: [itemSource],
    owner: record.owner || context?.owner || "instagram",
    mode: context?.mode || record.mode || "story",
    highlightId: context?.highlightId || record.highlightId || "",
    pageUrl: record.pageUrl || context?.pageUrl || "",
    width: Number(record.width || 0),
    height: Number(record.height || 0),
    displayWidth: Number(record.displayWidth || 0),
    displayHeight: Number(record.displayHeight || 0),
    visible: Boolean(record.visible),
    takenAt: Number(record.takenAt || 0),
    mediaId: record.mediaId || "",
    firstSeen: now,
    lastSeen: now
  };
}

function mergeRecord(existing, next) {
  const sources = new Set([...(existing.sources || []), ...(next.sources || [])]);
  return {
    ...existing,
    ...next,
    url: next.url || existing.url,
    kind: next.kind !== "unknown" ? next.kind : existing.kind,
    width: next.width || existing.width,
    height: next.height || existing.height,
    displayWidth: next.displayWidth || existing.displayWidth,
    displayHeight: next.displayHeight || existing.displayHeight,
    visible: existing.visible || next.visible,
    takenAt: next.takenAt || existing.takenAt,
    mediaId: next.mediaId || existing.mediaId,
    sources: [...sources],
    firstSeen: existing.firstSeen,
    lastSeen: Date.now()
  };
}

function addRecords(tabId, records, source, contextOverride) {
  if (!Number.isInteger(tabId) || tabId < 0 || !Array.isArray(records)) {
    return { added: 0, total: 0 };
  }

  const existingContext = tabContexts.get(tabId);
  const context = contextOverride?.isStory ? contextOverride : existingContext;
  if (!context?.isStory) {
    return { added: 0, total: tabItems.get(tabId)?.size || 0 };
  }

  if (!tabItems.has(tabId)) {
    tabItems.set(tabId, new Map());
  }

  const map = tabItems.get(tabId);
  let added = 0;

  for (const rawRecord of records) {
    const normalized = normalizeRecord(rawRecord, context, source);
    if (!normalized) {
      continue;
    }

    const current = map.get(normalized.id);
    if (current) {
      map.set(normalized.id, mergeRecord(current, normalized));
    } else {
      map.set(normalized.id, normalized);
      added += 1;
    }
  }

  while (map.size > MAX_ITEMS_PER_TAB) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }

  return { added, total: map.size };
}

function getItemsForTab(tabId) {
  const items = [...(tabItems.get(tabId)?.values() || [])];
  return items.sort((a, b) => a.firstSeen - b.firstSeen);
}

function sanitizePathPart(value) {
  return String(value || "instagram")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 80) || "instagram";
}

function extensionForItem(item) {
  try {
    const pathname = new URL(item.url).pathname;
    const match = pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (match) {
      return match[1].toLowerCase();
    }
  } catch {
    // Keep the fallback below.
  }

  return item.kind === "video" ? "mp4" : "jpg";
}

function buildDownloadFilename(item, index) {
  const owner = sanitizePathPart(item.owner);
  const mode = sanitizePathPart(item.mode);
  const date = new Date(item.firstSeen || Date.now()).toISOString().slice(0, 10);
  const ext = extensionForItem(item);
  const order = String(index + 1).padStart(3, "0");
  const suffix = item.highlightId ? `_${sanitizePathPart(item.highlightId)}` : "";

  return `InstagramBulkStories/${owner}/${date}/${order}_${mode}${suffix}_${item.kind}.${ext}`;
}

async function downloadItems(tabId, itemIds) {
  const allItems = getItemsForTab(tabId);
  const allowed = new Set(itemIds || []);
  const selected = itemIds?.length ? allItems.filter((item) => allowed.has(item.id)) : allItems;
  const results = [];

  for (let index = 0; index < selected.length; index += 1) {
    const item = selected[index];
    try {
      const downloadId = await chrome.downloads.download({
        url: item.url,
        filename: buildDownloadFilename(item, index),
        conflictAction: "uniquify",
        saveAs: false
      });
      results.push({ id: item.id, ok: true, downloadId });
    } catch (error) {
      results.push({ id: item.id, ok: false, error: error?.message || String(error) });
    }
  }

  return {
    ok: true,
    requested: selected.length,
    succeeded: results.filter((result) => result.ok).length,
    failed: results.filter((result) => !result.ok).length,
    results
  };
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const pageUrl = changeInfo.url || tab?.url;
  if (!pageUrl) {
    return;
  }

  const context = parseInstagramContext(pageUrl);
  if (context.isStory) {
    tabContexts.set(tabId, context);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabItems.delete(tabId);
  tabContexts.delete(tabId);
});

chrome.webRequest.onCompleted.addListener(
  (details) => {
    if (!Number.isInteger(details.tabId) || details.tabId < 0) {
      return;
    }

    const context = tabContexts.get(details.tabId)
      || parseInstagramContext(details.documentUrl || details.initiator || "");

    if (!context?.isStory || !looksLikeDownloadableMedia(details.url, details.type)) {
      return;
    }

    const kind = inferKind(details.url, details.type);

    // Visible images are collected from the DOM to avoid profile-picture noise.
    // Network capture is mainly for video URLs that may be hidden behind blob: src values.
    if (kind !== "video") {
      return;
    }

    tabContexts.set(details.tabId, context);
    addRecords(details.tabId, [{
      url: details.url,
      kind,
      requestType: details.type,
      pageUrl: details.documentUrl || context.pageUrl
    }], "network", context);
  },
  {
    urls: [
      "https://*.cdninstagram.com/*",
      "https://*.fbcdn.net/*"
    ],
    types: [
      "media",
      "xmlhttprequest",
      "other"
    ]
  }
);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message?.type?.startsWith(MESSAGE_PREFIX)) {
    return false;
  }

  (async () => {
    const tabId = sender.tab?.id ?? message.tabId;

    switch (message.type) {
      case "IG_BULK_CONTEXT": {
        const context = message.context?.isStory
          ? message.context
          : parseInstagramContext(message.pageUrl || sender.tab?.url || "");
        if (Number.isInteger(tabId) && context.isStory) {
          tabContexts.set(tabId, context);
        }
        return { ok: true, context };
      }

      case "IG_BULK_MEDIA_FOUND": {
        const context = message.context?.isStory
          ? message.context
          : parseInstagramContext(message.pageUrl || sender.tab?.url || "");
        if (Number.isInteger(tabId) && context.isStory) {
          tabContexts.set(tabId, context);
        }
        return {
          ok: true,
          ...addRecords(tabId, message.items || [], "dom", context)
        };
      }

      case "IG_BULK_GET_ITEMS": {
        return {
          ok: true,
          context: tabContexts.get(message.tabId) || null,
          items: getItemsForTab(message.tabId)
        };
      }

      case "IG_BULK_CLEAR": {
        tabItems.delete(message.tabId);
        return { ok: true };
      }

      case "IG_BULK_DOWNLOAD": {
        return downloadItems(message.tabId, message.itemIds || []);
      }

      default:
        return { ok: false, error: `Bilinmeyen mesaj: ${message.type}` };
    }
  })()
    .then(sendResponse)
    .catch((error) => {
      sendResponse({ ok: false, error: error?.message || String(error) });
    });

  return true;
});
