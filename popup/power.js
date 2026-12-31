function expectedPower(seconds, multiplier) {
  const minutes = Math.floor(Math.max(0, seconds) / 60);
  return Math.round((Math.floor(minutes / 5) * 10 + Math.floor(minutes / 60) * 100) * multiplier);
}

function powerSummary(row) {
  const change = row.amount - row.initial;
  const net = row.predictionNet || 0;
  return { change, net, adjusted: change - net - (row.unmeasured || 0) };
}

if (typeof module === "object") {
  module.exports = { expectedPower, powerSummary };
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
  const clock = new Intl.DateTimeFormat("ko-KR", {
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  });

  function renderHour() {
    const row = reports[live.selectedIndex];
    const at = row?.lastHourAt;
    const minutes = Math.max(0, Math.floor((Date.now() - at) / 60000));
    el("powerLastHour").textContent = at
      ? `마지막 1시간 수령 ${clock.format(at)} · ${minutes}분 전`
      : "1시간 보상 수령 기록 없음";
  }

  function renderHistory(row) {
    const { stake = 0, won = 0, refund = 0 } = row.predictionTotals || {};
    const pending = row.predictions?.filter(b => !b.done).length || 0;
    el("powerBet").textContent = `참여 ${number(stake)} · 당첨 ${number(won)} · 환급 ${number(refund)}` +
      (pending ? ` · 정산 대기 ${pending}건` : "");
    const labels = { resume: "측정 재개", five: "5분 적립 알림", hourly: "1시간 수령", listHourly: "목록 수령 성공", stake: "승부예측 참여",
      won: "승부예측 당첨", lost: "승부예측 미당첨", refund: "승부예측 환급",
      cancel: "환급 (원금 미확인)", unsettled: "정산 미확인", hour: "1시간 수령 안내",
      pendingHour: "미수령 목록 발견", failure: "수령 실패", unknown: "수령 응답 미확인" };
    const entries = [...(row.flow || [])].reverse().sort((a, b) => b.at - a.at);
    const history = el("powerHistory");
    history.replaceChildren(...entries.map(({ kind, at, amount, balance, viaList, source, code }) => {
      const line = document.createElement("div");
      line.className = kind;
      let label = kind === "balance" ? "잔액 " + number(balance) : labels[kind];
      let valueText = amount != null ? signed(amount) : ["five", "hourly"].includes(kind) ? "금액 미확인" : "";
      if (kind === "failure" || kind === "unknown") {
        if (viaList) label = "목록 " + label;
        const prefix = source === "http" ? "HTTP " : source === "api" ? "API " : "코드 ";
        if (code != null) valueText = code === 0 ? "통신 오류" : prefix + code;
      }
      for (const value of [clock.format(at), label, valueText]) {
        const span = document.createElement("span");
        span.textContent = value;
        line.append(span);
      }
      return line;
    }));
    if (!entries.length) history.textContent = "기록 없음";
  }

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
    renderHour();
    renderHistory(row);
    const full = row.start ? Math.max(0, (row.at - row.start) / 1000) : null;
    const played = Math.max(0, row.played - (row.baselinePlayed || 0));
    const expected = expectedPower(played, factor);
    const { change, net, adjusted } = powerSummary(row);
    const known = !row.unavailable && row.balanceAt > row.baselineAt;
    el("powerFullLabel").textContent = full === null ? "방송 전체 예상" : `방송 ${Math.floor(full / 60)}분 예상`;
    el("powerFull").textContent = full === null ? "시작 시각 미확인" : number(expectedPower(full, factor));
    el("powerPlayLabel").textContent = `측정 중 재생 ${Math.floor(played / 60)}분 예상`;
    el("powerPlay").textContent = number(expected);
    el("powerChange").textContent = known ? signed(change) : row.unavailable ? "조회 불가" : "측정 중";
    el("powerNet").textContent = known ? signed(net) : "-";
    el("powerGapLabel").hidden = el("powerGap").hidden = !row.unmeasured;
    el("powerGap").textContent = known ? signed(row.unmeasured || 0) : "-";
    el("powerAdjusted").textContent = known ? signed(adjusted) : "-";
    el("powerDiff").textContent = known ? signed(adjusted - expected) : "-";
    el("powerPeriod").textContent = row.initial == null ? "로그인 및 통나무 사용 여부를 확인해 주세요." :
      `${time.format(row.baselineAt)} ~ ${time.format(row.balanceAt)} · ${number(row.initial)} → ${number(row.amount)}`;
  }

  async function load() {
    const { comparePower, powerReports, powerTiers } = await api.storage.local.get({
      comparePower: true, powerReports: [], powerTiers: {}
    });
    el("powerReport").hidden = !comparePower && !powerReports.length;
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
    api.storage.local.set({ powerTiers: tiers });
    render();
  });
  el("powerClear").addEventListener("click", async () => {
    if (!confirm("이 브라우저에 저장한 모든 방송의 통나무 기록과 채널별 티어 설정을 삭제할까요? 실제 통나무 잔액은 바뀌지 않습니다.")) return;
    const ok = await api.runtime.sendMessage({ type: "clear-power-history" }).catch(() => false);
    el("powerClearError").hidden = !!ok;
  });
  api.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && (changes.powerReports || changes.powerTiers || changes.comparePower)) load();
  });
  setInterval(renderHour, 15000);
  load();
}
