"""Add-on modules: automations for other devices (aircon, pool pump, EV charger...), written by module makers.

A module is one Python file in modules/ (shipped with Sundown) or modules_local/ (your own, git-ignored).
It defines:

    MODULE = {
        "id": "myplace", "name": "MyPlace aircon", "description": "...",
        "permissions": ["inverter"],          # optional: may ask the controller for a battery mode
        "every": 30,                          # seconds between ticks
        "settings": [                         # shown as a form in Control -> Modules
            {"key": "host", "label": "Tablet IP", "type": "text", "default": ""},
            {"key": "temp", "label": "Cool to", "type": "number", "default": 22, "min": 16, "max": 30, "unit": "°C"},
            {"key": "on", "label": "Pre-cool", "type": "bool", "default": True},
            {"key": "from", "label": "From", "type": "time", "default": "12:00"},
            {"key": "mode", "label": "Mode", "type": "select", "options": ["cool", "heat"], "default": "cool"},
            {"type": "heading", "label": "Section title"},   # no key: starts a new section of the form
            {"key": "x", ..., "advanced": True},             # folded under "More options" in its section
            {"key": "lat", ..., "locate": "lon"},            # adds a "Use my location" button that fills lat + this key
            {"key": "arrays", "label": "Solar arrays", "type": "list", "add": "Add array", "min": 1, "max": 6,
             "item": [{"key": "name", ...}, {"key": "tilt", ...}],  # repeated group; each row a dict
             "default": [{"name": "Main roof", "tilt": 20}]},
        ],
    }

    class Module:
        def __init__(self, ctx): ...
        def tick(self, ctx): ...          # the module's own rules; ctx is described in Ctx below
        def status(self): return {...}    # optional: {"text": "AC cooling 23°", ...} for the dashboard / phone
        actions = {"off": "Turn AC off"}  # optional: buttons; def action(self, ctx, name): ...

Modules run in their own thread with a time limit, so a slow or broken module can't stall battery control.
Inverter access goes through the controller (ctx.request_battery), never raw Modbus: manual overrides from the
user win over modules, and the stop SoC, window-end stop, watchdog and fail-safes still apply.
"""
import importlib.util
import json
import os
import threading
import time
import traceback
from datetime import datetime, timedelta

import stats
from controller import in_window

HERE = os.path.dirname(os.path.abspath(__file__))
DIRS = [os.path.join(HERE, "modules"), os.path.join(HERE, "modules_local")]
DATA = os.path.join(HERE, "module_data")   # each module's own saved data (learning etc.), git-ignored
TICK_LIMIT = 20          # s: a tick that takes longer is reported as stuck
BATTERY_MODES = ("self", "sell", "charge", "hold")


class Ctx:
    """What a module sees each tick."""

    def __init__(self, host, mid, meta):
        self._host, self.id, self.meta = host, mid, meta
        self.name = meta.get("name", mid)
        self.state = {}          # the module's own scratch space (kept while the app runs)
        self._data = None

    # --- live data ---
    @property
    def reading(self):
        """Latest inverter reading: pv, load, grid (+ export / - import), bat (+ charge / - discharge) W, soc %."""
        return self._host.ctl.latest

    @property
    def settings(self):
        """Sundown's settings (window_start/end, stop_soc, tariffs...)."""
        return self._host.db.settings()

    @property
    def config(self):
        """This module's own settings (from its MODULE['settings'] form)."""
        return self._host.config(self.id)

    @property
    def stop_soc(self):
        s = self.settings
        return self._host.ctl.effective_stop(s)[0]

    def power(self, a, b, step=300):
        """Logged readings between unix times a and b, averaged per `step` s:
        [{"t", "pv", "load", "grid", "bat", "soc"}, ...]"""
        return stats.power(self._host.db, a, b, step)

    @property
    def data(self):
        """The module's own saved data (a dict, kept across restarts). Call save_data() after changing it."""
        if self._data is None:
            try:
                with open(os.path.join(DATA, f"{self.id}.json"), encoding="utf-8") as f:
                    self._data = json.load(f)
            except (OSError, ValueError):
                self._data = {}
        return self._data

    def save_data(self):
        os.makedirs(DATA, exist_ok=True)
        path = os.path.join(DATA, f"{self.id}.json")
        with open(path + ".tmp", "w", encoding="utf-8") as f:
            json.dump(self.data, f)
        os.replace(path + ".tmp", path)

    def now(self):
        return datetime.now()

    def in_window(self, minutes_ahead=0):
        """In the export window now (or in `minutes_ahead` minutes)?"""
        return in_window(datetime.now() + timedelta(minutes=minutes_ahead), self.settings)

    def control_on(self):
        return bool(self.settings["control_enabled"])

    # --- doing things ---
    def log(self, action, why="", ok=True, detail=""):
        """Add an entry to Sundown's action log, under this module's name."""
        self._host.db.add_action(f"Module: {self.name}", action, why, ok, detail)

    def save_config(self, **changes):
        """Change this module's own settings (e.g. a device address it found)."""
        self._host.save(self.id, config=changes, who=f"Module: {self.name}")

    def request_battery(self, mode, power=None, minutes=10, why=""):
        """Ask the controller for a battery mode (needs the 'inverter' permission).
        mode: self | sell | charge | hold, or None to withdraw. Renew it every tick to keep it; it lapses after
        `minutes`. A manual override from the user wins; the stop SoC and safety rules still apply."""
        if "inverter" not in self.meta.get("permissions", []):
            raise PermissionError("this module didn't ask for the 'inverter' permission")
        self._host.battery_request(self.id, self.name, mode, power, minutes, why)


