/*
 * 原生宿主桥（com.we.newtab.gpu）。
 * 宿主是唯一的本地能力来源：扫盘、封面与静态资源 http 源、显卡偏好、media-bridge 生命周期。
 * 每条命令都是「连上 → 发一条 JSON → 收一条 JSON → 断开」，一次约 300–500ms，
 * 所以能用缓存就别调（见 library.js 的 wallsCache）。
 */
"use strict";

let webPortAt = 0;
let webPortPending = null;
let webPortFailedAt = 0;

async function ensureWebService(force) {
  if (!force && state.webPort && Date.now() - webPortAt < 30000) return state.webPort;
  // 宿主没装时别让每张封面各起一个进程，失败后冷却 10 秒
  if (!force && !state.webPort && Date.now() - webPortFailedAt < 10000) return 0;
  // 并发调用共享同一次原生请求：渲染封面时每张卡片都会来要端口，
  // 不合并就会各起一个宿主进程（每次约 350ms）
  if (webPortPending) return webPortPending;
  const task = (async () => {
    try {
      const res = await nativeRequest({ cmd: "web-serve" });
      if (res && res.ok && res.port) {
        state.webPort = res.port;
        webPortAt = Date.now();
        return res.port;
      }
    } catch {

    }
    state.webPort = 0;
    webPortFailedAt = Date.now();
    return 0;
  })();
  webPortPending = task;
  try {
    return await task;
  } finally {
    if (webPortPending === task) webPortPending = null;
  }
}

const GPU_HOST = "com.we.newtab.gpu";

let rendererCache = null;

function rendererName() {
  if (rendererCache) return rendererCache;
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
    if (!gl) return (rendererCache = "不可用");
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const name = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : "未知";
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    rendererCache = name;
    return name;
  } catch {
    return (rendererCache = "未知");
  }
}

function nativeRequest(message) {
  return new Promise((resolve, reject) => {
    let port;
    try {
      port = chrome.runtime.connectNative(GPU_HOST);
    } catch (error) {
      reject(new Error("未安装辅助程序"));
      return;
    }
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        port.disconnect();
      } catch {

      }
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error("辅助程序无响应")), 5000);
    port.onMessage.addListener((res) => finish(resolve, res));
    port.onDisconnect.addListener(() => {
      const err = chrome.runtime.lastError;
      finish(reject, new Error(err ? err.message : "辅助程序已退出"));
    });
    try {
      port.postMessage(message);
    } catch (error) {
      finish(reject, error);
    }
  });
}

const GPU_OPTIONS = [
  [2, "gpuHigh", "独显"],
  [1, "gpuLow", "核显"],
  [0, "gpuAuto", "自动"],
];

function applyGpuSelection(pref) {
  for (const [value, id] of GPU_OPTIONS) {
    const button = $(id);
    if (!button) continue;
    const active = Number(value) === Number(pref);
    button.classList.toggle("selected", active);
    button.setAttribute("aria-pressed", String(active));
  }
}

let gpuCheckedAt = 0;

async function refreshGpu(keepMessage) {
  $("gpuRenderer").textContent = `当前渲染器：${rendererName()}`;
  if (!keepMessage && Date.now() - gpuCheckedAt < 5000) return;
  gpuCheckedAt = Date.now();
  try {
    const res = await nativeRequest({ cmd: "status" });
    const browser = (res.browsers || [])[0];
    const pref = browser ? Number(browser.pref) : 0;
    applyGpuSelection(pref);
    $("gpuState").textContent = pref === 2 ? "独显" : pref === 1 ? "核显" : "自动";
    $("gpuInstall").hidden = true;
    if (!keepMessage) $("gpuMsg").textContent = "";
  } catch (error) {
    applyGpuSelection(-1);
    $("gpuState").textContent = "未安装";
    $("gpuInstall").hidden = false;
    if (!keepMessage) $("gpuMsg").textContent = "";
  }
}

// 写入显卡偏好：改的是 HKCU\Software\Microsoft\DirectX\UserGpuPreferences，重启浏览器才生效
async function setGpu(pref) {
  try {
    const res = await nativeRequest({ cmd: "set", pref });
    if (!res.ok) {
      $("gpuMsg").textContent = res.error || "写入失败";
      return;
    }
    applyGpuSelection(pref);
    $("gpuState").textContent = pref === 2 ? "独显" : pref === 1 ? "核显" : "自动";
    $("gpuMsg").textContent = "已写入系统设置，完全退出并重新打开浏览器后生效。";
    notice("显卡偏好已更新，重启浏览器后生效");
  } catch (error) {
    $("gpuMsg").textContent = `${error.message || error} —— 先安装辅助程序`;
    $("gpuInstall").hidden = false;
  }
}

