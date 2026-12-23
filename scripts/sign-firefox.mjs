import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8"));
const version = manifest.version;
assert.match(version, /^\d+\.\d+\.\d+$/);
const args = process.argv.slice(2);
const submit = args.includes("--submit");
const files = args.filter(arg => arg !== "--submit");
assert.ok(files.length <= 1, "사용법: node scripts/sign-firefox.mjs [입력.xpi] [--submit]");
const input = files[0] && path.resolve(files[0]);
const output = path.join(root, "dist", "signed", `v${version}`);
const item = process.env.AMO_ITEM || "op://Personal/Mozilla AMO";
const work = mkdtempSync(path.join(tmpdir(), "chzzk-sign-"));
const source = path.join(work, "extension");
const packageName = `chzzk-ex-firefox-v${version}.xpi`;

function archiveFiles(file) {
  const names = execFileSync("unzip", ["-Z1", file], { encoding: "utf8" }).trim().split("\n");
  for (const name of names) {
    assert.match(name, /^[a-zA-Z0-9_][a-zA-Z0-9_.\/-]*$/);
    assert.ok(!name.split("/").includes(".."));
  }
  return names.filter(name => !name.endsWith("/")).sort();
}

function verify(file, original, signed) {
  const names = archiveFiles(file);
  assert.equal(names.includes("META-INF/mozilla.rsa"), signed);
  const payload = names.filter(name => !name.startsWith("META-INF/"));
  assert.deepEqual(payload, original);
  for (const name of payload) {
    const bytes = execFileSync("unzip", ["-p", file, name], { maxBuffer: 16 * 1024 * 1024 });
    if (name === "manifest.json") {
      assert.deepEqual(JSON.parse(bytes), JSON.parse(readFileSync(path.join(source, name))));
    } else {
      assert.deepEqual(bytes, readFileSync(path.join(source, name)), name);
    }
  }
}

try {
  // 서명 검사용 빌드는 기존 배포 파일과 체크섬을 덮어쓰지 않는다.
  for (const entry of ["scripts/build.mjs", "src", "popup", "rules", "NOTICE.md", "manifest.json"]) {
    cpSync(path.join(root, entry), path.join(work, entry), { recursive: true });
  }
  execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: work });
  const built = path.join(work, "dist", packageName);
  const original = archiveFiles(built);
  execFileSync("unzip", ["-q", built, "-d", source]);
  if (input) verify(input, original, false);
  const run = (...command) => execFileSync("npm", ["exec", "--yes", "--package=web-ext@10.8.0",
    "--", ...command], { cwd: work, stdio: "inherit", env: {
      ...process.env, WEB_EXT_API_KEY: item + "/issuer", WEB_EXT_API_SECRET: item + "/secret"
    } });
  const flags = ["--no-config-discovery", "--source-dir", source, "--no-input"];
  run("web-ext", "lint", ...flags);
  console.log(`Firefox ${version} · ${manifest.browser_specific_settings.gecko.id}`);
  if (submit) {
    const signed = path.join(output, packageName);
    mkdirSync(output, { recursive: true });
    assert.ok(!readdirSync(output).some(name => name.endsWith(".xpi")), "같은 버전의 서명본이 이미 있습니다.");
    run("op", "run", "--", "web-ext", "sign", ...flags, "--channel", "unlisted",
      "--amo-base-url", "https://addons.mozilla.org/api/v5/", "--artifacts-dir", output);
    const results = readdirSync(output).filter(name => name.endsWith(".xpi"));
    assert.equal(results.length, 1, "서명 결과를 확인해 주세요.");
    const downloaded = path.join(output, results[0]);
    verify(downloaded, original, true);
    renameSync(downloaded, signed);
    console.log(signed);
  } else {
    console.log("검사 완료. 제출하려면 --submit을 추가하세요.");
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
