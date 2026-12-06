// 自动等一拍：对手句就绪后的等候策略、暂停剩余时间保留，
// 以及“浏览器真正开始播放提示音才推进”的起播门控。

export const DEFAULT_BEAT_MS = 1000;
export const BEAT_MIN_MS = 200;
export const BEAT_MAX_MS = 5000;
export const CUE_START_TIMEOUT_MS = 6000;

export class CuePlaybackError extends Error {
  constructor(message) {
    super(message);
    this.name = "CuePlaybackError";
  }
}

const PHASE = {
  OFF: "off", // 自动等候未开启
  IDLE: "idle", // 开启但当前没有可等候的目标
  WAITING: "waiting", // 一拍倒计时进行中
  PAUSED: "paused", // 排练暂停，剩余等候已冻结
  FIRING: "firing", // 已到点，正在提交并等待提示音真正起播
  ERROR: "error", // 起播失败，留在本句等待重试
};

// 以 media 元素的 playing 事件为准：play() 的 Promise 只代表已请求播放，
// 不代表浏览器已经真正开始出声。error 事件或超时都算播放失败。
export function playCue(player, url, { timeoutMs = CUE_START_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      player.removeEventListener("playing", onPlaying);
      player.removeEventListener("error", onError);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const fail = error => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const timer = setTimeout(() => {
      fail(new CuePlaybackError("提示音在 " + Math.round(timeoutMs / 100) / 10 + " 秒内没有开始播放。"));
    }, timeoutMs);
    function onPlaying() {
      succeed();
    }
    function onError() {
      fail(new CuePlaybackError("提示音加载或播放失败。"));
    }
    player.addEventListener("playing", onPlaying);
    player.addEventListener("error", onError);
    player.src = url;
    player.load();
    const request = player.play();
    if (request && typeof request.catch === "function") {
      request.catch(() => fail(new CuePlaybackError("浏览器拒绝播放提示音，请重试。")));
    }
  });
}

function clampBeat(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_BEAT_MS;
  return Math.min(BEAT_MAX_MS, Math.max(BEAT_MIN_MS, Math.round(number)));
}

// 纯策略部分：根据当前就绪的对手句决定目标。
// 只有一个对手就绪时自动等候它；多个就绪时只等候用户选定的那句。
export function resolveAutoTarget(partners, selectedId) {
  if (!Array.isArray(partners) || partners.length === 0) return null;
  if (partners.length === 1) return partners[0];
  return partners.find(line => line.id === selectedId) ?? null;
}

export class AutoDesk {
  constructor(deps) {
    this.deps = {
      now: () => performance.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: id => clearTimeout(id),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: id => clearInterval(id),
      ...deps,
    };
    this.enabled = false;
    this.beatMs = DEFAULT_BEAT_MS;
    this.selectedId = null;
    this.phase = PHASE.OFF;
    this.targetId = null;
    this.remainingMs = null;
    this.deadline = null;
    this.timer = null;
    this.ticker = null;
    this.fault = null; // {lineId, label, event, message}
    this.traceLog = [];
    this.el = {
      toggle: document.getElementById("auto-toggle"),
      beat: document.getElementById("auto-beat"),
      state: document.getElementById("auto-state"),
      live: document.getElementById("auto-live"),
      fault: document.getElementById("cue-fault"),
      faultText: document.getElementById("cue-fault-text"),
      retry: document.getElementById("cue-retry"),
      dismiss: document.getElementById("cue-fault-dismiss"),
      partners: document.getElementById("partners"),
    };
    this.bind();
    this.paint();
    // 供浏览器自检与排障读取状态。
    window.__practiceAuto = this;
  }

  announce(message) {
    if (this.el.live) this.el.live.textContent = message;
  }

  trace(event) {
    this.traceLog.push({ at: this.deps.now(), event, phase: this.phase, target: this.targetId });
    if (this.traceLog.length > 200) this.traceLog.shift();
  }

  bind() {
    this.el.toggle.addEventListener("click", () => this.toggle());
    this.el.beat.addEventListener("change", () => {
      this.beatMs = clampBeat(this.el.beat.value);
      this.el.beat.value = String(this.beatMs);
      if (this.phase === PHASE.WAITING && this.targetId) {
        const line = this.deps.findLine(this.targetId);
        if (line) this.arm(line, this.beatMs);
      }
    });
    this.el.retry.addEventListener("click", () => { void this.retryFault(); });
    this.el.dismiss.addEventListener("click", () => { void this.dismissFault(); });
  }

