const IG_BULK_NEXT_LABELS = [
  "next",
  "ileri",
  "sonraki",
  "siguiente",
  "suivant",
  "weiter",
  "avanti",
  "volgende",
  "próximo",
  "próxima"
];

let scheduledScan = 0;
let lastSentSignature = "";
let autoCollectRunning = false;
const apiCache = new Map();
const API_CACHE_TTL = 30000;
const IG_APP_ID = "936619743392459";

function parseInstagramContext(pageUrl = window.location.href) {
  try {
    const url = new URL(pageUrl);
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

function isInstagramCdnUrl(rawUrl) {
  if (!rawUrl || rawUrl.startsWith("blob:") || rawUrl.startsWith("data:")) {
    return false;
  }

  try {
    const url = new URL(rawUrl, window.location.href);
    const host = url.hostname.toLowerCase();
    return host.endsWith("cdninstagram.com") || host.endsWith("fbcdn.net");
  } catch {
    return false;
  }
}

function inferKind(rawUrl, element) {
  const pathname = (() => {
    try {
      return new URL(rawUrl, window.location.href).pathname;
    } catch {
      return rawUrl || "";
    }
  })();

  if (element?.tagName?.toLowerCase() === "video" || /\.(mp4|mov|m4v)$/i.test(pathname)) {
    return "video";
  }
  if (/\.(jpe?g|png|webp|gif|avif)$/i.test(pathname)) {
    return "image";
  }
  if (element?.tagName?.toLowerCase() === "img") {
    return "image";
  }
  return "unknown";
}

function isLikelyFragmentUrl(rawUrl) {
  try {
    const url = new URL(rawUrl, window.location.href);
    const params = url.searchParams;
    return params.has("bytestart")
      || params.has("byteend")
      || params.has("range")
      || /(^|[?&])(bytestart|byteend|range)=/i.test(rawUrl);
  } catch {
    return /(^|[?&])(bytestart|byteend|range)=/i.test(rawUrl || "");
  }
}

function chooseFromSrcset(srcset) {
  if (!srcset) {
    return "";
  }

  const candidates = srcset
    .split(",")
    .map((part) => {
      const [url, descriptor = ""] = part.trim().split(/\s+/, 2);
      const numeric = Number.parseFloat(descriptor.replace(/[^\d.]/g, "")) || 0;
      return { url, numeric };
    })
    .filter((candidate) => candidate.url);

  candidates.sort((a, b) => a.numeric - b.numeric);
  return candidates.at(-1)?.url || "";
}

function isVisibleLargeElement(element) {
  const rect = element.getBoundingClientRect();
  if (rect.width < 160 || rect.height < 160) {
    return false;
  }

  if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= window.innerHeight || rect.left >= window.innerWidth) {
    return false;
  }

  const style = window.getComputedStyle(element);
  return style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity || 1) > 0.05;
}

function recordFromElement(element, rawUrl, kindOverride) {
  if (!isInstagramCdnUrl(rawUrl) || !isVisibleLargeElement(element)) {
    return null;
  }

  const absoluteUrl = new URL(rawUrl, window.location.href).href;
  const kind = kindOverride || inferKind(absoluteUrl, element);
  if (kind !== "image" && kind !== "video") {
    return null;
  }

  const rect = element.getBoundingClientRect();
  return {
    url: absoluteUrl,
    kind,
    pageUrl: window.location.href,
    width: element.videoWidth || element.naturalWidth || element.clientWidth || 0,
    height: element.videoHeight || element.naturalHeight || element.clientHeight || 0,
    displayWidth: Math.round(rect.width),
    displayHeight: Math.round(rect.height),
    visible: true,
    context: parseInstagramContext()
  };
}

function collectElementMedia() {
  const items = [];

  for (const image of document.querySelectorAll("img")) {
    const src = image.currentSrc || image.src || chooseFromSrcset(image.srcset);
    const record = recordFromElement(image, src, "image");
    if (record) {
      items.push(record);
    }
  }

  for (const video of document.querySelectorAll("video")) {
    const src = video.currentSrc || video.src || video.querySelector("source[src]")?.src || "";
    const videoRecord = recordFromElement(video, src, "video");
    if (videoRecord) {
      items.push(videoRecord);
      continue;
    }

    const posterRecord = recordFromElement(video, video.poster, "image");
    if (posterRecord) {
      items.push(posterRecord);
    }
  }

  return items;
}

function collectPerformanceVideos() {
  const context = parseInstagramContext();
  if (!context.isStory || !performance?.getEntriesByType) {
    return [];
  }

  return performance
    .getEntriesByType("resource")
    .map((entry) => entry.name)
    .filter((url) => {
      return isInstagramCdnUrl(url)
        && /\.(mp4|mov|m4v)(?:$|\?)/i.test(url)
        && !isLikelyFragmentUrl(url);
    })
    .map((url) => ({
      url,
      kind: "video",
      requestType: "media",
      pageUrl: window.location.href,
      visible: false,
      context
    }));
}

async function fetchInstagramJson(path) {
  const response = await fetch(path, {
    credentials: "include",
    headers: {
      "accept": "application/json",
      "x-asbd-id": "129477",
      "x-ig-app-id": IG_APP_ID,
      "x-requested-with": "XMLHttpRequest"
    }
  });

  if (!response.ok) {
    throw new Error(`Instagram API ${response.status}`);
  }

  return response.json();
}

