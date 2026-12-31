const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const background = fs.readFileSync(path.join(__dirname, "../src/background.js"), "utf8");
const content = fs.readFileSync(path.join(__dirname, "../src/live-resume.js"), "utf8");
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(setImmediate); };
const liveUrl = (channel = "streamer") => `https://chzzk.naver.com/live/${channel}`;

function event() {
  const listeners = [];
  return { listeners, addListener(fn) { listeners.push(fn); }, emit(...args) { return listeners.map((fn) => fn(...args)); } };
}

function storage(data = {}) {
  return {
    data,
    async get(keys) {
      if (keys === null) return { ...data };
      if (typeof keys === "string") return { [keys]: data[keys] };
      return { ...keys, ...Object.fromEntries(Object.keys(keys).filter((key) => key in data).map((key) => [key, data[key]])) };
    },
    async set(values) { Object.assign(data, structuredClone(values)); },
    async remove(keys) { for (const key of [keys].flat()) delete data[key]; }
  };
}

function backgroundRuntime({ session = {}, local = {}, tabs, status = "CLOSE", ended = false, messageHandler, shortTimeout = false } = {}) {
  const calls = { reload: [], update: [], messages: [], fetch: [] };
  const tabMap = new Map((tabs || [{ id: 1, url: liveUrl(), status: "complete", active: false, mutedInfo: { muted: false } }]).map((tab) => [tab.id, tab]));
  let response = { code: 200, content: { status, liveId: 100 } };
  let fetchOverride;
  const api = {
    storage: { local: storage(local), session: storage(session), onChanged: event() },
    runtime: { id: "extension-id", getURL: path => "moz-extension://test/" + path,
      onMessage: event(), onStartup: event(), onInstalled: event() },
    alarms: { onAlarm: event(), async get() { return null; }, async create(name, opts) { calls.alarm = { name, ...opts }; } },
    tabs: {
      onUpdated: event(), onRemoved: event(),
      async query() { return [...tabMap.values()].filter((tab) => tab.url.startsWith(liveUrl(""))).map((tab) => ({ ...tab })); },
      async get(id) { if (!tabMap.has(id)) throw Error("closed"); return { ...tabMap.get(id) }; },
      async update(id, changes) {
        calls.update.push([id, changes]);
        tabMap.get(id).mutedInfo = { muted: changes.muted, extensionId: api.runtime.id };
      },
      async reload(id) { calls.reload.push(id); },
      async sendMessage(id, message) {
        calls.messages.push([id, message]);
        if (messageHandler) return messageHandler(id, message);
        if (message.type === "live-page-state") return { channelId: tabMap.get(id).url.split("/").at(-1), ended };
      }
    }
  };
  vm.runInNewContext(background, {
    chrome: api, URL, AbortController, setTimeout: shortTimeout ? (fn, ms) => setTimeout(fn, ms === 2000 ? 5 : ms) : setTimeout, clearTimeout, console,
    fetch: async (url, options) => {
      calls.fetch.push([url, options]);
      if (fetchOverride) return fetchOverride(url, options);
      return { ok: true, async json() { return structuredClone(response); } };
    }
  });
  return {
    api, calls, tabMap,
    setStatus(status, liveId = 100) { response = { code: 200, content: { status, liveId } }; },
    setFetch(fn) { fetchOverride = fn; },
    async tick() { api.alarms.onAlarm.emit({ name: "chzzk-ex-live-check" }); await flush(); },
    async message(type, token, tabId = 1) {
      return new Promise((resolve) => api.runtime.onMessage.emit({ type, token }, { frameId: 0, url: tabMap.get(tabId).url, tab: tabMap.get(tabId) }, resolve));
    }
  };
}

test("checks an unfocused closed tab and reloads once, muted, when it opens", async () => {
  const r = backgroundRuntime();
  await flush();
  assert.equal(r.calls.alarm.periodInMinutes, 1);
  assert.deepEqual(r.calls.reload, []);
  r.setStatus("OPEN", 101);
  await r.tick();
  assert.deepEqual(r.calls.reload, [1]);
  assert.equal(r.calls.update[0][1].muted, true);
  const state = await r.message("resume-state");
  assert.equal(state.channelId, "streamer");
  assert.ok(state.token);
  await r.message("resume-started", "wrong-token");
  assert.equal(r.calls.update.length, 1);
  await r.message("resume-started", state.token);
  assert.equal(r.calls.update[1][1].muted, false);
  await r.tick();
  r.setStatus("CLOSE", 101);
  await r.tick();
  r.setStatus("OPEN", 101);
  await r.tick();
  assert.deepEqual(r.calls.reload, [1]);
  r.setStatus("OPEN", 102);
  await r.tick();
  assert.deepEqual(r.calls.reload, [1, 1]);
});

test("does not reload or mute an already open broadcast on initial observation", async () => {
  const r = backgroundRuntime({ status: "OPEN" });
  await flush();
  await r.tick();
  assert.equal(r.calls.reload.length, 0);
  assert.equal(r.calls.update.length, 0);
  assert.ok(r.calls.messages.some(([, message]) => message.type === "automation-tick"));
});