const INSTALLER_FILES = ["install.ps1", "uninstall.ps1", "WeGpuHost.cs"];

// 等单个下载真正落盘再返回：downloads.download 只保证「开始下载」，
// 中途失败（磁盘满、被拦、路径冲突）不会抛错，只能靠状态变化判定。
function waitDownloadDone(id) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok, reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(onChanged);
      resolve({ ok, reason: reason || "" });
    };
    const onChanged = (delta) => {
      if (delta.id !== id) return;
      const state = delta.state && delta.state.current;
      if (state === "complete") finish(true);
      else if (state === "interrupted") finish(false, (delta.error && delta.error.current) || "被中断");
    };
    const timer = setTimeout(() => finish(false, "超时"), 20000);
    chrome.downloads.onChanged.addListener(onChanged);
    // 极快的下载可能在挂上监听前就完成了，补查一次
    chrome.downloads.search({ id }, (items) => {
      const item = items && items[0];
      if (!item) return;
      if (item.state === "complete") finish(true);
      else if (item.state === "interrupted") finish(false, item.error || "被中断");
    });
  });
}

async function downloadInstaller() {
  const failed = [];
  for (let i = 0; i < INSTALLER_FILES.length; i++) {
    const name = INSTALLER_FILES[i];
    status(`下载中 ${i + 1}/${INSTALLER_FILES.length}…`);
    try {
      const id = await chrome.downloads.download({
        url: chrome.runtime.getURL(`native/${name}`),
        filename: `we-newtab-gpu/${name}`,
        conflictAction: "overwrite",
      });
      const done = await waitDownloadDone(id);
      // 单个文件失败不影响后面两个继续下
      if (!done.ok) {
        console.warn("[download]", name, done.reason || "未完成");
        failed.push(name);
      }
    } catch (error) {
      console.warn("[download]", name, error?.message || error);
      failed.push(name);
    }
  }

  if (failed.length) {
    status(`没下完：${failed.join("、")}`);
    $("gpuMsg").textContent = "有文件没下载成功，再点一次「下载安装脚本」。";
    return;
  }
  status("下好了");
  $("gpuMsg").textContent = "已经存到「下载\\we-newtab-gpu」，进去跑 install.ps1 就行。";
}

function bindGpu() {
  $("gpuHigh").addEventListener("click", () => setGpu(2));
  $("gpuLow").addEventListener("click", () => setGpu(1));
  $("gpuAuto").addEventListener("click", () => setGpu(0));
  $("gpuDownload").addEventListener("click", downloadInstaller);
  $("gpuRetry").addEventListener("click", () => refreshGpu());
  refreshGpu();
}

function bridgeBase() {
  return `http://127.0.0.1:${Math.max(1, Number(state.settings.bridgePort) || 8765)}`;
}

async function bridgeNow() {
  const res = await Promise.race([
    fetch(`${bridgeBase()}/v1/now`, { cache: "no-store" }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("超时")), 1500)),
  ]);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

let bridgeCheckedAt = 0;

// 其它窗口对浏览器标签页的遮挡（宿主演算并集面积，返回 0–1 覆盖率）
// 宿主侧壁纸扫描（Steam / WE projects），失败返回 null 交给 FSA 回退
async function videoPrepare(hostId, path, fps) {
  try {
    return await nativeRequest({ cmd: "video-prepare", id: hostId, path, fps });
  } catch {
    return { ok: false };
  }
}

async function bridgePortScan() {
  try {
    return await nativeRequest({ cmd: "bridge-port-scan" });
  } catch {
    return { ok: false, ports: [], port: 0 };
  }
}

// 宿主侧壁纸扫描（Steam 库 + 盘符兜底），失败返回 null
async function scanWalls(force) {
  try {
    const res = await nativeRequest({ cmd: "wall-scan", force: !!force });
    return res && res.ok ? res : null;
  } catch {
    return null;
  }
}

async function windowCoverage(rect) {
  try {
    return await nativeRequest({
      cmd: "window-coverage",
      x: rect.x, y: rect.y, w: rect.w, h: rect.h,
      dpr: window.devicePixelRatio || 1,
    });
  } catch {
    return { ok: false };
  }
}

