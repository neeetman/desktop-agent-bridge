"""Isolated, signed-out Windows view checks. No vendor app is started or changed."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import statistics
import subprocess
import tempfile
import time
import uuid
import psutil

HERE = Path(__file__).resolve().parent
lab = runpy.run_path(str(HERE / "lab-benchmark.py"))
ROOT, TEMP, ELECTRON, metrics, now = (lab[key] for key in ("ROOT", "TEMP", "ELECTRON", "metrics", "now"))
# Measurement fixtures only. These hashes confer no Bridge compatibility.
FIXTURES = {
    "CLAUDE": {"app.asar": "85406A33C468E7BF06709CC4F2F058D6AC0E447B0D4D912AA2C94D9B274ABD71",
               "ion-dist.asar": "CC74B20D42E9DDB2E95AAA9F503B03ECAE2824388C10FCFC847DA0E26D40A1D5"},
    "GEMINI": {"app.asar": "0D97F88904B821AD0B771E0FD134541170806F697780D503D0C635F7982916A4"},
}


def archives():
    candidates = {key: set() for key in FIXTURES}
    for proc in psutil.process_iter(["name", "exe"]):
        vendor = (proc.info["name"] or "").upper().removesuffix(".EXE")
        if vendor not in FIXTURES or not proc.info["exe"]:
            continue
        base = Path(proc.info["exe"]).parent / "resources"
        if (base / "app.asar").is_file():
            candidates[vendor].add(base)
    result = {}
    for vendor, files in FIXTURES.items():
        if len(candidates[vendor]) != 1:
            raise RuntimeError(f"No unique installed fixture for {vendor}")
        directory = next(iter(candidates[vendor]))
        for name, expected in files.items():
            with (directory / name).open("rb") as f:
                digest = hashlib.file_digest(f, "sha256").hexdigest().upper()
            if digest != expected:
                raise RuntimeError(f"Unverified package fixture: {vendor} {name}")
        result["DAB_TEST_" + vendor] = str(directory)
    return result


class ViewCheck:
    def __init__(self, mode, packages, visual):
        self.mode = mode
        self.temp = tempfile.TemporaryDirectory(prefix="dab-views-" + uuid.uuid4().hex + "-", dir=TEMP)
        self.folder = Path(self.temp.name).resolve() / ("dab-views-" + uuid.uuid4().hex)
        for sub in ("session", "user", "temp", "roaming", "local"):
            (self.folder / sub).mkdir(parents=True)
        env = {k: os.environ[k] for k in ("SystemRoot", "WINDIR", "SystemDrive", "ComSpec") if k in os.environ}
        env.update(DAB_TEST_PARENT=str(os.getpid()), DAB_TEST_MODE=mode, USERPROFILE=str(self.folder),
                   TEMP=str(self.folder / "temp"), TMP=str(self.folder / "temp"),
                   LOCALAPPDATA=str(self.folder / "local"), APPDATA=str(self.folder / "roaming"),
                   PATH=str(Path(os.environ["SystemRoot"]) / "System32"))
        if mode.startswith("package"):
            env.update(packages)
        if visual:
            env["DAB_TEST_VISUAL"] = "1"
        self.proc = psutil.Popen([str(ELECTRON), str(HERE / "client-view.cjs"),
                                  "--user-data-dir=" + str(self.folder / "user"), "--no-error-dialogs"],
                                 env=env, cwd=self.folder, creationflags=subprocess.CREATE_NO_WINDOW,
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def ready(self):
        receipt = self.folder / "ready.json"
        deadline = time.monotonic() + 70
        while not receipt.exists():
            if self.proc.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError("View check failed or timed out: " + self.mode)
            time.sleep(.1)
        for retry in range(10):
            try:
                row = json.loads(receipt.read_text())
                break
            except PermissionError:
                if retry == 9:
                    raise
                time.sleep(.1)
        if row["pid"] != self.proc.pid or not row["hidden"] or not row["isolated"] or row["mode"] != self.mode:
            raise RuntimeError("Invalid receipt")
        if any(p.get("nodeExposed") or p.get("gone") for p in row["pages"].values()):
            raise RuntimeError("Renderer integrity check failed")
        self.pids = {p["pid"]: key for key, p in row["pages"].items()}
        if len(self.pids) != len(row["pages"]) or 0 in self.pids:
            raise RuntimeError("Expected distinct live renderers")
        return row

    def measure(self):
        data = [metrics(p, self.proc.pid, self.pids) for p in [self.proc, *self.proc.children(recursive=True)]]
        if not self.pids.keys() <= {p["pid"] for p in data}:
            raise RuntimeError("Renderer changed during sampling")
        return data

    def close(self):
        children = self.proc.children(recursive=True) if self.proc.is_running() else []
        (self.folder / "quit").touch()
        try:
            self.proc.wait(timeout=8)
        except psutil.TimeoutExpired:
            self.proc.kill()
            self.proc.wait(timeout=5)
        _, alive = psutil.wait_procs(children, timeout=3)
        for p in alive:
            if p.is_running():
                p.kill()
        if psutil.wait_procs(alive, timeout=3)[1]:
            raise RuntimeError("View worker cleanup failed")
        base = Path(self.temp.name).resolve()
        if base.parent != TEMP or not base.name.startswith("dab-views-"):
            raise RuntimeError("Invalid temporary profile")
        self.temp.cleanup()


def trial(modes, paths, out, visual):
    workers = []
    try:
        for mode in modes:
            workers.append(ViewCheck(mode, paths, visual))
        receipt = [w.ready() for w in workers]
        if visual:
            for w in workers:
                for label in ("shell", "ion", "mini", "settings", "signin", "gemini"):
                    shot = w.folder / (label + ".png")
                    if shot.is_file() and not shot.is_symlink():
                        shutil.copyfile(shot, out / (w.mode + "-" + label + ".png"))
            return dict(receipts=receipt)
        values = []
        for _ in range(5):
            time.sleep(.7)
            rows = [p for w in workers for p in w.measure()]
            values.append(dict(at=now(), processes=rows, privateWS=sum(p["privateWS"] for p in rows),
                               privateCommit=sum(p["privateCommit"] for p in rows)))
        med = {key: round(statistics.median(v[key] for v in values)/1048576, 1) for key in ("privateWS", "privateCommit")}
        print(modes, med, flush=True)
        return dict(receipts=receipt, samples=values, medianMiB=med)
    finally:
        errors = []
        for worker in workers:
            try:
                worker.close()
            except Exception as exc:
                errors.append(exc)
        if errors:
            raise ExceptionGroup("Worker cleanup failed", errors)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--public", action="store_true", help="Only signed-out public pages, in shared and separate hosts")
    parser.add_argument("--visual", action="store_true", help="Offscreen frame check only, no memory samples")
    parser.add_argument("--reverse", action="store_true", help="Run the independent hosts first")
    args = parser.parse_args()
    prefix = ("frames-" if args.visual else "") + ("web-" if args.public else "local-")
    out = ROOT / "runtime/shared-runtime" / (prefix + uuid.uuid4().hex[:10])
    out.mkdir(parents=True)
    print(out, flush=True)
    paths = {} if args.public else archives()
    report = {"start": now(), "trials": [], "fixtures": {} if args.public else FIXTURES}
    matrix = [["pair"], ["claude", "gemini"]] if args.public else [["package"], ["packageClaude", "packageGemini"]]
    if args.visual:
        matrix = [["gemini"]] if args.public else [["package"]]
    elif args.reverse:
        matrix.reverse()
    for modes in matrix:
        report["trials"].append(trial(modes, paths, out, args.visual))
        report["end"] = now()
        (out / "views.json").write_text(json.dumps(report, indent=2), encoding="utf8")


if __name__ == "__main__":
    main()