test("recovers an ended page even when the first API observation is already OPEN", async () => {
  const r = backgroundRuntime({ status: "OPEN", ended: true });
  await flush();
  assert.deepEqual(r.calls.reload, [1]);
  await r.tick();
  assert.deepEqual(r.calls.reload, [1]);
});

test("recovers an ended page whose saved live ID already matches the server", async () => {
  const r = backgroundRuntime({ status: "OPEN", ended: true, session: {
    "live-watch:1": { channelId: "streamer", status: "OPEN", liveId: "100" }
  } });
  await flush();
  assert.deepEqual(r.calls.reload, [1]);
});

test("limits ended-page recovery to two attempts per broadcast with a cooldown", async () => {
  const r = backgroundRuntime({ status: "OPEN", ended: true });
  await flush();
  await r.tick();
  assert.deepEqual(r.calls.reload, [1]);
  r.api.storage.session.data["live-watch:1"].lastResumeAt = Date.now() - 120001;
  await r.tick();
  assert.deepEqual(r.calls.reload, [1, 1]);
  r.api.storage.session.data["live-watch:1"].lastResumeAt = Date.now() - 120001;
  await r.tick();
  assert.deepEqual(r.calls.reload, [1, 1]);
});

test("recovers discarded live tabs without needing an ended-page reply", async () => {
  const r = backgroundRuntime({ status: "OPEN", tabs: [
    { id: 1, url: liveUrl(), status: "complete", discarded: true, active: false }
  ], messageHandler: async () => { throw Error("No receiver"); } });
  await flush();
  assert.deepEqual(r.calls.reload, [1]);
  await r.tick();
  assert.deepEqual(r.calls.reload, [1]);
});

test("one unresponsive tab cannot block another channel or future checks", async () => {
  const r = backgroundRuntime({ status: "OPEN", shortTimeout: true, tabs: [
    { id: 1, url: liveUrl("first"), status: "complete", active: false },
    { id: 2, url: liveUrl("second"), status: "complete", active: false }
  ], messageHandler: (id, message) => id === 1 ? new Promise(() => {}) :
    message.type === "live-page-state" ? { channelId: "second", ended: true } : undefined });
  await new Promise((resolve) => setTimeout(resolve, 40));
  await flush();
  assert.deepEqual(r.calls.reload, [2]);
  const fetches = r.calls.fetch.length;
  await r.tick();
  await new Promise((resolve) => setTimeout(resolve, 40));
  await flush();
  assert.ok(r.calls.fetch.length > fetches);
});


test("closing one channel does not stop checking another playing channel", async () => {
  const r = backgroundRuntime({ status: "OPEN", tabs: [
    { id: 1, url: liveUrl("first"), status: "complete", active: false },
    { id: 2, url: liveUrl("second"), status: "complete", active: false }
  ] });
  await flush();
  r.setFetch(async (url) => ({ ok: true, status: 200, async json() {
    return { code: 200, content:
      { status: url.includes("/first/") ? "CLOSE" : "OPEN", liveId: 100 } };
  } }));
  await r.tick();
  assert.equal(r.api.storage.session.data["live-watch:1"].status, "CLOSE");
  assert.equal(r.api.storage.session.data["live-watch:2"].status, "OPEN");
  assert.deepEqual(r.calls.reload, []);
  assert.ok(r.calls.messages.some(([id, message]) => id === 2 && message.type === "automation-tick"));
});

test("disabling comparison keeps automatic claims without saving balances", async () => {
  const r = backgroundRuntime({ status: "OPEN", local: {
    liveDiagnostics: { entries: [{ type: "sample" }] }, autoClaimPower: true, comparePower: false
  }, messageHandler: () => ({ channelId: "streamer", played: 60 }) });
  await flush();
  await r.tick();
  assert.equal(r.api.storage.local.data.liveDiagnostics, undefined);
  assert.equal(r.api.storage.local.data.autoClaimPower, true);
  assert.ok(r.calls.fetch.some(([url]) => url.endsWith("/log-power")));
  assert.equal(r.api.storage.local.data.powerReports, undefined);
  assert.ok(r.calls.messages.some(([, message]) => message.type === "automation-tick"));
});

async function hourlyRuntime(local = {}) {
  const page = contentRuntime({ resume:null });
  const r = backgroundRuntime({
    local: { autoResumeLive: false, ...local },
    tabs: [1, 2].map(id => ({ id, url: liveUrl(), status: "complete" })),
    messageHandler: (_, message) => {
      if (message.type === "live-page-state") return { channelId:"streamer", played:60, hidden:true, events:r.events || [] };
      if (message.type === "claim-hourly") return new Promise(resolve =>
        page.api.runtime.onMessage.emit(message, { id:page.api.runtime.id }, resolve));
    }
  });
  await flush();
  r.data = r.api.storage.session.data;
  r.power = { channelId: "streamer", amount: 1000,
    claims: [{ claimId: "hour-1", claimType: "WATCH_1_HOUR", amount: 120 }] };
  r.puts = [];
  page.api.storage.local = r.api.storage.local;
  page.setFetch(async (url, options) => {
    assert.equal(options.method, "PUT");
    assert.equal(options.credentials, "include");
    r.puts.push(url);
    if (r.error) return { ok: false, status: r.error };
    return { ok:true, json:async () => ({code:r.apiError || 200, content:{amount:1120}}) };
  });
  r.setFetch(async (url, options) => {
    if (url.endsWith("/log-power")) {
      r.onRead?.();
      return { ok: true, json: async () => ({ code: 200, content: structuredClone(r.power) }) };
    }
    return { ok: true, json: async () => ({ code: 200, content: { status: "OPEN", liveId: 101 } }) };
  });
  r.advance = async () => {
    for (const item of r.data.pendingHours || []) item.nextAt = 0;
    await r.tick();
  };
  return r;
}

