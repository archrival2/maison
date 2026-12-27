// A desktop for an app that stays open (MAISON_HELPER_DESK): one window for as long as the app's first process lives.
// The test sets what else is there in FAKE_DESKTOP_DIR/state.json: idleSec, locked, cover, title.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const { encodePng } = await import(pathToFileURL(path.join(here, "../../../packages/worker/dist/imgdiff.js")).href);
const dir = process.env.FAKE_DESKTOP_DIR;
const lives = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

export function openDesk() {
  return {
    async look(root) {
      let s = {};
      try {
        s = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
      } catch {}
      const alive = !!root && lives(root);
      const own = { id: "1", title: s.title ?? "Game", x: 10, y: 10, w: 120, h: 80, own: true, popup: false };
      const cover = { id: "2", title: "Private chat", x: 0, y: 0, w: 50, h: 50, own: false, popup: false };
      return { windows: [...(s.cover ? [cover] : []), ...(alive ? [own] : [])], screens: [{ x: 0, y: 0, w: 800, h: 600 }], idleSec: s.idleSec ?? 3600, locked: !!s.locked, alive };
    },
    async shoot(part, file) {
      fs.writeFileSync(file, encodePng({ width: part.w, height: part.h, rgba: Buffer.alloc(part.w * part.h * 4, 200) }));
    },
    async raise() {},
    async end(root) {
      try {
        if (process.platform === "win32") execFileSync("taskkill", ["/T", "/F", "/PID", String(root)], { stdio: "ignore" });
        else process.kill(-root, "SIGKILL");
      } catch {}
      fs.appendFileSync(path.join(dir, "ended"), `${root}\n`);
    },
    close() {},
  };
}
