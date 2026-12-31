(() => {
  const api = globalThis.browser || chrome;
  let pending = null;
  let timer = null;
  let observer = null;
  let video = null;
  let startingTime = 0;
  let playPending = false;
  let completedToken = "";
  const AUXILIARY = "[data-role='adVideoContainerEl'], [data-role='imaAdContainerEl'], [data-role='gvAdContainerEl'], #midAdVideoContainer, #midAdPlayerWrapper";
  const PLAYER = "[class*='_player_'], [class*='video_player'], .pzp, .pzp-pc";

  function channelId() {
    return location.pathname.match(/^\/live\/([a-z0-9_-]+)\/?$/i)?.[1] || "";
  }

  let progress = null;
  let powerChannel = "";
  let powerEvents = [];
  const powerKinds = new Set(["five", "hour", "button", "click", "request", "success", "failure", "unknown", "prediction"]);
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== window || data?.source !== "chzzk-ex" || data.type !== "power-event" ||
        !powerKinds.has(data.kind) || !data.channelId || data.channelId !== channelId()) return;
    if (powerChannel !== data.channelId) {
      powerChannel = data.channelId;
      powerEvents = [];
    }
    if (powerEvents.length < 128) powerEvents.push({
      kind: data.kind, hidden: document.hidden, away: !document.hidden && !document.hasFocus(), at: Date.now(),
      amount: Number.isSafeInteger(data.amount) && data.amount > 0 ? data.amount : null,
      predictionId: data.kind === "prediction" && typeof data.predictionId === "string" &&
        /^[\w-]{1,128}$/.test(data.predictionId) ? data.predictionId : null,
      code: Number.isSafeInteger(data.code) ? data.code : null
    });
  });
  function observePlayback(element) {
    const channel = channelId();
    if (!channel || !element || element.closest(AUXILIARY + ", .cng-tm-overlay")) return;
    const now = Date.now();
    const position = element.currentTime;
    if (progress?.channel !== channel || progress.element !== element) {
      progress = { channel, element, position, at: now, played: 0, started: false };
      return;
    }
    if (element.paused || element.seeking || element.ended) {
      if (element.error?.code !== 2) progress.at = now;
    } else if (position !== progress.position) {
      const elapsed = (now - progress.at) / 1000;
      const delta = (position - progress.position) / (element.playbackRate || 1);
      if (elapsed > 0 && delta > 0 && delta <= elapsed + 2) {
        // 매 이벤트마다 반올림 오차를 잘라내면 장시간 시청이 짧게 집계된다.
        progress.played += Math.min(elapsed + 0.1, delta);
        progress.started = true;
      }
      progress.at = now;
    }
    progress.position = position;
  }

  function playbackSample(ended) {
    const current = Array.from(document.querySelectorAll("video"))
      .find((v) => !v.closest(AUXILIARY + ", .cng-tm-overlay"));
    if (!current || !channelId()) {
      progress = null;
      return { played: 0, stalled: false };
    }
    observePlayback(current);
    const playingPast = document.querySelector(".cng-tm-overlay, .cng-timeline-assist.is-dragging") ||
      Number(document.querySelector(".cng-timeline-assist__track")?.getAttribute("aria-valuenow")) < -5;
    const stalled = !ended && !pending && !playingPast && !current.ended && !current.seeking &&
      (!current.paused || current.error?.code === 2) && progress.started &&
      Date.now() - progress.at >= 45000;
    return { stalled, played: progress.played };
  }

  for (const name of ["timeupdate", "pause", "playing", "seeking"]) {
    document.addEventListener(name, (event) => {
      const target = event.target;
      if (target?.tagName !== "VIDEO" || !target.closest(PLAYER)) return;
      observePlayback(target);
      if (progress?.element === target && name !== "timeupdate" && target.error?.code !== 2) {
        progress.at = Date.now();
      }
    }, true);
  }

  function pageState(consume = true) {
    const ended = Array.from(document.querySelectorAll(PLAYER)).some((player) => {
      // 채팅/방송 제목의 문구는 제외하고 실제 표시 중인 플레이어 안내만 읽는다.
      const messages = Array.from(player.querySelectorAll("strong, p, [class*='message'], [class*='title'], [class*='description']"))
        .filter((node) => node.getClientRects().length &&
          !node.closest("[hidden], [aria-hidden='true']") &&
          getComputedStyle(node).visibility !== "hidden")
        .map((node) => (node.textContent || "").replace(/\s+/g, " ").trim())
        .filter((text) => text.length <= 160);
      const text = messages.join(" ");
      return messages.some((text) => /^다음 라이브를 기대해 주세요[!.]?$/.test(text)) ||
        (/(?:라이브|방송)(?:가|이)?\s*종료/.test(text) && /다음\s*(?:방송|라이브)/.test(text));
    });
    const sample = playbackSample(ended);
    if (consume && progress) progress.played = 0;
    const events = consume && powerChannel === channelId() ? powerEvents : [];
    if (consume) powerEvents = [];
    return { channelId: channelId(), ended, ...sample, events,
      hidden: document.hidden, away: !document.hidden && !document.hasFocus() };
  }

  function stop() {
    clearInterval(timer);
    observer?.disconnect();
    timer = null;
    observer = null;
    pending = null;
    video = null;
  }

  function finish(type) {
    if (!pending) return;
    const token = pending.token;
    completedToken = token;
    stop();
    api.runtime.sendMessage({ type, token }).catch(() => {});
  }

  function tick() {
    if (!pending) return;
    if (pending.channelId !== channelId() || Date.now() - pending.since > 60000) {
      finish("resume-cancel");
      return;
    }
    const current = Array.from(document.querySelectorAll("video"))
      .find((element) => !element.closest(AUXILIARY));
    if (!current) return;
    if (video !== current) {
      video = current;
      startingTime = video.currentTime;
    }
    video.muted = true;
    if (!video.paused && !video.ended && video.currentTime > startingTime + 0.1) {
      finish("resume-started");
      return;
    }
    if (video.readyState >= 2 && video.paused && !playPending) {
      playPending = true;
      Promise.resolve(video.play()).catch(() => {}).finally(() => { playPending = false; });
    }
  }

  function begin(state) {
    if (!state || state.channelId !== channelId() || !state.token) return;
    if (state.token === completedToken) return;
    if (pending?.token === state.token) {
      tick();
      return;
    }
    stop();
    pending = { ...state, since: Date.now() };
    observer = new MutationObserver(tick);
    observer.observe(document, { childList: true, subtree: true });
    timer = setInterval(tick, 1000);
    tick();
  }

  // 확장 내부 메시지만 받는다. 페이지에는 수령 번호와 응답 본문을 전달하지 않는다.
  async function claimHourly({ channelId: channel, claimId }) {
    if (location.origin !== "https://chzzk.naver.com" || !channel || channel !== channelId() ||
        typeof claimId !== "string" || !/^[\w-]{1,160}$/.test(claimId)) return { skipped: true };
    const { autoClaimPower } = await api.storage.local.get({ autoClaimPower: true });
    if (!autoClaimPower || channel !== channelId()) return { skipped: true };
    if (powerChannel === channel && powerEvents.some(event =>
      ["click", "request", "success"].includes(event.kind) && Date.now() - event.at < 5000)) {
      return { skipped: true };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const url = "https://api.chzzk.naver.com/service/v1/channels/" + channel + "/log-power/claims/" + claimId;
      const response = await fetch(url, {
        method: "PUT", credentials: "include", cache: "no-store", redirect: "error", signal: controller.signal
      });
      if (!response.ok) return { kind: "failure", code: response.status, source: "http" };
      const body = await response.json().catch(() => null);
      if (Number.isInteger(body?.code) && body.code !== 200) {
        return { kind: "failure", code: body.code, source: "api" };
      }
      if (body?.code !== 200 || !Number.isSafeInteger(body.content?.amount) || body.content.amount < 0 ||
          (body.content.channelId && body.content.channelId !== channel)) return { kind: "unknown" };
      return { kind: "success" };
    } catch {
      return { kind: "failure", code: 0, source: "network" };
    } finally {
      clearTimeout(timer);
    }
  }

  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === "claim-hourly") {
      if (!api.runtime.id || sender.id !== api.runtime.id || sender.tab) return false;
      claimHourly(message).then(sendResponse, () => sendResponse({ skipped: true }));
      return true;
    }
    if (message?.type === "recover-stall") {
      if (message.channelId === channelId() && pageState(false).stalled) {
        if (progress.element.muted) {
          sessionStorage.setItem("chzzk-ex:recover-muted", JSON.stringify({ channelId: channelId(), since: Date.now() }));
        }
        sendResponse(true);
        location.reload();
      } else sendResponse(false);
      return false;
    }
    if (message?.type === "live-page-state") {
      sendResponse(pageState());
      return false;
    }
    if (message?.type === "resume-live") begin(message);
    if (message?.type === "automation-tick") {
      window.postMessage({ source: "chzzk-ex", type: "automation-tick" }, "*");
      tick();
    }
  });
  for (const event of ["loadeddata", "canplay", "playing", "timeupdate"]) {
    document.addEventListener(event, tick, true);
  }
  for (const event of ["pointerdown", "keydown"]) {
    document.addEventListener(event, (event) => {
      if (event.isTrusted) finish("resume-cancel");
    }, true);
  }
  window.addEventListener("pagehide", stop);
  let lastCheck = 0;
  function checkOnFocus() {
    if (!channelId() || document.visibilityState !== "visible" || Date.now() - lastCheck < 30000) return;
    lastCheck = Date.now();
    api.runtime.sendMessage({ type: "check-live" }).catch(() => {});
  }
  window.addEventListener("focus", checkOnFocus);
  document.addEventListener("visibilitychange", checkOnFocus);
  api.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.comparePower &&
        changes.comparePower.newValue !== changes.comparePower.oldValue) {
      powerEvents = [];
      if (progress) progress.played = 0;
    }
    if (area === "local" && changes.autoResumeLive?.newValue === false) finish("resume-cancel");
  });
  api.runtime.sendMessage({ type: "resume-state" }).then((state) => {
    const key = "chzzk-ex:recover-muted";
    const saved = window.sessionStorage?.getItem(key);
    if (saved) window.sessionStorage.removeItem(key);
    if (state) return begin(state);
    if (saved) {
      const restore = JSON.parse(saved);
      if (Date.now() - restore.since < 60000) begin({ ...restore, token: "network" });
    }
  }).catch(() => {});
})();
