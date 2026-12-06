// 自动等一拍状态机的无浏览器回归检查：
//   node checks/auto.mjs
// 用极简 DOM 桩与手动时钟驱动 AutoDesk，覆盖：
//   - 唯一对手就绪 -> 自动等一拍；多个就绪 -> 只等选定句
//   - 暂停保留剩余等候、继续按剩余时间触发
//   - 重演清掉原等候
//   - 起播失败留在本句、重试只重播不重复记账、成功后推进下一句
import assert from "node:assert/strict";
import { AutoDesk, resolveAutoTarget } from "../practiceturn/web/auto.js";

function fakeClassList() {
  const set = new Set();
  return {
    toggle(name, force) {
      const on = force === undefined ? !set.has(name) : Boolean(force);
      if (on) set.add(name); else set.delete(name);
      return on;
    },
    contains: name => set.has(name),
  };
}

function fakeElement(id) {
  const listeners = {};
  const attrs = {};
  return {
    id,
    listeners,
    attrs,
    textContent: "",
    value: "",
    hidden: false,
    disabled: false,
    dataset: {},
    classList: fakeClassList(),
    setAttribute(name, value) { attrs[name] = String(value); },
    getAttribute(name) { return name in attrs ? attrs[name] : null; },
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    dispatch(type) { for (const fn of listeners[type] ?? []) fn(); },
    closest() { return null; },
    querySelectorAll() { return []; },
  };
}

const elements = new Map();
globalThis.window = globalThis;
globalThis.document = {
  activeElement: null,
  getElementById(id) {
    if (!elements.has(id)) elements.set(id, fakeElement(id));
    return elements.get(id);
  },
};

// 手动时钟与定时器队列。
let now = 1_000;
let nextId = 1;
const timeouts = new Map();
const intervals = new Map();
const fakeSetTimeout = (fn, ms) => {
  const id = nextId++;
  timeouts.set(id, { fn, at: now + ms });
  return id;
};
const fakeClearTimeout = id => timeouts.delete(id);
const fakeSetInterval = (fn, ms) => {
  const id = nextId++;
  intervals.set(id, { fn, ms });
  return id;
};
const fakeClearInterval = id => intervals.delete(id);
async function advance(ms) {
  now += ms;
  const due = [...timeouts.entries()].filter(([, timer]) => timer.at <= now).map(([id]) => id);
  for (const id of due) {
    const timer = timeouts.get(id);
    if (!timer) continue;
    timeouts.delete(id);
    timer.fn();
  }
  // 让 async 触发链（commit -> cue -> render/sync）跑完。
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
}

const line = (id, role, hint) => ({ id, role, text: id, hint: hint ?? id });
const jettyRoom = () => ({
  id: "room", status: "active", role: "灯塔员", revision: 1,
  available: [line("lamp-in", "灯塔员"), line("rope-down", "船工"), line("clock-start", "报时员")],
});

function makeDesk(room, { cueImpl } = {}) {
  const committed = [];
  const played = [];
  const desk = new AutoDesk({
    now: () => now,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    show() {},
    getRoom: () => room,
    findLine: id => room.available.find(item => item.id === id)
      ?? ({ "rope-down": line("rope-down", "船工"), "clock-start": line("clock-start", "报时员"),
            envelope: line("envelope", "船工") }[id]),
    commitPartner: async id => {
      committed.push(id);
      const event = { id: "evt-" + id, line_id: id };
      room.available = room.available.filter(item => item.id !== id);
      return event;
    },
    playEventCue: async event => {
      if (cueImpl) await cueImpl(event, played);
      played.push(event.id);
    },
    render: async () => desk.sync(room),
  });
  return { desk, committed, played };
}

const results = [];
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { results.push(["PASS", name]); console.log("PASS", name); })
    .catch(error => { results.push(["FAIL", name, error]); console.log("FAIL", name, "\n ", error?.stack ?? error); });
}

await test("纯策略：唯一对手自动；多个只认选定；失效选定不回退", () => {
  const sole = [line("envelope", "船工")];
  assert.equal(resolveAutoTarget(sole, null).id, "envelope");
  const two = [line("rope-down", "船工"), line("clock-start", "报时员")];
  assert.equal(resolveAutoTarget(two, "clock-start").id, "clock-start");
  assert.equal(resolveAutoTarget(two, null), null);
  assert.equal(resolveAutoTarget(two, "gone"), null);
  assert.equal(resolveAutoTarget([], "x"), null);
});

await test("唯一对手就绪：开启后等一拍(1000ms)才提交播放", async () => {
  const room = { id: "r", status: "active", role: "灯塔员", available: [line("envelope", "船工")] };
  const { desk, committed, played } = makeDesk(room);
  desk.toggle();
  assert.equal(desk.snapshot().phase, "waiting");
  assert.equal(desk.snapshot().targetId, "envelope");
  assert.equal(timeouts.size, 1);
  await advance(999);
  assert.deepEqual(committed, []);
  await advance(1);
  assert.deepEqual(committed, ["envelope"]);
  assert.deepEqual(played, ["evt-envelope"]);
  assert.equal(desk.snapshot().phase, "idle");
});

await test("多个就绪且未选定：超过拍长也不触发", async () => {
  const room = jettyRoom();
  const { desk, committed } = makeDesk(room);
  desk.setBeat(200);
  desk.toggle();
  assert.equal(desk.snapshot().phase, "idle");
  await advance(5000);
  assert.deepEqual(committed, []);
});