test("two hidden tabs immediately claim a listed hourly reward once without a button", async () => {
  const r = await hourlyRuntime();
  await r.tick();
  assert.equal(r.puts.length, 1);
  await r.tick();
  await r.advance();
  assert.deepEqual(r.puts, ["https://api.chzzk.naver.com/service/v1/channels/streamer/log-power/claims/hour-1"]);
  const { counts } = r.api.storage.local.data.powerReports[0];
  for (const key of ["pendingHour", "request", "success", "recoveredHour"]) {
    assert.deepEqual(counts[key], { total: 1, hidden: 1, away: 0 });
  }
  assert.equal(counts.click, undefined);
  const row = r.api.storage.local.data.powerReports[0];
  assert.equal(row.flow.filter(e => e.kind === "listHourly").length, 1);
  assert.equal(row.flow.find(e => e.kind === "listHourly").amount, 120);
  assert.ok(!r.calls.fetch.some(([,opts]) => opts.method === "PUT"));
  assert.ok(row.lastHourAt > 0);
});

test("an unselected tab counts as hidden for list recovery even when the page reports visible", async () => {
  const r = await hourlyRuntime();
  r.tabMap.get(1).active = false;
  const send = r.api.tabs.sendMessage;
  r.api.tabs.sendMessage = async (id, message) => {
    const reply = await send(id, message);
    return message.type === "live-page-state" ? {...reply, hidden:false, away:true} : reply;
  };
  await r.tick();
  assert.deepEqual(r.api.storage.local.data.powerReports[0].counts.recoveredHour, {total:1,hidden:1,away:0});
});

test("unrelated rewards and mismatched channels are skipped on first sight", async () => {
  const r = await hourlyRuntime();
  const [hour] = r.power.claims;
  r.power.claims = ["FOLLOW", "WATCH_5_MIN"].map(claimType => ({ ...hour, claimType }));
  await r.advance();
  assert.equal(r.data.pendingHours?.length || 0, 0);
  r.power.channelId = "other";
  r.power.claims = [hour];
  await r.tick();
  await r.advance();
  assert.equal(r.puts.length, 0);
});

test("a concurrent page request defers recovery until the list reflects the claim", async () => {
  const r = await hourlyRuntime();
  r.events = [{ kind: "request", at: Date.now() }];
  await r.tick();
  r.events = [];
  await r.tick();
  r.power.claims = [];
  await r.advance();
  assert.equal(r.puts.length, 0);
});

test("a previous click does not delay a new reward, and a fresh click defers only briefly", async () => {
  const r = await hourlyRuntime({ comparePower: false });
  r.events = [{ kind: "click", at: Date.now() - 10000 }];
  await r.tick();
  assert.equal(r.puts.length, 1);
  r.power.claims[0].claimId = "hour-2";
  r.events = [{ kind: "click", at: Date.now() }];
  await r.tick();
  assert.equal(r.puts.length, 1);
  r.events = [];
  await r.advance();
  assert.equal(r.puts.length, 2);
});

test("automatic claims work without reports, but stop on navigation or settings changes", async () => {
  for (const action of ["normal", "leave", "disable"]) {
    const r = await hourlyRuntime({ comparePower: false });
    r.onRead = () => {
      if (action === "leave") r.tabMap.get(1).pendingUrl = liveUrl("other");
      if (action === "disable") r.api.storage.local.data.autoClaimPower = false;
    };
    await r.advance();
    assert.equal(r.puts.length, action === "normal" ? 1 : 0);
    assert.equal(r.api.storage.local.data.powerReports, undefined);
  }
  const off = await hourlyRuntime({ autoClaimPower: false, comparePower: false });
  await off.tick();
  assert.ok(!off.calls.fetch.some(([url]) => url.includes("/log-power")));
});

test("hourly recovery retries a server outage once after a delay, never an access denial", async () => {
  for (const status of [403, 503]) {
    const r = await hourlyRuntime();
    r.error = status;
    await r.tick();
    await r.tick();
    assert.equal(r.puts.length, 1);
    await r.advance();
    await r.advance();
    assert.equal(r.puts.length, status === 403 ? 1 : 2);
    assert.equal(r.api.storage.local.data.powerReports[0].lastProblem.code, status);
    assert.equal(r.api.storage.local.data.powerReports[0].counts.recoveredHour, undefined);
  }
});

