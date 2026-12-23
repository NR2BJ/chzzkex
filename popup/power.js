function expectedPower(seconds, multiplier) {
  const minutes = Math.floor(Math.max(0, seconds) / 60);
  return Math.round((Math.floor(minutes / 5) * 10 + Math.floor(minutes / 60) * 100) * multiplier);
}

if (typeof module === "object") {
  module.exports = { expectedPower };
} else {
  const api = globalThis.browser || chrome;
  const el = id => document.getElementById(id);
  const live = el("powerLive");
  const tier = el("powerTier");
  const number = n => n.toLocaleString("ko-KR");
  const signed = n => (n > 0 ? "+" : "") + number(n);
  const time = new Intl.DateTimeFormat("ko-KR", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  });
  let reports = [];
  let tiers = {};

  function renderSteps(row, factor) {
    const labels = { five: "5분 적립 알림", hour: "1시간 수령 안내", button: "수령 버튼 출현",
      click: "자동 클릭", pendingHour: "목록에서 발견", recoveredHour: "목록으로 수령 성공",
      request: "전체 수령 요청", success: "서버 수령 성공", failure: "요청 실패", unknown: "응답 판독 불가" };
    const counts = row.counts || {};
    el("powerSteps").replaceChildren(...Object.entries(labels).map(([key, label]) => {
      const tr = document.createElement("tr");
      const heading = document.createElement("th");
      heading.scope = "row";
      heading.textContent = label;
      tr.append(heading);
      for (const field of ["total", "away", "hidden"]) {
        tr.insertCell().textContent = number(counts[key]?.[field] || 0);
      }
      return tr;
    }));
    const estimates = row.fiveByUnit?.[10 * factor] || 0;
    el("powerEstimated").textContent = `잔액 기준 5분 적립 추정 ${estimates}회 · 알림과 별도 집계`;
    const problem = row.lastProblem;
    const pending = (counts.request?.total || 0) - (counts.success?.total || 0) -
      (counts.failure?.total || 0) - (counts.unknown?.total || 0);
    el("powerProblem").textContent = [
      pending > 0 ? `응답 미확인 ${pending}건` : "",
      problem ? `최근 문제 ${time.format(problem.at)} · ${problem.hidden ? "숨긴 탭" : problem.away ? "다른 창" : "방송 탭"} · ${problem.code === 0 ? "통신 오류" : "코드 " + (problem.code ?? "미상")}` : ""
    ].filter(Boolean).join(" / ");
  }

  function render() {
    const row = reports[live.selectedIndex];
    if (!row) return;
    tier.value = String(tiers[row.channel] || 1);
    const factor = Number(tier.value);
    renderSteps(row, factor);
    const full = row.start ? Math.max(0, (row.at - row.start) / 1000) : null;
    const played = Math.max(0, row.played - (row.baselinePlayed || 0));
    const expected = expectedPower(played, factor);
    const change = row.amount - row.initial;
    const known = !row.unavailable && row.balanceAt > row.baselineAt;
    el("powerFullLabel").textContent = full === null ? "방송 전체 예상" : `방송 ${Math.floor(full / 60)}분 예상`;
    el("powerFull").textContent = full === null ? "시작 시각 미확인" : number(expectedPower(full, factor));
    el("powerPlayLabel").textContent = `측정 중 재생 ${Math.floor(played / 60)}분 예상`;
    el("powerPlay").textContent = number(expected);
    el("powerChange").textContent = known ? signed(change) : row.unavailable ? "조회 불가" : "측정 중";
    el("powerDiff").textContent = known ? signed(change - expected) : "-";
    el("powerPeriod").textContent = row.initial == null ? "로그인 및 통나무 사용 여부를 확인해 주세요." :
      `${time.format(row.baselineAt)} ~ ${time.format(row.balanceAt)} · ${number(row.initial)} → ${number(row.amount)}`;
  }

  async function load() {
    const { comparePower } = await api.storage.local.get({ comparePower: true });
    el("powerReport").hidden = !comparePower;
    if (!comparePower) return;
    const { powerReports, powerTiers } = await api.storage.session.get({ powerReports: [], powerTiers: {} });
    const previous = live.value;
    reports = powerReports;
    tiers = powerTiers;
    el("powerRows").hidden = !reports.length;
    el("powerEmpty").hidden = !!reports.length;
    live.replaceChildren(...reports.map(row => new Option(
      `${row.name} · ${time.format(row.start || row.from)}${row.closed ? " 종료" : ""}`, row.channel + ":" + row.liveId
    )));
    if (previous) live.value = previous;
    if (live.selectedIndex < 0) live.selectedIndex = 0;
    render();
  }

  live.addEventListener("change", render);
  tier.addEventListener("change", () => {
    tiers[reports[live.selectedIndex].channel] = Number(tier.value);
    api.storage.session.set({ powerTiers: tiers });
    render();
  });
  api.storage.onChanged.addListener((changes, area) => {
    if (area === "session" && changes.powerReports || area === "local" && changes.comparePower) load();
  });
  load();
}