class ModuleHost:
    def __init__(self, db, ctl):
        self.db, self.ctl = db, ctl
        self.found = {}          # id -> {"meta", "mod" (python module), "file", "error"}
        self.live = {}           # id -> {"obj", "ctx", "last", "status", "error", "busy"}
        self.lock = threading.Lock()
        self.discover()

    # ---------- discovery / settings ----------
    def discover(self):
        for d in DIRS:
            if not os.path.isdir(d):
                continue
            for f in sorted(os.listdir(d)):
                if not f.endswith(".py") or f.startswith("_"):
                    continue
                path = os.path.join(d, f)
                try:
                    spec = importlib.util.spec_from_file_location(f"sundown_module_{f[:-3]}", path)
                    mod = importlib.util.module_from_spec(spec)
                    spec.loader.exec_module(mod)
                    meta = dict(mod.MODULE)
                    meta.setdefault("id", f[:-3])
                    self.found[meta["id"]] = {"meta": meta, "mod": mod, "file": os.path.relpath(path, HERE), "error": None}
                except Exception as e:
                    self.found[f[:-3]] = {"meta": {"id": f[:-3], "name": f[:-3]}, "mod": None,
                                          "file": os.path.relpath(path, HERE), "error": f"won't load: {e}"}

    def saved(self):
        return self.db.settings().get("modules") or {}

    def config(self, mid):
        meta = self.found[mid]["meta"]
        cfg = {f["key"]: f.get("default") for f in meta.get("settings", []) if f.get("key")}
        cfg.update((self.saved().get(mid) or {}).get("config") or {})
        return cfg

    def enabled(self, mid):
        return bool((self.saved().get(mid) or {}).get("enabled"))

    def save(self, mid, enabled=None, config=None, who="Me"):
        if mid not in self.found or not self.found[mid]["mod"]:
            raise ValueError("no such module")
        meta = self.found[mid]["meta"]
        allm = dict(self.saved())
        cur = dict(allm.get(mid) or {})
        if config is not None:
            fields = {f["key"]: f for f in meta.get("settings", []) if f.get("key")}
            clean = dict(cur.get("config") or {})
            for k, v in config.items():
                f = fields.get(k)
                if not f:
                    continue
                if f.get("type") == "list":
                    if not isinstance(v, list):
                        raise ValueError(f"{f['label']}: expected a list")
                    if len(v) > f.get("max", 20):
                        raise ValueError(f"{f['label']}: no more than {f.get('max', 20)}")
                    if len(v) < f.get("min", 0):
                        raise ValueError(f"{f['label']}: at least {f['min']} needed")
                    sub = {x["key"]: x for x in f.get("item", [])}
                    clean[k] = [{kk: self._value(sub[kk], vv) for kk, vv in (row or {}).items() if kk in sub} for row in v]
                    continue
                clean[k] = self._value(f, v)
            cur["config"] = clean
        if enabled is not None:
            cur["enabled"] = bool(enabled)
        allm[mid] = cur
        self.db.set_settings({"modules": allm})
        if enabled is not None:
            self.db.add_action(who, f"module {meta.get('name', mid)} {'on' if enabled else 'off'}",
                               "permissions: " + (", ".join(meta.get("permissions", [])) or "none"))
            if not enabled:
                self.stop(mid)
        elif config is not None:
            self.db.add_action(who, f"module {meta.get('name', mid)} settings changed", "")

    @staticmethod
    def _value(f, v):
        """Check and convert one setting's value against its field description."""
        t = f.get("type", "text")
        if t == "number":
            try:
                v = float(v)
            except (TypeError, ValueError):
                raise ValueError(f"{f['label']}: enter a number")
            if "min" in f and v < f["min"] or "max" in f and v > f["max"]:
                raise ValueError(f"{f['label']}: enter a number from {f.get('min'):g} to {f.get('max'):g}")
            return v
        if t == "bool":
            return bool(v)
        if t == "select":
            if v not in f.get("options", []):
                raise ValueError(f"{f['label']}: choose one of {', '.join(f['options'])}")
            return v
        if t == "time":
            if not (isinstance(v, str) and len(v) == 5 and v[2] == ":"):
                raise ValueError(f"{f['label']}: enter a time")
            return v
        return str(v)[:200]

    def stop(self, mid):
        with self.lock:
            self.live.pop(mid, None)
            if self.ctl.module_req and self.ctl.module_req.get("id") == mid:
                self.ctl.module_req = None

    # ---------- battery requests from modules ----------
    def battery_request(self, mid, name, mode, power, minutes, why):
        if mode is None:
            if self.ctl.module_req and self.ctl.module_req.get("id") == mid:
                self.ctl.module_req = None
            return
        if mode not in BATTERY_MODES:
            raise ValueError(f"mode must be one of {BATTERY_MODES}")
        minutes = max(1, min(float(minutes or 10), 60))
        cur = self.ctl.module_req
        if cur and cur.get("id") != mid and cur["until"] > time.time():
            # first come, first served: another module holds the battery until its request lapses
            raise RuntimeError(f"the battery is being used by {cur['who']}")
        self.ctl.module_req = {"id": mid, "who": f"Module: {name}", "mode": mode, "power": power,
                               "until": time.time() + minutes * 60, "why": why or mode}

    # ---------- running ----------
    def listing(self):
        out = []
        for mid, f in self.found.items():
            m, lv = f["meta"], self.live.get(mid) or {}
            out.append({"id": mid, "name": m.get("name", mid), "description": m.get("description", ""),
                        "permissions": m.get("permissions", []), "settings": m.get("settings", []),
                        "actions": [{"id": k, "label": v} for k, v in      # a list: Firestore maps don't keep order
                                    (getattr(getattr(f["mod"], "Module", None), "actions", {}) if f["mod"] else {}).items()],
                        "file": f["file"], "enabled": self.enabled(mid), "config": self.config(mid) if f["mod"] else {},
                        "status": lv.get("status"), "error": f["error"] or lv.get("error"), "last": lv.get("last")})
        return out

    def summary(self):
        """Compact status for the remote page."""
        return [{"id": x["id"], "name": x["name"], "text": (x["status"] or {}).get("text"), "error": x["error"]}
                for x in self.listing() if x["enabled"]]

    def _get(self, mid):
        with self.lock:
            lv = self.live.get(mid)
            if lv is None:
                f = self.found[mid]
                ctx = Ctx(self, mid, f["meta"])
                lv = self.live[mid] = {"ctx": ctx, "obj": None, "last": 0, "status": None, "error": None, "busy": False}
                try:
                    lv["obj"] = f["mod"].Module(ctx)
                except Exception as e:
                    lv["error"] = f"start failed: {e}"
                    traceback.print_exc()
            return lv

    def _call(self, mid, lv, fn, *a):
        def go():
            try:
                fn(lv["ctx"], *a)
                lv["error"] = None
            except Exception as e:
                lv["error"] = str(e) or type(e).__name__
                print(f"[module {mid}] {lv['error']}", flush=True)
                traceback.print_exc()
            finally:
                try:
                    st = lv["obj"].status() if hasattr(lv["obj"], "status") else None
                    lv["status"] = st
                except Exception:
                    pass
                lv["busy"] = False
        lv["busy"], lv["started"] = True, time.time()
        threading.Thread(target=go, daemon=True, name=f"module-{mid}").start()

    def action(self, mid, name, who="Me"):
        if not self.enabled(mid):
            raise ValueError("turn the module on first")
        lv = self._get(mid)
        if not lv["obj"] or not hasattr(lv["obj"], "action"):
            raise ValueError("this module has no actions")
        if lv["busy"]:
            raise ValueError("module is busy, try again in a moment")
        self.db.add_action(who, f"{self.found[mid]['meta'].get('name', mid)}: {name}", "button")
        self._call(mid, lv, lv["obj"].action, name)

    def run(self):
        while True:
            for mid, f in list(self.found.items()):
                if not f["mod"] or not self.enabled(mid):
                    continue
                lv = self._get(mid)
                if not lv["obj"]:
                    continue
                if lv["busy"]:
                    if time.time() - lv.get("started", 0) > TICK_LIMIT:
                        lv["error"] = f"stuck for {int(time.time() - lv['started'])} s"
                    continue
                every = float(f["meta"].get("every", 30))
                if time.time() - lv["last"] >= every:
                    lv["last"] = time.time()
                    self._call(mid, lv, lv["obj"].tick)
            # a module that stops renewing its battery request loses it
            mr = self.ctl.module_req
            if mr and mr["until"] <= time.time():
                self.ctl.module_req = None
            time.sleep(2)

    def start(self):
        threading.Thread(target=self.run, daemon=True, name="modules").start()