test("a denied reward does not block a second listed hour, even if both stay visible", async () => {
  const r = await hourlyRuntime();
  r.error = 403;
  await r.tick();
  r.error = 0;
  r.power.claims.push({ ...r.power.claims[0], claimId:"hour-2" });
  await r.tick();
  await r.tick();
  r.power.claims = [];
  await r.tick();
  r.power.claims = [{claimId:"hour-1",claimType:"WATCH_1_HOUR",amount:120}];
  await r.tick();
  assert.deepEqual(r.puts.map(url => url.split("/").at(-1)), ["hour-1","hour-2"]);
  const row = r.api.storage.local.data.powerReports[0];
  assert.equal(row.counts.pendingHour.total, 2);
  assert.equal(row.counts.recoveredHour.hidden, 1);
  const failure = row.flow.find(e => e.kind === "failure");
  assert.equal(failure.source,"http");
  assert.equal(failure.code,403);
  assert.equal(failure.viaList,true);
  assert.doesNotMatch(JSON.stringify(row), /hour-1|hour-2/);
});

test("a refusal in an HTTP 200 body is never counted as a success", async () => {
  const r = await hourlyRuntime();
  r.apiError = 403;
  await r.tick();
  await r.advance();
  assert.equal(r.puts.length,1);
  const row = r.api.storage.local.data.powerReports[0];
  const failure = row.flow.find(e => e.kind === "failure");
  assert.equal(failure.source,"api");
  assert.equal(failure.code,403);
  assert.equal(row.counts.success, undefined);
});

test("the isolated handler ignores foreign messages and rejects a changed channel or disabled setting", async () => {
  const c = contentRuntime({resume:null});
  let requests = 0;
  c.setFetch(() => {requests++;});
  const claim = {type:"claim-hourly", channelId:"streamer", claimId:"hour-1"};
  const sender = {id:c.api.runtime.id};
  const send = msg => new Promise(resolve => c.api.runtime.onMessage.emit(msg,sender,resolve));
  assert.equal(c.api.runtime.onMessage.emit(claim,{id:"other"},assert.fail)[0],false);
  assert.equal(c.api.runtime.onMessage.emit(claim,{...sender,tab:{}},assert.fail)[0],false);
  assert.ok((await send({...claim,claimId:"../other"})).skipped);
  assert.ok((await send({...claim,channelId:"elsewhere"})).skipped);
  c.api.storage.local.data.autoClaimPower = false;
  assert.ok((await send(claim)).skipped);
  assert.equal(requests,0);
});

test("old diagnostic cleanup failure cannot prevent playback recovery", async () => {
  const r = backgroundRuntime();
  await flush();
  r.api.storage.local.remove = async () => { throw Error("quota"); };
  await r.api.runtime.onStartup.emit()[0];
  r.setStatus("OPEN", 101);
  await r.tick();
  assert.deepEqual(r.calls.reload, [1]);
  const state = await r.message("resume-state");
  await r.message("resume-started", state.token);
  assert.equal(r.tabMap.get(1).mutedInfo.muted, false);
});

test("retains waiting state across background shutdown and groups identical channel requests", async () => {
  const first = backgroundRuntime();
  await flush();
  const second = backgroundRuntime({ session: first.api.storage.session.data, status: "OPEN" });
  await flush();
  assert.deepEqual(second.calls.reload, [1]);
  const third = backgroundRuntime({ session: second.api.storage.session.data, status: "OPEN" });
  await flush();
  assert.equal(third.calls.reload.length, 0);
  const grouped = backgroundRuntime({ tabs: [1, 2].map((id) => ({ id, url: liveUrl(), status: "complete" })) });
  await flush();
  assert.equal(grouped.calls.fetch.length, 1);
});

test("ignores network failures, unknown states and missing live identifiers", async () => {
  const r = backgroundRuntime();
  await flush();
  r.setFetch(async () => { throw Error("offline"); });
  await r.tick();
  r.setFetch(null);
  r.setStatus("UNKNOWN");
  await r.tick();
  r.setStatus("OPEN", null);
  await r.tick();
  assert.equal(r.calls.reload.length, 0);
  r.setStatus("OPEN", 200);
  await r.tick();
  assert.deepEqual(r.calls.reload, [1]);
});

test("does not reload a tab navigated away during the status request", async () => {
  const r = backgroundRuntime();
  await flush();
  r.setFetch(async () => {
    r.tabMap.get(1).pendingUrl = liveUrl("someone-else");
    return { ok: true, json: async () => ({ code: 200, content: { status: "OPEN", liveId: 200 } }) };
  });
  await r.tick();
  assert.equal(r.calls.reload.length, 0);
  assert.equal(r.calls.update.length, 0);
});

test("confirms an empty offline response using the channel information", async () => {
  const r = backgroundRuntime();
  await flush();
  await r.api.storage.session.remove("live-watch:1");
  r.setFetch(async (url) => ({ ok: true, json: async () => ({
    code: 200, content: url.includes("live-detail") ? null : { channelId: "streamer", openLive: false }
  }) }));
  await r.tick();
  assert.equal(r.api.storage.session.data["live-watch:1"].status, "CLOSE");
  r.setFetch(null);
  r.setStatus("OPEN", 201);
  await r.tick();
  assert.deepEqual(r.calls.reload, [1]);
});

test("cleans waiting state when disabled and does not undo preexisting tab mute", async () => {
  const r = backgroundRuntime({ tabs: [{ id: 1, url: liveUrl(), status: "complete", mutedInfo: { muted: true } }] });
  await flush();
  r.setStatus("OPEN");
  await r.tick();
  const state = await r.message("resume-state");
  await r.message("resume-started", state.token);
  assert.equal(r.calls.update.length, 1);
  r.api.storage.local.data.autoResumeLive = false;
  await r.tick();
  assert.equal(Object.keys(r.api.storage.session.data).length, 0);
  r.setStatus("OPEN", 201);
  await r.tick();
  assert.deepEqual(r.calls.reload, [1]);
});