async function fetchProfileUser(username) {
  const cacheKey = `profile:${username}`;
  const cached = apiCache.get(cacheKey);
  if (cached && Date.now() - cached.time < API_CACHE_TTL) {
    return cached.value;
  }

  const json = await fetchInstagramJson(`/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`);
  const user = json?.data?.user || json?.user;
  if (!user?.id) {
    throw new Error(t("errProfileInfo"));
  }

  apiCache.set(cacheKey, { time: Date.now(), value: user });
  return user;
}

async function fetchUserId(username) {
  const cacheKey = `user:${username}`;
  const cached = apiCache.get(cacheKey);
  if (cached && Date.now() - cached.time < API_CACHE_TTL) {
    return cached.value;
  }

  const user = await fetchProfileUser(username);

  apiCache.set(cacheKey, { time: Date.now(), value: user.id });
  return user.id;
}

function chooseBestCandidate(candidates = []) {
  return [...candidates]
    .filter((candidate) => candidate?.url && isInstagramCdnUrl(candidate.url))
    .sort((a, b) => {
      const aScore = Number(a.width || 0) * Number(a.height || 0);
      const bScore = Number(b.width || 0) * Number(b.height || 0);
      return aScore - bScore;
    })
    .at(-1) || null;
}

function extractReelMedia(json, context, reelId) {
  const reels = json?.reels || {};
  const reel = reels[reelId] || Object.values(reels)[0];
  const reelOwner = reel?.user?.username || context.owner;
  const items = Array.isArray(reel?.items) ? reel.items : [];

  return items
    .map((item) => {
      const video = chooseBestCandidate(item.video_versions);
      if (video?.url && !isLikelyFragmentUrl(video.url)) {
        return {
          url: video.url,
          kind: "video",
          source: "api",
          owner: reelOwner,
          mode: context.mode || "story",
          highlightId: context.highlightId || "",
          highlightTitle: context.highlightTitle || "",
          pageUrl: window.location.href,
          width: video.width || 0,
          height: video.height || 0,
          takenAt: item.taken_at || 0,
          mediaId: item.id || "",
          visible: true,
          context
        };
      }

      const image = chooseBestCandidate(item.image_versions2?.candidates);
      if (image?.url) {
        return {
          url: image.url,
          kind: "image",
          source: "api",
          owner: reelOwner,
          mode: context.mode || "story",
          highlightId: context.highlightId || "",
          highlightTitle: context.highlightTitle || "",
          pageUrl: window.location.href,
          width: image.width || 0,
          height: image.height || 0,
          takenAt: item.taken_at || 0,
          mediaId: item.id || "",
          visible: true,
          context
        };
      }

      return null;
    })
    .filter(Boolean);
}

async function collectApiMedia(context, { force = false } = {}) {
  if (!context.isStory) {
    return [];
  }

  const cacheKey = `reel:${context.key}`;
  const cached = apiCache.get(cacheKey);
  if (cached && Date.now() - cached.time < API_CACHE_TTL) {
    return cached.value;
  }

  const reelId = context.mode === "highlight"
    ? `highlight:${context.highlightId}`
    : await fetchUserId(context.owner);

  const json = await fetchInstagramJson(`/api/v1/feed/reels_media/?reel_ids=${encodeURIComponent(reelId)}`);
  const value = extractReelMedia(json, context, reelId);
  apiCache.set(cacheKey, { time: Date.now(), value });
  return value;
}

const IG_BULK_RESERVED_PATHS = new Set([
  "accounts",
  "api",
  "challenge",
  "developer",
  "direct",
  "directory",
  "explore",
  "graphql",
  "legal",
  "oauth",
  "p",
  "privacy",
  "reel",
  "reels",
  "stories",
  "terms",
  "tv",
  "web"
]);

function parseProfileContext(pageUrl = window.location.href) {
  try {
    const url = new URL(pageUrl);
    if (!url.hostname.endsWith("instagram.com")) {
      return { isProfile: false, pageUrl };
    }

    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 1) {
      return { isProfile: false, pageUrl };
    }

    const username = decodeURIComponent(parts[0]);
    if (!username || IG_BULK_RESERVED_PATHS.has(username.toLowerCase())) {
      return { isProfile: false, pageUrl };
    }

    return {
      isProfile: true,
      owner: username,
      key: `profile-${username}`,
      pageUrl
    };
  } catch {
    return { isProfile: false, pageUrl };
  }
}

function makeProfileRecord({ url, kind, owner, mode, item, candidate, pageUrl, highlightId = "", highlightTitle = "", subIndex = 0 }) {
  if (!url || !isInstagramCdnUrl(url) || isLikelyFragmentUrl(url)) {
    return null;
  }

  return {
    url,
    kind,
    source: "api",
    owner,
    mode,
    highlightId,
    highlightTitle,
    pageUrl: pageUrl || window.location.href,
    width: candidate?.width || 0,
    height: candidate?.height || 0,
    takenAt: item?.taken_at || item?.taken_at_timestamp || 0,
    mediaId: item?.id || item?.pk || item?.shortcode || item?.code || "",
    subIndex,
    visible: true
  };
}

