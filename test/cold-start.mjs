// 冷启动回归：关闭浏览器再打开时，第一次加载不能再「先失败一次再成功」
//
// 背景：宿主本地服务端口是异步拿到的（一次原生调用约 350ms），而新标签页会在
// 端口就绪前就恢复上次的壁纸。若取 scene.pkg / 视频 / 图片时不等端口，
// hostAssetUrl() 会拼出 http://127.0.0.1:0/... 或空串，第一次必然失败，
// 600ms 后重试才成功 —— 表现就是「先加载失败一次再加载成功」。
//
// 这里用 Node 的 vm 把 playback.js 跑起来，用假的宿主时序复现冷启动。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createContext, runInContext } from "node:vm";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// WE_PLAYBACK 可指向另一份 playback.js，用来验证这个用例真的能抓到回归
const source = readFileSync(process.env.WE_PLAYBACK || join(root, "playback.js"), "utf8");
// playback.js 用了 panel.js 里声明的全局，单独加载时补上
const prelude = "let lowFpsTicks = 0;\n";

function harness({ portDelayMs = 350, port = 43197 } = {}) {
  const state = {
    webPort: 0,
    current: null,
    propValues: {},
    sceneReady: true,
    settings: { fps: 30, dpr: 0, fit: "cover", scripts: true, parallax: true, aa: "fxaa", particles: "high", post: "high", volume: 0, audioEnabled: true },
    walls: [],
  };
  const notices = [];
  const fetches = [];

  class FileStub {
    constructor(parts, name) {
      this.name = name;
      this.size = parts?.length || 0;
    }
  }
  const node = () => ({
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {},
    appendChild() {},
    insertBefore() {},
    removeAttribute() {},
    setAttribute() {},
    getAttribute: () => null,
    contentWindow: { postMessage() {} },
    play: () => Promise.resolve(),
    pause() {},
  });

  const context = createContext({
    console,
    Math, JSON, Date, Promise, Map, Set, URL, File: FileStub,
    Float32Array, Uint8Array, Array, Number, String, Object,
    setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    performance: { now: () => Date.now() },
    state,
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, hidden: false, createElement: node, querySelectorAll: () => [], getElementById: node, fonts: { add() {} } },
    $: node,
    vid: node(),
    img: node(),
    sceneFrame: { ...node(), contentWindow: { postMessage() {} } },
    webFrame: { ...node(), contentWindow: { postMessage() {} } },
    chrome: { storage: { local: { get: async () => ({}), set: async () => {} } } },
    notice: (text) => notices.push(String(text ?? "")),
    status: () => {},
    reportError: () => {},
    propDefs: () => [],
    defaultValues: () => ({}),
    renderProperties: () => ({ refresh() {} }),
    applyMonet: () => {},
    applyBrightness: () => {},
    applyVolume: () => {},
    scheduleRotation: () => {},
    applyAudioSource: () => {},
    startOcclusionWatch: () => {},
    saveSettings: () => {},
    // 原生侧：本用例只关心取资源，不让音频/桥接真的跑起来
    dshAvailable: async () => false,
    nativeRequest: async () => ({ ok: false }),
    startDshAudio: async () => {},
    syncBridge: async () => {},
    bridgePortScan: async () => null,
    startBridgeService: async () => {},
    // 模拟宿主：web-serve 一次约 350ms
    ensureWebService: async () => {
      await new Promise((resolve) => setTimeout(resolve, portDelayMs));
      state.webPort = port;
      return port;
    },
    fetch: async (url) => {
      const shown = url || "<empty>";
      fetches.push(shown);
      if (!url || url.includes(":0/")) throw new TypeError("Failed to parse URL / connect");
      return { ok: true, blob: async () => ({ size: 1234, type: "application/octet-stream" }) };
    },
  });

  runInContext(prelude + source, context);
  context.prepareProps = async () => {};
  context.waitSceneReady = async () => {};
  return { context, state, notices, fetches };
}

const wall = { id: "host:p1", hostId: "p1", title: "测试壁纸", type: "scene", project: { file: "scene.pkg" } };
const out = [];
function check(name, ok, detail) {
  out.push({ name, ok, detail });
  if (!ok) throw new Error(`${name} —— ${detail}`);
}

// 1. 冷启动：端口 350ms 后才就绪，第一次加载就该成功
{
  const h = harness();
  h.context.ensureWebService().catch(() => {}); // app.js 里 applyLocalServices() 不 await
  const started = Date.now();
  await h.context.play(wall);
  const cost = Date.now() - started;

  check("没有触发重试", h.notices.every((t) => !t.includes("正在重试")), h.notices.join(" | "));
  check("没有报加载失败", h.notices.every((t) => !t.includes("加载失败")), h.notices.join(" | "));
  check("只取了一次 scene.pkg", h.fetches.length === 1, h.fetches.join(" | "));
  check("没有空 URL / 端口 0 的请求", h.fetches.every((u) => !u.includes("<empty>") && !u.includes(":0/")), h.fetches.join(" | "));
  check("等到了端口才发请求", cost >= 300 && cost < 1500, `${cost}ms`);
  check("壁纸已生效", h.state.current?.id === "host:p1", JSON.stringify(h.state.current));
}

// 2. 端口已就绪：不应该有任何额外等待
{
  const h = harness({ portDelayMs: 0 });
  h.state.webPort = 43197;
  const started = Date.now();
  await h.context.play(wall);
  const cost = Date.now() - started;
  check("端口就绪时不重试", h.notices.every((t) => !t.includes("正在重试")), h.notices.join(" | "));
  check("端口就绪时很快", cost < 200, `${cost}ms`);
}

// 3. 宿主没装：报可读错误，不发空请求
{
  const h = harness({ port: 0 });
  let error = null;
  try {
    await h.context.scenePayload(wall);
  } catch (e) {
    error = e;
  }
  check("宿主缺失时报「本地服务未就绪」", error?.message === "本地服务未就绪", String(error?.message));
  check("宿主缺失时不发请求", h.fetches.length === 0, h.fetches.join(" | "));
}

console.log(`cold-start: ${out.length}/${out.length} passed`);
for (const item of out) console.log(`PASS  ${item.name}`);
// playback.js 里有常驻定时器（桥接健康检查等），跑完直接退出
process.exit(0);