test("defers reload during navigation loading and retries after reload failure", async () => {
  const r = backgroundRuntime();
  await flush();
  r.tabMap.get(1).status = "loading";
  r.setStatus("OPEN");
  await r.tick();
  assert.equal(r.calls.reload.length, 0);
  r.tabMap.get(1).status = "complete";
  const reload = r.api.tabs.reload;
  r.api.tabs.reload = async () => { throw Error("temporarily unavailable"); };
  await r.tick();
  assert.equal(r.tabMap.get(1).mutedInfo.muted, false);
  r.api.tabs.reload = reload;
  await r.tick();
  assert.deepEqual(r.calls.reload, [1]);
});

test("turning off auto resume during a request prevents a late reload", async () => {
  const r = backgroundRuntime();
  await flush();
  r.setFetch(async () => {
    r.api.storage.local.data.autoResumeLive = false;
    return { ok: true, json: async () => ({ code: 200, content: { status: "OPEN", liveId: 200 } }) };
  });
  await r.tick();
  assert.equal(r.calls.reload.length, 0);
  assert.equal(Object.keys(r.api.storage.session.data).length, 0);
});

test("an expired resume cannot cause a reload loop and route changes clear temporary mute", async () => {
  const r = backgroundRuntime();
  await flush();
  r.setStatus("OPEN");
  await r.tick();
  r.api.storage.session.data["live-watch:1"].pending.since = 0;
  await r.tick();
  assert.deepEqual(r.calls.reload, [1]);
  assert.equal(r.tabMap.get(1).mutedInfo.muted, false);
  r.setStatus("OPEN", 200);
  await r.tick();
  r.tabMap.get(1).url = "https://chzzk.naver.com/";
  r.api.tabs.onUpdated.emit(1, { url: "https://chzzk.naver.com/" });
  await flush();
  assert.equal(r.tabMap.get(1).mutedInfo.muted, false);
  assert.equal(Object.keys(r.api.storage.session.data).length, 0);
});

test("a rapid new broadcast does not inherit the previous temporary tab mute", async () => {
  const r = backgroundRuntime();
  await flush();
  r.setStatus("OPEN", 200);
  await r.tick();
  r.setStatus("OPEN", 201);
  await r.tick();
  const state = await r.message("resume-state");
  await r.message("resume-started", state.token);
  assert.equal(r.tabMap.get(1).mutedInfo.muted, false);
});

function contentRuntime({ resume = { channelId: "streamer", token: "101:0" }, players = [], clock = Date, query = () => null } = {}) {
  const messages = [], intervals = new Map(), listeners = new Map();
  const observers = [];
  const video = {
    currentTime: 0, readyState: 4, paused: true, ended: false, muted: false,
    closest() { return null; },
    play() { this.paused = false; return Promise.resolve(); }
  };
  const api = {
    runtime: { id:"extension-id", onMessage: event(), async sendMessage(message) { messages.push(message); return message.type === "resume-state" ? resume : { ok: true }; } },
    storage: { local:storage(), onChanged: event() }
  };
  const location = { origin:"https://chzzk.naver.com", pathname: "/live/streamer" };
  let pageFetch;
  let videos = [video];
  const window = { addEventListener(name, fn) { listeners.set(name, fn); }, postMessage() {} };
  const document = { visibilityState: "visible", hasFocus: () => false, querySelector: query,
    querySelectorAll(selector) { return selector === "video" ? videos : players; },
    addEventListener(name, fn) { listeners.set(name, fn); } };
  vm.runInNewContext(content, {
    chrome: api, location, Date: clock, console, fetch:(...args)=>pageFetch(...args), AbortController, setTimeout, clearTimeout,
    setInterval(fn) { const id = Symbol(); intervals.set(id, fn); return id; },
    clearInterval(id) { intervals.delete(id); },
    MutationObserver: class { constructor(fn) { this.fn = fn; observers.push(this); } observe() {} disconnect() { this.stopped = true; } },
    getComputedStyle: (node) => ({ visibility: node.visibility || "visible" }),
    document,
    window
  });
  return { api, location, video, messages, intervals, observers, listeners, window, document,
    setFetch(fn) { pageFetch = fn; }, setVideos(next) { videos = next; } };
}


test("reports only visible player end notices, not pauses or hidden notices", async () => {
  const notice = (textContent, visible = true) => ({ textContent, getClientRects: () => visible ? [{}] : [], closest: () => null });
  for (const [messages, ended] of [
    [[notice("라이브 종료"), notice("다음 방송에서 만나요!")], true],
    [[notice("다음 라이브를 기대해 주세요!")], true],
    [[notice("다음 라이브를 기대해 주세요!", false)], false],
    [[notice("일시정지")], false],
    [[notice("방송 정보를 불러오는 중")], false],
    [[notice("광고 차단 중이신가요?")], false]
  ]) {
    const r = contentRuntime({ resume: null, players: [{ querySelectorAll: () => messages }] });
    await flush();
    let response;
    r.api.runtime.onMessage.emit({ type: "live-page-state" }, {}, (value) => { response = value; });
    assert.equal(response.channelId, "streamer");
    assert.equal(response.ended, ended);
  }
});