function extractApiItemMedia(item, owner, mode, extra = {}) {
  const records = [];
  const mediaItems = Array.isArray(item?.carousel_media) && item.carousel_media.length
    ? item.carousel_media.map((child, index) => ({ item: child, parent: item, subIndex: index + 1 }))
    : [{ item, parent: item, subIndex: 0 }];

  for (const entry of mediaItems) {
    const media = entry.item;
    const parent = entry.parent;
    const video = chooseBestCandidate(media?.video_versions);
    if (video?.url && !isLikelyFragmentUrl(video.url)) {
      const record = makeProfileRecord({
        url: video.url,
        kind: "video",
        owner: media?.user?.username || parent?.user?.username || owner,
        mode,
        item: { ...parent, ...media },
        candidate: video,
        pageUrl: parent?.code ? `https://www.instagram.com/p/${parent.code}/` : window.location.href,
        highlightId: extra.highlightId || "",
        highlightTitle: extra.highlightTitle || "",
        subIndex: entry.subIndex
      });
      if (record) {
        records.push(record);
      }
      continue;
    }

    const image = chooseBestCandidate(media?.image_versions2?.candidates);
    if (image?.url) {
      const record = makeProfileRecord({
        url: image.url,
        kind: "image",
        owner: media?.user?.username || parent?.user?.username || owner,
        mode,
        item: { ...parent, ...media },
        candidate: image,
        pageUrl: parent?.code ? `https://www.instagram.com/p/${parent.code}/` : window.location.href,
        highlightId: extra.highlightId || "",
        highlightTitle: extra.highlightTitle || "",
        subIndex: entry.subIndex
      });
      if (record) {
        records.push(record);
      }
    }
  }

  return records;
}

function extractGraphNodeMedia(node, owner, mode) {
  if (!node) {
    return [];
  }

  if (node.edge_sidecar_to_children?.edges?.length) {
    return node.edge_sidecar_to_children.edges.flatMap((edge, index) => {
      return extractGraphNodeMedia({ ...edge.node, taken_at_timestamp: node.taken_at_timestamp, shortcode: node.shortcode, subIndex: index + 1 }, owner, mode);
    });
  }

  const isVideo = Boolean(node.is_video || node.video_url);
  const url = isVideo ? node.video_url : node.display_url;
  if (!url) {
    return [];
  }

  const record = makeProfileRecord({
    url,
    kind: isVideo ? "video" : "image",
    owner,
    mode,
    item: node,
    candidate: {
      width: node.dimensions?.width || 0,
      height: node.dimensions?.height || 0
    },
    pageUrl: node.shortcode ? `https://www.instagram.com/p/${node.shortcode}/` : window.location.href,
    subIndex: node.subIndex || 0
  });

  return record ? [record] : [];
}

async function collectProfilePosts(user, limit, updateStatus) {
  const owner = user.username || parseProfileContext().owner;
  const records = [];
  let maxId = "";
  let page = 0;
  let more = true;

  while (more && records.length < limit) {
    page += 1;
    updateStatus(t("statusFetchingPosts", [String(records.length), String(limit)]));
    const suffix = maxId ? `&max_id=${encodeURIComponent(maxId)}` : "";
    const json = await fetchInstagramJson(`/api/v1/feed/user/${encodeURIComponent(user.id)}/?count=12${suffix}`);
    const items = Array.isArray(json?.items) ? json.items : [];

    for (const item of items) {
      records.push(...extractApiItemMedia(item, owner, "post"));
      if (records.length >= limit) {
        break;
      }
    }

    more = Boolean(json?.more_available && json?.next_max_id && items.length);
    maxId = json?.next_max_id || "";
    if (more) {
      await sleep(450);
    }

    if (page > 80) {
      break;
    }
  }

  if (!records.length) {
    const edges = user.edge_owner_to_timeline_media?.edges || [];
    for (const edge of edges) {
      records.push(...extractGraphNodeMedia(edge.node, owner, "post"));
    }
  }

  return records.slice(0, limit);
}

async function collectProfileStories(user, updateStatus) {
  const owner = user.username || parseProfileContext().owner;
  updateStatus(t("statusFetchingStories"));
  const context = {
    isStory: true,
    mode: "story",
    owner,
    key: `story-${owner}`,
    pageUrl: window.location.href
  };
  const json = await fetchInstagramJson(`/api/v1/feed/reels_media/?reel_ids=${encodeURIComponent(user.id)}`);
  return extractReelMedia(json, context, user.id);
}

function highlightTrayFromProfileUser(user) {
  const edges = user.edge_highlight_reels?.edges || [];
  return edges
    .map((edge) => edge.node)
    .filter(Boolean)
    .map((node) => ({
      id: node.id || node.reel_id,
      title: node.title || "highlight"
    }))
    .filter((item) => item.id);
}

function normalizeHighlightReelId(rawId) {
  const id = String(rawId || "");
  return id.startsWith("highlight:") ? id : `highlight:${id}`;
}

async function collectHighlightTray(user) {
  try {
    const json = await fetchInstagramJson(`/api/v1/highlights/${encodeURIComponent(user.id)}/highlights_tray/`);
    const tray = json?.tray || json?.highlight_tray || json?.reels || [];
    const items = Array.isArray(tray) ? tray : Object.values(tray);
    return items
      .map((item) => ({
        id: item.id || item.reel_id,
        title: item.title || item.highlight_title || "highlight"
      }))
      .filter((item) => item.id);
  } catch {
    return highlightTrayFromProfileUser(user);
  }
}