  setBeat(ms) {
    this.beatMs = clampBeat(ms);
    this.el.beat.value = String(this.beatMs);
    return this.beatMs;
  }

  snapshot() {
    return {
      enabled: this.enabled,
      beatMs: this.beatMs,
      selectedId: this.selectedId,
      phase: this.phase,
      targetId: this.targetId,
      remainingMs: this.phase === PHASE.WAITING && this.deadline != null
        ? Math.max(0, this.deadline - this.deps.now())
        : this.remainingMs,
      fault: this.fault ? {lineId: this.fault.lineId, eventId: this.fault.event?.id ?? null,
                           message: this.fault.message} : null,
    };
  }

  toggle() {
    this.enabled = !this.enabled;
    this.trace(this.enabled ? "enable" : "disable");
    if (!this.enabled) {
      this.clearTimers();
      this.phase = PHASE.OFF;
      this.targetId = null;
      this.remainingMs = null;
      this.deadline = null;
    }
    this.paint();
    this.sync(this.deps.getRoom());
    this.announce(this.enabled ? "自动等候已开启。" : "自动等候已关闭。");
  }

  // 用户在某句对手行上点“选定自动等候”。再次点击同一句取消选定。
  selectLine(lineId) {
    this.selectedId = this.selectedId === lineId ? null : lineId;
    if (this.selectedId && !this.enabled) this.enabled = true;
    this.trace("select:" + (this.selectedId ?? "none"));
    this.paint();
    this.sync(this.deps.getRoom());
    const line = this.selectedId ? this.deps.findLine(this.selectedId) : null;
    this.announce(line ? "已选定 " + line.role + " 的对手句，将自动等一拍。" : "已取消选定。");
  }

  // 暂停按钮按下的瞬间先冻结倒计时，避免与暂停请求竞态到点触发。
  freezeNow() {
    if (this.phase === PHASE.WAITING && this.deadline != null) {
      this.remainingMs = Math.max(0, this.deadline - this.deps.now());
      this.clearTimers();
      this.phase = PHASE.PAUSED;
      this.trace("freeze");
      this.paint();
      this.announce("已暂停，保留 " + (this.remainingMs / 1000).toFixed(1) + " 秒等候。");
    }
  }

  // 从场首重演 / 新建排练：清掉原来的等候与选定，并关闭自动模式。
  reset() {
    this.clearTimers();
    this.enabled = false;
    this.selectedId = null;
    this.phase = PHASE.OFF;
    this.targetId = null;
    this.remainingMs = null;
    this.deadline = null;
    this.fault = null;
    this.trace("reset");
    this.paint();
    this.paintRows();
    this.announce("重演已清除原来的自动等候。");
  }

