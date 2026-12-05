"""Fail-safe: put the inverter back in self-consumption when the app stops.

Used by the supervisor (run.pyw) after app.py exits for any reason and on Windows shutdown/sign-out,
by app.py itself on Ctrl+C / SIGTERM, on Linux by systemd (ExecStopPost) after any stop or crash, and on
Windows by a machine shutdown script (install_failsafe.ps1), which Windows waits for on every restart and
shutdown, Windows Update restarts included.
Only acts while automatic control is on, so it never overrides an inverter the app isn't controlling.
Every run is written to logs/failsafe.log (start line first, so a run that gets cut off still shows).
    python failsafe.py [--deadline SECONDS] ["reason"]
"""
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from db import DB  # noqa: E402
from inverter import SELF, Inverter, ModbusError  # noqa: E402

DB_PATH = os.path.join(HERE, "battery.db")
FLOG = os.path.join(HERE, "logs", "failsafe.log")


def flog(msg):
    try:
        os.makedirs(os.path.dirname(FLOG), exist_ok=True)
        with open(FLOG, "a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {msg}\n")
    except OSError:
        pass


def host_from_config():
    try:
        with open(os.path.join(HERE, "config.json"), encoding="utf-8") as f:
            return json.load(f).get("inverter")
    except (OSError, ValueError):
        return None


def to_self(why, inv=None, db=None, deadline=8.0):
    """Make sure the inverter is in self-consumption. Returns a short result string. Never raises."""
    flog(f"start: {why}")
    try:
        db = db or DB(DB_PATH)
        if not db.settings()["control_enabled"]:
            flog("control off: left alone")
            return "control off: left alone"
    except Exception as e:
        db = None
        print(f"[failsafe] can't read settings ({e}); acting anyway", flush=True)
    own = inv is None
    if own:
        host = host_from_config()
        if not host:
            flog("no inverter IP")
            return "no inverter IP"
        inv = Inverter(host)
    end, last = time.time() + deadline, "no attempt"
    try:
        while time.time() < end:
            try:
                if inv.read()["mode"] == SELF:
                    last = "self-consumption confirmed"
                    break
                inv.apply(("self",))
                last = "sent self-consumption"
            except ModbusError as e:
                last = f"failed: {e}"
                time.sleep(0.5)
    finally:
        if own:
            inv.close()
    ok = last == "self-consumption confirmed"
    print(f"[failsafe] {why}: {last}", flush=True)
    flog(f"{'OK' if ok else 'FAILED'}: {last}")
    if db:
        try:
            db.add_action("Failsafe", "self-consumption" if ok else "self-consumption FAILED", why, ok,
                          "" if ok else last)
        except Exception:
            pass
    return last


if __name__ == "__main__":
    args, deadline = sys.argv[1:], 8.0
    if args[:1] == ["--deadline"] and len(args) > 1:
        deadline, args = float(args[1]), args[2:]
    print(to_self(" ".join(args) or "run by hand", deadline=deadline))
