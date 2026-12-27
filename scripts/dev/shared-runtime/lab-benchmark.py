"""Measure only hidden instances of the synthetic Electron lab on recent Windows x64."""
import argparse
import ctypes as c
import json
import os
import re
import shutil
import statistics
import subprocess
import tempfile
import time
import uuid
from datetime import datetime
from pathlib import Path

import psutil

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
ELECTRON = ROOT / "node_modules/electron/dist/electron.exe"
TEMP = Path(tempfile.gettempdir()).resolve()
kernel = c.WinDLL("kernel32", use_last_error=True)
kernel.OpenProcess.restype = c.c_void_p
kernel.CloseHandle.argtypes = [c.c_void_p]


class Counters(c.Structure):
    # PROCESS_MEMORY_COUNTERS_EX2
    _fields_ = [("cb", c.c_uint32), ("faults", c.c_uint32),
                ("old", c.c_size_t * 8), ("commit", c.c_size_t),
                ("resident", c.c_size_t), ("shared", c.c_uint64)]


kernel.K32GetProcessMemoryInfo.argtypes = [c.c_void_p, c.POINTER(Counters), c.c_uint32]


def metrics(proc, parent, renderers):
    handle = kernel.OpenProcess(0x0400 | 0x0010, False, proc.pid)
    if not handle:
        raise c.WinError(c.get_last_error())
    try:
        values = Counters(cb=c.sizeof(Counters), resident=2**64-1)
        if not kernel.K32GetProcessMemoryInfo(handle, c.byref(values), values.cb):
            raise c.WinError(c.get_last_error())
        if values.resident > values.old[1] or (proc.pid == parent and not values.resident):
            raise RuntimeError("Private working set unavailable")
        return dict(pid=proc.pid, parent=proc.ppid(), root=parent, privateWS=values.resident,
                    privateCommit=values.commit, page=renderers.get(proc.pid))
    finally:
        kernel.CloseHandle(handle)


def now():
    return datetime.now().astimezone().isoformat(timespec="milliseconds")


