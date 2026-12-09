"""Update checks and (optional) self-update for installs made with `git clone`.

Every 6 h: git fetch, count commits behind the upstream branch. Status goes to the dashboard and the remote page.
Update = git pull --ff-only (+ pip install if requirements.txt changed), then the app restarts itself:
the inverter goes to self-consumption first, and run.pyw / systemd start the new code.
Never updates while selling/charging, in a manual mode, or within 60 min of the export window.
"""
import os
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta

from controller import in_window

HERE = os.path.dirname(os.path.abspath(__file__))
CHECK_EVERY = 6 * 3600
NO_WIN = getattr(subprocess, "CREATE_NO_WINDOW", 0)


class Updater:
    def __init__(self, db, ctl, restart):
        self.db, self.ctl, self.restart = db, ctl, restart   # restart(): self-consumption, then exit for a restart
        self.busy = threading.Lock()
        self.info = {"git": False, "commit": None, "time": None, "behind": None, "latest_time": None,
                     "checked": None, "error": None, "updating": False}
        self.local()

    def git(self, *a, timeout=90):
        r = subprocess.run(["git", *a], cwd=HERE, capture_output=True, text=True, timeout=timeout, creationflags=NO_WIN)
        if r.returncode:
            lines = (r.stderr or r.stdout or "git failed").strip().splitlines()
            raise RuntimeError(lines[-1] if lines else "git failed")
        return r.stdout.strip()

    def local(self):
        try:
            self.info.update(git=True, commit=self.git("rev-parse", "--short", "HEAD"),
                             time=int(self.git("log", "-1", "--format=%ct")),
                             # last change to the remote page's files: the page compares this, not every hub commit
                             page_time=int(self.git("log", "-1", "--format=%ct", "--", "remote/public") or 0) or None)
        except (RuntimeError, OSError, ValueError, subprocess.SubprocessError):
            self.info.update(git=False, commit=None, time=None, page_time=None)

    def status(self):
        return {**self.info, "auto": self.db.settings()["auto_update"]}

    def check(self):
        """Ask GitHub (the git remote) how far behind this install is."""
        self.local()
        if not self.info["git"]:
            self.info["error"] = "not installed with git clone"
            return self.status()
        try:
            self.git("fetch", "--quiet")
            self.git("rev-parse", "--abbrev-ref", "@{u}")
            self.info.update(behind=int(self.git("rev-list", "--count", "HEAD..@{u}")),
                             latest_time=int(self.git("log", "-1", "--format=%ct", "@{u}")), error=None)
        except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as e:
            msg = str(e)
            self.info["error"] = "not linked to GitHub yet" if "upstream" in msg or "no such ref" in msg.lower() else msg
        self.info["checked"] = time.time()
        return self.status()

    def safe(self):
        """Is now a safe moment to restart the controller?"""
        s = self.db.settings()
        if not s["control_enabled"]:
            return True, ""
        if s["override"]:
            return False, "a manual mode is on"
        now = datetime.now()
        if in_window(now, s) or in_window(now + timedelta(minutes=60), s):
            return False, "too close to the export window"
        t = self.ctl.target
        if t is not None and t[0] != "self":
            return False, "the battery is being controlled right now"
        return True, ""

    def update(self, who):
        """Pull and restart. Returns (ok, message); on success the app restarts a few seconds later."""
        if not self.busy.acquire(blocking=False):
            return False, "An update is already running"
        try:
            self.local()
            if not self.info["git"]:
                return False, "This copy wasn't installed with git clone, so it can't update itself"
            ok, why = self.safe()
            if not ok:
                return False, f"Not now: {why}"
            if self.git("status", "--porcelain", "--untracked-files=no"):
                return False, "This copy has local changes; update it by hand (git pull)"
            self.info["updating"] = True
            old_req = self.git("rev-parse", "HEAD:requirements.txt")
            before = self.info["commit"]
            self.git("pull", "--ff-only", "--quiet", timeout=180)
            self.local()
            if self.info["commit"] == before:
                self.info["updating"] = False
                return True, "Already up to date"
            if self.git("rev-parse", "HEAD:requirements.txt") != old_req:
                r = subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-r", "requirements.txt"], cwd=HERE,
                                   capture_output=True, text=True, timeout=600, creationflags=NO_WIN)
                if r.returncode:
                    self.db.add_action(who, "update", f"{before} → {self.info['commit']}: pip install failed", False,
                                       (r.stderr or "").strip()[-300:])
            self.db.add_action(who, "update", f"{before} → {self.info['commit']}, restarting")
            self.info["behind"] = 0
            threading.Timer(3, self.restart, args=(f"restarting after update to {self.info['commit']}",)).start()
            return True, f"Updated to {self.info['commit']}; restarting"
        except (RuntimeError, OSError, subprocess.SubprocessError) as e:
            self.info["updating"] = False
            self.db.add_action(who, "update failed", str(e), False)
            return False, f"Update failed: {e}"
        finally:
            self.busy.release()

    def run(self):
        time.sleep(60)  # let the app settle first
        while True:
            self.check()
            if self.info.get("behind") and self.db.settings()["auto_update"] and self.safe()[0]:
                self.update("Auto")
            waiting = self.info.get("behind") and self.db.settings()["auto_update"]
            time.sleep(1800 if waiting else CHECK_EVERY)  # auto-update blocked by the window etc: try again sooner

    def start(self):
        threading.Thread(target=self.run, daemon=True, name="updater").start()