await test("多个就绪：只等选定句；该句播完后唯一剩余句自动接续", async () => {
  const room = jettyRoom();
  const { desk, committed } = makeDesk(room);
  desk.setBeat(200);
  desk.toggle();
  desk.selectLine("rope-down");
  assert.equal(desk.snapshot().targetId, "rope-down");
  await advance(200);
  assert.deepEqual(committed, ["rope-down"]);
  // commitPartner 已把 rope-down 移出 available；render->sync 发现只剩 clock-start。
  assert.equal(desk.snapshot().phase, "waiting");
  assert.equal(desk.snapshot().targetId, "clock-start");
  await advance(200);
  assert.deepEqual(committed, ["rope-down", "clock-start"]);
});

await test("暂停保留剩余等候：暂停期间流逝的时间不消耗倒计时", async () => {
  const room = { id: "r", status: "active", role: "灯塔员", available: [line("envelope", "船工")] };
  const { desk, committed } = makeDesk(room);
  desk.setBeat(3000);
  desk.toggle();
  await advance(900); // 剩余约 2100ms
  desk.freezeNow();
  const remaining = desk.snapshot().remainingMs;
  assert.ok(Math.abs(remaining - 2100) < 1, "remaining=" + remaining);
  assert.equal(desk.snapshot().phase, "paused");
  // 暂停态渲染同步一次，不应重新武装。
  desk.sync({ ...room, status: "paused" });
  assert.equal(timeouts.size, 0);
  await advance(1500); // 真实暂停了 1.5s，定时器仍应不存在、不触发
  assert.deepEqual(committed, []);
  // 继续：按冻结的 2100ms 重新武装。
  room.status = "active";
  desk.sync(room);
  assert.equal(desk.snapshot().phase, "waiting");
  assert.equal(Math.round(desk.snapshot().remainingMs ?? 0) >= 0, true);
  await advance(remaining - 1);
  assert.deepEqual(committed, []);
  await advance(1);
  assert.deepEqual(committed, ["envelope"]);
});

await test("重演清除原来的等候、选定并关闭开关", async () => {
  const room = { id: "r", status: "active", role: "灯塔员", available: [line("envelope", "船工")] };
  const { desk, committed } = makeDesk(room);
  desk.setBeat(800);
  desk.toggle();
  desk.selectLine("envelope");
  await advance(200);
  assert.equal(desk.snapshot().phase, "waiting");
  desk.reset();
  assert.equal(desk.snapshot().enabled, false);
  assert.equal(desk.snapshot().selectedId, null);
  assert.equal(desk.snapshot().phase, "off");
  assert.equal(timeouts.size, 0);
  await advance(2000);
  assert.deepEqual(committed, []);
});

await test("起播失败留在本句；重试只重播不重复提交，成功后推进下一句", async () => {
  const room = jettyRoom();
  let cueCalls = 0;
  const { desk, committed, played } = makeDesk(room, {
    cueImpl: async event => {
      cueCalls += 1;
      if (cueCalls === 1) throw new Error("播放被拒绝");
    },
  });
  desk.setBeat(200);
  desk.selectLine("rope-down");
  await advance(200);
  // 第一次起播失败：事件已提交、进入 error，且不推进 clock-start。
  assert.equal(desk.snapshot().phase, "error");
  assert.equal(desk.snapshot().fault.lineId, "rope-down");
  assert.ok(desk.snapshot().fault.eventId.startsWith("evt-"));
  await advance(1000);
  assert.deepEqual(committed, ["rope-down"]);
  assert.deepEqual(played, []); // 失败的那次 playEventCue 在抛错前未记录 played
  // 重试：重播同一事件的提示音（不再 commit），随后 render->sync 武装 clock-start。
  await desk.retryFault();
  assert.deepEqual(committed, ["rope-down"]);
  assert.deepEqual(played, ["evt-rope-down"]);
  assert.equal(desk.snapshot().phase, "waiting");
  assert.equal(desk.snapshot().targetId, "clock-start");
  await advance(200);
  assert.deepEqual(committed, ["rope-down", "clock-start"]);
  assert.deepEqual(played, ["evt-rope-down", "evt-clock-start"]);
});

await test("DOM 绑定：开关/拍长/重试/取消均注册了监听器，初始 aria-pressed 为 false", () => {
  elements.clear(); // 每个 AutoDesk 都会在同一批桩元素上再绑一次，本用例用全新注册表
  const room = { id: "r", status: "active", role: "灯塔员", available: [] };
  const { desk } = makeDesk(room);
  assert.equal(elements.get("auto-toggle").listeners.click.length, 1);
  assert.equal(elements.get("auto-beat").listeners.change.length, 1);
  assert.equal(elements.get("cue-retry").listeners.click.length, 1);
  assert.equal(elements.get("cue-fault-dismiss").listeners.click.length, 1);
  assert.equal(desk.el.toggle.getAttribute("aria-pressed"), "false");
  desk.toggle();
  assert.equal(desk.el.toggle.getAttribute("aria-pressed"), "true");
  assert.equal(elements.get("auto-toggle").listeners.click.length, 1);
});

const failed = results.filter(([status]) => status === "FAIL");
console.log(`\nchecks/auto.mjs: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
console.log("AUTO STATE-MACHINE CHECKS PASSED");
