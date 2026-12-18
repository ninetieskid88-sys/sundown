"""Control loop: read inverter, log, decide, write. Safety rules from CLAUDE.md."""
import collections
import math
import threading
import time
import traceback
from datetime import datetime

import stats
from inverter import SELF, ModbusError, describe, matches

MODES = ("auto", "self", "sell", "charge", "hold")


def in_window(now, s):
    """True during the export window, and only while export is switched on."""
    if not s.get("export_enabled", True):
        return False
    t = now.strftime("%H:%M")
    return s["window_start"] <= t < s["window_end"]


class Controller:
    def __init__(self, inv, db, poll=5, log_every=30):
        self.inv, self.db = inv, db
        self.poll, self.log_every = poll, log_every
        self.latest = None        # last good reading
        self.error = None         # last read/write error text
        self.target = None        # current target state
        self.module_req = None    # battery mode asked for by an add-on module (modules.py), lapses by itself
        self.confirmed = True     # inverter confirmed current target
        self.pending_self = None  # (who, why): must reach self-consumption even if control is off
        self.hist = collections.deque(maxlen=60)   # (ts, load W, pv W) of recent polls, for the export spread
        self.p_ts = 0             # when the spread power last changed
        self.read_fails = 0
        self.write_fails = 0
        self.last_log = 0
        self.last_totals = 0      # when the inverter's energy counters were last stored (every minute + at midnight)
        self.acc = {"pv": 0, "load": 0, "grid": 0, "bat": 0, "n": 0}
        self.started = time.time()
        self.reserve = None       # stats.overnight() result, refreshed every 10 min
        self.reserve_ts = 0
        self.lock = threading.Lock()
        self.stopped = False             # set on shutdown: no more decisions or writes
        self.busy = threading.Lock()     # held while a step runs

    # ---------- public (called from web) ----------
    def request_self(self, who, why):
        with self.lock:
            self.pending_self = (who, why)

    def status(self):
        s = self.db.settings()
        self.refresh_reserve(s)
        stop, source = self.effective_stop(s, None if s.get("export_spread", True) else (self.latest or {}).get("soc"))
        base, _ = self.base_stop(s)
        o = self.reserve or {}
        return {"reading": self.latest, "error": self.error, "target": describe(self.target),
                "confirmed": self.confirmed, "control_enabled": s["control_enabled"],
                "override": s["override"], "in_window": in_window(datetime.now(), s),
                "read_fails": self.read_fails,
                "reserve": {"stop": stop, "base": base, "extra": self.extra_today(s), "source": source, "avg": o.get("avg"), "count": o.get("count", 0),
                            "learn_nights": s["learn_nights"], "need_kwh": o.get("need_kwh"),
                            "smart_stop": o.get("smart_stop"), "ready": o.get("ready", False)}}

    # ---------- smart reserve ----------
    def refresh_reserve(self, s, force=False):
        if force or time.time() - self.reserve_ts > 600:
            self.reserve_ts = time.time()
            try:
                self.reserve = stats.overnight(self.db, s)
            except Exception as e:
                self.error = f"reserve calc: {e}"

    def base_stop(self, s):
        """(stop SoC %, source) before tonight's extra. source: fixed | smart | learning."""
        fixed = max(s["stop_soc"], s["floor_soc"])
        if s["reserve_mode"] != "smart":
            return fixed, "fixed"
        o = self.reserve
        if not o or not o["ready"]:
            return fixed, "learning"
        return max(o["smart_stop"], s["floor_soc"]), "smart"

    @staticmethod
    def extra_today(s):
        x = s.get("tonight_extra")
        return int(x["pct"]) if x and x.get("date") == datetime.now().strftime("%Y-%m-%d") else 0

    def effective_stop(self, s, soc=None):
        """Stop SoC incl. tonight's extra and, inside the export window, what the house still draws from the
        battery between reaching the stop and the window end (so the night reserve is still there at 9 pm)."""
        stop, source = self.base_stop(s)
        stop += self.extra_today(s)
        try:
            tail = stats.window_tail(self.db, s, soc, stop)
        except Exception:
            tail = 0.0
        return min(100, stop + int(math.ceil(tail / float(s["battery_kwh"]) * 100))), source

    # ---------- loop ----------
    def startup(self):
        s = self.db.settings()
        if not self.inv.host:
            self.db.add_action("Auto", "app start", f"control {'ON' if s['control_enabled'] else 'OFF'}", True,
                               "no inverter IP set yet")
            if s["override"]:
                self.db.set_settings({"override": None})
            return
        try:
            r = self.inv.read()
            self.latest = r
            detail = f"inverter mode {r['mode']}, battery {r['soc']}%"
        except ModbusError as e:
            r, detail = None, f"read failed: {e}"
        self.db.add_action("Auto", "app start", f"control {'ON' if s['control_enabled'] else 'OFF'}", True, detail)
        # Safety: outside the window (or with control off) the inverter must be in self-consumption
        if r and r["mode"] != SELF and (not s["control_enabled"] or not in_window(datetime.now(), s)):
            self.request_self("Auto", "startup safety: inverter was not in self-consumption")
        if s["override"]:  # don't resume an old manual override after a restart
            self.db.set_settings({"override": None})
            self.db.add_action("Auto", "override cleared", "app restart")

    def run(self):
        self.startup()
        while not self.stopped:
            try:
                with self.busy:
                    if self.stopped:
                        break
                    self.step()
            except Exception as e:  # watchdog: anything unexpected -> self-consumption
                self.error = f"controller error: {e}"
                traceback.print_exc()
                self.request_self("Auto", f"watchdog: {e}")
            time.sleep(self.poll)

    def store_totals(self, now):
        """Store the inverter's own energy counters every minute, and on the first poll of each day."""
        last = self.last_totals
        if time.time() - last < 60 and datetime.fromtimestamp(last).date() == now.date():
            return
        try:
            self.db.add_totals(self.inv.read_totals())
            self.last_totals = time.time()
        except ModbusError:
            pass  # try again next poll; never trips the watchdog

    def spread_power(self, r, s, now, soc, stop, P):
        """Battery discharge W for the export window, spread over the time left: the battery energy above the night
        stop divided by the hours to the window end (the house load comes out of it too), but never less than the
        house needs (else the grid tops up at the peak rate). Moves only by 500 W+ and at most every 2 min."""
        end = stats.at(now, s["window_end"])
        hrs = max((end - now.timestamp()) / 3600, 0.05)
        budget = max(0.0, (soc - stop) / 100 * float(s["battery_kwh"]))
        recent = [(l, p) for ts, l, p in self.hist if now.timestamp() - ts <= 120]
        load = sum(x[0] for x in recent) / len(recent) if recent else r["load"]
        pv = sum(x[1] for x in recent) / len(recent) if recent else r["pv"]
        want = max(budget / hrs * 1000, load - pv, 500)
        p = int(min(P, round(want / 100) * 100))
        prev = self.target[1] if self.target and self.target[0] == "discharge" else None
        if prev is not None and abs(p - prev) < 500 and p < P and time.time() - self.p_ts < 120:
            return prev
        if prev != p:
            self.p_ts = time.time()
        return p

    def decide(self, r, s, now):
        """Returns (target, who, why)."""
        ov = s["override"]
        mode = ov["mode"] if ov else "auto"
        who = ov.get("who") or self.db.settings()["owner_name"] if ov else "Auto"
        soc, P = r["soc"], int(s["max_power"])
        stop, _ = self.effective_stop(s, soc)
        discharging = self.target is not None and self.target[0] == "discharge"
        room = soc > stop + (0 if discharging else 1)  # 1% hysteresis so it doesn't flap at the stop SoC

        mr = self.module_req
        if mode == "auto" and mr and mr["until"] > now.timestamp():
            # an add-on module asked for a mode: it replaces the schedule (a manual override still wins)
            mode, who, why_m = mr["mode"], mr["who"], mr["why"]
            P = min(P, int(mr["power"])) if mr.get("power") else P
            if mode == "sell":
                return (("discharge", P), who, why_m) if room else (("self",), who, f"{why_m}: at stop SoC {stop}%")
            if mode == "charge":
                Pc = min(int(s["charge_power"]), int(mr["power"])) if mr.get("power") else int(s["charge_power"])
                return (("charge", Pc), who, why_m) if soc < 100 else (("self",), who, f"{why_m}: battery full")
            if mode == "hold":
                return ("stop",), who, why_m
            return ("self",), who, why_m
        if mode == "auto":
            if in_window(now, s):
                if s.get("export_spread", True):
                    # night stop only: the house load before the window ends is taken from the battery as it goes
                    stop_n, _ = self.effective_stop(s)
                    if soc > stop_n + (0 if discharging else 1):
                        return ("discharge", self.spread_power(r, s, now, soc, stop_n, P)), who, "export window"
                    return ("self",), who, f"reached stop SoC {stop_n}%"
                if room:
                    return ("discharge", P), who, "export window"
                return ("self",), who, f"reached stop SoC {stop}%"
            return ("self",), who, "outside the export window"
        if mode == "sell":
            return (("discharge", P), who, "manual discharge") if room else (("self",), who, f"manual discharge: at stop SoC {stop}%")
        if mode == "charge":
            return (("charge", int(s["charge_power"])), who, "manual charge") if soc < 100 else (("self",), who, "charge: battery full")
        if mode == "hold":
            return ("stop",), who, "manual hold"
        return ("self",), who, "manual self-use"

    def step(self):
        s = self.db.settings()
        now = datetime.now()

        # 1. read (watchdog on lost contact)
        if not self.inv.host:  # not set up yet: nothing to watch or control
            self.latest, self.error = None, "no inverter IP set"
            return
        try:
            r = self.inv.read()
            if self.read_fails >= 3:
                self.db.add_action("Auto", "inverter contact back", f"after {self.read_fails} failed reads")
            self.read_fails = 0
            self.error = None
        except ModbusError as e:
            self.read_fails += 1
            self.error = str(e)
            if self.read_fails == 3:
                self.db.add_action("Auto", "watchdog", "lost inverter contact - trying self-consumption", False, str(e))
            if self.read_fails >= 3 and (s["control_enabled"] or self.pending_self):
                try:
                    self.inv.apply(("self",))
                except ModbusError:
                    pass
            return
        self.latest = r
        self.hist.append((now.timestamp(), r["load"], r["pv"]))
        self.store_totals(now)
        self.refresh_reserve(s)

        # learning finished -> switch auto control on (only if asked to)
        if not s["control_enabled"] and s["learn_then_auto"] and self.reserve and self.reserve["ready"]:
            o = self.reserve
            self.db.set_settings({"control_enabled": True, "learn_then_auto": False, "reserve_mode": "smart"})
            self.db.add_action("Auto", "control ON", f"learning done: {o['count']} nights, avg {o['avg']:.1f} kWh "
                               f"+ {s['reserve_buffer_kwh']:g} kWh buffer -> stop SoC {o['smart_stop']}%")
            s = self.db.settings()

        # 2. expire manual override -> back to Auto
        ov = s["override"]
        if ov and ov.get("until") and ov["until"] <= now.timestamp():
            self.db.set_settings({"override": None})
            self.db.add_action("Auto", "override ended", f"{ov['mode']} timer expired, back to Auto")
            s["override"] = None

        # 3. decide
        with self.lock:
            pending = self.pending_self
        if pending:
            target, who, why = ("self",), pending[0], pending[1]
        elif s["control_enabled"]:
            target, who, why = self.decide(r, s, now)
        else:
            target = None

        if target != self.target:
            quiet = bool(target and self.target and target[0] == self.target[0] == "discharge" and not pending)
            self.target = target
            self.confirmed = target is None or matches(r, target)
            self.write_fails = 0
            if target is not None and not quiet:    # power-only changes while spreading the export aren't logged
                self.db.add_action(who, describe(target), why)

        # 4. write until the inverter confirms (this is also the 9pm hard stop with retry)
        if target is not None:
            if matches(r, target):
                if not self.confirmed:
                    self.confirmed = True
                    self.db.add_action(who, "confirmed", describe(target))
                if pending:
                    with self.lock:
                        if self.pending_self == pending:
                            self.pending_self = None
            else:
                if self.confirmed:
                    self.db.add_action("Auto", "correcting", f"inverter changed outside the app "
                                       f"(mode {r['mode']} cmd {r['cmd']:#x}), resending {describe(target)}")
                self.confirmed = False
                try:
                    self.inv.apply(target)
                except ModbusError as e:
                    self.write_fails += 1
                    self.error = str(e)
                    if self.write_fails in (1, 10, 60) or self.write_fails % 360 == 0:
                        self.db.add_action(who, f"write {describe(target)}", f"attempt {self.write_fails}", False, str(e))

        # 5. log: each row holds the AVERAGE power since the previous row (dt seconds), so kWh = W * dt
        for k in ("pv", "load", "grid", "bat"):
            self.acc[k] += r[k]
        self.acc["n"] += 1
        if r["ts"] - self.last_log >= self.log_every:
            n = self.acc["n"]
            avg = {**r, **{k: round(self.acc[k] / n) for k in ("pv", "load", "grid", "bat")}}
            # dt = time since the last row, so kWh adds up even when some polls failed (the inverter dongle often
            # answers "busy"); a real outage (> 2 min) is capped so the last power isn't counted for the whole gap
            gap = r["ts"] - self.last_log if self.last_log else 0
            dt = gap if 0 < gap <= 120 else (min(gap, n * self.poll * 2, 300) if gap else n * self.poll)
            self.db.add_reading(avg, describe(target), round(dt, 1))
            self.last_log = r["ts"]
            self.acc = dict.fromkeys(self.acc, 0)
