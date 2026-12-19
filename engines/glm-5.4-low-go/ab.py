#!/usr/bin/env python3
"""Self-play A/B test for the engine: same binary, different -x feature sets.

Usage: python3 ab.py "<features A>" "<features B>" <games> [budget_ms] [seed]

Each side plays half its games with each colour. Temporary manifest entries
`glm-go-ab-a` / `glm-go-ab-b` are created for the run and removed afterwards.
"""
import json
import os
import re
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
MANIFEST = os.path.join(ROOT, "external.json")


def run(feat_a, feat_b, games, budget, seed):
    paths = {}
    tag = str(os.getpid())
    names = {}
    for name, feat in (("a", feat_a), ("b", feat_b)):
        names[name] = "glm-go-ab-" + name + "-" + tag
        d = os.path.join(HERE, "ab", name + "-" + tag)
        os.makedirs(d, exist_ok=True)
        shutil.copy(os.path.join(HERE, "engine"), os.path.join(d, "engine"))
        cmd = ["./engine", "-budget-ms", str(budget)]
        if feat:
            cmd += ["-x", feat]
        paths[names[name]] = {
            "cmd": cmd, "dir": os.path.relpath(d, ROOT), "timeout": 1}
    data = json.load(open(MANIFEST))
    data["engines"].update(paths)
    json.dump(data, open(MANIFEST, "w"), indent=2)
    open(MANIFEST, "a").write("\n")
    wins = draws = losses = 0
    try:
        for order in (("a", "b"), ("b", "a")):
            n = games // 2
            if n == 0:
                continue
            out = subprocess.run(
                [sys.executable, "-m", "engines.battle", "--white", names[order[0]],
                 "--black", names[order[1]], "--games", str(n), "--seed", str(seed),
                 "--no-record"], cwd=ROOT, capture_output=True, text=True).stdout
            for line in out.splitlines():
                m = re.match(r"game (\d+): (\S+) vs (\S+) -> (white|black|draw)", line)
                if m:
                    w, b, res = m.group(2), m.group(3), m.group(4)
                    if res == "draw":
                        draws += 1
                    elif (res == "white") == (w == names["a"]):
                        wins += 1
                    else:
                        losses += 1
                elif "error" in line or "Error" in line:
                    print("  ", line)
    finally:
        data = json.load(open(MANIFEST))
        for k in paths:
            data["engines"].pop(k, None)
        json.dump(data, open(MANIFEST, "w"), indent=2)
        open(MANIFEST, "a").write("\n")
        for name in paths:
            shutil.rmtree(os.path.join(HERE, "ab", name[len("glm-go-ab-"):]), ignore_errors=True)
    n = wins + draws + losses
    pct = (wins + draws / 2) / n * 100 if n else 0
    print(f"A=[{feat_a}] vs B=[{feat_b}]  {budget}ms: +{wins} ={draws} -{losses}  "
          f"({pct:.0f}% for A)")


if __name__ == "__main__":
    a = sys.argv[1] if len(sys.argv) > 1 else ""
    b = sys.argv[2] if len(sys.argv) > 2 else ""
    g = int(sys.argv[3]) if len(sys.argv) > 3 else 10
    ms = int(sys.argv[4]) if len(sys.argv) > 4 else 150
    sd = int(sys.argv[5]) if len(sys.argv) > 5 else 1
    run(a, b, g, ms, sd)
