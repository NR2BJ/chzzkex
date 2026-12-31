(() => {
  const api = globalThis.browser || chrome;
  const ALARM = "chzzk-ex-live-check";
  const PREFIX = "live-watch:";
  const RESUME_TIMEOUT = 5 * 60 * 1000;
  const RETRY_DELAY = 2 * 60 * 1000;
  let queue = Promise.resolve();
  let checking = false;
  let lastFocusCheck = 0;

  async function sendToTab(tabId, message, timeout = 2000) {
    let timer;
    try {
      return await Promise.race([
        api.tabs.sendMessage(tabId, message),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeout); })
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

  async function powerRequest(channel, readPath = "") {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const url = `https://api.chzzk.naver.com/service/v1/channels/${channel}/log-power`;
      const response = await fetch(url + readPath, {
        method: "GET", credentials: "include", cache: "no-store",
        redirect: "error", signal: controller.signal
      });
      if (!response.ok) return { kind: "failure", code: response.status };
      const body = await response.json().catch(() => null);
      const { code, content } = body || {};
      if (Number.isInteger(code) && code !== 200) return { kind: "failure", code };
      if (code !== 200 || !content || (content.channelId && content.channelId !== channel)) return { kind: "unknown" };
      if (!readPath && (!Number.isSafeInteger(content.amount) || content.amount < 0)) return { kind: "unknown" };
      return { kind: "success", content };
    } catch {
      return { kind: "failure", code: 0 };
    } finally {
      clearTimeout(timer);
    }
  }

  async function recoverHourly(channel, liveId, sample, content, previous) {
    const tracked = previous.filter(item => item.liveId === liveId);
    if (!sample?.tabId || content?.channelId !== channel || !Array.isArray(content.claims)) return tracked;
    const now = Date.now();
    const record = (kind, code, amount, source) => sample.events.push({
      kind, code, amount, source, viaList: true, at: Date.now(), hidden: sample.hidden, away: sample.away
    });
    // 앞의 미수령 건이 거절되거나 처리 중이어도 뒤의 새 보상을 확인한다.
    const byId = new Map(tracked.map(item => [item.id, item]));
    const current = new Set();
    let candidate;
    for (const claim of content.claims) {
      if (claim?.claimType !== "WATCH_1_HOUR" || (claim.channelId && claim.channelId !== channel) ||
          !Number.isSafeInteger(claim.amount) || claim.amount <= 0 ||
          !(typeof claim.claimId === "string" || Number.isSafeInteger(claim.claimId))) continue;
      const id = String(claim.claimId);
      if (!/^[\w-]{1,160}$/.test(id) || current.has(id)) continue;
      current.add(id);
      if (!byId.has(id)) {
        record("pendingHour");
        byId.set(id, { channel, liveId, id, attempts: 0, nextAt: 0 });
      }
      const item = byId.get(id);
      if (item.done || item.attempts >= 2) continue;
      for (const event of sample.events) {
        if (["click", "request", "success"].includes(event.kind) && Number.isFinite(event.at)) {
          item.nextAt = Math.max(item.nextAt, event.at + 5000);
        }
      }
      if (now >= item.nextAt && !candidate) candidate = { item, amount: claim.amount };
    }
    const keep = [...byId.values()].filter(item => current.has(item.id) || item.attempts > 0).slice(-64);
    if (candidate && !keep.includes(candidate.item)) keep[0] = candidate.item;
    if (!candidate) return keep;
    const tab = await currentTab(sample.tabId, channel);
    if (!tab || tab.status !== "complete" || tab.discarded || tab.incognito ||
        (tab.cookieStoreId && !["0", "firefox-default"].includes(tab.cookieStoreId)) ||
        !(await api.storage.local.get({ autoClaimPower: true })).autoClaimPower) return keep;
    const { item, amount } = candidate;
    const result = await sendToTab(tab.id, { type: "claim-hourly", channelId: channel, claimId: item.id }, 7500);
    if (result?.skipped) return keep;
    record("request");
    const kind = ["success", "failure"].includes(result?.kind) ? result.kind : "unknown";
    record(kind, result?.code, kind === "success" ? amount : null, result?.source);
    if (kind === "success") record("recoveredHour");
    item.attempts++;
    item.nextAt = now + RETRY_DELAY;
    item.done = !(result?.source === "network" || (result?.source === "http" && result.code >= 500 && result.code < 600));
    return keep;
  }

  function logFlow(row, kind, at, amount = null, balance = null) {
    row.flow ??= [];
    row.flow.push({ kind, at, amount, balance });
    if (row.flow.length > 512) row.flow.shift();
  }

  function addPowerEvents(row, events) {
    row.counts ??= {};
    for (const {kind, hidden, away, code, at, amount, viaList, source} of events) {
      if (kind === "prediction") continue;
      if (kind === "success") {
        row.lastHourAt = Math.max(at, row.lastHourAt || 0);
        logFlow(row, viaList ? "listHourly" : "hourly", at, amount);
      }
      if (["hour", "pendingHour", "failure", "unknown"].includes(kind)) {
        logFlow(row, kind, at);
        if (kind === "failure" || kind === "unknown") {
          Object.assign(row.flow[row.flow.length - 1], { viaList: !!viaList, source, code });
        }
      }
      if (kind === "five" && (!row.lastFiveAt || at - row.lastFiveAt > 30000)) {
        row.lastFiveAt = at;
        logFlow(row, "five", at, amount);
      }
      const count = row.counts[kind] ??= { total: 0, hidden: 0, away: 0 };
      count.total++;
      if (hidden) count.hidden++;
      else if (away) count.away++;
      if (kind === "failure" || kind === "unknown") row.lastProblem = { at, code, hidden, away };
    }
  }

  // 참여 요청이 확인된 예측만 조회한다. 다른 방송이나 과거 결과는 합산하지 않는다.
  async function syncPredictions(row, events, now) {
    const bets = row.predictions ??= [];
    for (const { kind, predictionId: id, at } of events) {
      if (kind !== "prediction" || typeof id !== "string" || !/^[\w-]{1,128}$/.test(id)) continue;
      const bet = bets.find(b => b.id === id);
      if (bet) {
        if (!bet.done && at > bet.at) bet.at = at;
      } else {
        if (bets.length >= 64) {
          const oldest = bets.findIndex(b => b.done);
          if (oldest < 0) continue;
          bets.splice(oldest, 1);
        }
        bets.push({ id, at, stake: 0, nextAt: 0, counted: row.baselineAt != null && at >= row.baselineAt });
      }
    }
    const due = bets.filter(b => !b.done && b.nextAt <= now).sort((a,b) => a.nextAt - b.nextAt).slice(0, 3);
    if (!due.length) return;
    const totals = row.predictionTotals ??= { stake: 0, won: 0, refund: 0 };
    let results;
    for (const bet of due) {
      if (now - bet.at > 12 * 3600000 || bet.errors >= 6) {
        logFlow(row, "unsettled", now);
        bet.done = true;
        continue;
      }
      bet.nextAt = now + 55000;
      const { content, code } = await powerRequest(row.channel, "/predictions/" + bet.id + "?fields=participation");
      if (code === 401 || code === 403 || (content?.predictionId != null && String(content.predictionId) !== bet.id)) {
        logFlow(row, "unsettled", now);
        bet.done = true;
        continue;
      }
      const p = content?.participation;
      if (Number.isSafeInteger(p?.bettingPowers) && p.bettingPowers > bet.stake) {
        const more = p.bettingPowers - bet.stake;
        if (bet.counted) {
          totals.stake += more;
          logFlow(row, "stake", bet.at, -more);
        }
        bet.stake = p.bettingPowers;
      }
      const won = p?.status === "WON" ? p.winningPowers : ["LOST", "LOSE"].includes(p?.status) ? 0 : null;
      if (content?.status === "COMPLETED" && bet.stake && Number.isSafeInteger(won) && won >= 0) {
        totals.won += won;
        logFlow(row, won ? "won" : "lost", now, won);
        bet.done = true;
      } else if (code === 404 || ["CANCELLED", "CANCELED"].includes(content?.status)) {
        results ??= (await powerRequest(row.channel, "/predictions/result")).content?.data || [];
        const cancelled = Array.isArray(results) && results.find(r => String(r?.predictionId) === bet.id &&
          r.status !== "COMPLETED" && Number.isSafeInteger(r.refundedPowers) && r.refundedPowers > 0);
        if (cancelled) {
          // 처음 조회할 때 이미 취소되었으면 원금을 추정하지 않는다.
          if (bet.stake) {
            totals.refund += cancelled.refundedPowers;
            logFlow(row, "refund", now, cancelled.refundedPowers);
          } else logFlow(row, "cancel", now, cancelled.refundedPowers);
          bet.done = true;
        }
      }
      if (!bet.done && (!bet.stake || !["ACTIVE", "EXPIRED"].includes(content?.status))) {
        bet.errors = (bet.errors || 0) + 1;
        bet.nextAt = now + Math.min(15, 2 ** (bet.errors - 1)) * 60000;
      } else {
        bet.errors = 0;
      }
    }
  }

  async function migratePowerHistory() {
    const keys = { powerReports: null, powerTiers: null };
    const old = await api.storage.session.get(keys);
    if (!old.powerReports && !old.powerTiers) return;
    const saved = await api.storage.local.get(keys);
    const update = {};
    for (const key of Object.keys(keys)) {
      if (old[key] && saved[key] == null) update[key] = old[key];
    }
    if (Object.keys(update).length) await api.storage.local.set(update);
    await api.storage.session.remove(Object.keys(keys));
  }

  async function syncPower(statuses, samples, settings) {
    const { pendingHours, powerContinuity } = await api.storage.session.get({ pendingHours: [], powerContinuity: [] });
    const { powerReports } = settings.comparePower && statuses.size
      ? await api.storage.local.get({ powerReports: [] }) : { powerReports: [] };
    const continuing = new Set(powerContinuity);
    const active = [];
    const pending = [];
    const now = Date.now();
    let changed = false;
    await Promise.all([...statuses].map(async ([channel, status]) => {
      const previous = pendingHours.filter(item => item.channel === channel);
      if (!status) {
        if (settings.comparePower) active.push(...powerContinuity.filter(key => key.startsWith(channel + ":")));
        if (settings.autoClaimPower) pending.push(...previous);
        return;
      }
      const closed = status.status === "CLOSE";
      let row = powerReports.find(r => r.channel === channel &&
        (status.liveId ? r.liveId === status.liveId : !r.closed));
      if (closed && (!row || row.closed || now - row.at > 180000)) return;
      if (!closed && !samples.has(channel)) {
        if (settings.autoClaimPower) pending.push(...previous);
        return;
      }
      const sample = samples.get(channel);
      const key = channel + ":" + (status.liveId || row?.liveId);
      if (closed && !continuing.has(key)) return;
      const { content } = await powerRequest(channel);
      if (settings.autoClaimPower && !closed) {
        const next = content ? await recoverHourly(channel, status.liveId, sample, content, previous) : previous;
        pending.push(...next);
      }
      if (!settings.comparePower) return;
      if (!row) {
        row = { channel, liveId: status.liveId, name: status.name, from: now, played: 0 };
        powerReports.push(row);
      }
      const events = (sample?.events || []).sort((a, b) => a.at - b.at);
      addPowerEvents(row, events);
      const start = broadcastTime(status.openDate);
      row.start = start ?? row.start;
      row.at = closed ? broadcastTime(status.closeDate) ?? now : now;
      row.closed = closed;
      row.played += sample?.played || 0;
      const amount = content?.amount ?? null;
      row.unavailable = amount === null;
      if (!closed && (amount !== null || continuing.has(key))) active.push(key);
      await syncPredictions(row, events, now);
      if (amount !== null) {
        const { stake = 0, won = 0, refund = 0 } = row.predictionTotals || {};
        const net = won + refund - stake;
        const raw = amount - row.amount;
        const delta = raw - (net - (row.predictionNet || 0));
        row.predictionNet = net;
        // 재시작 사이의 잔액 차이는 남기되 이미 분리한 승부예측 정산을 두 번 빼지 않는다.
        const resumed = row.amount != null && !continuing.has(key);
        if (resumed) {
          row.unmeasured = (row.unmeasured || 0) + delta;
          logFlow(row, "resume", now, raw, amount);
        } else if (row.amount != null && raw) {
          logFlow(row, "balance", now, raw, amount);
        }
        if (!resumed && now - row.balanceAt < 180000 && [10, 12, 20, 110, 132, 220].includes(delta)) {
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
    if (pending.length || pendingHours.length) await api.storage.session.set({ pendingHours: pending });
    if (settings.comparePower && (await api.storage.local.get({ comparePower: true })).comparePower) {
      if (changed) await api.storage.local.set({ powerReports: powerReports.sort((a,b) => b.at - a.at).slice(0, 20) });
      if (active.length || powerContinuity.length) await api.storage.session.set({ powerContinuity: active });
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
    const checkPower = settings.comparePower || settings.autoClaimPower;
    if (!settings.autoResumeLive && !settings.recoverStalledLive && !checkPower) return;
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
        if (checkPower && !tab.incognito && Number.isFinite(page?.played)) {
          // 같은 채널을 두 탭에서 틀어도 시간을 두 번 더하지 않는다.
          const sample = samples.get(channelId) || { played: 0, events: [] };
          sample.played = Math.max(sample.played, page.played);
          if (!page.ended && !sample.tabId && !tab.incognito) {
            sample.tabId = tab.id;
            sample.hidden = tab.active === false || page.hidden;
            sample.away = !sample.hidden && page.away;
          }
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
    if (checkPower) await syncPower(statuses, samples, settings);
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
    if (message?.type === "clear-power-history" && sender.url === api.runtime.getURL("popup/popup.html")) {
      enqueue(async () => {
        await api.storage.session.remove(["powerContinuity", "powerReports", "powerTiers"]);
        await api.storage.local.remove(["powerReports", "powerTiers"]);
      }).then(() => sendResponse(true), () => sendResponse(false));
      return true;
    }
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
    if (changes.comparePower?.newValue === false) enqueue(() => api.storage.session.remove("powerContinuity"));
    if (changes.autoClaimPower?.newValue === false) enqueue(() => api.storage.session.remove("pendingHours"));
    if (changes.autoResumeLive || changes.comparePower || changes.recoverStalledLive || changes.autoClaimPower) requestCheck();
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
  enqueue(migratePowerHistory).catch(console.warn);
  start().catch(console.warn);
})();