test("requests a throttled fresh check when returning to a live tab", async () => {
  const r = contentRuntime({ resume: null });
  await flush();
  r.listeners.get("focus")();
  r.listeners.get("visibilitychange")();
  assert.equal(r.messages.filter((message) => message.type === "check-live").length, 1);
});

test("starts muted in the background and only acknowledges actual playback progress", async () => {
  const r = contentRuntime();
  await flush();
  assert.equal(r.video.muted, true);
  assert.equal(r.video.paused, false);
  assert.equal(r.messages.length, 1);
  r.video.currentTime = 1;
  r.listeners.get("timeupdate")();
  assert.equal(r.messages[1].type, "resume-started");
  assert.equal(r.intervals.size, 0);
  r.video.muted = false;
  r.listeners.get("playing")();
  r.api.runtime.onMessage.emit({ type: "resume-live", channelId: "streamer", token: "101:0" });
  assert.equal(r.video.muted, false);
});

test("leaves normal visits untouched and cancels on user interaction or a different channel", async () => {
  const normal = contentRuntime({ resume: null });
  await flush();
  assert.equal(normal.video.paused, true);
  assert.equal(normal.video.muted, false);
  const interacted = contentRuntime();
  await flush();
  interacted.listeners.get("pointerdown")({ isTrusted: true });
  assert.equal(interacted.messages.at(-1).type, "resume-cancel");
  const navigated = contentRuntime();
  await flush();
  navigated.location.pathname = "/live/someone-else";
  navigated.video.muted = false;
  navigated.listeners.get("timeupdate")();
  assert.equal(navigated.video.muted, false);
  assert.equal(navigated.intervals.size, 0);
});

test("waits for a late video element and tolerates blocked autoplay", async () => {
  const r = contentRuntime();
  r.setVideos([]);
  await flush();
  assert.equal(r.video.muted, false);
  r.video.play = () => Promise.reject(Error("autoplay blocked"));
  r.setVideos([r.video]);
  r.observers[0].fn();
  await flush();
  assert.equal(r.video.muted, true);
  assert.equal(r.messages.length, 1);
  r.api.storage.onChanged.emit({ autoResumeLive: { newValue: false } }, "local");
  assert.equal(r.messages.at(-1).type, "resume-cancel");
  assert.equal(r.intervals.size, 0);
});

test("power estimates use completed intervals, including hourly claims at the selected tier", () => {
  const { expectedPower } = require("../popup/power.js");
  assert.deepEqual([299,300,3599,3600,3900].map(s => expectedPower(s,1)), [0,10,110,220,230]);
  assert.equal(expectedPower(3600,1.2),264);
  assert.equal(expectedPower(3600,2),440);
});

test("power events retain tab state, are consumed once and never turn clicks into successes", async () => {
  const c = contentRuntime({resume:null});
  const r = backgroundRuntime({status:"OPEN", messageHandler: (id, message) => {
    let result;
    c.api.runtime.onMessage.emit(message,{},v=>result=v);
    return result;
  }});
  await flush();
  function emit(kind,channelId="streamer",code=null) {
    c.listeners.get("message")({ source:c.window, data:{source:"chzzk-ex",type:"power-event",kind,channelId,code} });
  }
  c.document.hidden = true;
  for (const kind of ["five","hour","button","click","request"]) emit(kind);
  emit("success","elsewhere");
  emit("failure","streamer",403);
  c.document.hidden = false;
  emit("click");
  await r.tick();
  await r.tick();
  const row = r.api.storage.local.data.powerReports[0];
  assert.deepEqual(row.counts.click,{total:2,hidden:1,away:1});
  assert.equal(row.counts.success,undefined);
  assert.equal(row.counts.failure.hidden,1);
  assert.equal(row.lastProblem.code,403);
  assert.equal(row.counts.five.total,1);
});

test("browser restart retains the same broadcast, excludes unmeasured balance and separates a new live", async () => {
  const { powerSummary } = require("../popup/power.js");
  const first = await hourlyRuntime({ autoClaimPower:false, powerTiers:{streamer:1.2} });
  await first.tick();
  first.power.amount += 12;
  await first.tick();
  const saved = structuredClone(first.api.storage.local.data);
  assert.equal(first.api.storage.session.data.powerReports, undefined);
  assert.equal(saved.powerReports[0].fiveByUnit[12], 1);
  const r = backgroundRuntime({ local:saved, messageHandler: () => ({channelId:"streamer",played:30}) });
  let liveId = 101;
  let amount = 1024;
  r.setFetch(async url => ({ ok:true, json:async () => ({code:200, content:
    url.endsWith("/log-power") ? {amount} : {status:"OPEN",liveId} }) }));
  await flush();
  const row = () => saved.powerReports.find(report => report.liveId === "101");
  assert.equal(saved.powerTiers.streamer, 1.2);
  assert.equal(saved.powerReports.length, 1);
  assert.equal(row().initial, 1000);
  assert.equal(row().played - row().baselinePlayed, 90);
  assert.equal(row().flow.at(-1).kind, "resume");
  assert.equal(row().fiveByUnit[12], 1);
  assert.deepEqual(powerSummary(row()), {change:24, net:0, adjusted:12});
  amount += 12;
  await r.tick();
  assert.equal(row().fiveByUnit[12], 2);
  assert.equal(powerSummary(row()).adjusted, 24);
  liveId++;
  await r.tick();
  assert.equal(saved.powerReports.length, 2);
  assert.equal(saved.powerReports.find(report => report.liveId === "102").initial, amount);
});