async function collectProfileHighlights(user, updateStatus) {
  const owner = user.username || parseProfileContext().owner;
  const tray = await collectHighlightTray(user);
  const records = [];

  for (let index = 0; index < tray.length; index += 1) {
    const highlight = tray[index];
    const reelId = normalizeHighlightReelId(highlight.id);
    updateStatus(t("statusFetchingHighlights", [String(index + 1), String(tray.length)]));
    try {
      const context = {
        isStory: true,
        mode: "highlight",
        owner,
        highlightId: reelId.replace(/^highlight:/, ""),
        highlightTitle: highlight.title || "highlight",
        key: reelId,
        pageUrl: window.location.href
      };
      const json = await fetchInstagramJson(`/api/v1/feed/reels_media/?reel_ids=${encodeURIComponent(reelId)}`);
      records.push(...extractReelMedia(json, context, reelId));
      await sleep(300);
    } catch {
      // Some highlight reels are empty, expired, or unavailable to the current account.
    }
  }

  return records;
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

function extensionForProfileItem(item, contentType = "") {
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

function dateForProfileItem(item) {
  const timestamp = Number(item.takenAt || 0);
  if (timestamp > 0) {
    return new Date(timestamp * 1000);
  }
  return new Date();
}

function buildProfileZipEntryName(item, index, extension, useFlatFolder) {
  const owner = sanitizePathPart(item.owner);
  const mode = sanitizePathPart(item.mode || "post");
  const date = dateForProfileItem(item).toISOString().slice(0, 10);
  const order = String(index + 1).padStart(4, "0");
  const highlight = item.highlightTitle ? `_${sanitizePathPart(item.highlightTitle)}` : "";
  const carousel = item.subIndex ? `_part${String(item.subIndex).padStart(2, "0")}` : "";

  if (useFlatFolder) {
    return `${order}_${owner}_${date}_${mode}${highlight}${carousel}_${item.kind}.${extension}`;
  }

  return `${owner}/${date}/${order}_${mode}${highlight}${carousel}_${item.kind}.${extension}`;
}

function buildProfileZipFilename(items, owner) {
  const date = new Date().toISOString().slice(0, 10);
  const safeOwner = sanitizePathPart(owner || items[0]?.owner || "instagram");
  return `InstagramBulk_${safeOwner}_${date}.zip`;
}

function asciiSlice(bytes, start, end) {
  return String.fromCharCode(...bytes.slice(start, end));
}

function validateProfileBytes(item, bytes, contentType) {
  if (!bytes.length) {
    return { ok: false, error: t("errEmptyFile") };
  }

  if (/text\/html|application\/json/i.test(contentType || "")) {
    return { ok: false, error: t("errMediaReturnedHtml", [contentType]) };
  }

  if (item.kind === "video") {
    if (bytes.length >= 12 && asciiSlice(bytes, 4, 8) === "ftyp") {
      return { ok: true, extension: "mp4" };
    }
    if (bytes.length >= 8 && asciiSlice(bytes, 4, 8) === "moof") {
      return { ok: false, error: t("errPartialMp4") };
    }
    return { ok: false, error: t("errInvalidMp4") };
  }

  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const isPng = bytes[0] === 0x89 && asciiSlice(bytes, 1, 4) === "PNG";
  const isWebp = asciiSlice(bytes, 0, 4) === "RIFF" && asciiSlice(bytes, 8, 12) === "WEBP";
  const isGif = asciiSlice(bytes, 0, 3) === "GIF";

  if (item.kind === "image" && (isJpeg || isPng || isWebp || isGif)) {
    return { ok: true, extension: extensionForProfileItem(item, contentType) };
  }

  return { ok: false, error: t("errInvalidMedia") };
}

async function fetchProfileItemBytes(item) {
  const response = await fetch(item.url, {
    credentials: "include",
    cache: "no-store"
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const contentType = response.headers.get("content-type") || "";
  const bytes = new Uint8Array(await response.arrayBuffer());
  const validation = validateProfileBytes(item, bytes, contentType);
  if (!validation.ok) {
    throw new Error(validation.error);
  }

  return {
    bytes,
    extension: validation.extension || extensionForProfileItem(item, contentType)
  };
}

const profileCrcTable = (() => {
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

function profileCrc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = profileCrcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function profileDosTimeDate(date) {
  const year = Math.max(date.getFullYear(), 1980);
  return {
    dosTime: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    dosDate: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  };
}

function profileWriteUint16(view, offset, value) {
  view.setUint16(offset, value, true);
}

function profileWriteUint32(view, offset, value) {
  view.setUint32(offset, value >>> 0, true);
}

function profileMakeHeader(length) {
  const bytes = new Uint8Array(length);
  return { bytes, view: new DataView(bytes.buffer) };
}

function profileConcatBytes(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

function createProfileZip(entries) {
  const encoder = new TextEncoder();
  const chunks = [];
  const centralDirectory = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const checksum = profileCrc32(entry.bytes);
    const { dosTime, dosDate } = profileDosTimeDate(entry.date || new Date());

    const local = profileMakeHeader(30);
    profileWriteUint32(local.view, 0, 0x04034b50);
    profileWriteUint16(local.view, 4, 20);
    profileWriteUint16(local.view, 6, 0x0800);
    profileWriteUint16(local.view, 8, 0);
    profileWriteUint16(local.view, 10, dosTime);
    profileWriteUint16(local.view, 12, dosDate);
    profileWriteUint32(local.view, 14, checksum);
    profileWriteUint32(local.view, 18, entry.bytes.length);
    profileWriteUint32(local.view, 22, entry.bytes.length);
    profileWriteUint16(local.view, 26, nameBytes.length);
    profileWriteUint16(local.view, 28, 0);
    chunks.push(local.bytes, nameBytes, entry.bytes);

    const central = profileMakeHeader(46);
    profileWriteUint32(central.view, 0, 0x02014b50);
    profileWriteUint16(central.view, 4, 20);
    profileWriteUint16(central.view, 6, 20);
    profileWriteUint16(central.view, 8, 0x0800);
    profileWriteUint16(central.view, 10, 0);
    profileWriteUint16(central.view, 12, dosTime);
    profileWriteUint16(central.view, 14, dosDate);
    profileWriteUint32(central.view, 16, checksum);
    profileWriteUint32(central.view, 20, entry.bytes.length);
    profileWriteUint32(central.view, 24, entry.bytes.length);
    profileWriteUint16(central.view, 28, nameBytes.length);
    profileWriteUint16(central.view, 30, 0);
    profileWriteUint16(central.view, 32, 0);
    profileWriteUint16(central.view, 34, 0);
    profileWriteUint16(central.view, 36, 0);
    profileWriteUint32(central.view, 38, 0);
    profileWriteUint32(central.view, 42, offset);
    centralDirectory.push(central.bytes, nameBytes);

    offset += local.bytes.length + nameBytes.length + entry.bytes.length;
  }

  const centralOffset = offset;
  const centralBytes = profileConcatBytes(centralDirectory);
  const end = profileMakeHeader(22);
  profileWriteUint32(end.view, 0, 0x06054b50);
  profileWriteUint16(end.view, 4, 0);
  profileWriteUint16(end.view, 6, 0);
  profileWriteUint16(end.view, 8, entries.length);
  profileWriteUint16(end.view, 10, entries.length);
  profileWriteUint32(end.view, 12, centralBytes.length);
  profileWriteUint32(end.view, 16, centralOffset);
  profileWriteUint16(end.view, 20, 0);

  return profileConcatBytes([...chunks, centralBytes, end.bytes]);
}

function triggerProfileZipDownload(zipBytes, filename) {
  const blobUrl = URL.createObjectURL(new Blob([zipBytes], { type: "application/zip" }));
  const link = document.createElement("a");
  link.href = blobUrl;
  link.download = filename;
  link.style.display = "none";
  document.documentElement.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
}

async function downloadProfileRecordsAsZip(records, options, updateStatus) {
  return runZipWorker(records, options, updateStatus);
}

let zipWorkerFrame = null;
let zipRequestCounter = 0;

async function ensureZipWorkerFrame() {
  if (zipWorkerFrame?.isConnected) {
    return zipWorkerFrame;
  }

  zipWorkerFrame = document.createElement("iframe");
  zipWorkerFrame.id = "ig-bulk-zip-worker";
  zipWorkerFrame.src = chrome.runtime.getURL("zip-worker.html");
  zipWorkerFrame.style.cssText = "position:fixed;width:1px;height:1px;left:-9999px;top:-9999px;border:0;opacity:0;pointer-events:none;";
  document.documentElement.append(zipWorkerFrame);

  await new Promise((resolve) => {
    zipWorkerFrame.addEventListener("load", resolve, { once: true });
    window.setTimeout(resolve, 1200);
  });

  return zipWorkerFrame;
}

async function runZipWorker(records, options, updateStatus) {
  const frame = await ensureZipWorkerFrame();
  const requestId = `zip-${Date.now()}-${zipRequestCounter += 1}`;
  const extensionOrigin = new URL(chrome.runtime.getURL("zip-worker.html")).origin;

  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      window.removeEventListener("message", handleMessage);
      reject(new Error(t("errZipWorkerTimeout")));
    }, 20 * 60 * 1000);

    function cleanup() {
      window.clearTimeout(timeout);
      window.removeEventListener("message", handleMessage);
    }

    function handleMessage(event) {
      if (event.origin !== extensionOrigin) {
        return;
      }

      const message = event.data;
      if (message?.source !== "IG_BULK_ZIP_WORKER" || message.requestId !== requestId) {
        return;
      }

      if (message.type === "IG_BULK_ZIP_PROGRESS") {
        updateStatus(message.status || t("statusZipPreparing"));
        return;
      }

      cleanup();
      if (message.type === "IG_BULK_ZIP_DONE") {
        resolve(message.result || { saved: 0, failed: 0 });
      } else {
        reject(new Error(message.error || t("errZipWorkerFailed")));
      }
    }

    window.addEventListener("message", handleMessage);
    frame.contentWindow.postMessage({
      type: "IG_BULK_ZIP_START",
      requestId,
      records,
      options
    }, extensionOrigin);
  });
}

async function runProfileBulkDownload(profileContext, options, updateStatus) {
  updateStatus(t("statusFetchingProfile"));
  const user = await fetchProfileUser(profileContext.owner);
  const records = [];
  const notes = [];

  if (options.posts) {
    try {
      records.push(...await collectProfilePosts(user, options.maxPosts, updateStatus));
    } catch (error) {
      notes.push(t("postsFailed", [error?.message || String(error)]));
      const fallbackEdges = user.edge_owner_to_timeline_media?.edges || [];
      for (const edge of fallbackEdges) {
        records.push(...extractGraphNodeMedia(edge.node, user.username || profileContext.owner, "post"));
      }
    }
  }

  if (options.stories) {
    try {
      records.push(...await collectProfileStories(user, updateStatus));
    } catch (error) {
      notes.push(t("storiesFailed", [error?.message || String(error)]));
    }
  }

  if (options.highlights) {
    try {
      records.push(...await collectProfileHighlights(user, updateStatus));
    } catch (error) {
      notes.push(t("highlightsFailed", [error?.message || String(error)]));
    }
  }

  const unique = uniqueRecords(records);
  if (!unique.length) {
    throw new Error(notes.length ? notes.join(" | ") : t("errNoDownloadableMedia"));
  }

  updateStatus(t("statusUniqueMediaFound", [String(unique.length)]));
  const result = await downloadProfileRecordsAsZip(unique, { ...options, owner: user.username || profileContext.owner }, updateStatus);
  const skipped = result.failed ? t("skippedMediaSuffix", [String(result.failed)]) : "";
  const noteText = notes.length ? t("notePrefix", [notes.join(" | ")]) : "";
  updateStatus(`${t("statusZipDownloadedProfile", [String(result.saved)])}${skipped}${noteText}`);
  return result;
}

function ensureProfileStyles() {
  if (document.getElementById("ig-bulk-profile-style")) {
    return;
  }

  const style = document.createElement("style");
  style.id = "ig-bulk-profile-style";
  style.textContent = `
    #ig-bulk-profile-entry {
      display: flex;
      justify-content: center;
      margin-top: 10px;
      width: 100%;
      min-width: 116px;
      z-index: 20;
    }
    #ig-bulk-profile-button {
      border: 1px solid rgb(15 118 110 / 0.92);
      border-radius: 8px;
      background: linear-gradient(135deg, #0f766e, #14b8a6);
      color: #fff;
      cursor: pointer;
      font: 720 12px/1.2 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      min-height: 34px;
      padding: 8px 12px;
      text-align: center;
      box-shadow: 0 10px 26px rgb(15 118 110 / 0.22);
      transition: transform 140ms ease, box-shadow 140ms ease, filter 140ms ease;
    }
    #ig-bulk-profile-button:hover {
      filter: saturate(1.08);
      box-shadow: 0 14px 30px rgb(15 118 110 / 0.28);
      transform: translateY(-1px);
    }
    #ig-bulk-modal-backdrop {
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      display: grid;
      place-items: center;
      background: rgb(15 23 42 / 0.56);
      backdrop-filter: blur(3px);
      font: 13px/1.4 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    #ig-bulk-modal {
      width: min(420px, calc(100vw - 28px));
      border: 1px solid #dce1e8;
      border-radius: 12px;
      background:
        radial-gradient(circle at 22px 0, rgb(15 118 110 / 0.12), transparent 170px),
        #fff;
      color: #15171a;
      box-shadow: 0 24px 70px rgb(0 0 0 / 0.32);
      padding: 18px;
    }
    #ig-bulk-modal h2 {
      margin: 0 0 5px;
      font-size: 17px;
      line-height: 1.2;
      color: #101828;
    }
    #ig-bulk-modal .ig-bulk-subtitle {
      margin: 0 0 12px;
      color: #667085;
      font-size: 12px;
      font-weight: 600;
    }
    .ig-bulk-options {
      display: grid;
      gap: 9px;
      margin: 10px 0 12px;
    }
    .ig-bulk-options label {
      display: flex;
      align-items: center;
      gap: 8px;
      color: #15171a;
      font-weight: 600;
    }
    .ig-bulk-options input[type="checkbox"] {
      width: 16px;
      height: 16px;
      accent-color: #0f766e;
    }
    .ig-bulk-limit {
      display: grid;
      gap: 4px;
      color: #68707d;
    }
    .ig-bulk-limit input {
      height: 34px;
      border: 1px solid #dce1e8;
      border-radius: 7px;
      background: #fff;
      color: #15171a;
      padding: 0 9px;
    }
    .ig-bulk-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 12px;
    }
    .ig-bulk-actions button {
      min-height: 34px;
      border: 1px solid #dce1e8;
      border-radius: 7px;
      background: #fff;
      color: #15171a;
      cursor: pointer;
      font-weight: 700;
      padding: 0 12px;
      transition: transform 140ms ease, border-color 140ms ease, background 140ms ease;
    }
    .ig-bulk-actions button:hover:not(:disabled) {
      border-color: rgb(15 118 110 / 0.42);
      transform: translateY(-1px);
    }
    .ig-bulk-actions .primary {
      border-color: #0f766e;
      background: #0f766e;
      color: #fff;
    }
    .ig-bulk-actions button:disabled {
      cursor: not-allowed;
      opacity: 0.6;
    }
    #ig-bulk-status {
      min-height: 20px;
      margin-top: 10px;
      color: #68707d;
      overflow-wrap: anywhere;
    }
    .ig-bulk-credit {
      display: flex;
      justify-content: center;
      gap: 7px;
      margin: 12px 0 0;
      color: #7b8494;
      font-size: 11px;
      font-weight: 650;
    }
    .ig-bulk-credit a {
      color: inherit;
      text-decoration: none;
      opacity: 0.82;
    }
    .ig-bulk-credit a:hover {
      color: #0b5f59;
      opacity: 1;
    }
    @media (prefers-reduced-motion: reduce) {
      #ig-bulk-profile-button,
      .ig-bulk-actions button {
        transition: none;
      }
      #ig-bulk-profile-button:hover,
      .ig-bulk-actions button:hover:not(:disabled) {
        transform: none;
      }
    }
  `;
  document.documentElement.append(style);
}

function ensureProfileButton() {
  const context = parseProfileContext();
  const existing = document.getElementById("ig-bulk-profile-entry");

  if (!context.isProfile) {
    existing?.remove();
    return;
  }

  ensureProfileStyles();

  const header = document.querySelector("main header") || document.querySelector("header");
  if (!header) {
    return;
  }

  let entry = existing;
  if (!entry) {
    entry = document.createElement("div");
    entry.id = "ig-bulk-profile-entry";
    const button = document.createElement("button");
    button.id = "ig-bulk-profile-button";
    button.type = "button";
    button.textContent = t("profileBtnDownload");
    button.addEventListener("click", () => openProfileDownloadModal(parseProfileContext()));
    entry.append(button);
  }

  entry.dataset.owner = context.owner;
  const avatar = header.querySelector("img");
  const avatarContainer = avatar?.closest("a, div");

  if (avatarContainer?.parentElement && !avatarContainer.parentElement.contains(entry)) {
    avatarContainer.insertAdjacentElement("afterend", entry);
    return;
  }

  if (!header.contains(entry)) {
    header.prepend(entry);
  }
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function openProfileDownloadModal(profileContext) {
  if (!profileContext?.isProfile) {
    return;
  }

  ensureProfileStyles();
  document.getElementById("ig-bulk-modal-backdrop")?.remove();

  const backdrop = document.createElement("div");
  backdrop.id = "ig-bulk-modal-backdrop";
  backdrop.innerHTML = `
    <section id="ig-bulk-modal" role="dialog" aria-modal="true" aria-label="${escapeHtml(t("modalAriaLabel"))}">
      <h2>${escapeHtml(t("modalTitle", [profileContext.owner]))}</h2>
      <p class="ig-bulk-subtitle">${escapeHtml(t("modalSubtitle"))}</p>
      <div class="ig-bulk-options">
        <label><input id="ig-bulk-all" type="checkbox" checked> ${escapeHtml(t("modalSelectAll"))}</label>
        <label><input class="ig-bulk-kind" id="ig-bulk-posts" type="checkbox" checked> ${escapeHtml(t("modalPosts"))}</label>
        <label><input class="ig-bulk-kind" id="ig-bulk-stories" type="checkbox" checked> ${escapeHtml(t("modalStories"))}</label>
        <label><input class="ig-bulk-kind" id="ig-bulk-highlights" type="checkbox" checked> ${escapeHtml(t("modalHighlights"))}</label>
        <label><input id="ig-bulk-flat" type="checkbox" checked> ${escapeHtml(t("modalFlatFolder"))}</label>
        <label class="ig-bulk-limit">${escapeHtml(t("modalPostLimit"))} <input id="ig-bulk-max-posts" type="number" min="1" max="2000" value="300"></label>
      </div>
      <div class="ig-bulk-actions">
        <button id="ig-bulk-close" type="button">${escapeHtml(t("modalClose"))}</button>
        <button id="ig-bulk-start" class="primary" type="button">${escapeHtml(t("modalStart"))}</button>
      </div>
      <p id="ig-bulk-status">${escapeHtml(t("modalReady"))}</p>
      <div class="ig-bulk-credit">
        <a href="https://kadirates.dev/" target="_blank" rel="noreferrer">kadirates.dev</a>
        <span aria-hidden="true">·</span>
        <a href="https://github.com/kadiratesdev/" target="_blank" rel="noreferrer">GitHub</a>
      </div>
    </section>
  `;

  document.documentElement.append(backdrop);

  const all = backdrop.querySelector("#ig-bulk-all");
  const kinds = [...backdrop.querySelectorAll(".ig-bulk-kind")];
  const close = backdrop.querySelector("#ig-bulk-close");
  const start = backdrop.querySelector("#ig-bulk-start");
  const status = backdrop.querySelector("#ig-bulk-status");
  const updateStatus = (text) => {
    status.textContent = text;
  };

  all.addEventListener("change", () => {
    for (const checkbox of kinds) {
      checkbox.checked = all.checked;
    }
  });

  for (const checkbox of kinds) {
    checkbox.addEventListener("change", () => {
      all.checked = kinds.every((item) => item.checked);
    });
  }

  close.addEventListener("click", () => backdrop.remove());
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) {
      backdrop.remove();
    }
  });

  start.addEventListener("click", async () => {
    const options = {
      posts: backdrop.querySelector("#ig-bulk-posts").checked,
      stories: backdrop.querySelector("#ig-bulk-stories").checked,
      highlights: backdrop.querySelector("#ig-bulk-highlights").checked,
      flatFolder: backdrop.querySelector("#ig-bulk-flat").checked,
      maxPosts: Math.min(Math.max(Number(backdrop.querySelector("#ig-bulk-max-posts").value) || 300, 1), 2000)
    };

    if (!options.posts && !options.stories && !options.highlights) {
      updateStatus(t("modalSelectOneType"));
      return;
    }

    start.disabled = true;
    close.disabled = true;
    try {
      await runProfileBulkDownload(profileContext, options, updateStatus);
    } catch (error) {
      updateStatus(error?.message || String(error));
    } finally {
      start.disabled = false;
      close.disabled = false;
    }
  });
}