  clearTimers() {
    if (this.timer != null) {
      this.deps.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.ticker != null) {
      this.deps.clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  partnersOf(room) {
    return (room?.available ?? []).filter(line => line.role !== room.role);
  }

  // 每次 render 后用最新房间状态 reconcile 等候机。
  sync(room) {
    if (!room) { this.paint(); return; }
    if (room.status === "finished") {
      this.clearTimers();
      this.phase = this.enabled ? PHASE.IDLE : PHASE.OFF;
      this.targetId = null;
      this.remainingMs = null;
      this.deadline = null;
      this.paint();
      this.paintRows();
      return;
    }
    if (room.status === "paused") {
      if (this.phase === PHASE.WAITING && this.deadline != null) {
        this.remainingMs = Math.max(0, this.deadline - this.deps.now());
        this.clearTimers();
        this.phase = PHASE.PAUSED;
        this.trace("pause-sync-freeze");
      }
      this.paint();
      this.paintRows();
      return;
    }
    if (room.status !== "active") {
      this.paint();
      this.paintRows();
      return;
    }
    if (!this.enabled) {
      if (this.phase !== PHASE.OFF) this.clearTimers();
      this.phase = PHASE.OFF;
      this.targetId = null;
      this.remainingMs = null;
      this.deadline = null;
      this.paint();
      this.paintRows();
      return;
    }
    // 起播在途或失败待重试时，不重新武装、不切换目标。
    if (this.phase === PHASE.FIRING || this.phase === PHASE.ERROR) {
      this.paint();
      this.paintRows();
      return;
    }
    const partners = this.partnersOf(room);
    const target = resolveAutoTarget(partners, this.selectedId);
    if (!target) {
      this.clearTimers();
      this.phase = PHASE.IDLE;
      this.targetId = null;
      this.remainingMs = null;
      this.deadline = null;
      this.paint();
      this.paintRows();
      return;
    }
    if (this.phase === PHASE.WAITING && this.targetId === target.id && this.deadline != null) {
      this.paint();
      this.paintRows();
      return;
    }
    const resume = this.phase === PHASE.PAUSED && this.targetId === target.id ? this.remainingMs : null;
    this.arm(target, resume != null ? Math.max(0, resume) : this.beatMs, resume != null);
    this.paint();
    this.paintRows();
  }

  arm(line, ms, preserved = false) {
    this.clearTimers();
    this.phase = PHASE.WAITING;
    this.targetId = line.id;
    this.remainingMs = null;
    this.deadline = this.deps.now() + ms;
    this.timer = this.deps.setTimeout(() => {
      this.timer = null;
      void this.fire(line);
    }, ms);
    this.ticker = this.deps.setInterval(() => this.paintState(), 100);
    this.trace((preserved ? "arm-resume:" : "arm:") + line.id + ":" + Math.round(ms));
    this.announce(preserved
      ? "继续，按保留的剩余 " + (ms / 1000).toFixed(1) + " 秒等候。"
      : "自动等一拍，目标 " + line.role + " · " + (line.hint || line.text) + "。");
  }

  async fire(line) {
    if (this.phase === PHASE.FIRING) return;
    if (!this.enabled) return;
    this.trace("fire:" + line.id);
    await this.playLine(line);
  }

  // 对手句主播放按钮与自动到点共用同一条提交流程。
  async playLine(line) {
    if (this.phase === PHASE.FIRING) return;
    if (this.fault && this.fault.lineId === line.id) return this.retryFault();
    this.clearTimers();
    this.fault = null;
    this.phase = PHASE.FIRING;
    this.targetId = line.id;
    this.deadline = null;
    this.remainingMs = null;
    this.paint();
    this.paintRows();
    let event;
    try {
      event = await this.deps.commitPartner(line.id);
      this.trace("committed:" + line.id);
    } catch (error) {
      if (error?.status === 409) {
        try {
          await this.deps.refreshRoom();
        } catch (refreshError) {
          this.deps.show(refreshError.message);
        }
        this.phase = PHASE.IDLE;
        this.sync(this.deps.getRoom());
        return;
      }
      this.fail(line, null, error?.message || "这句台词目前不能接。");
      return;
    }
    try {
      await this.deps.playEventCue(event);
      this.trace("cue-started:" + line.id);
    } catch (error) {
      this.fail(line, event, error?.message || "提示音播放失败。");
      return;
    }
    this.fault = null;
    this.phase = PHASE.IDLE;
    this.targetId = null;
    this.remainingMs = null;
    this.deadline = null;
    this.deps.show("已接对手句 " + line.id + "，提示音已开始播放。");
    await this.deps.render();
  }

  fail(line, event, message) {
    this.phase = PHASE.ERROR;
    this.targetId = line.id;
    this.fault = {lineId: line.id, label: line.role + " · " + (line.hint || line.text), event, message};
    this.trace("cue-failed:" + line.id + ":" + message);
    this.deps.show(message + " 已留在本句，可重试。");
    this.paint();
    this.paintRows();
  }

  async retryFault() {
    const fault = this.fault;
    if (!fault || this.phase === PHASE.FIRING) return;
    this.el.retry.disabled = true;
    try {
      if (fault.event) {
        // 事件已提交：只重播该句已生成的提示音，不重复记账。
        await this.deps.playEventCue(fault.event);
        this.trace("retry-cue-started:" + fault.lineId);
      } else {
        const line = this.deps.findLine(fault.lineId);
        if (!line) {
          await this.dismissFault();
          return;
        }
        this.fault = null;
        this.el.retry.disabled = false;
        await this.playLine(line);
        return;
      }
      this.fault = null;
      this.phase = PHASE.IDLE;
      this.targetId = null;
      this.deps.show("已重试，" + fault.lineId + " 的提示音开始播放。");
      await this.deps.render();
    } catch (error) {
      fault.message = error?.message || "提示音播放失败。";
      this.trace("retry-failed:" + fault.lineId);
      this.deps.show(fault.message + " 已留在本句，请再试。");
      this.paintFault();
    } finally {
      this.el.retry.disabled = false;
    }
  }

  async dismissFault() {
    this.fault = null;
    this.phase = PHASE.IDLE;
    this.targetId = null;
    this.paint();
    // 失败时没有重绘过对手行（事件可能已提交），这里用最新房间状态对账并重新武装。
    await this.deps.render();
  }

  remainingSeconds() {
    if (this.phase === PHASE.WAITING && this.deadline != null) {
      return Math.max(0, this.deadline - this.deps.now()) / 1000;
    }
    if (this.phase === PHASE.PAUSED && this.remainingMs != null) return this.remainingMs / 1000;
    return null;
  }

  stateMessage() {
    const room = this.deps.getRoom();
    const partners = this.partnersOf(room);
    const targetLine = this.targetId ? this.deps.findLine(this.targetId) : null;
    const label = targetLine ? targetLine.role + " · " + (targetLine.hint || targetLine.text) : "";
    switch (this.phase) {
      case PHASE.OFF:
        return "走位来不及点对手时，开启后会自动等一拍再播：只有一个对手就绪就直接等候；多个就绪时，请在要等的那句上点“选定自动等候”。";
      case PHASE.IDLE:
        if (room?.status === "finished") return "本场已排完，自动等候停止。";
        if (!partners.length) return "当前没有可接的对手句：先完成“我的台词”确认，下一句对手才会就绪。";
        if (partners.length > 1 && !this.selectedId) {
          return "有 " + partners.length + " 句对手同时就绪：请在要自动等候的那句上点“选定自动等候”。";
        }
        return "正在等待下一句对手就绪。";
      case PHASE.WAITING: {
        const seconds = this.remainingSeconds();
        return "等一拍 · " + label + " · 剩余 " + (seconds == null ? "—" : seconds.toFixed(1)) + " 秒";
      }
      case PHASE.PAUSED: {
        const seconds = this.remainingSeconds();
        return "已暂停 · " + label + " 的等候保留剩余 " + (seconds == null ? "—" : seconds.toFixed(1)) + " 秒；继续后接着等。";
      }
      case PHASE.FIRING:
        return "一拍已到，正在播放 " + label + " 的提示音；等浏览器真正起播后才推进。";
      case PHASE.ERROR:
        return "本句提示音没有开始播放，已留在本句；点“重试本句提示音”即可，不会跳过这句。";
      default:
        return "";
    }
  }

  paintState() {
    if (this.el.state) this.el.state.textContent = this.stateMessage();
  }

  paintFault() {
    const fault = this.fault;
    this.el.fault.hidden = !fault;
    if (fault) this.el.faultText.textContent = "未能播放：" + fault.label + "（" + fault.message + "）";
  }

  paint() {
    if (!this.el.toggle) return;
    this.el.toggle.textContent = this.enabled ? "自动等候：开" : "开启自动等候";
    this.el.toggle.setAttribute("aria-pressed", String(this.enabled));
    this.el.toggle.classList.toggle("is-on", this.enabled);
    if (document.activeElement !== this.el.beat) {
      this.el.beat.value = String(this.beatMs);
    }
    this.el.beat.disabled = false;
    this.paintState();
    this.paintFault();
    this.paintRows();
  }

  paintRows() {
    const container = this.el.partners;
    if (!container) return;
    for (const arm of container.querySelectorAll("[data-auto-arm]")) {
      const id = arm.dataset.autoArm;
      const selected = this.selectedId === id;
      const targeted = this.targetId === id &&
        [PHASE.WAITING, PHASE.PAUSED, PHASE.FIRING, PHASE.ERROR].includes(this.phase);
      arm.setAttribute("aria-pressed", String(selected));
      arm.textContent = selected ? "✓ 已选定此句" : "选定自动等候";
      arm.classList.toggle("is-selected", selected);
      arm.classList.toggle("is-target", targeted);
      const row = arm.closest(".partner-row");
      if (row) row.classList.toggle("is-auto-target", targeted);
    }
  }
}

export { PHASE };
