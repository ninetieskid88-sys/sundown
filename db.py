"""SQLite storage: readings, action log, settings."""
import json
import sqlite3
import threading
import time

SCHEMA = """
CREATE TABLE IF NOT EXISTS readings(
  ts REAL PRIMARY KEY, pv INT, load INT, grid INT, bat INT, bat_raw INT,
  soc REAL, mode INT, cmd INT, fpow INT, target TEXT, dt REAL);
CREATE TABLE IF NOT EXISTS actions(
  id INTEGER PRIMARY KEY, ts REAL, who TEXT, action TEXT, why TEXT, ok INT, detail TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS inv_totals(
  ts REAL PRIMARY KEY, d_pv REAL, d_chg REAL, d_dis REAL, pv REAL, chg REAL, dis REAL, imp REAL, exp REAL);
CREATE INDEX IF NOT EXISTS actions_ts ON actions(ts);
"""

DEFAULTS = {
    "control_enabled": False,   # master switch; off = observe only
    "window_start": "17:00",
    "window_end": "21:00",
    "stop_soc": 20,             # forced discharge stops here
    "floor_soc": 20,            # mirror of the inverter's hardware floor; stop_soc can't go below
    "plan_start": "",           # first day of the current retail plan (YYYY-MM-DD): the Money tab ignores earlier days
    "projection_start": "",     # Money projections average only nights from this day (YYYY-MM-DD): when the current export logic began
    "export_spread": True,      # spread the export over the window (battery W = budget / hours left, min the house load); off = full max_power until the stop SoC
    "max_power": 5000,          # forced discharge W (export window and manual Discharge)
    "charge_power": 5000,       # forced charge W (manual Charge)
    "battery_kwh": 22.4,
    # Smart reserve: stop SoC = floor + (avg overnight house use over learn_nights + buffer) / battery size
    "export_enabled": True,     # off = Auto never force-discharges (export window paused), everything else as normal
    "reserve_mode": "fixed",    # fixed = use stop_soc; smart = learned from logged nights
    "learn_nights": 7,          # full nights needed before smart reserve kicks in
    "reserve_buffer_kwh": 1.0,  # extra kWh kept on top of the average
    "reserve_until": "07:00",   # "overnight" runs from window end to this time (fixed, or the fallback while learning)
    "morning_mode": "learned",  # learned = overnight ends when solar has covered the load lately (stats.morning)
    "learn_then_auto": False,   # with control off: switch auto control on (smart) once learning is done
    "learn_started": None,
    "tonight_extra": None,      # {"date": "YYYY-MM-DD", "pct": n} one-night extra reserve on top of the stop SoC
    "override": None,           # {"mode","until","who"} manual override, reverts to Auto
    # Time-of-use tariffs, $/kWh. First matching period wins; anything unmatched uses *_default.
    # period: {"name", "start": "HH:MM", "end": "HH:MM" (may cross midnight), "days": all|weekdays|weekends, "rate"}
    "export_tariffs": [{"name": "Peak", "start": "17:00", "end": "21:00", "days": "all", "rate": 0.27}],
    "export_default": 0.03,
    "import_tariffs": [],
    "import_default": 0.30,     # placeholder - set yours in Control > Tariffs
    "supply_daily": 1.20,       # $/day (confirm)
    "plan_name": "",            # from fact sheet import
    "owner_name": "Me",         # shown in the action log for manual commands
    # remote access (Firebase) - see remote.py
    "remote_enabled": False,
    "remote_emails": [],        # Google accounts with full remote control
    "remote_viewers": [],       # Google accounts that can only view
    "site_name": "Battery",
    "setup_done": False,        # first-run setup finished (or skipped)
    "auto_update": False,
    "modules": {},              # add-on modules: {id: {"enabled": bool, "config": {...}}} (see modules.py)       # git installs: pull updates by itself at a safe moment (see updater.py)
}
PRIVATE = {"password_hash": None, "secret_key": None, "remote_config": None, "remote_auth": None}  # stored in settings table, never sent to the browser


class DB:
    def __init__(self, path):
        self.path = path
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.lock = threading.Lock()
        with self.lock:
            self.conn.execute("PRAGMA journal_mode=WAL")
            self.conn.executescript(SCHEMA)
            cols = {r[1] for r in self.conn.execute("PRAGMA table_info(readings)")}
            if "dt" not in cols:  # migrate v1 db
                self.conn.execute("ALTER TABLE readings ADD COLUMN dt REAL")
            self.conn.commit()

    def query(self, sql, params=()):
        with self.lock:
            return [dict(x) for x in self.conn.execute(sql, params).fetchall()]

    def add_reading(self, r, target, dt):
        with self.lock, self.conn:
            self.conn.execute(
                "INSERT OR REPLACE INTO readings VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                (r["ts"], r["pv"], r["load"], r["grid"], r["bat"], r["bat_raw"],
                 r["soc"], r["mode"], r["cmd"], r["fpow"], target, dt))

    def add_totals(self, t):
        with self.lock, self.conn:
            self.conn.execute("INSERT OR REPLACE INTO inv_totals VALUES(?,?,?,?,?,?,?,?,?)",
                              tuple(t[k] for k in ("ts", "d_pv", "d_chg", "d_dis", "pv", "chg", "dis", "imp", "exp")))

    def add_action(self, who, action, why, ok=True, detail=""):
        with self.lock, self.conn:
            self.conn.execute("INSERT INTO actions(ts,who,action,why,ok,detail) VALUES(?,?,?,?,?,?)",
                              (time.time(), who, action, why, int(ok), detail))
        print(f"[{time.strftime('%H:%M:%S')}] {who}: {action} - {why}{' FAILED ' + detail if not ok else ''}",
              flush=True)

    def actions(self, limit=50, since=0, until=None):
        until = until or time.time() + 1
        return self.query("SELECT * FROM actions WHERE ts >= ? AND ts < ? ORDER BY id DESC LIMIT ?",
                          (since, until, limit))

    def _raw(self):
        with self.lock:
            rows = self.conn.execute("SELECT key, value FROM settings").fetchall()
        return {k: json.loads(v) for k, v in rows}

    def settings(self):
        raw = self._raw()
        s = dict(DEFAULTS)
        s.update({k: v for k, v in raw.items() if k in DEFAULTS})
        # the end of the night everything uses: learned from recent mornings unless fixed
        s["reserve_until_fixed"] = s["reserve_until"]
        m = self.morning_info(s)
        if s["morning_mode"] == "learned" and m.get("learned"):
            s["reserve_until"] = m["learned"]
        return s

    def morning_info(self, s=None):
        """When solar covered the load on recent mornings (stats.morning), worked out at most every 30 min."""
        c = getattr(self, "_morning", None)
        if c is None or time.time() - c[0] > 1800:
            import stats
            try:
                c = self._morning = (time.time(), stats.morning(self, s))
            except Exception as e:
                print(f"[db] morning: {e!r}", flush=True)
                c = self._morning = (time.time(), {"learned": None, "n": 0, "need": 3, "days": []})
        return c[1]

    def private(self, key):
        return self._raw().get(key, PRIVATE.get(key))

    def set_settings(self, changes):
        with self.lock, self.conn:
            for k, v in changes.items():
                self.conn.execute("INSERT OR REPLACE INTO settings VALUES(?,?)", (k, json.dumps(v)))