function uniqueRecords(records) {
  const map = new Map();
  for (const record of records) {
    try {
      const url = new URL(record.url);
      const key = `${url.hostname}${url.pathname}`.toLowerCase();
      map.set(key, record);
    } catch {
      map.set(record.url, record);
    }
  }
  return [...map.values()];
}

async function sendContext() {
  const context = parseInstagramContext();
  if (!context.isStory) {
    return { ok: false, context };
  }

  return chrome.runtime.sendMessage({
    type: "IG_BULK_CONTEXT",
    pageUrl: window.location.href,
    context
  });
}

async function collectAndSend({ force = false } = {}) {
  const context = parseInstagramContext();
  if (!context.isStory) {
    return { ok: false, items: [], reason: t("reasonNotStoryPage") };
  }

  let apiItems = [];
  let apiError = "";
  try {
    apiItems = await collectApiMedia(context, { force });
  } catch (error) {
    apiError = error?.message || String(error);
  }

  const items = uniqueRecords([
    ...apiItems,
    ...collectElementMedia(),
    ...collectPerformanceVideos()
  ]);

  const signature = items
    .map((item) => item.url)
    .sort()
    .join("|");

  if (!force && signature && signature === lastSentSignature) {
    return { ok: true, items, skipped: true };
  }

  lastSentSignature = signature;

  const response = await chrome.runtime.sendMessage({
    type: "IG_BULK_MEDIA_FOUND",
    pageUrl: window.location.href,
    context,
    items
  });

  return { ok: true, items, apiError, response };
}

