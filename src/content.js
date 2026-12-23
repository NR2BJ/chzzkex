(() => {
  const MESSAGE_SOURCE = "chzzk-ex";

  const storage = chrome.storage;
  let settingsDefaults = null;
  storage.local.remove([
    "playbackFilter",
    "directPlayback",
    "loudnessProfilesV1"
  ]);

  function storageGet(defaults) {
    const result = storage.local.get(defaults);
    if (result && typeof result.then === "function") {
      return result;
    }

    return new Promise((resolve) => {
      storage.local.get(defaults, resolve);
    });
  }

  async function postSettings(defaults) {
    if (defaults && typeof defaults === "object") {
      settingsDefaults = { ...defaults };
      // 페이지에서 전달한 설정 목록으로 로컬 시청 기록을 읽을 수 없도록 분리한다.
      delete settingsDefaults.powerReports;
      delete settingsDefaults.powerTiers;
    }
    if (!settingsDefaults) {
      return;
    }

    const state = await storageGet(settingsDefaults);
    const settings = {};
    for (const key of Object.keys(settingsDefaults)) {
      settings[key] = state[key];
    }
    window.postMessage(
      {
        source: MESSAGE_SOURCE,
        type: "settings",
        settings
      },
      "*"
    );
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.data?.source !== MESSAGE_SOURCE) {
      return;
    }
    if (event.data.type === "ready") {
      postSettings(event.data.settingsDefaults);
    }
  });

  storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") {
      return;
    }

    if (!settingsDefaults) {
      return;
    }

    const changedSettings = Object.keys(settingsDefaults).some((key) =>
      Object.prototype.hasOwnProperty.call(changes, key)
    );

    if (changedSettings) {
      postSettings();
    }
  });
})();