class Worker:
    def __init__(self, pages):
        self.folder = TEMP / ("dab-sample-" + uuid.uuid4().hex)
        self.folder.mkdir()
        for sub in ("user", "session", "temp", "local", "roaming"):
            (self.folder / sub).mkdir()
        env = {k: os.environ[k] for k in ("SystemRoot", "WINDIR", "SystemDrive", "ComSpec") if k in os.environ}
        env.update(LAB_PARENT=str(os.getpid()), LAB_PAGES=pages, USERPROFILE=str(self.folder),
                   TEMP=str(self.folder / "temp"), TMP=str(self.folder / "temp"),
                   LOCALAPPDATA=str(self.folder / "local"), APPDATA=str(self.folder / "roaming"),
                   PATH=str(Path(os.environ["SystemRoot"]) / "System32"))
        self.pages = pages
        self.children = set()
        try:
            self.proc = psutil.Popen([str(ELECTRON), str(HERE / "lab-worker.cjs"),
                                      "--user-data-dir=" + str(self.folder / "user"), "--no-error-dialogs"],
                                     env=env, cwd=self.folder, creationflags=subprocess.CREATE_NO_WINDOW,
                                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except Exception:
            self.cleanup()
            raise

    def check(self):
        if (self.folder / "failure.json").exists():
            raise RuntimeError("Worker failure: " + json.loads((self.folder / "failure.json").read_text())["reason"])
        if self.proc.poll() is not None:
            raise RuntimeError("Worker ended early: " + str(self.proc.returncode))

    def ready(self, phase):
        deadline = time.monotonic() + 25
        receipt = self.folder / (phase + ".json")
        while True:
            self.check()
            if time.monotonic() >= deadline:
                raise RuntimeError("Worker readiness timeout")
            try:
                row = json.loads(receipt.read_text(encoding="utf8"))
                break
            except (FileNotFoundError, PermissionError):
                # Windows rename can become visible before the replacing handle closes.
                time.sleep(.05)
        wanted = self.pages[0] if phase == "idle" else self.pages
        if row["pid"] != self.proc.pid or "".join(p["label"] for p in row["pages"]) != wanted:
            raise RuntimeError("Mismatched worker receipt")
        self.renderers = {p["pid"]: p["label"] for p in row["pages"]}
        if len(self.renderers) != len(wanted):
            raise RuntimeError("Expected distinct renderer processes")
        return row

    def measure(self):
        self.check()
        processes = [self.proc] + self.proc.children(recursive=True)
        self.children.update(processes[1:])
        if not self.renderers.keys() <= {p.pid for p in processes}:
            raise RuntimeError("Lost renderer")
        return [metrics(p, self.proc.pid, self.renderers) for p in processes]

    def close(self):
        try:
            self.proc.wait(timeout=5)
        except psutil.TimeoutExpired:
            self.proc.kill()
            self.proc.wait(timeout=3)
        _, alive = psutil.wait_procs(self.children, timeout=3)
        for child in alive:
            if child.is_running():
                child.kill()
        _, survivors = psutil.wait_procs(alive, timeout=3)
        if survivors:
            raise RuntimeError("Orphaned lab process")
        self.cleanup()

    def cleanup(self):
        if self.folder.resolve() != self.folder or self.folder.parent != TEMP or not self.folder.name.startswith("dab-sample-"):
            raise RuntimeError("Unexpected temporary path")
        for attempt in range(10):
            try:
                shutil.rmtree(self.folder)
                break
            except OSError:
                if attempt == 9:
                    raise
                time.sleep(.25)


def trial(pages, shared, samples, settle):
    workers, rows = [], []
    try:
        for labels in ([pages] if shared else list(pages)):
            workers.append(Worker(labels))
        for phase in (["warm", "idle", "reload"] if shared else ["warm"]):
            if phase != "warm":
                (workers[0].folder / phase).touch()
            receipts = [w.ready(phase) for w in workers]
            time.sleep(settle)
            data = []
            for index in range(samples):
                if index:
                    time.sleep(.65)
                processes = [p for worker in workers for p in worker.measure()]
                data.append(dict(time=now(), n=len(processes), processes=processes,
                                 privateWS=sum(p["privateWS"] for p in processes),
                                 privateCommit=sum(p["privateCommit"] for p in processes)))
            med = {k:statistics.median(r[k] for r in data) for k in ("privateWS","privateCommit","n")}
            print(now(), pages, "shared" if shared else "separate", phase, med["n"],
                  *(round(med[k]/1048576,1) for k in ("privateWS","privateCommit")), flush=True)
            rows.append(dict(phase=phase, receipts=receipts, samples=data, median=med))
    finally:
        for worker in workers:
            (worker.folder / "quit").touch()
        failures = []
        for worker in workers:
            try:
                worker.close()
            except Exception as exc:
                failures.append(type(exc).__name__)
        if failures:
            raise RuntimeError("Profile cleanup failed: " + ", ".join(failures))
    return dict(pages=pages, shared=shared, stages=rows)


def main():
    parser = argparse.ArgumentParser()
    options = parser.add_mutually_exclusive_group()
    options.add_argument("--pilot", action="store_true")
    options.add_argument("--pair", action="store_true")
    options.add_argument("--second-round", metavar="RUN_ID")
    args = parser.parse_args()
    output = ROOT / "runtime/shared-runtime" / (datetime.now().strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:6])
    if args.second_round:
        if not re.fullmatch(r"\d{8}-\d{6}-[a-f0-9]{6}",args.second_round):
            raise ValueError("Invalid experiment ID")
        output = output.parent / args.second_round
    else:
        output.mkdir(parents=True)
    print(output, flush=True)
    rounds, samples, settle = (1, 2, 1) if args.pilot else (2, 5, 3)
    result = dict(start=now(), measurement="PROCESS_MEMORY_COUNTERS_EX2 bytes", settle=settle, samples=samples,
                  rounds=rounds, pilot=args.pilot, pairOnly=args.pair, trials=[])
    if args.second_round:
        result = json.loads((output / "results.json").read_text(encoding="utf8"))
        if (result["pilot"] or result["samples"] != samples or result["settle"] != settle or
            [(row["pages"],row["shared"]) for row in result["trials"]] !=
                [(pages,s) for pages in ["ABCDE","AB"] for s in [False,True]]):
            raise ValueError("Expected one complete first round")
        result["secondRoundRestart"] = now()
    for step in range(1 if args.second_round else 0,rounds):
        for pages in (["AB"] if args.pilot or args.pair else ["ABCDE","AB"]):
            for shared in ([False,True] if step == 0 else [True,False]):
                result["trials"].append(trial(pages, shared, samples, settle))
                result["end"] = now()
                (output / "results.json").write_text(json.dumps(result,indent=2),encoding="utf8")


if __name__ == "__main__":
    main()