test("session records migrate once, pausing keeps them and only the popup can clear them", async () => {
  const session = { powerReports:[{channel:"previous",liveId:"42"}], powerTiers:{previous:2} };
  const r = backgroundRuntime({ session, tabs:[] });
  await flush();
  const local = r.api.storage.local.data;
  assert.equal(session.powerReports, undefined);
  assert.equal(session.powerTiers, undefined);
  local.comparePower = false;
  r.api.storage.onChanged.emit({comparePower:{newValue:false}}, "local");
  await flush();
  const clear = (url, reply) => r.api.runtime.onMessage.emit({type:"clear-power-history"}, {url}, reply);
  assert.equal(clear(liveUrl(), assert.fail)[0], false);
  assert.equal(local.powerReports[0].liveId, "42");
  assert.equal(local.powerTiers.previous, 2);
  assert.equal(await new Promise(resolve => clear(r.api.runtime.getURL("popup/popup.html"), resolve)), true);
  assert.equal(local.powerReports, undefined);
  assert.equal(local.powerTiers, undefined);
  assert.equal(local.comparePower, false);
});

test("private playback never creates a persistent report", async () => {
  const r = backgroundRuntime({ status:"OPEN", tabs:[{id:1, url:liveUrl(), incognito:true, status:"complete"}],
    messageHandler: () => ({channelId:"streamer",played:60}) });
  await flush();
  assert.equal(r.api.storage.local.data.powerReports, undefined);
  assert.ok(!r.calls.fetch.some(([url]) => url.endsWith("/log-power")));
});

