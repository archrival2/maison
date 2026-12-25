// maison report-bundle writes one file for a bug report: versions, doctor's checks, the config files and the
// end of each log, with secrets, names, addresses and private paths replaced. Checked with this machine's
// name, user and paths, and with secrets and names the fixture adds.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT, rmQuiet, tmpDir } from "../helpers.mjs";

const tar = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";

test("maison report-bundle: versions, checks, config and logs, with no secret, name, address or private path left", () => {
  const dir = tmpDir("bm-report-");
  try {
    const data = path.join(dir, "data");
    fs.mkdirSync(path.join(data, "config"), { recursive: true });
    fs.mkdirSync(path.join(data, "logs"), { recursive: true });
    const key = `mk_${crypto.randomBytes(32).toString("base64url")}`;
    const enroll = crypto.randomBytes(32).toString("base64url");
    const pem = `-----BEGIN CERTIFICATE-----\n${crypto.randomBytes(48).toString("base64")}\n-----END CERTIFICATE-----`;
    fs.writeFileSync(
      path.join(data, "config", "coordinator.json"),
      JSON.stringify({ port: 7878, clientToken: key, enrollmentToken: enroll, publicUrl: "https://studio-coord.example.lan:7878", requireAuth: true }),
    );
    fs.writeFileSync(path.join(data, "config", "worker.json"), JSON.stringify({ workerId: "studio-box", coordinatorUrl: "https://10.20.30.40:7878", enrollmentToken: key, coordinatorCa: pem, labels: ["mac"] }));
    const home = os.homedir();
    const user = os.userInfo().username;
    const host = os.hostname();
    const commit = "3650cd5e1f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c";
    const model = "Qwen3-Coder-30B-A3B-Instruct-GGUF";
    const lines = [
      ...Array.from({ length: 50 }, (_, i) => `filler ${i}`),
      `2026-01-01T00:00:00.000Z INFO  maison worker studio-box starting; data ${data}`,
      `connected with Bearer ${key} as ${user} on ${host}`,
      `enrolled with ${enroll}; trusting ${pem.split("\n").join(" ")}`,
      `checkout ${ROOT} at ${commit}; cache ${path.join(home, "projects", "app")}`,
      `disks: /Volumes/Disk9/maison and D:\\Work\\maison-data and /mnt/backup/x and /home/someone/stuff`,
      `worker studio-box busy (CPU 40% busy with other programs: secretproc (pid 4242, 40%))`,
      `testing ${model} on studio-box/llama-private for AI summaries`,
      `the coordinator at studio-coord.example.lan (10.20.30.40) and fe:dc:ba:98:76:54; mail someone@example.com`,
    ];
    fs.writeFileSync(path.join(data, "logs", "worker.log"), lines.join("\n") + "\n");
    fs.writeFileSync(path.join(data, "logs", "worker.log.1"), "an older file, left out\n");

    const out = path.join(dir, "report.tar.gz");
    const cliHome = path.join(dir, "cli-home");
    const r = spawnSync(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), "report-bundle", "--machine", "--data", data, "-o", out, "--lines", "40"], {
      encoding: "utf8",
      env: { ...process.env, MAISON_HOME: cliHome, MAISON_URL: "", MAISON_TOKEN: "", MAISON_TOKEN_FILE: "" },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^wrote .*report\.tar\.gz \(\d+ KB\)\. Read it before you send it: secrets, names and addresses were replaced as well as they could be\.\n$/);
    // Without --data: the folder that setup was given.
    fs.mkdirSync(path.join(dir, "maison"));
    fs.writeFileSync(path.join(dir, "maison", "cli.json"), JSON.stringify({ data }));
    const { MAISON_HOME: _, ...env } = process.env;
    const own = path.join(dir, "own.tar.gz");
    const again = spawnSync(process.execPath, [path.join(ROOT, "packages/cli/dist/index.js"), "report-bundle", "--machine", "-o", own], { encoding: "utf8", env: { ...env, XDG_CONFIG_HOME: dir, APPDATA: dir, MAISON_URL: "", MAISON_TOKEN: "", MAISON_TOKEN_FILE: "" } });
    assert.equal(again.status, 0, again.stderr);
    assert.match(spawnSync(tar, ["-tzf", own], { encoding: "utf8" }).stdout, /config\/worker\.json/);
    const unpacked = path.join(dir, "unpacked");
    fs.mkdirSync(unpacked);
    assert.equal(spawnSync(tar, ["-xzf", out, "-C", unpacked]).status, 0);
    const root = path.join(unpacked, "maison-report");
    const files = ["README.txt", "versions.txt", "doctor.txt", "config/coordinator.json", "config/worker.json", "logs/worker.log"];
    for (const f of files) assert.ok(fs.existsSync(path.join(root, ...f.split("/"))), f);
    assert.ok(!fs.existsSync(path.join(root, "logs", "worker.log.1")), "only the current logs");
    const all = files.map((f) => fs.readFileSync(path.join(root, ...f.split("/")), "utf8")).join("\n");

    // The fixture's secrets and names, and this machine's.
    const leaks = [key, key.slice(3, 20), enroll, pem.split("\n")[1], "studio-box", "studio-coord", "10.20.30.40", "fe:dc:ba:98:76:54", "someone@example.com", "secretproc", "llama-private", "Disk9", "\\Work\\", "/mnt/backup", "/home/someone", data, ROOT, home]
      .concat(user.length >= 3 ? [user] : [])
      .concat(host.split(".")[0].length >= 3 ? [host.split(".")[0]] : []);
    for (const s of leaks) assert.ok(!all.toLowerCase().includes(s.toLowerCase()), `the bundle still has ${JSON.stringify(s)}`);
    // What helps a bug report stays: the commit, the model, the log's shape.
    assert.ok(all.includes(commit) && all.includes(model), "commits and model names are kept:\n" + all.split("\n").filter((l) => /checkout|testing/.test(l)).join("\n"));
    assert.match(all, /maison worker worker-1 starting; data <data>/);
    assert.match(all, /busy with other programs: <program> \(pid 4242, 40%\)/);
    assert.match(all, /filler 49\n/);
    assert.doesNotMatch(all, /filler 9\n/, "only the last --lines lines");
    const cfg = JSON.parse(fs.readFileSync(path.join(root, "config", "worker.json"), "utf8"));
    assert.deepEqual([cfg.workerId, cfg.enrollmentToken, cfg.coordinatorCa, cfg.labels], ["worker-1", "[secret]", "[secret]", ["mac"]]);
    assert.match(fs.readFileSync(path.join(root, "README.txt"), "utf8"), /read the files before you send them/);
    assert.match(fs.readFileSync(path.join(root, "versions.txt"), "utf8"), /^maison \S+ \(/);
  } finally {
    rmQuiet(dir);
  }
});