function scheduleScan() {
  window.clearTimeout(scheduledScan);
  ensureProfileButton();
  scheduledScan = window.setTimeout(() => {
    if (parseInstagramContext().isStory) {
      collectAndSend().catch(() => {});
    }
  }, 450);
}

function elementLabel(element) {
  return [
    element.getAttribute("aria-label"),
    element.getAttribute("title"),
    element.textContent
  ].filter(Boolean).join(" ").trim().toLowerCase();
}

function isClickableVisible(element) {
  const rect = element.getBoundingClientRect();
  if (rect.width < 8 || rect.height < 8) {
    return false;
  }
  if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= window.innerHeight || rect.left >= window.innerWidth) {
    return false;
  }

  const style = window.getComputedStyle(element);
  return style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity || 1) > 0.05;
}

function findNextControl() {
  const clickables = [...document.querySelectorAll("button, [role='button'], a")].filter(isClickableVisible);

  const labelled = clickables.find((element) => {
    const label = elementLabel(element);
    return IG_BULK_NEXT_LABELS.some((word) => label.includes(word));
  });

  if (labelled) {
    return labelled;
  }

  const rightSideCandidates = clickables
    .map((element) => ({ element, rect: element.getBoundingClientRect() }))
    .filter(({ rect }) => {
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      return (
        centerX > window.innerWidth * 0.55 &&
        centerY > window.innerHeight * 0.15 &&
        centerY < window.innerHeight * 0.85 &&
        rect.width <= 120 &&
        rect.height <= 120
      );
    })
    .sort((a, b) => b.rect.left - a.rect.left);

  return rightSideCandidates[0]?.element || null;
}