async function syncBridge(force) {
  if (!force && Date.now() - bridgeCheckedAt < 10000) return;
  bridgeCheckedAt = Date.now();
  if (await dshAvailable()) {
    $("bridgeState").textContent = "与 DSH 共用 media-bridge";
    return;
  }
  let status = null;
  try {
    status = await nativeRequest({ cmd: "bridge-status", port: state.settings.bridgePort, path: state.settings.bridgePath });
  } catch {
    status = null;
  }
  const others = Number(status?.others) || 0;
  try {
    const now = await bridgeNow();
    const track = now?.track;
    const base = now?.hasMedia
      ? `运行中：${track?.title || "未知曲目"}${track?.artist ? " - " + track.artist : ""}`
      : "运行中，当前没有正在播放的媒体";
    $("bridgeState").textContent = others > 0 ? `${base} · 另有 ${others} 个其它实例（可能是 DSH 插件）` : base;
  } catch {
    $("bridgeState").textContent =
      others > 0 ? `未运行（检测到 ${others} 个其它 media-bridge，可能被 DSH 等占用）` : "未运行";
  }
}

async function startBridgeService() {
  $("bridgeState").textContent = "正在启动…";
  try {
    const res = await nativeRequest({ cmd: "bridge-start", port: state.settings.bridgePort });
    if (!res.ok) {
      $("bridgeState").textContent = `启动失败：${res.error || "未知原因"}`;
      return false;
    }
    await new Promise((r) => setTimeout(r, 1200));
    await syncBridge(true);
    if (state.settings.audioSource === "bridge") applyAudioSource();
    return true;
  } catch (error) {
    $("bridgeState").textContent = `启动失败：${error.message || error}（需要先安装辅助程序）`;
    return false;
  }
}

let bridgeHealthTimer = 0;

async function dshAvailable() {
  try {
    const port = state.webPort || 43197;
    const res = await fetch(`http://127.0.0.1:${port}/dsh/spectrum`, { cache: "no-store" });
    if (!res.ok) return false;
    const json = await res.json();
    // 关键：DSH 在 media-bridge 未起来时会回 legacy，仍返回 64 个 0 且 running=false。
    // 只有 running=true 才算真正可共用，否则必须启动本机桥，不能把静音当成可用。
    return Boolean(json && json.ok !== false && json.running === true && Array.isArray(json.bands));
  } catch {
    return false;
  }
}

async function superviseBridge() {
  try {
    if (await dshAvailable()) {
      await nativeRequest({ cmd: "bridge-stop" }).catch(() => {});
      $("bridgeState").textContent = "与 DSH 共用 media-bridge";
      return;
    }
    const status = await nativeRequest({ cmd: "bridge-status", port: state.settings.bridgePort });
    if (status && status.running) return;
    await startBridgeService();
  } catch {
    /* 忽略 */
  }
}

async function applyLocalServices() {
  await ensureWebService(true);
  if (await dshAvailable()) {
    // DSH 的 media-bridge 确实在跑：共用；只停自己 PID 的实例
    await nativeRequest({ cmd: "bridge-stop" }).catch(() => {});
    $("bridgeState").textContent = "与 DSH 共用 media-bridge";
  } else {
    // 先扫描本机已存在的 media-bridge 端口，能复用就不重开
    const scan = await bridgePortScan();
    if (scan && scan.port) {
      state.settings.bridgePort = scan.port;
      saveSettings();
      const input = $("bridgePort");
      if (input) input.value = String(scan.port);
      await syncBridge(true);
    } else {
      await startBridgeService();
    }
  }
  await syncBridge(true);
  if (!bridgeHealthTimer) bridgeHealthTimer = setInterval(superviseBridge, 30000);
  const web = state.webPort ? `网页壁纸 127.0.0.1:${state.webPort}` : "网页壁纸未启用";
  $("serviceState").textContent = `${web} · media-bridge 后台常驻`;
  $("bridgeState").hidden = false;
  syncBridge();
}

async function cleanLegacyAutostart() {
  try {
    const done = await chrome.storage.local.get("legacyAutostartCleaned");
    if (done.legacyAutostartCleaned) return;
    await nativeRequest({ cmd: "autostart-clean" });
    await chrome.storage.local.set({ legacyAutostartCleaned: true });
  } catch {

  }
}