test("the page settings bridge does not forward persistent viewing data", async () => {
  const window = {addEventListener(_, fn) {this.ready = fn;}, postMessage(message) {this.last = message;}};
  const chrome = {storage:{local:storage({powerReports:[1],powerTiers:{demo:2},debug:true}),onChanged:event()}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../src/content.js"),"utf8"),{window,chrome});
  window.ready({source:window,data:{source:"chzzk-ex",type:"ready",settingsDefaults:{
    powerReports:[],powerTiers:{},debug:false
  }}});
  await flush();
  assert.deepEqual(structuredClone(window.last.settings), {debug:true});
});

test("the 518 balance example is 528 after a 10 stake, with no change to actual balance", () => {
  const { powerSummary, expectedPower } = require("../popup/power.js");
  const row = { initial:183494, amount:184012, predictionNet:-10 };
  assert.deepEqual(powerSummary(row), { change:518, net:-10, adjusted:528 });
  assert.equal(powerSummary(row).adjusted, expectedPower(7200, 1.2));
});

async function predictionRuntime() {
  const r = await hourlyRuntime({ autoClaimPower:false });
  r.power.claims = [];
  r.detail = { predictionId:123, status:"ACTIVE", participation:{bettingPowers:10} };
  r.row = () => r.api.storage.local.data.powerReports[0];
  r.setFetch(async (url, opts) => {
    const content = url.endsWith("/log-power") ? r.power :
      url.endsWith("/predictions/123?fields=participation") ? r.detail :
      url.endsWith("/predictions/result") ? {data:r.results} : { status:"OPEN", liveId:101 };
    return { ok:true, json:async () => ({code:200,content}) };
  });
  await r.tick();
  r.events = [{kind:"prediction", predictionId:"123", at:Date.now()}];
  r.power.amount += 2;
  await r.tick();
  r.resolve = async () => {
    r.row().predictions[0].nextAt = 0;
    await r.tick();
  };
  return r;
}

test("two tabs and repeated results cannot double count stakes or payouts", async () => {
  const r = await predictionRuntime();
  assert.equal(r.row().fiveByUnit[12], 1);
  assert.equal(r.row().predictionNet, -10);
  assert.equal(r.row().flow.find(f => f.kind === "balance").amount, 2);
  r.detail.status = "COMPLETED";
  Object.assign(r.detail.participation, {status:"WON", winningPowers:22});
  r.power.amount += 22;
  await r.resolve();
  await r.resolve();
  assert.deepEqual(r.row().predictionTotals, {stake:10,won:22,refund:0});
  assert.equal(r.row().predictionNet, 12);
  assert.deepEqual(r.row().flow.filter(e => e.kind !== "balance").map(e => e.kind), ["stake","won"]);
  assert.ok(r.calls.fetch.every(([,options]) => options.method !== "PUT"));
});

test("cancelled prediction records only the matching refund, a loss never deducts twice", async () => {
  for (const cancelled of [true, false]) {
    const r = await predictionRuntime();
    r.events = [];
    r.detail.status = cancelled ? "CANCELLED" : "COMPLETED";
    r.detail.participation.status = cancelled ? "CANCELLED" : "LOST";
    r.results = [456,123].map(predictionId => ({predictionId, status:"CANCELLED", refundedPowers:predictionId === 123 ? 10 : 1000}));
    if (cancelled) r.power.amount += 10;
    await r.resolve();
    assert.equal(r.row().predictionNet, cancelled ? 0 : -10);
    assert.equal(r.row().predictionTotals.refund, cancelled ? 10 : 0);
    assert.equal(r.row().flow.find(e => e.kind === (cancelled ? "refund" : "lost")).amount, cancelled ? 10 : 0);
  }
});

test("unavailable or mismatched settlements never credit a different event", async () => {
  const r = await predictionRuntime();
  r.events = [];
  r.detail = null;
  await r.resolve();
  assert.equal(r.row().predictions[0].errors, 1);
  r.detail = { predictionId:456, status:"COMPLETED", participation:{status:"WON",winningPowers:100} };
  await r.resolve();
  assert.equal(r.row().predictionNet, -10);
  assert.equal(r.row().flow.at(-1).kind, "unsettled");
});

test("no prediction lookups or saved history with comparison disabled", async () => {
  const r = await hourlyRuntime({comparePower:false});
  r.events = [{kind:"prediction",predictionId:"123",at:Date.now()}];
  await r.tick();
  assert.equal(r.api.storage.local.data.powerReports, undefined);
  assert.ok(!r.calls.fetch.some(([url]) => url.includes("/predictions/")));
});

test("an unexplained decrease stays in the raw balance, not prediction totals", async () => {
  const r = await hourlyRuntime({ autoClaimPower:false });
  await r.tick();
  r.events = [{kind:"prediction",predictionId:"../other",at:Date.now()}];
  r.power.amount -= 10;
  await r.tick();
  assert.equal(r.api.storage.local.data.powerReports[0].predictionNet, 0);
  assert.equal(r.api.storage.local.data.powerReports[0].flow.at(-1).amount, -10);
  assert.ok(!r.calls.fetch.some(([url]) => url.includes("/predictions/")));
});

test("one balance per broadcast, no duplicated tab time, delayed baseline and failed query", async () => {
  const r = backgroundRuntime({ tabs: [1,2].map(id => ({ id, url: liveUrl(), status: "complete" })),
    local: { autoResumeLive: false }, messageHandler: id => ({ channelId: "streamer", played: id * 30 }) });
  await flush();
  let amount = null;
  let calls = 0;
  r.setFetch(async url => ({ ok: true, json: async () => {
    if (url.endsWith("/log-power")) {
      calls++;
      return { code: 200, content: { amount } };
    }
    return { code: 200, content: { status: "OPEN", liveId: 101, openDate: "2026-11-01 09:00:00" } };
  } }));
  const row = () => r.api.storage.local.data.powerReports[0];
  await r.tick();
  assert.equal(row().unavailable,true);
  assert.equal(row().start,Date.UTC(2026,10,1));
  amount = 0;
  await r.tick();
  assert.equal(row().baselinePlayed,120);
  amount = 10;
  await r.tick();
  assert.equal(row().amount - row().initial,10);
  assert.equal(row().fiveByUnit[10],1);
  assert.equal(row().played,180);
  amount = null;
  await r.tick();
  assert.equal(row().unavailable,true);
  assert.equal(row().amount,10);
  assert.equal(calls,4);
});

test("only confirmed active broadcasts can recover, limited to two tries per 15 minutes", async () => {
  const r = backgroundRuntime({ local: { autoResumeLive:false, comparePower:false },
    messageHandler: () => ({channelId:"streamer",stalled:true}) });
  const count = () => r.calls.messages.filter(([,m])=>m.type==="recover-stall").length;
  await flush();
  assert.equal(count(),0);
  r.setStatus("OPEN");
  await r.tick();
  await r.tick();
  assert.equal(count(),1);
  r.api.storage.session.data["stall:1"].times[0] -= 121000;
  await r.tick();
  assert.equal(count(),2);
  r.api.storage.session.data["stall:1"].times[1] -= 121000;
  await r.tick();
  assert.equal(count(),2);
  r.api.storage.local.data.recoverStalledLive = false;
  r.setStatus("OPEN",202);
  await r.tick();
  assert.equal(count(),2);
});

test("stalled playback is rechecked before reload; pause, seek, replay and progress block it", async () => {
  let now = 0, past = false, reloads = 0;
  const r = contentRuntime({ resume:null, clock:{now:()=>now}, query: s => past && s.includes("overlay") ? {} : null });
  await flush();
  r.location.reload = () => reloads++;
  const sample = (type="live-page-state") => {
    let result;
    r.api.runtime.onMessage.emit({ type, channelId:"streamer" }, {}, v => result=v);
    return result;
  };
  r.video.paused = false;
  sample();
  now = 5000;
  r.video.currentTime = 5;
  assert.equal(sample().played,5);
  now = 49999;
  assert.equal(sample().stalled,false);
  now++;
  assert.equal(sample().stalled,true);
  past = true;
  sample("recover-stall");
  assert.equal(reloads,0);
  past = false;
  sample("recover-stall");
  assert.equal(reloads,1);
  r.video.currentTime++;
  sample("recover-stall");
  assert.equal(reloads,1);
  for (const flag of ["paused","seeking","ended"]) {
    now += 60000;
    r.video[flag] = true;
    assert.equal(sample().stalled,false);
    r.video[flag] = false;
  }
});
