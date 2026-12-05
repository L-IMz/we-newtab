/*
 * 壁纸库：从原生宿主拿扫描结果，组装 state.walls，渲染分组列表与封面。
 *
 * 缓存分两层：
 *   宿主侧 scan-cache.json —— 根目录指纹没变就不重读 project.json；
 *   扩展侧 chrome.storage 的 wallsCache —— 新标签页先用快照点亮界面，
 *   15 分钟内连宿主都不问（一次原生调用光进程启动就要 300–500ms）。
 */
"use strict";

function inferType(project) {
  const raw = String(project.type || "").toLowerCase();
  if (TYPE_LABEL[raw]) return raw;
  const file = String(project.file || "").toLowerCase();
  if (file.endsWith(".mp4") || file.endsWith(".webm")) return "video";
  if (file.endsWith(".html")) return "web";
  if (file.endsWith(".gif")) return "gif";
  return "scene";
}


async function mapPool(items, limit, worker) {
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = index++;
      await worker(items[current], current);
    }
  });
  await Promise.all(runners);
}

let hostScanCache = null;
let hostScanAt = 0;

const WALLS_CACHE_KEY = "wallsCache";
// 快照有效期：这段时间内新标签页直接用上次结果，完全不碰原生宿主
// （一次原生调用光进程启动就要 300–500ms，比扫描本身还贵）
const WALLS_CACHE_TTL = 15 * 60 * 1000;

let wallsCacheState = null;

async function readWallsCache() {
  try {
    const cache = (await chrome.storage.local.get(WALLS_CACHE_KEY))[WALLS_CACHE_KEY];
    if (!cache || !Array.isArray(cache.walls) || !cache.walls.length) return null;
    if (typeof cache.at !== "number") return null;
    return cache;
  } catch {
    return null;
  }
}

// 先把上次的结果摆出来（对应 DSH「启动先读快照」的那一步）
async function primeWallsFromCache() {
  const cache = await readWallsCache();
  if (!cache) return false;
  wallsCacheState = cache;
  if (state.walls.length) return true;
  if (Array.isArray(cache.roots)) state.hostRoots = cache.roots;
  state.walls = cache.walls;
  await renderWalls();
  return true;
}

async function saveWallsCache(roots, walls) {
  const payload = { at: Date.now(), roots, walls };
  wallsCacheState = payload;
  try {
    await chrome.storage.local.set({ [WALLS_CACHE_KEY]: payload });
  } catch {

  }
}

// 快照还新鲜就不用重扫；只有过期、手动重扫或还没扫出过东西才真的去问宿主
function wallsCacheFresh() {
  if (!wallsCacheState || !state.walls.length) return false;
  return Date.now() - wallsCacheState.at < WALLS_CACHE_TTL;
}

async function rescan(force) {
  if (!force && wallsCacheFresh()) return;
  const fresh = !force && hostScanCache && Date.now() - hostScanAt < 30000;
  const hostScan = fresh ? hostScanCache : await scanWalls(force).catch(() => null);
  if (!fresh && hostScan) {
    hostScanCache = hostScan;
    hostScanAt = Date.now();
  }
  if (hostScan && Array.isArray(hostScan.roots)) state.hostRoots = hostScan.roots;
  if (hostScan && hostScan.entries && hostScan.entries.length) {
    const port = await ensureWebService();
    const walls = new Array(hostScan.entries.length).fill(null);
    await mapPool(hostScan.entries, 12, async (item, index) => {
      const base = `http://127.0.0.1:${port}/asset/${encodeURIComponent(item.hostId)}`;
      let project = item.project || null;
      if (!project) {
        try {
          const res = await fetch(`${base}/project.json`);
          if (res.ok) project = await res.json();
        } catch {
          project = null;
        }
      }
      if (!project) return;
      walls[index] = {
        id: `host:${item.hostId}`,
        hostId: item.hostId,
        name: String(item.dir || "").split(/[\\/]/).pop(),
        title: project.title || item.title || item.dir,
        type: inferType(project),
        dir: null,
        root: "host",
        project,
        previewRel: project.preview || item.preview || "",
        rating: ratingTier({ project }),
      };
    });
    const validWalls = walls.filter(Boolean);
    if (validWalls.length) {
      state.walls = validWalls.sort((a, b) => a.title.localeCompare(b.title, "zh-CN"));
      await renderWalls();
      await saveWallsCache(hostScan.roots, state.walls);
      // 只有手动重扫才回报数量，启动时静默（否则每开一个标签页都弹一次）
      if (force) notice(`找到 ${validWalls.length} 张壁纸`);
      return;
    }
  }
  state.walls = [];
  await renderWalls();
  notice("没扫到壁纸：确认辅助程序已装好，或点「安装教程」看一遍");
}

