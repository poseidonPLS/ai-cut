"""Child process for views.render_short: runs shorts.cut_short (py/shorts.py) in its own
process group, so the parent can kill it and the ffmpeg it starts on a timeout (cut_short itself has none).

Usage: short_job.py <job.json>   job = {shorts_dir, work, edl, title, spec, master, tiktok, parent_pid, result}
Writes {"dst": path} or {"error": "ffmpeg", "returncode": n} to job["result"] (atomic). Progress goes to stderr.
If the parent dies (its pid is no longer our parent), the whole group is killed within a second.
"""
import json
import os
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path


def watch_parent(ppid):
    while True:
        time.sleep(1.0)
        if os.getppid() != ppid:
            try:
                os.killpg(os.getpgid(0), signal.SIGKILL)  # this process and its ffmpeg
            finally:
                os._exit(1)


def write_result(path, obj):
    tmp = Path(f"{path}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(obj), encoding="utf-8")
    os.replace(tmp, path)


def main():
    job = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    ppid = int(job["parent_pid"])
    if os.getppid() != ppid:
        return 1
    threading.Thread(target=watch_parent, args=(ppid,), daemon=True).start()
    sys.path.insert(0, job["shorts_dir"])
    import shorts as cfs  # noqa: E402
    try:
        dst = cfs.cut_short(Path(job["work"]), job["edl"], job["title"], job["spec"], Path(job["master"]), False,
                            bool(job["tiktok"]))
    except subprocess.CalledProcessError as e:
        write_result(job["result"], {"error": "ffmpeg", "returncode": e.returncode})
        return 3
    write_result(job["result"], {"dst": str(dst)})
    return 0


if __name__ == "__main__":
    sys.exit(main())
