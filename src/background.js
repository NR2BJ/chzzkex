(() => {
  const api = globalThis.browser || chrome;
  const ALARM = "chzzk-ex-live-check";
  const PREFIX = "live-watch:";
  const RESUME_TIMEOUT = 5 * 60 * 1000;
  const RETRY_DELAY = 2 * 60 * 1000;
  let queue = Promise.resolve();
  let checking = false;
  let lastFocusCheck = 0;

  async function sendToTab(tabId, message) {
    let timer;
    try {
      return await Promise.race([
        api.tabs.sendMessage(tabId, message),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), 2000); })
      ]);
    } catch { return null; } finally { clearTimeout(timer); }
  }

  function channelFromUrl(value) {
    try {
      const url = new URL(value);
      return url.origin === "https://chzzk.naver.com"
        ? url.pathname.match(/^\/live\/([a-z0-9_-]+)\/?$/i)?.[1] || ""
        : "";
    } catch {
      return "";
    }
  }

  function enqueue(action) {
    const task = queue.then(action);
    queue = task.catch((error) => console.warn("[CHZZK EX]", error));
    return task;
  }

  async function readState(tabId) {
    return (await api.storage.session.get(`${PREFIX}${tabId}`))[`${PREFIX}${tabId}`];
  }

  async function writeState(tabId, state) {
    await api.storage.session.set({ [`${PREFIX}${tabId}`]: state });
  }

  async function currentTab(tabId, channelId) {
    try {
      const tab = await api.tabs.get(tabId);
      return channelFromUrl(tab.url) === channelId &&
        (!tab.pendingUrl || channelFromUrl(tab.pendingUrl) === channelId)
        ? tab
        : null;
    } catch {
      return null;
    }
  }

  async function releaseMute(tabId, pending) {
    if (!pending || pending.wasMuted) return;
    try {
      const tab = await api.tabs.get(tabId);
      if (tab.mutedInfo?.muted && tab.mutedInfo.extensionId === api.runtime.id) {
        await api.tabs.update(tabId, { muted: false });
      }
    } catch {
      // 이미 닫힌 탭은 정리할 필요가 없다.
    }
  }

  async function clearState(tabId) {
    const state = await readState(tabId);
    await releaseMute(tabId, state?.pending);
    await api.storage.session.remove(`${PREFIX}${tabId}`);
  }

  async function liveStatus(channelId) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(
        `https://api.chzzk.naver.com/service/v3.3/channels/${channelId}/live-detail?dt=PC&tm=false`,
        { credentials: "include", cache: "no-store", signal: controller.signal }
      );
      if (!response.ok) return null;
      const payload = await response.json();
      if (payload.code === 200 && payload.content === null) {
        const channelResponse = await fetch(
          `https://api.chzzk.naver.com/service/v1/channels/${channelId}`,
          { credentials: "include", cache: "no-store", signal: controller.signal }
        );
        if (!channelResponse.ok) return null;
        const channel = await channelResponse.json();
        return channel.code === 200 && channel.content?.channelId === channelId &&
          channel.content.openLive === false ? { status: "CLOSE", liveId: "" } : null;
      }
      const detail = payload?.content;
      if (payload.code !== 200 || !["OPEN", "CLOSE"].includes(detail?.status)) return null;
      if (detail.channel?.channelId && detail.channel.channelId !== channelId) return null;
      const liveId = detail.liveId == null ? "" : String(detail.liveId);
      if (detail.status === "OPEN" && !liveId) return null;
      return { status: detail.status, liveId, name: detail.channel?.channelName || channelId,
        openDate: detail.openDate, closeDate: detail.closeDate };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function checkTab(tab, channelId, status, page) {
    let state = await readState(tab.id);
    if (state && state.channelId !== channelId) {
      await clearState(tab.id);
      state = null;
    }
    if (!await currentTab(tab.id, channelId)) return;
    if (!(await api.storage.local.get({ autoResumeLive: true })).autoResumeLive) {
      await clearState(tab.id);
      return;
    }
    if (state?.pending) {
      if (Date.now() - state.pending.since > RESUME_TIMEOUT || status?.status === "CLOSE") {
        await releaseMute(tab.id, state.pending);
        delete state.pending;
        await writeState(tab.id, state);
      } else {
        await sendToTab(tab.id, {
          type: "resume-live",
          channelId,
          token: state.pending.token
        });
      }
    }
    if (!status) return;
    const ended = page?.ended === true;
    const changed = ["OPEN", "CLOSE"].includes(state?.status) && status.status === "OPEN" &&
      (state.status === "CLOSE" || state.liveId !== status.liveId) &&
      state.resumedLiveId !== status.liveId;
    const attempts = state?.resumedLiveId === status.liveId ? state.resumeAttempts || 1 : 0;
    const recoverEnded = (ended || tab.discarded === true) && status.status === "OPEN" && attempts < 2 &&
      (!attempts || Date.now() - (state.lastResumeAt || state.pending?.since || 0) >= RETRY_DELAY);
    const next = { ...state, channelId, status: status.status, liveId: status.liveId };
    if (changed || recoverEnded) {
      if (state?.pending) {
        await releaseMute(tab.id, state.pending);
        delete next.pending;
      }
      const freshTab = await currentTab(tab.id, channelId);
      if (!freshTab || freshTab.status === "loading") return;
      if (!(await api.storage.local.get({ autoResumeLive: true })).autoResumeLive) return;
      // 종료 화면이 남은 경우에만 제한적으로 재시도하며 먼저 횟수를 기록한다.
      next.resumedLiveId = status.liveId;
      next.resumeAttempts = attempts + 1;
      next.lastResumeAt = Date.now();
      next.pending = {
        token: `${status.liveId}:${Date.now()}`,
        since: Date.now(),
        wasMuted: Boolean(freshTab.mutedInfo?.muted)
      };
      await writeState(tab.id, next);
      try {
        await api.tabs.update(tab.id, { muted: true });
        if (!await currentTab(tab.id, channelId)) {
          await clearState(tab.id);
          return;
        }
        await api.tabs.reload(tab.id);
      } catch {
        await releaseMute(tab.id, next.pending);
        delete next.pending;
        // 실패한 요청은 다음 확인 때 다시 시도할 수 있게 되돌린다.
        const previous = { ...state };
        delete previous.pending;
        await writeState(tab.id, previous);
      }
      return;
    }
    await writeState(tab.id, next);
  }

  async function recoverStall(tab, channelId, status) {
    const key = `stall:${tab.id}`;
    const last = (await api.storage.session.get(key))[key];
    const now = Date.now();
    const same = last?.channelId === channelId && last.liveId === status.liveId;
    const attempts = same ? last.times.filter(t => now - t < 15 * 60000) : [];
    if (attempts.length >= 2 || now - attempts.at(-1) < RETRY_DELAY) return;
    const fresh = await currentTab(tab.id, channelId);
    if (fresh?.status !== "complete" || (await readState(tab.id))?.pending ||
        !(await api.storage.local.get({ recoverStalledLive: true })).recoverStalledLive) return;
    await api.storage.session.set({ [key]: { channelId, liveId: status.liveId, times: [...attempts, now] } });
    await sendToTab(tab.id, { type: "recover-stall", channelId });
  }

  function broadcastTime(value) {
    if (typeof value !== "string") return null;
    const iso = value.replace(" ", "T");
    const time = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(iso) ? iso : iso + "+09:00");
    return Number.isFinite(time) ? time : null;
  }

  async function balance(channel) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(`https://api.chzzk.naver.com/service/v1/channels/${channel}/log-power`,
        { credentials: "include", cache: "no-store", signal: controller.signal });
      if (!response.ok) return null;
      const { code, content } = await response.json();
      if (code !== 200 || (content?.channelId && content.channelId !== channel)) return null;
      return Number.isSafeInteger(content?.amount) && content.amount >= 0 ? content.amount : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function addPowerEvents(row, events) {
    row.counts ??= {};
    for (const {kind, hidden, away, code, at} of events) {
      const count = row.counts[kind] ??= { total: 0, hidden: 0, away: 0 };
      count.total++;
      if (hidden) count.hidden++;
      else if (away) count.away++;
      if (kind === "failure" || kind === "unknown") row.lastProblem = { at, code, hidden, away };
    }
  }

  async function comparePower(statuses, samples) {
    const { powerReports = [] } = await api.storage.session.get({ powerReports: [] });
    const now = Date.now();
    let changed = false;
    await Promise.all([...statuses].map(async ([channel, status]) => {
      if (!status) return;
      const closed = status.status === "CLOSE";
      let row = powerReports.find(r => r.channel === channel &&
        (status.liveId ? r.liveId === status.liveId : !r.closed));
      if (closed && (!row || row.closed || now - row.at > 180000)) return;
      if (!closed && !samples.has(channel)) return;
      if (!row) {
        row = { channel, liveId: status.liveId, name: status.name, from: now, played: 0 };
        powerReports.push(row);
      }
      const sample = samples.get(channel);
      addPowerEvents(row, sample?.events || []);
      const start = broadcastTime(status.openDate);
      row.start = start ?? row.start;
      row.at = closed ? broadcastTime(status.closeDate) ?? now : now;
      row.closed = closed;
      row.played += sample?.played || 0;
      const amount = await balance(channel);
      row.unavailable = amount === null;
      if (amount !== null) {
        // 5분 보상 단독 또는 같은 분에 1시간 수령까지 합산된 잔액 변화만 추정한다.
        const delta = amount - row.amount;
        if (now - row.balanceAt < 180000 && [10, 12, 20, 110, 132, 220].includes(delta)) {
          const unit = delta >= 100 ? delta / 11 : delta;
          row.fiveByUnit ??= {};
          row.fiveByUnit[unit] = (row.fiveByUnit[unit] || 0) + 1;
        }
        row.baselinePlayed ??= row.played;
        row.initial ??= amount;
        row.baselineAt ??= now;
        row.amount = amount;
        row.balanceAt = now;
      }
      changed = true;
    }));
    if (changed && (await api.storage.local.get({ comparePower: true })).comparePower) {
      await api.storage.session.set({ powerReports: powerReports.sort((a,b) => b.at - a.at).slice(0, 20) });
    }
  }

  async function checkTabs() {
    const settings = await api.storage.local.get({ autoResumeLive: true, autoClaimPower: true,
      recoverStalledLive: true, comparePower: true });
    const tabs = await api.tabs.query({ url: "https://chzzk.naver.com/live/*" });
    const liveTabs = tabs.filter((tab) => channelFromUrl(tab.url));
    const saved = await api.storage.session.get(null);
    for (const key of Object.keys(saved).filter((key) => key.startsWith(PREFIX))) {
      const tabId = Number(key.slice(PREFIX.length));
      if (!settings.autoResumeLive || !liveTabs.some((tab) => tab.id === tabId)) {
        await clearState(tabId);
      }
    }
    if (settings.autoClaimPower) {
      await Promise.all(liveTabs.map((tab) =>
        sendToTab(tab.id, { type: "automation-tick" })
      ));
    }
    if (!settings.autoResumeLive && !settings.recoverStalledLive && !settings.comparePower) return;
    const channels = [...new Set(liveTabs.map((tab) => channelFromUrl(tab.url)))];
    const statuses = new Map(await Promise.all(channels.map(async (id) => [id, await liveStatus(id)])));
    const samples = new Map();
    for (const tab of liveTabs) {
      const channelId = channelFromUrl(tab.url);
      try {
        const status = statuses.get(channelId);
        const reply = !tab.discarded && status && (status.status === "OPEN" || settings.comparePower)
          ? await sendToTab(tab.id, { type: "live-page-state" }) : null;
        const page = reply?.channelId === channelId ? reply : null;
        if (settings.comparePower && Number.isFinite(page?.played)) {
          // 같은 채널을 두 탭에서 틀어도 시간을 두 번 더하지 않는다.
          const sample = samples.get(channelId) || { played: 0, events: [] };
          sample.played = Math.max(sample.played, page.played);
          if (page.events) sample.events.push(...page.events);
          samples.set(channelId, sample);
        }
        if (settings.autoResumeLive) await checkTab(tab, channelId, status, page);
        if (settings.recoverStalledLive && status?.status === "OPEN" && page?.stalled && !page.ended) {
          await recoverStall(tab, channelId, status);
        }
      } catch {
        // 한 탭이 사라지거나 응답에 실패해도 다른 채널 확인을 계속한다.
      }
    }
    if (settings.comparePower) await comparePower(statuses, samples);
  }

  function requestCheck() {
    if (checking) return;
    checking = true;
    enqueue(checkTabs).catch(() => {}).finally(() => { checking = false; });
  }

  async function handleMessage(message, sender) {
    if (sender.frameId !== 0 || !sender.tab) return null;
    const channelId = channelFromUrl(sender.url);
    if (!channelId || !await currentTab(sender.tab.id, channelId)) return null;
    const state = await readState(sender.tab.id);
    if (state?.channelId !== channelId || !state.pending) return null;
    if (!(await api.storage.local.get({ autoResumeLive: true })).autoResumeLive ||
      Date.now() - state.pending.since > RESUME_TIMEOUT) return null;
    if (message.type === "resume-state") {
      return { channelId, token: state.pending.token };
    }
    if (message.token !== state.pending.token) return null;
    await releaseMute(sender.tab.id, state.pending);
    delete state.pending;
    await writeState(sender.tab.id, state);
    return { ok: true };
  }

  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === "check-live" && sender.frameId === 0 &&
      sender.tab && channelFromUrl(sender.url)) {
      if (Date.now() - lastFocusCheck >= 30000) {
        lastFocusCheck = Date.now();
        requestCheck();
      }
      sendResponse({ ok: true });
      return false;
    }
    if (!["resume-state", "resume-started", "resume-cancel"].includes(message?.type)) return false;
    enqueue(() => handleMessage(message, sender)).then(sendResponse, () => sendResponse(null));
    return true;
  });
  api.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM) requestCheck();
  });
  api.tabs.onRemoved.addListener((tabId) => { enqueue(async () => {
    await clearState(tabId);
    await api.storage.session.remove(`stall:${tabId}`);
  }); });
  api.tabs.onUpdated.addListener((tabId, change) => {
    if (!change.url) return;
    enqueue(async () => {
      const state = await readState(tabId);
      if (state && state.channelId !== channelFromUrl(change.url)) await clearState(tabId);
    });
  });
  api.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.comparePower?.newValue === false) enqueue(() => api.storage.session.remove(["powerReports", "powerTiers"]));
    if (changes.autoResumeLive || changes.comparePower || changes.recoverStalledLive) requestCheck();
  });
  async function start() {
    await api.storage.local.remove("liveDiagnostics").catch(() => {});
    if (!await api.alarms.get(ALARM)) {
      await api.alarms.create(ALARM, { periodInMinutes: 1 });
    }
    requestCheck();
  }
  api.runtime.onStartup.addListener(() => { start().catch(console.warn); });
  api.runtime.onInstalled.addListener(() => { start().catch(console.warn); });
  start().catch(console.warn);
})();