function clickElement(element) {
  const rect = element.getBoundingClientRect();
  const clientX = rect.left + rect.width / 2;
  const clientY = rect.top + rect.height / 2;
  const options = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX,
    clientY
  };

  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    element.dispatchEvent(new MouseEvent(type, options));
  }
}

function dispatchArrowRight() {
  const options = {
    key: "ArrowRight",
    code: "ArrowRight",
    keyCode: 39,
    which: 39,
    bubbles: true,
    cancelable: true
  };
  document.dispatchEvent(new KeyboardEvent("keydown", options));
  document.body?.dispatchEvent(new KeyboardEvent("keydown", options));
  document.dispatchEvent(new KeyboardEvent("keyup", options));
}

async function goNext() {
  const control = findNextControl();
  if (control) {
    clickElement(control);
    return true;
  }

  dispatchArrowRight();
  return false;
}

function sleep(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function autoCollect({ steps = 40, delay = 1800 } = {}) {
  if (autoCollectRunning) {
    return { ok: false, error: t("errAutoCollectRunning") };
  }

  autoCollectRunning = true;

  try {
    let moved = 0;
    let stagnant = 0;
    let previousSignature = "";

    for (let index = 0; index < steps; index += 1) {
      const result = await collectAndSend({ force: true });
      const signature = [
        window.location.href,
        ...result.items.map((item) => item.url).sort()
      ].join("|");

      if (signature === previousSignature) {
        stagnant += 1;
      } else {
        stagnant = 0;
        previousSignature = signature;
      }

      const clicked = await goNext();
      if (clicked) {
        moved += 1;
      }

      await sleep(delay);

      if (!clicked && stagnant >= 2) {
        break;
      }
    }

    await collectAndSend({ force: true });
    return { ok: true, moved };
  } finally {
    autoCollectRunning = false;
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message?.type?.startsWith("IG_BULK_")) {
    return false;
  }

  (async () => {
    switch (message.type) {
      case "IG_BULK_SCAN_NOW":
        await sendContext();
        return collectAndSend({ force: true });

      case "IG_BULK_AUTO_COLLECT":
        await sendContext();
        return autoCollect({
          steps: Number(message.steps) || 40,
          delay: Number(message.delay) || 1800
        });

      default:
        return { ok: false, error: `Content script bu mesajı işleyemiyor: ${message.type}` };
    }
  })()
    .then(sendResponse)
    .catch((error) => {
      sendResponse({ ok: false, error: error?.message || String(error) });
    });

  return true;
});

ensureProfileButton();
sendContext().catch(() => {});
scheduleScan();

const observer = new MutationObserver(scheduleScan);
observer.observe(document.documentElement, {
  subtree: true,
  childList: true,
  attributes: true,
  attributeFilter: ["src", "srcset", "poster", "class", "style"]
});

window.addEventListener("popstate", () => {
  ensureProfileButton();
  sendContext().catch(() => {});
  scheduleScan();
});

window.setInterval(() => {
  ensureProfileButton();
  sendContext().catch(() => {});
  if (parseInstagramContext().isStory) {
    collectAndSend().catch(() => {});
  }
}, 2500);
