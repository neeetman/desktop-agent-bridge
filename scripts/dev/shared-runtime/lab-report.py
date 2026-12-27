"""Validate synthetic full-run data before aggregating. Does not start Electron."""
import json
from pathlib import Path
import re
from statistics import median
import sys


def check(ok):
    if not ok:
        raise ValueError("Incomplete or inconsistent synthetic run")


def summarize(run):
    check(not run["pilot"] and run["rounds"] == 2 and run["samples"] == 5)
    page_sets = ("AB",) if run.get("pairOnly") else ("ABCDE","AB")
    order = [(p,s) for r in range(2) for p in page_sets for s in (bool(r),not r)]
    check([(x["pages"],x["shared"]) for x in run["trials"]] == order)
    groups, hashes, versions = {}, {}, set()
    gpu = {}
    for trial in run["trials"]:
        shared, labels = trial["shared"], trial["pages"]
        phases = ["warm","idle","reload"] if shared else ["warm"]
        check([s["phase"] for s in trial["stages"]] == phases)
        for stage in trial["stages"]:
            phase = stage["phase"]
            slots = labels if phase != "idle" else "A"
            roots = {x["pid"] for x in stage["receipts"]}
            check(len(roots) == len(stage["receipts"]) == (1 if shared else len(labels)))
            ids = {}
            for receipt in stage["receipts"]:
                check(receipt["hidden"] and receipt["phase"] == phase)
                versions.add((receipt["electron"],receipt["chromium"]))
                if receipt.get("gpuCheckedDuringSampling"):
                    check(receipt.get("gpu") == "enabled")
                for row in receipt["pages"]:
                    key = row["label"]
                    check(not row["invalid"] and key not in ids)
                    check(hashes.setdefault(key,row["sha256"]) == row["sha256"])
                    ids[key] = (row["pid"],row["id"])
            check("".join(ids) == slots)
            if phase == "warm":
                initial = ids
            else:
                check(ids["A"] == initial["A"])
                check(all(ids[key][1] != initial[key][1] for key in slots[1:]))
            check(len(stage["samples"]) == run["samples"])
            group = labels + ("-shared-" + phase if shared else "-independent")
            gpu.setdefault(group, []).append([r.get("gpu") for r in stage["receipts"]])
            for sample in stage["samples"]:
                rows = sample["processes"]
                pids = {x["pid"] for x in rows}
                check(len(pids) == len(rows) == sample["n"] and roots <= pids)
                check({x["page"]:x["pid"] for x in rows if x["page"]} == {k:v[0] for k,v in ids.items()})
                check(all(x["root"] in roots and (x["pid"] in roots or x["parent"] in pids) for x in rows))
                if phase == "idle":
                    check(all(v[0] not in pids for k,v in initial.items() if k != "A"))
                for k in ("privateWS","privateCommit"):
                    check(sum(row[k] for row in rows) == sample[k])
                groups.setdefault(group,[]).append(sample)
    check(len(versions) == 1 and len(set(hashes.values())) == len(page_sets[0]))
    result = {"start":run["start"], "end":run["end"], "versions":sorted(versions), "samples":{}}
    for name, rows in groups.items():
        check(len(rows) == 10)
        summary = {"observations":len(rows), "gpuAtReceiptByRound":gpu[name],
                   "allGPUEnabledAtReceipt":all(x == "enabled" for r in gpu[name] for x in r)}
        for key in ("n","privateWS","privateCommit"):
            values = [row[key] / (1 if key == "n" else 1048576) for row in rows]
            summary[key if key == "n" else key + "MiB"] = {
                label:round(f(values),2) for label,f in (("min",min),("median",median),("max",max))}
            summary[key if key == "n" else key + "MiB"]["roundMedians"] = [
                round(median(values[i:i+5]),2) for i in (0,5)]
        result["samples"][name] = summary
    return result


if __name__ == "__main__":
    if len(sys.argv) != 2 or not re.fullmatch(r"\d{8}-\d{6}-[a-f0-9]{6}",sys.argv[1]):
        raise SystemExit("Pass a complete benchmark run ID")
    folder = Path(__file__).resolve().parents[3] / "runtime/shared-runtime" / sys.argv[1]
    report = summarize(json.loads((folder / "results.json").read_text(encoding="utf8")))
    formatted = json.dumps(report,indent=2)
    with (folder / "summary.json").open("x",encoding="utf8") as stream:
        stream.write(formatted + "\n")
    print(formatted)