async function previewUrl(wall) {
  if (!wall.hostId) return null;
  // 走缓存渲染时本地服务端口可能还没就绪，这里等一下，别把封面判死
  const port = state.webPort || (await ensureWebService());
  return port ? `http://127.0.0.1:${port}/thumb/${encodeURIComponent(wall.hostId)}` : "";
}

// 重画列表前先丢掉封面 URL 缓存，避免同一张卡复用旧地址
function resetPreviews() {
  state.previewCache.clear();
}

let previewObserver = null;

function ensurePreviewObserver() {
  if (previewObserver) return previewObserver;
  previewObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        previewObserver.unobserve(entry.target);
        loadPreview(entry.target);
      }
    },
    { root: $("panel"), rootMargin: "400px" }
  );
  return previewObserver;
}

async function loadPreview(card) {
  const wall = state.walls.find((item) => item.id === card.dataset.id);
  if (!wall) return;
  let url = state.previewCache.get(wall.id);
  if (!url) {
    url = await previewUrl(wall);
    if (!url) {
      // 卡片已经被取消观察了，宿主没及时起来就给一次延期重试，别让它永远空着
      if (!card.dataset.previewRetried) {
        card.dataset.previewRetried = "1";
        setTimeout(() => loadPreview(card), 1500);
      }
      return;
    }
    state.previewCache.set(wall.id, url);
  }
  const image = document.createElement("img");
  image.src = url;
  image.alt = "";
  image.loading = "lazy";
  card.insertBefore(image, card.firstChild);
}

const WALL_GROUPS = [
  { type: "scene", label: "场景壁纸" },
  { type: "video", label: "视频壁纸" },
  { type: "web", label: "网页壁纸" },
  { type: "image", label: "图片壁纸" },
  { type: "gif", label: "动态图片" },
];
const MAX_PREVIEW = 50;

function wallCard(wall) {
  const card = document.createElement("button");
  card.className = "card";
  card.title = wall.title;
  card.dataset.id = wall.id;
  if (state.current && state.current.id === wall.id) card.classList.add("active");

  const name = document.createElement("span");
  name.className = "name";
  name.textContent = wall.title;
  card.appendChild(name);

  card.addEventListener("click", () => play(wall).catch(reportError));
  return card;
}

async function renderWalls() {
  const box = $("walls");
  box.textContent = "";
  const allow = ratingAllowSet();
  const visible = state.walls.filter((wall) => allow.has(wall.rating));
  $("count").textContent = String(visible.length);
  resetPreviews();
  const observer = ensurePreviewObserver();

  for (const group of WALL_GROUPS) {
    const items = visible.filter((wall) => wall.type === group.type);
    if (!items.length) continue;

    const section = document.createElement("div");
    section.className = "wallGroup";

    const head = document.createElement("div");
    head.className = "wallGroupHead";
    head.textContent = group.label;
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = String(items.length);
    head.appendChild(badge);
    section.appendChild(head);

    const list = document.createElement("div");
    list.className = "wallList";
    section.appendChild(list);

    for (const wall of items) {
      const card = wallCard(wall);
      list.appendChild(card);
      observer.observe(card);
    }

    if (items.length > MAX_PREVIEW) {
      list.classList.add("scrollable");
      alignWallHeight(list);
      const more = document.createElement("p");
      more.className = "hint wallMore";
      more.textContent = `共 ${items.length} 张，框内滚动查看全部`;
      section.appendChild(more);
    }
    box.appendChild(section);
  }
}

function wallListMax(cardHeight) {
  const gap = 8;
  const rows = 5;
  return Math.round(rows * cardHeight + (rows - 1) * gap + 20);
}

function alignWallHeight(list) {
  const card = list.querySelector(".card");
  if (!card) return;
  const height = card.getBoundingClientRect().height;
  if (height < 20) return;
  list.style.setProperty("--wall-max", `${wallListMax(height)}px`);
}

function alignAllWallLists() {
  const lists = [...document.querySelectorAll(".wallList.scrollable")];
  const heights = lists.map((list) => {
    const card = list.querySelector(".card");
    return card ? card.getBoundingClientRect().height : 0;
  });
  lists.forEach((list, index) => {
    if (heights[index] < 20) return;
    list.style.setProperty("--wall-max", `${wallListMax(heights[index])}px`);
  });
}

const WE_WORKSHOP_URL = "https://steamcommunity.com/app/431960/workshop/";

function openSteamWorkshop() {
  const url = WE_WORKSHOP_URL;
  try {
    if (chrome?.tabs?.create) {
      const opened = chrome.tabs.create({ url });
      if (opened && typeof opened.catch === "function") {
        opened.catch(() => window.open(url, "_blank"));
      }
      return;
    }
  } catch {

  }
  window.open(url, "_blank");
}
