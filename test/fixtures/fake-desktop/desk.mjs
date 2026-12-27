// A desktop for an app that stays open (MAISON_HELPER_DESK): one window for as long as the app's first process lives.
// The test sets what else is there in FAKE_DESKTOP_DIR/state.json: idleSec, locked, cover, title, and field: the
// window is as large as a real one and shows a playing field.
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

const state = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  } catch {
    return {};
  }
};
const px = (x, y, w, h) => (y < 60 ? [32, 38, 52] : Math.abs(((x - w * 0.1) % (w * 0.08)) - 2) < 2 || y < 70 || y > h - 10 ? [235, 240, 235] : Math.floor(x / (w * 0.08)) % 2 ? [54, 124, 62] : [48, 112, 56]);

export function openDesk() {
  return {
    async look(root) {
      const s = state();
      const alive = !!root && lives(root);
      const own = { id: "1", title: s.title ?? "Game", x: 10, y: 10, w: s.field ? 760 : 120, h: s.field ? 500 : 80, own: true, popup: false };
      const cover = { id: "2", title: "Private chat", x: 0, y: 0, w: 50, h: 50, own: false, popup: false };
      return { windows: [...(s.cover ? [cover] : []), ...(alive ? [own] : [])], screens: [{ x: 0, y: 0, w: 800, h: 600 }], idleSec: s.idleSec ?? 3600, locked: !!s.locked, alive };
    },
    async shoot(part, file) {
      const rgba = Buffer.alloc(part.w * part.h * 4, 200);
      if (state().field) for (let i = 0; i < part.w * part.h; i++) rgba.set([...px(i % part.w, Math.floor(i / part.w), part.w, part.h), 255], i * 4);
      fs.writeFileSync(file, encodePng({ width: part.w, height: part.h, rgba }));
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
