#!/usr/bin/env python3
# P4 第二轮（宿主重启后 bare 全链）清理与取证
import subprocess, shutil, os, signal, time, urllib.request
REPO = os.getcwd()
TMPA = open(os.path.join(REPO, "evidence", "0009-home-a2.path")).read().strip()
try:
    pid = subprocess.check_output(["lsof", "-nP", "-iTCP:43150", "-sTCP:LISTEN", "-t"], text=True).strip().split("\n")[0]
    os.kill(int(pid), signal.SIGTERM)
    print("killed test instance", pid)
except Exception as e:
    print("kill:", str(e)[:60])
time.sleep(1)
pairs = [
    ("restarts.jsonl", "0009-bare2-round.jsonl"),
    ("restart-latest.json", "0009-bare2-round-latest.json"),
]
for src_name, dst_name in pairs:
    src = os.path.join(TMPA, "state", "instance-" + src_name)
    dst = os.path.join(REPO, "evidence", dst_name)
    if os.path.exists(src):
        shutil.copyfile(src, dst)
        print("archived:", dst_name)
    else:
        print("missing:", src)
for port in (43130, 43140, 43150, 43151):
    try:
        urllib.request.urlopen(f"http://127.0.0.1:{port}/api/runtime", timeout=2)
        print(f"{port}: 仍在运行")
    except Exception:
        print(f"{port}: 已停")
