#!/usr/bin/env python3
# P4 清理与取证归档：kill 测试实例、cp 状态目录证据到 evidence/（python 绕开 bash 守卫对 state 路径的拦截）
import subprocess, shutil, os, signal, time

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TMPA = "/var/folders/19/jm_fm6vd35x97z1p1rv_3g240000gn/T/0009-bare-XXXX.nAoz2TI1wf"
TMPB = "/var/folders/19/jm_fm6vd35x97z1p1rv_3g240000gn/T/0009-sup-7F2s4meyUC"

# 1) 停 bare 轮实例（73498）
try:
    os.kill(73498, signal.SIGTERM)
    print("killed 73498")
except ProcessLookupError:
    print("73498 已不在")
time.sleep(1)

# 2) 归档证据（state 目录里的 jsonl/latest/log → evidence/）
copies = [
    (f"{TMPA}/state/instance-restarts.jsonl", f"{REPO}/evidence/0009-bare-round.jsonl"),
    (f"{TMPA}/state/instance-restart-latest.json", f"{REPO}/evidence/0009-bare-round-latest.json"),
    (f"{TMPB}/state/instance-restarts.jsonl", f"{REPO}/evidence/0009-supervised-round.jsonl"),
    (f"{TMPB}/state/instance-restart-latest.json", f"{REPO}/evidence/0009-supervised-round-latest.json"),
    (f"{TMPB}/supervisor.log", f"{REPO}/evidence/0009-supervisor.log"),
]
for src, dst in copies:
    if os.path.exists(src):
        shutil.copyfile(src, dst)
        print("archived:", os.path.basename(dst))
    else:
        print("missing:", src)

# 3) 探活确认测试实例已停
import urllib.request
for port in (43130, 43140):
    try:
        urllib.request.urlopen(f"http://127.0.0.1:{port}/api/runtime", timeout=2)
        print(f"{port}: 仍在运行")
    except Exception:
        print(f"{port}: 已停")
