"""Advantage Air MyPlace / MyAir / e-zone ducted aircon, over the wall tablet's local API (no MyPlace cloud).

The tablet answers on http://<tablet-ip>:2025 (some older or rebranded units use 80 or 10211):
  getSystemData                      -> everything as JSON (aircons, zones, temperatures...)
  setAircon?json={"ac1":{"info":{"state":"on","mode":"cool","setTemp":22},"zones":{"z01":{"setTemp":23}}}}
Not an official API: it's what the MyPlace app and Home Assistant's advantage_air integration use.

Solar aircon (the main rule): heat or cool the house on your own solar, pulling (next to) nothing from the grid.
  - Comfort follows the weather forecast: it only cools on a hot day and only heats on a
    cold one, and it cools (or heats) deeper when the night ahead is forecast hot (or cold), less when it isn't.
  - Smart: it forecasts the rest of the day's solar for your panels (learned from your own history) and your
    house's use without the aircon, and only lets the aircon use solar that would otherwise charge the battery
    if the battery still fills by sundown with the aircon running. Otherwise it only runs on solar you'd export.
  - Cut-off: when the solar dips and the house starts pulling from the grid or the battery, it allows the
    aircon a few minutes to ramp down, then eases the set temp, then turns it off.
  - Learning: your house's draw without the aircon (per hour of day), the aircon's own draw (by mode and outside
    temperature), and your panels' output per hour against the forecast sunshine.
Export window: ease the aircon off (or turn it off) during the export window. Night: lower the setpoint, then turn it off, if it would run the battery to min SoC before morning
(learned overnight load).
It only undoes what it did itself. Aircon turned on by hand is watched with the same cut-out rules during the solar
period; turning it back on after a cut-out (tablet or MyPlace app) overrides Sundown until the end of the solar period.
Test mode (on by default) logs what it would do without touching the aircon.
"""
import json
import math
import socket
import statistics
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

RULE_NAMES = {"solar": "solar", "window": "export window", "night": "overnight battery", "topup": "evening top-up"}
FACING = {"north": 0, "north-east": 45, "east": 90, "south-east": 135, "south": 180,
          "south-west": 225, "west": 270, "north-west": 315}          # compass bearing the panels face
SUNNY = ("sunny", "mostly_sunny", "clear", "mostly_clear")
CLOUD = {"sunny": 1.0, "clear": 1.0, "mostly_sunny": 0.9, "mostly_clear": 0.9, "partly_cloudy": 0.7,
         "hazy": 0.75, "wind": 0.85, "frost": 1.0, "dusty": 0.6, "fog": 0.4, "cloudy": 0.35,
         "light_shower": 0.35, "shower": 0.3, "light_rain": 0.3, "rain": 0.2, "heavy_shower": 0.2,
         "storm": 0.25, "snow": 0.2, "cyclone": 0.1}                 # starting guesses, then learned


def sun_vec(u, lat, lon):
    """Sun direction at UTC time u: (east, north, up) unit vector."""
    doy = u.timetuple().tm_yday
    decl = math.radians(23.45) * math.sin(math.radians(360 / 365 * (284 + doy)))
    B = math.radians(360 / 364 * (doy - 81))
    eot = 9.87 * math.sin(2 * B) - 7.53 * math.cos(B) - 1.5 * math.sin(B)
    ha = math.radians(((u.hour * 60 + u.minute + lon * 4 + eot) / 60 - 12) * 15)
    la = math.radians(lat)
    up = math.sin(la) * math.sin(decl) + math.cos(la) * math.cos(decl) * math.cos(ha)
    east = -math.cos(decl) * math.sin(ha)
    north = math.cos(la) * math.sin(decl) - math.sin(la) * math.cos(decl) * math.cos(ha)
    return east, north, up


def sun_key(d, lat, lon):
    """Where the sun is in the middle of the hour starting at local time d: "bearing:height" in 10° / 5° steps.
    Shading (trees, roofs) repeats at the same sun position every year, whatever the date or clock time."""
    u = (d.astimezone() if not d.tzinfo else d).astimezone(timezone.utc) + timedelta(minutes=30)
    e, n, up = sun_vec(u, lat, lon)
    if up <= 0.02:
        return None
    az = math.degrees(math.atan2(e, n)) % 360
    el = math.degrees(math.asin(max(-1.0, min(1.0, up))))
    return f"{int(az // 10) * 10}:{int(el // 5) * 5}"


def clear_sky(d, lat, lon, arrays):
    """Clear-sky sunshine on the panels (W/m², averaged over the hour starting at local time d), from the
    sun's position. arrays: [(tilt, compass bearing, share)]. Plain geometry, no outside data."""
    total = 0.0
    utc = d.astimezone(timezone.utc) if d.tzinfo else d.astimezone().astimezone(timezone.utc)
    for q in (7.5, 22.5, 37.5, 52.5):
        east, north, up = sun_vec(utc + timedelta(minutes=q), lat, lon)
        if up <= 0.02:
            continue
        zen = math.degrees(math.acos(up))
        am = 1 / (up + 0.50572 * (96.07995 - zen) ** -1.6364)
        dni = 1353 * 0.7 ** (am ** 0.678)
        ghi = 1098 * up * math.exp(-0.057 / up)
        dhi = max(0.0, ghi - dni * up)
        for tilt, bearing, share in arrays:
            bt, az = math.radians(tilt), math.radians(bearing)
            inc = east * math.sin(bt) * math.sin(az) + north * math.sin(bt) * math.cos(az) + up * math.cos(bt)
            poa = dni * max(0.0, inc) + dhi * (1 + math.cos(bt)) / 2 + ghi * 0.2 * (1 - math.cos(bt)) / 2
            total += poa * share / 4
    return total


MODULE = {
    "id": "myplace",
    "name": "MyPlace aircon",
    "description": "Advantage Air MyPlace / MyAir ducted aircon via the wall tablet (local). Heats and cools the "
                   "house on your own solar, follows the weather, learns your house, and keeps the battery "
                   "filling by sundown.",
    "permissions": [],
    "every": 60,
    "settings": [
        {"type": "heading", "label": "MyPlace tablet"},
        {"key": "host", "label": "Tablet IP address", "type": "text", "default": "", "hint": "Leave blank and press Find tablet."},
        {"key": "test", "label": "Test mode: log commands without sending them to the aircon", "type": "bool", "default": True},
        {"key": "port", "label": "Port", "type": "number", "default": 2025, "min": 1, "max": 65535, "advanced": True},
        {"key": "ac", "label": "Aircon ID", "type": "text", "default": "ac1", "hint": "Usually ac1. Change only if the tablet controls more than one system.", "advanced": True},

        {"type": "heading", "label": "Site and PV arrays"},
        {"key": "lat", "label": "Latitude", "type": "text", "default": "", "hint": "For example -37.81", "locate": "lon"},
        {"key": "lon", "label": "Longitude", "type": "text", "default": "", "hint": "For example 144.96"},
        {"key": "arrays", "label": "PV arrays", "type": "list", "add": "Add array", "min": 1, "max": 6,
         "hint": "Add one array for each direction your panels face. Sundown learns their output from your inverter readings.",
         "item": [
             {"key": "name", "label": "Name", "type": "text", "default": ""},
             {"key": "facing", "label": "Facing", "type": "select", "options": list(FACING), "default": "north"},
             {"key": "tilt", "label": "Tilt", "type": "number", "default": 20, "min": 0, "max": 90, "unit": "°"},
             {"key": "panels", "label": "Panels", "type": "number", "default": 10, "min": 1, "max": 500}],
         "default": [{"name": "Main roof", "facing": "north", "tilt": 20, "panels": 10}]},

        {"type": "heading", "label": "Run on solar"},
        {"key": "solar_on", "label": "Run the aircon on surplus solar", "type": "bool", "default": False},
        {"key": "solar_from", "label": "From", "type": "time", "default": "09:00"},
        {"key": "solar_to", "label": "To", "type": "time", "default": "17:00", "hint": "Pre-heating or pre-cooling for the night finishes by this time."},
        {"key": "cool_temp", "label": "Cooling setpoint", "type": "number", "default": 24, "min": 18, "max": 30, "unit": "°C"},
        {"key": "heat_temp", "label": "Heating setpoint", "type": "number", "default": 20, "min": 10, "max": 26, "unit": "°C"},
        {"key": "zones", "label": "Zones", "type": "text", "default": "",
         "hint": "Leave blank to use every room with a sensor. To choose rooms, list them by name. Add + or − degrees for a room that should run warmer or cooler, for example: Lounge Room, Study -1"},
        {"key": "smart", "label": "Only use surplus the battery can spare (it must still reach 100% by sunset)", "type": "bool", "default": True},
        {"key": "watch_manual", "label": "Cut out aircon turned on by hand if it draws from the grid or battery. Turn it back on to override until the end of the solar period.", "type": "bool", "default": True},
        {"key": "cool_outside", "label": "Cool if forecast max ≥", "type": "number", "default": 27, "min": 15, "max": 45, "unit": "°C", "advanced": True},
        {"key": "heat_outside", "label": "Heat if forecast max ≤", "type": "number", "default": 16, "min": 0, "max": 30, "unit": "°C", "advanced": True},
        {"key": "close_others", "label": "Close the other zones while running", "type": "bool", "default": False, "advanced": True},
        {"key": "margin_kwh", "label": "Battery forecast margin", "type": "number", "default": 2, "min": 0, "max": 20, "unit": "kWh", "advanced": True},
        {"key": "start_export", "label": "Start at export above", "type": "number", "default": 1500, "min": 300, "max": 15000, "unit": "W", "advanced": True},
        {"key": "cut_import", "label": "Max grid + battery draw", "type": "number", "default": 400, "min": 0, "max": 5000, "unit": "W", "advanced": True},
        {"key": "grace", "label": "Ramp-down time", "type": "number", "default": 5, "min": 1, "max": 30, "unit": "min", "advanced": True},
        {"key": "min_off", "label": "Minimum off time", "type": "number", "default": 15, "min": 3, "max": 120, "unit": "min", "advanced": True},
        {"key": "ac_watts", "label": "Aircon load estimate", "type": "number", "default": 2500, "min": 300, "max": 10000, "unit": "W", "advanced": True},

        {"type": "heading", "label": "Overnight comfort"},
        {"key": "comfort_off", "label": "Turn off overnight once the house is at the setpoint and outside stays cooler (or warmer, when heating). Turn it back on to override until morning.", "type": "bool", "default": True},
        {"key": "night_min", "label": "Overnight minimum", "type": "number", "default": 18, "min": 10, "max": 26, "unit": "°C"},
        {"key": "night_max", "label": "Overnight maximum", "type": "number", "default": 22, "min": 16, "max": 30, "unit": "°C"},
        {"key": "warmest", "label": "Pre-heat limit", "type": "number", "default": 24, "min": 16, "max": 32, "unit": "°C"},
        {"key": "coolest", "label": "Pre-cool limit", "type": "number", "default": 19, "min": 16, "max": 26, "unit": "°C"},
        {"key": "night_zones", "label": "Zones measured overnight", "type": "text", "default": "",
         "hint": "Leave blank to use the rooms above. Sundown learns how quickly the house warms or cools with the "
                 "aircon off, and sets it at sundown so the night stays in range.", "advanced": True},
        {"key": "precool", "label": "Extra pre-heat / pre-cool", "type": "number", "default": 2, "min": 0, "max": 5, "unit": "°C", "advanced": True},
        {"key": "hot_night", "label": "Hot night if forecast min ≥", "type": "number", "default": 18, "min": 5, "max": 35, "unit": "°C", "advanced": True},
        {"key": "cold_night", "label": "Cold night if forecast min ≤", "type": "number", "default": 5, "min": -10, "max": 20, "unit": "°C", "advanced": True},

        {"type": "heading", "label": "Evening top-up from battery"},
        {"key": "topup_on", "label": "Run the aircon from the battery in the evening if the house drifts out of range (spare capacity only)", "type": "bool", "default": False},
        {"key": "topup_until", "label": "Not after", "type": "time", "default": "23:00"},
        {"key": "topup_max", "label": "Maximum run time", "type": "number", "default": 60, "min": 10, "max": 240, "unit": "min"},

        {"type": "heading", "label": "During the export window"},
        {"key": "win_on", "label": "Reduce the aircon during the export window, so more is exported", "type": "bool", "default": False},
        {"key": "win_action", "label": "Action", "type": "select", "options": ["ease off", "turn off"], "default": "ease off"},
        {"key": "win_cool", "label": "Cooling setpoint", "type": "number", "default": 25, "min": 18, "max": 30, "unit": "°C"},
        {"key": "win_heat", "label": "Heating setpoint", "type": "number", "default": 18, "min": 10, "max": 26, "unit": "°C"},

        {"type": "heading", "label": "Overnight battery protection"},
        {"key": "night_on", "label": "If the aircon would run the battery down to min SoC before morning: lower the setpoint first, then turn it off. Turn it back on to override until morning.", "type": "bool", "default": False},
        {"key": "night_keep", "label": "Spare at sunrise", "type": "number", "default": 1, "min": 0, "max": 10, "unit": "kWh",
         "hint": "Kept above min SoC at the end of the night, on top of the learned overnight load."},
    ],
}


def find_tablet(port=2025):
    """Scan this PC's /24 for a MyPlace tablet. Returns an IP or None."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))
        me = s.getsockname()[0]
    finally:
        s.close()
    base = me.rsplit(".", 1)[0]

    def probe(ip):
        try:
            socket.create_connection((ip, port), timeout=0.6).close()
            with urllib.request.urlopen(f"http://{ip}:{port}/getSystemData", timeout=4) as r:
                return ip if "aircons" in json.loads(r.read()) else None
        except (OSError, ValueError):
            return None
    with ThreadPoolExecutor(64) as ex:
        for ip in ex.map(probe, [f"{base}.{i}" for i in range(1, 255)]):
            if ip:
                return ip
    return None


def hour_key(d):
    return d.strftime("%Y-%m-%dT%H")


# Open-Meteo WMO weather codes -> the sky words the cloud table is keyed by (learned per word)
WMO = {0: "sunny", 1: "mostly_sunny", 2: "partly_cloudy", 3: "cloudy", 45: "fog", 48: "fog",
       51: "light_shower", 53: "light_shower", 55: "shower", 56: "light_shower", 57: "shower",
       61: "light_rain", 63: "rain", 65: "rain", 66: "light_rain", 67: "rain",
       71: "snow", 73: "snow", 75: "snow", 77: "snow", 80: "light_shower", 81: "shower", 82: "heavy_shower",
       85: "snow", 86: "snow", 95: "storm", 96: "storm", 99: "storm"}


class Weather:
    """Forecast from Open-Meteo (free public weather API; in Australia it uses the BOM's ACCESS model):
    hourly temperature and sky, today's top and tonight's low, the temperature right now. Sunshine on the
    panels = clear-sky sunshine (geometry) x how much that hour's sky cuts it (learned). Refreshed every 30 min."""
    API = "https://api.open-meteo.com/v1/forecast"

    def __init__(self):
        self.hours = {}       # "YYYY-MM-DDTHH" (local start of hour) -> {"temp", "icon"} (past hours kept)
        self.top, self.low = {}, {}   # local date -> forecast max / min (min = the early morning of that date)
        self.now = None       # (temp, unix time of the reading)
        self.where = None     # (lat, lon, arrays) for clear_sky
        self.cloud = dict(CLOUD)
        self.fetched = 0
        self.key = None
        self.err = None

    def _get(self, lat, lon):
        q = urllib.parse.urlencode({
            "latitude": f"{lat:.3f}", "longitude": f"{lon:.3f}", "timeformat": "unixtime", "timezone": "auto",
            "hourly": "temperature_2m,weather_code", "daily": "temperature_2m_max,temperature_2m_min",
            "current": "temperature_2m", "past_days": 1, "forecast_days": 3})
        req = urllib.request.Request(f"{self.API}?{q}", headers={"User-Agent": "Sundown"})
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.loads(r.read())

    def get(self, c):
        lat, lon = str(c["lat"]).strip(), str(c["lon"]).strip()
        if not lat or not lon:
            raise RuntimeError("Enter your latitude and longitude for the weather forecast.")
        arrays = [(float(a["tilt"]), FACING.get(a["facing"], 0), float(a["panels"])) for a in c["arrays"] or []
                  if float(a.get("panels") or 0) > 0]
        if not arrays:
            raise RuntimeError("Add your solar arrays under Location and solar panels.")
        n = sum(x[2] for x in arrays)
        self.where = (float(lat), float(lon), [(x[0], x[1], x[2] / n) for x in arrays])
        if (lat, lon) != self.key:
            self.key, self.fetched = (lat, lon), 0
            self.hours, self.top, self.low = {}, {}, {}
        if time.time() - self.fetched < 1800:
            return self.hours
        d = self._get(float(lat), float(lon))
        h = d.get("hourly") or {}
        for t, temp, code in zip(h.get("time", []), h.get("temperature_2m", []), h.get("weather_code", [])):
            self.hours[hour_key(datetime.fromtimestamp(t))] = {"temp": temp, "icon": WMO.get(code)}
        dd = d.get("daily") or {}
        for t, hi, lo in zip(dd.get("time", []), dd.get("temperature_2m_max", []), dd.get("temperature_2m_min", [])):
            day = datetime.fromtimestamp(t).strftime("%Y-%m-%d")
            if hi is not None:
                self.top[day] = float(hi)
            if lo is not None:
                self.low[day] = float(lo)
        cur = d.get("current") or {}
        if cur.get("temperature_2m") is not None:
            self.now = (float(cur["temperature_2m"]), float(cur.get("time") or time.time()))
        old = hour_key(datetime.now() - timedelta(days=2))
        self.hours = {k: v for k, v in self.hours.items() if k >= old}
        self.fetched = time.time()
        return self.hours

    def clear(self, d):
        return clear_sky(d, *self.where) if self.where else 0.0

    def icon(self, d):
        return (self.hours.get(hour_key(d)) or {}).get("icon")

    def at(self, d, field, default=None):
        if field == "gti":                       # forecast sunshine on the panels for that hour
            ic = self.icon(d)
            if ic is None:
                return default
            return self.clear(d) * self.cloud.get(ic, 0.6)
        return (self.hours.get(hour_key(d)) or {}).get(field, default)

    def temps(self, a, b):
        t, out = a.replace(minute=0, second=0, microsecond=0), []
        while t < b:
            v = self.at(t, "temp")
            if v is not None:
                out.append(v)
            t += timedelta(hours=1)
        return out

    def temp_now(self):
        if self.now and time.time() - self.now[1] < 5400:
            return self.now[0]
        return self.at(datetime.now(), "temp")


class Module:
    actions = {"off": "Turn off", "override": "Override until solar end", "check": "Forecast check",
               "relearn": "Relearn from history", "find": "Find tablet"}

    def __init__(self, ctx):
        self.info, self.zones, self.err = None, {}, None
        self.did = None          # rule that changed the aircon: solar | window | night
        self.before = None       # aircon settings before we changed them (to put back)
        self.zbefore = None      # zone settings before we changed them
        self.set = None          # what we set (to spot a manual change)
        self.zset = {}           # what we set on each zone
        self.hands_off = None    # rule the user overrode by hand: leave it until that rule ends
        self.test = True
        self.wx = self.bom = Weather()
        self.plan = None         # latest forecast / decision, for status()
        self.solar_ticks = 0
        self.bad_since = None    # when the house started pulling from grid / battery with our aircon on
        self.eased = False
        self.started = 0         # when we turned the aircon on
        self.stopped = 0         # when we last turned it off
        self.on_since = None     # aircon on (anyone) since
        self.off_since = time.time()
        self.learned_day = None
        self.track_hour = None   # last hour the forecasts were recorded
        self.checked_day = None
        self.drift = None        # night drift being recorded: {"start", "t0", "samples": [[ts, inside, outside]]}
        self.was_on = None
        self.drift_day = None
        self.topup_plan = None
        self.topup_end = 0
        self.just_on = False
        self.prev_on = None      # aircon state last tick (to spot it being switched on)
        self.manual = False      # running because someone turned it on by hand
        self.mcut = False        # we cut out a manual run (and it hasn't been off since)
        self.cut_at = 0          # when Sundown last turned the aircon off
        self.override_until = 0  # turned back on by hand after a cut-out: leave it alone until then
        self.pre = []            # [(ts, load W)] while the aircon is off: the last 10 minutes
        self.ac_base = None      # house load just before the aircon came on (its baseline for this run)
        self.uses = None         # average use text for the device card
        self.scenes = {}         # MyPlace scenes from the tablet (their timers can switch the aircon)
        self.scene_warn = None   # a scene timer that turns the aircon off during Sundown's hours
        self.run = None          # this run's draw so far: {k, sum, n, t0, t1}, or {skip}
        self.night_info = None   # overnight battery check: spare kWh, house kWh, hours left, aircon kW
        self.load_run(ctx)       # carry on with what Sundown was doing before a restart

    # ---------- tablet ----------
    KEEP = ("did", "before", "zbefore", "set", "zset", "hands_off", "topup_end", "started", "stopped",
            "manual", "mcut", "cut_at", "override_until", "eased", "run", "ac_base")

    def save_run(self, ctx):
        """Keep what Sundown is doing with the aircon across hub restarts (updates, crashes)."""
        st = {k: getattr(self, k) for k in self.KEEP}
        if st != getattr(self, "_saved_run", None):
            self._saved_run = st
            ctx.data["run"] = {**st, "ts": time.time()}
            ctx.save_data()

    def load_run(self, ctx):
        st = ctx.data.get("run") or {}
        if time.time() - st.get("ts", 0) < 6 * 3600:      # older than that: the situation has moved on
            for k in self.KEEP:
                if k in st:
                    setattr(self, k, st[k])
        self._saved_run = {k: getattr(self, k) for k in self.KEEP}

    def url(self, ctx, path):
        c = ctx.config
        if not c["host"]:
            raise RuntimeError("No tablet address yet. Use Find tablet.")
        return f"http://{c['host']}:{int(c['port'])}/{path}"

    def read(self, ctx):
        with urllib.request.urlopen(self.url(ctx, "getSystemData"), timeout=8) as r:
            d = json.loads(r.read())
        ac = d["aircons"][ctx.config["ac"]]
        self.info, self.zones = ac["info"], ac.get("zones", {})
        self.scenes = (d.get("myScenes") or {}).get("scenes") or {}
        return self.info

    # ---------- MyPlace scene timers ----------
    def scene_offs(self, ctx):
        """Timed scenes that turn this aircon off: [(name, minutes after midnight)]."""
        ac, out = ctx.config["ac"], []
        for sc in self.scenes.values():
            if not sc.get("timerEnabled") or not sc.get("activeDays") or ac not in (sc.get("aircons") or {}):
                continue
            name = (sc.get("name") or "Unnamed").strip()
            if sc.get("airconStopTimeEnabled") and sc.get("airconStopTime") is not None:
                out.append((name, int(sc["airconStopTime"])))
            if (sc["aircons"][ac].get("info") or {}).get("state") == "off" and sc.get("startTime") is not None:
                out.append((name, int(sc["startTime"])))
        return out

    @staticmethod
    def clock(m):
        h, mm = divmod(int(m) % 1440, 60)
        return f"{(h % 12) or 12}:{mm:02d} {'am' if h < 12 else 'pm'}"

    def scene_off_now(self, ctx, now):
        """The scene whose timer just turned the aircon off (within 3 minutes), or None."""
        m = now.hour * 60 + now.minute
        for name, t in self.scene_offs(ctx):
            if (m - t) % 1440 <= 3:
                return name, t
        return None

    def scene_check(self, ctx):
        """Warn about a scene timer that turns the aircon off while Sundown may be running it."""
        c = ctx.config
        start = c["solar_from"]
        end = c["topup_until"] if c.get("topup_on") and c["topup_until"] > c["solar_to"] else c["solar_to"]
        hm = lambda m: f"{int(m) // 60 % 24:02d}:{int(m) % 60:02d}"
        hits = [(n, t) for n, t in self.scene_offs(ctx) if start <= hm(t) < end]
        self.scene_warn = (None if not hits else
                           "; ".join(f"MyPlace scene “{n}” turns the aircon off at {self.clock(t)}" for n, t in hits)
                           + ", while Sundown may be running it. Remove that time from the scene in the MyPlace app.")

    def send(self, ctx, change, why, zones=None):
        """change: dict for the aircon's info, e.g. {"state": "off"}; zones: {"z01": {"setTemp": 23}}.
        Logged; in test mode only logged."""
        desc = self.describe(change, zones)
        if not desc:
            return
        if change.get("state") == "off" and not self.test:
            self.prev_on = False     # so switching it straight back on is seen as "turned on by hand"
        off = change.get("state") == "off"
        if self.test:
            ctx.log("Test mode: would turn the aircon off" + desc[3:] if off else f"Test mode: would set the aircon to {desc}", why)
            return
        body = {}
        if change:
            body["info"] = change
        if zones:
            body["zones"] = zones
        q = urllib.parse.quote(json.dumps({ctx.config["ac"]: body}))
        with urllib.request.urlopen(self.url(ctx, f"setAircon?json={q}"), timeout=8) as r:
            res = json.loads(r.read() or b"{}")
        if res.get("ack") is False:
            raise RuntimeError("The aircon tablet did not accept the change.")
        ctx.log("Aircon turned off" + desc[3:] if off else f"Aircon set to {desc}", why)

    def describe(self, change, zones=None):
        """{"state": "on", "mode": "cool", "setTemp": 21} + zones -> "on, cooling to 21°; Study 20°, open"."""
        p = []
        if change.get("state") == "off":
            return "off" + ("" if not zones else "; " + self._zdesc(zones))
        if change.get("state") == "on":
            p.append("on")
        mode, temp = change.get("mode"), change.get("setTemp")
        word = {"cool": "cooling", "heat": "heating", "vent": "fan only", "dry": "dry"}.get(mode, mode)
        if word and temp is not None:
            p.append(f"{word} to {temp:g}°")
        elif word:
            p.append(word)
        elif temp is not None:
            p.append(f"at {temp:g}°" if p else f"{temp:g}°")
        out = ", ".join(p)
        if zones:
            out += ("; " if out else "") + self._zdesc(zones)
        return out

    def _zdesc(self, zones):
        bits = []
        for z, zc in zones.items():
            b = [f"{zc['setTemp']:g}°"] if "setTemp" in zc else []
            if "state" in zc:
                b.append("open" if zc["state"] == "open" else "closed")
            bits.append(f"{self.zname(z)} {', '.join(b)}")
        return "; ".join(bits)

    def zname(self, z):
        return (self.zones.get(z) or {}).get("name", z)

    def chosen_zones(self, c):
        """{zone id: offset °C} for the zones the solar rule uses."""
        sensed = {z: v for z, v in self.zones.items() if v.get("type")}
        spec = [s.strip() for s in str(c["zones"]).split(",") if s.strip()]
        if not spec:
            return {z: 0 for z in sensed}
        out = {}
        for s in spec:
            off = 0.0
            name = s
            bits = s.rsplit(" ", 1)
            if len(bits) == 2 and bits[1][:1] in "+-":
                try:
                    off, name = float(bits[1]), bits[0]
                except ValueError:
                    pass
            for z, v in self.zones.items():
                if v.get("name", "").strip().lower() == name.strip().lower():
                    out[z] = off
        return out

    def indoor(self, zs):
        t = [self.zones[z]["measuredTemp"] for z in zs if self.zones.get(z, {}).get("measuredTemp")]
        return sum(t) / len(t) if t else None

    # ---------- changing / undoing ----------
    @staticmethod
    def snap(info):
        return {k: info.get(k) for k in ("state", "mode", "setTemp")}

    def zsnap(self, ids):
        return {z: {"state": self.zones[z].get("state"), "setTemp": self.zones[z].get("setTemp")}
                for z in ids if z in self.zones}

    def changed_by_hand(self):
        if self.test or not self.set or not self.info:
            return False
        cur = self.snap(self.info)
        return any(cur[k] != v for k, v in self.set.items() if v is not None)

    def apply(self, ctx, rule, change, why, zones=None):
        if self.did is None:
            self.before = self.snap(self.info)
            self.zbefore = self.zsnap(zones or {})
        elif zones:
            for z, v in self.zsnap(zones).items():
                (self.zbefore or {}).setdefault(z, v)
        cur = {**self.snap(self.info), **(self.set or {})}            # what it is (or what we've already set)
        change = {k: v for k, v in change.items() if cur.get(k) != v}
        zones = {z: {k: v for k, v in zc.items() if self.zcur(z).get(k) != v} for z, zc in (zones or {}).items()}
        zones = {z: zc for z, zc in zones.items() if zc}
        self.send(ctx, change, why, zones)
        self.did, self.set = rule, {**cur, **change}
        for z, zc in zones.items():
            self.zset.setdefault(z, {}).update(zc)

    def zcur(self, z):
        return {**(self.zones.get(z) or {}), **self.zset.get(z, {})}

    def undo(self, ctx, why):
        """Put back what we changed (only the keys we touched)."""
        if self.before and self.set:
            back = {k: self.before[k] for k in self.set if self.before.get(k) != self.set.get(k)}
            zback = {z: {k: v[k] for k in v if self.zcur(z).get(k) != v[k]} for z, v in (self.zbefore or {}).items()}
            zback = {z: v for z, v in zback.items() if v}
            if back or zback:
                self.send(ctx, back, why, zback)
        if self.did == "solar":
            self.stopped = time.time()
        self.did = self.before = self.zbefore = self.set = None
        self.zset, self.eased, self.bad_since = {}, False, None

    # ---------- learning ----------
    def learnt(self, ctx):
        d = ctx.data
        d.setdefault("base", {})      # hour "00".."23" -> house W without the aircon
        d.setdefault("ac", {})        # "cool:30" (mode : outside temp, 5° bands) -> aircon W
        d.setdefault("kwp", {})       # hour -> panel W per W/m² of clear-sky sunshine (fallback)
        d.setdefault("kwp_sun", {})   # sun position "bearing:height" -> same, captures seasonal shading
        d.setdefault("tbias", {})     # forecast top / low vs observed: learned local correction °C
        return d

    def kwp_at(self, ctx, t, default=None):
        """Panels' clear-sky output for the hour starting t: by sun position if seen, else by clock hour."""
        d = self.learnt(ctx)
        k = d["kwp_sun"].get(sun_key(t, self.wx.where[0], self.wx.where[1])) if self.wx.where else None
        if k is None:
            k = d["kwp"].get(t.strftime("%H"))
        if k is None and d["kwp"]:
            k = statistics.median(d["kwp"].values()) if default is None else default
        return k if k is not None else default

    def relearn(self, ctx):
        """Start the house and panel profiles from the logged history (last 14 days)."""
        c, d = ctx.config, self.learnt(ctx)
        now = time.time()
        rows = ctx.power(now - 14 * 86400, now, 3600)
        by_h = {}
        for r in rows:
            if r["load"] is not None:
                by_h.setdefault(datetime.fromtimestamp(r["t"]).strftime("%H"), []).append(r["load"])
        d["base"] = {h: statistics.median(v) for h, v in by_h.items() if len(v) >= 3}
        ratios, by_sun = {}, {}
        for r in rows:
            t = datetime.fromtimestamp(r["t"])
            g = self.wx.clear(t)
            if g >= 150 and r["pv"] and not self.curtailed(r):
                ratios.setdefault(t.strftime("%H"), []).append(r["pv"] / g)
                by_sun.setdefault(sun_key(t, *self.wx.where[:2]), []).append(r["pv"] / g)
        # clear days sit at the top of the spread (cloud only ever pulls it down)
        d["kwp"] = {h: sorted(v)[int(len(v) * 0.85)] for h, v in ratios.items() if len(v) >= 3}
        d["kwp_sun"] = {s: sorted(v)[int(len(v) * 0.85)] for s, v in by_sun.items() if s and len(v) >= 3}
        d["learned_at"], d["v"] = now, 3
        ctx.save_data()
        ctx.log("Learned from history", f"House use for {len(d['base'])} hours of the day; panel output for "
                                        f"{len(d['kwp'])} hours and {len(d['kwp_sun'])} sun positions")

    @staticmethod
    def curtailed(row):
        """Battery full and hardly exporting: the inverter was holding the panels back, not a fair sample."""
        return (row["soc"] or 0) >= 98 and (row["grid"] or 0) < 300

    def learn_tick(self, ctx, r, now):
        """Each tick: update the house-without-aircon profile, or the aircon's own draw.
        An inverter aircon's draw swings (hard pull-down, then it throttles back), so each run's draw is
        averaged over the whole run: load - the house load in the 10 minutes before it came on. Finished
        runs of 15 min+ are blended into the learned figure for that mode and outside temperature."""
        d = self.learnt(ctx)
        self.uses = self.use_text(d, float(ctx.config["ac_watts"]))
        h = now.strftime("%H")
        on = self.info.get("state") == "on"
        t = time.time()
        if not on:
            self.end_run(d)
            self.pre = [x for x in self.pre if t - x[0] <= 600] + [(t, r["load"])]
        elif self.ac_base is None and not self.run:
            loads = sorted(x[1] for x in self.pre if t - x[0] <= 900)
            out = self.outside(now)
            base = loads[len(loads) // 2] if len(loads) >= 3 else d["base"].get(h)   # else the learned house load
            if base is not None and out is not None:
                self.ac_base = base
                self.run = {"k": f"{self.info.get('mode')}:{int(out // 5) * 5}", "sum": 0.0, "n": 0, "t0": t}
            else:
                self.run = {"skip": True}      # came on before we saw the house without it: don't learn this run
            self.pre = []
        if not on and self.off_since and t - self.off_since > 900:
            b = d["base"].get(h)
            d["base"][h] = r["load"] if b is None else b + (r["load"] - b) * 0.02
        elif on and self.run and not self.run.get("skip"):
            if t - self.run["t0"] < 3 * 3600:      # longer runs: the house baseline has probably moved
                self.run["sum"] += max(0, r["load"] - self.ac_base)
                self.run["n"] += 1
                self.run["t1"] = t
        # once a day: the panels' output per hour against the forecast sunshine
        today = now.strftime("%Y-%m-%d")
        if now.hour >= 21 and self.learned_day != today and self.wx.where:
            self.learned_day = today
            a = datetime(now.year, now.month, now.day).timestamp()
            d.setdefault("cloud", {})
            for row in ctx.power(a, a + 86400, 3600):
                t = datetime.fromtimestamp(row["t"])
                g, ic = self.wx.clear(t), self.wx.icon(t)
                if g < 150 or not row["pv"] or self.curtailed(row) or not ic:
                    continue
                hh, ratio = t.strftime("%H"), row["pv"] / g
                sk = sun_key(t, *self.wx.where[:2])
                if ic in SUNNY:                    # the panels' clear-sky output: by hour and by sun position
                    for tbl, key in ((d["kwp"], hh), (d["kwp_sun"], sk)):
                        if key:
                            k0 = tbl.get(key)
                            tbl[key] = ratio if k0 is None else k0 + (ratio - k0) * (0.2 if ratio > k0 * 0.8 else 0.05)
                k = self.kwp_at(ctx, t)
                if k:                              # how much this kind of cloud really cuts your solar
                    f = max(0.02, min(1.1, ratio / k))
                    cf = d["cloud"].get(ic, CLOUD.get(ic, 0.6))
                    d["cloud"][ic] = cf + (f - cf) * 0.1
        ctx.save_data()

    def outside(self, now):
        return self.bom.temp_now()

    # ---------- forecast vs actual, so you can see how good it is ----------
    def pv_forecast_w(self, ctx, t):
        k = self.kwp_at(ctx, t)
        g = self.wx.at(t, "gti")
        return None if k is None or g is None else round(g * k)

    def track(self, ctx, r, now):
        """Record, per day: hourly solar forecast (first made and latest before the hour) and actual,
        predicted battery-full time (each hour) and actual, forecast top / low and what was observed."""
        if not self.wx.where:
            return
        d = self.learnt(ctx)
        tr = d.setdefault("track", {})
        day = now.strftime("%Y-%m-%d")
        T = tr.setdefault(day, {"fc": {}, "full_pred": [], "full": None, "top_fc": None, "low_fc": None,
                                "obs_max": None, "obs_min": None, "since": now.strftime("%H:%M")})
        out = self.bom.now[0] if self.bom.now else None
        if out is not None:
            if 6 <= now.hour < 21:
                T["obs_max"] = out if T["obs_max"] is None else max(T["obs_max"], out)
            if now.hour < 9:          # the night before this date (the forecast min is for the early morning)
                T["obs_min"] = out if T["obs_min"] is None else min(T["obs_min"], out)
        if T["full"] is None and r["soc"] >= 99.5:
            T["full"] = now.strftime("%H:%M")
        hk = now.strftime("%Y-%m-%dT%H")
        if hk == self.track_hour:
            return
        self.track_hour = hk
        T["top_fc"] = T["top_fc"] if T["top_fc"] is not None else self.bom.top.get(day)
        T["low_fc"] = T["low_fc"] if T["low_fc"] is not None else self.bom.low.get(day)
        base = now.replace(minute=0, second=0, microsecond=0)
        for i in range(24):
            t = base + timedelta(hours=i)
            if t.strftime("%Y-%m-%d") != day:
                break
            w = self.pv_forecast_w(ctx, t)
            if w is None:
                continue
            f = T["fc"].setdefault(t.strftime("%H"), {"first": w, "icon_first": self.wx.icon(t)})
            f["last"], f["icon"] = w, self.wx.icon(t)
        if T["full"] is None and r["soc"] < 99.5:
            fc = self.forecast(ctx, r, now, "cool", "00:00")      # no aircon
            if fc:
                T["full_pred"].append([now.strftime("%H:%M"), fc["full_no_ac"].strftime("%H:%M") if fc["full_no_ac"] else None])
        for k in sorted(tr)[:-60]:
            del tr[k]
        ctx.save_data()
        if now.hour >= 21 and self.checked_day != day:
            self.checked_day = day
            self.learn_temps(ctx, T)
            ctx.log("Forecast check", self.check_text(ctx, now))

    def learn_temps(self, ctx, T):
        """How far the forecast top / low runs from what's observed here: a slow running correction."""
        b = self.learnt(ctx)["tbias"]
        since = T.get("since", "99:99")
        if T["top_fc"] is not None and T["obs_max"] is not None and since <= "10:00":
            e = T["obs_max"] - T["top_fc"]
            b["top"] = e if b.get("top") is None else b["top"] + (e - b["top"]) * 0.15
            b["top_n"] = b.get("top_n", 0) + 1
        if T["low_fc"] is not None and T["obs_min"] is not None and since <= "04:00":
            e = T["obs_min"] - T["low_fc"]
            b["low"] = e if b.get("low") is None else b["low"] + (e - b["low"]) * 0.15
            b["low_n"] = b.get("low_n", 0) + 1
        ctx.save_data()

    def check_text(self, ctx, now):
        d = self.learnt(ctx)
        day = now.strftime("%Y-%m-%d")
        T = (d.get("track") or {}).get(day)
        if not T:
            return "nothing recorded yet today"
        a = now.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
        act = {datetime.fromtimestamp(x["t"]).strftime("%H"): x["pv"] or 0 for x in ctx.power(a, now.timestamp(), 3600)}
        done = [h for h in T["fc"] if h < now.strftime("%H") and h in act]
        for h in done:
            T["fc"][h]["actual"] = round(act[h])
        ctx.save_data()
        bits = []
        if done:
            first = sum(T["fc"][h]["first"] for h in done) / 1000
            last = sum(T["fc"][h]["last"] for h in done) / 1000
            real = sum(act[h] for h in done) / 1000
            pct = lambda f: f"{(f - real) / real * 100:+.0f}%" if real > 0.5 else ""
            bits.append(f"Solar {done[0]}:00–{int(done[-1]) + 1:02d}:00: {real:.1f} kWh actual, "
                        f"{first:.1f} kWh first forecast ({pct(first)}), {last:.1f} kWh hour-ahead forecast ({pct(last)})")
        if T["full_pred"]:
            p0 = T["full_pred"][0]
            bits.append(f"Battery full: forecast {p0[1] or 'not today'} (made at {p0[0]}), actual {T['full'] or 'not yet'}")
        elif T["full"]:
            bits.append(f"Battery full at {T['full']}")
        if T["top_fc"] is not None and T["obs_max"] is not None:
            bits.append(f"Top: forecast {T['top_fc']:g}°, measured {T['obs_max']:g}°")
        if T["low_fc"] is not None and T["obs_min"] is not None:
            bits.append(f"Overnight low: forecast {T['low_fc']:g}°, measured {T['obs_min']:g}°")
        return " · ".join(bits) or "Nothing to compare yet."

    @staticmethod
    def use_text(d, rated):
        """Average aircon use per mode from finished runs, for the device card."""
        out = []
        for mode, word in (("cool", "Cooling"), ("heat", "Heating")):
            ks = [k for k in d["ac"] if k.startswith(mode + ":") and d.get("ac_n", {}).get(k)]
            n = sum(d["ac_n"][k] for k in ks)
            if n:
                avg = sum(d["ac"][k] * d["ac_n"][k] for k in ks) / n / 1000
                out.append(f"{word} use {avg:.1f} kWh/h ({n} run{'s' if n > 1 else ''})")
            else:
                out.append(f"{word} use not measured yet")
        return " · ".join(out)

    def end_run(self, d):
        """The aircon went off: fold this run's average draw into what's learned."""
        run, self.run, self.ac_base = self.run, None, None
        if not run or run.get("skip") or not run["n"] or run.get("t1", 0) - run["t0"] < 900:
            return
        avg = run["sum"] / run["n"]
        a = d["ac"].get(run["k"])
        d["ac"][run["k"]] = round(avg if a is None else a + (avg - a) * 0.3, 1)
        d.setdefault("ac_n", {})[run["k"]] = d.get("ac_n", {}).get(run["k"], 0) + 1

    def ac_draw(self, ctx, mode, out):
        d = self.learnt(ctx)
        if out is not None:
            for band in (0, -5, 5):
                v = d["ac"].get(f"{mode}:{int(out // 5) * 5 + band}")
                if v:
                    return v
        return float(ctx.config["ac_watts"])

    # ---------- forecast: does the battery still fill by sundown with the aircon on? ----------
    def forecast(self, ctx, r, now, mode, run_until):
        c, s, d = ctx.config, ctx.settings, self.learnt(ctx)
        kwp_all = list(d["kwp"].values())
        kwp_def = statistics.median(kwp_all) if kwp_all else None
        if kwp_def is None:
            return None
        # how far off the forecast has been over the last 2 hours (cloud the forecast didn't see)
        bias = 1.0
        rows = ctx.power(time.time() - 7200, time.time(), 3600)
        fc = act = 0
        for row in rows:
            t = datetime.fromtimestamp(row["t"])
            g = self.wx.at(t, "gti") or 0
            fc += g * self.kwp_at(ctx, t, kwp_def)
            act += row["pv"] or 0
        if fc > 600:
            bias = max(0.3, min(1.3, act / fc))
        cap = float(s["battery_kwh"])
        kwh = cap * r["soc"] / 100
        need = cap - kwh
        draw = self.ac_draw(ctx, mode, self.outside(now))
        sim = {"no_ac": kwh, "ac": kwh}
        full = {"no_ac": None, "ac": None}
        margin, reached = float(c["margin_kwh"]), r["soc"] >= 99
        t = now
        pv_rem = base_rem = ac_rem = 0.0
        while True:
            nxt = min(t.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1), now + timedelta(hours=24))
            frac = (nxt - t).total_seconds() / 3600
            g = self.wx.at(t, "gti") or 0
            if g < 20 and t.hour >= 12:
                break                          # sundown
            pv = g * self.kwp_at(ctx, t, kwp_def) * bias / 1000 * frac
            base = (d["base"].get(t.strftime("%H")) or r["load"]) / 1000 * frac
            ac = draw / 1000 * frac if t.strftime("%H:%M") < run_until else 0
            pv_rem, base_rem, ac_rem = pv_rem + pv, base_rem + base, ac_rem + ac
            for k, use in (("no_ac", base), ("ac", base + ac)):
                gain = max(0.0, pv - use) * 0.95 - max(0.0, use - pv)
                sim[k] = min(cap + margin, sim[k] + gain)     # count past full, up to the margin
                if full[k] is None and sim[k] >= cap - 0.05:
                    full[k] = nxt
                if k == "ac" and sim[k] >= cap + margin - 0.05:
                    reached = True
            t = nxt
            if t >= now + timedelta(hours=24):
                break
        spare = pv_rem * 0.95 - base_rem - ac_rem - need
        return {"pv": pv_rem, "base": base_rem, "ac": ac_rem, "need": need, "spare": spare, "bias": bias,
                "draw": draw, "full_ac": full["ac"], "full_no_ac": full["no_ac"],
                "end_ac": min(cap, sim["ac"]) / cap * 100, "ok": reached}

    # ---------- the solar rule ----------
    # ---------- night drift: how the house warms / cools with the aircon off ----------
    def night_zones(self, c):
        spec = [s.strip().lower() for s in str(c.get("night_zones") or "").split(",") if s.strip()]
        if not spec:
            return list(self.chosen_zones(c))
        return [z for z, v in self.zones.items() if v.get("name", "").strip().lower() in spec]

    def drift_tick(self, ctx, now):
        """Aircon off in the evening -> record inside (night zones) and outside every 10 min until morning or
        the aircon comes back on; then learn the house's rate k (per hour): dT/dt = k (outside - inside)."""
        c, s = ctx.config, ctx.settings
        on = self.info.get("state") == "on"
        inside, outside = self.indoor(self.night_zones(c)), self.outside(now)
        was, self.was_on = self.was_on, on
        dr = self.drift
        if dr is None:
            today = now.strftime("%Y-%m-%d")
            evening = now.hour >= 15 and (was or now.strftime("%H:%M") >= c["solar_to"])
            if not on and evening and inside is not None and self.drift_day != today:
                self.drift_day = today
                self.drift = {"start": time.time(), "t0": inside,
                              "samples": [[time.time(), inside, outside, self.sun_now(now)]]}
            return
        morning = now.hour < 12 and now.strftime("%H:%M") >= s["reserve_until"]
        if on or morning or time.time() - dr["start"] > 18 * 3600:
            self.drift = None
            if on:
                self.drift_day = None          # it can start again when the aircon next goes off
            self.drift_done(ctx, dr, "aircon back on" if on else "morning")
            return
        if inside is not None and outside is not None and time.time() - dr["samples"][-1][0] >= 600:
            dr["samples"].append([time.time(), inside, outside, self.sun_now(now)])

    def sun_now(self, t):
        """Sunshine (kW/m², forecast cloud included) for the hour containing t: how hard the sun heats the house."""
        h = t.replace(minute=0, second=0, microsecond=0)
        g = self.wx.at(h, "gti")
        return (g if g is not None else self.wx.clear(h) * 0.7) / 1000

    def drift_done(self, ctx, dr, why):
        sm = [x for x in dr["samples"] if x[2] is not None]
        if len(sm) < 18:                       # under 3 hours: not enough to learn from
            return
        # dT = k (outside - inside) dt + g sun dt   (least squares: k = how leaky, g = how much sun heats it)
        a11 = a12 = a22 = b1 = b2 = 0.0
        for s1, s2 in zip(sm, sm[1:]):
            dt = (s2[0] - s1[0]) / 3600
            x1 = ((s1[2] + s2[2]) / 2 - (s1[1] + s2[1]) / 2) * dt
            x2 = (s1[3] if len(s1) > 3 else 0) * dt
            dT = s2[1] - s1[1]
            a11, a12, a22 = a11 + x1 * x1, a12 + x1 * x2, a22 + x2 * x2
            b1, b2 = b1 + x1 * dT, b2 + x2 * dT
        if a11 <= 0:
            return
        det = a11 * a22 - a12 * a12
        k, g = b1 / a11, None
        if a22 > 0.05 and det > 1e-9:
            k2, g2 = (b1 * a22 - b2 * a12) / det, (a11 * b2 - a12 * b1) / det
            if g2 >= 0:
                k, g = k2, g2
        d = self.learnt(ctx)
        hours = (sm[-1][0] - sm[0][0]) / 3600
        out_avg = sum(x[2] for x in sm) / len(sm)
        rec = {"date": datetime.fromtimestamp(sm[0][0]).strftime("%Y-%m-%d"),
               "from": datetime.fromtimestamp(sm[0][0]).strftime("%H:%M"),
               "to": datetime.fromtimestamp(sm[-1][0]).strftime("%H:%M"),
               "in_start": round(sm[0][1], 1), "in_end": round(sm[-1][1], 1),
               "in_min": round(min(x[1] for x in sm), 1), "in_max": round(max(x[1] for x in sm), 1),
               "out_avg": round(out_avg, 1), "k": round(k, 4), "g": None if g is None else round(g, 3),
               "end": why, "samples": [[round(x[0]), x[1], x[2], round(x[3], 3) if len(x) > 3 else 0] for x in sm]}
        d.setdefault("nights", []).append(rec)
        d["nights"] = d["nights"][-90:]
        for old in d["nights"][:-30]:          # keep the 10-minute detail for the last 30 nights
            old.pop("samples", None)
        ok = 0.005 < k < 1.0                   # ignore nonsense (e.g. windows open, sensors odd)
        if ok:
            d["k"] = k if d.get("k") is None else d["k"] + (k - d["k"]) * 0.3
            d["k_n"] = d.get("k_n", 0) + 1
            if g is not None and g < 10:
                d["g"] = g if d.get("g") is None else d["g"] + (g - d["g"]) * 0.3
        ctx.save_data()
        ctx.log("Overnight temperature", f"House {rec['in_start']}° at {rec['from']}, {rec['in_end']}° at {rec['to']} "
                                         f"(range {rec['in_min']}–{rec['in_max']}°, outside average {out_avg:.1f}°)"
                                         + ("" if ok else ". Not used for learning: the readings were unusual, "
                                                          "for example a window left open."))

    def night_sim(self, ctx, t0, start, end):
        """Inside temperature from start (aircon off at t0) to end with the aircon off. -> (avg, low, high)."""
        d = self.learnt(ctx)
        k, g, T, t = d["k"], d.get("g") or 0.0, t0, start
        vals = []
        while t < end:
            out = self.wx.at(t.replace(minute=0, second=0, microsecond=0), "temp")
            if out is None:
                break
            sun = self.sun_now(t)
            for _ in range(6):                 # 10-minute steps
                T += (k * (out - T) + g * sun) / 6
                vals.append(T)
            t += timedelta(hours=1)
        if not vals:
            return None
        return sum(vals) / len(vals), min(vals), max(vals)

    def night_plan(self, ctx, now):
        """Aircon setting to leave the house at, so the night averages mid-band. None until learned."""
        c, s, d = ctx.config, ctx.settings, self.learnt(ctx)
        if d.get("k_n", 0) < 3:
            return None
        day = now.replace(hour=0, minute=0, second=0, microsecond=0)
        hh, mm = map(int, c["solar_to"].split(":"))
        rh, rm = map(int, s["reserve_until"].split(":"))
        start, end = day.replace(hour=hh, minute=mm), day + timedelta(days=1, hours=rh, minutes=rm)
        if not self.night_sim(ctx, 20.0, start, end):
            return None
        lo, hi = float(c["night_min"]), float(c["night_max"])

        def solve(ok):                         # lowest t0 for which ok(t0) holds (ok is monotonic)
            a, b = -40.0, 40.0
            for _ in range(25):
                m = (a + b) / 2
                if ok(m):
                    b = m
                else:
                    a = m
            return b
        heat_t0 = solve(lambda t0: self.night_sim(ctx, t0, start, end)[1] >= lo)       # night low >= min
        cool_t0 = -solve(lambda t0: self.night_sim(ctx, -t0, start, end)[2] <= hi)     # night high <= max
        inside = self.indoor(self.night_zones(c))
        free = self.night_sim(ctx, inside, start, end) if inside is not None else None
        return {"heat_t0": heat_t0, "cool_t0": cool_t0, "free": free, "lo": lo, "hi": hi}

    def solar_target(self, ctx, now):
        """(mode, temp, why) the weather calls for today, or (None, None, why)."""
        c = ctx.config
        day = now.replace(hour=0, minute=0, second=0, microsecond=0)
        today, tomorrow = day.strftime("%Y-%m-%d"), (day + timedelta(days=1)).strftime("%Y-%m-%d")
        top, low = self.bom.top.get(today), self.bom.low.get(tomorrow)
        src = "Forecast"
        tb = self.learnt(ctx)["tbias"]
        if top is not None and tb.get("top_n", 0) >= 5:     # after 5 days: correct for how the forecast runs here
            top += tb["top"]
            src = "Corrected forecast"
        if low is not None and tb.get("low_n", 0) >= 5:
            low += tb["low"]
        if not self.wx.hours:
            return None, None, "Waiting for the weather forecast."
        top = top if top is not None else max(self.wx.temps(day + timedelta(hours=6), day + timedelta(hours=21)) or [0])
        low = low if low is not None else min(self.wx.temps(day + timedelta(hours=20), day + timedelta(hours=32)) or [99])
        np_ = self.night_plan(ctx, now)
        if np_:
            # learned: set the house where it needs to be at sundown so the night stays in range
            free, lo, hi = np_["free"], np_["lo"], np_["hi"]
            hot_day, cold_day = top >= c["cool_outside"], top <= c["heat_outside"]
            night_hot = free and free[2] > hi + 0.5
            night_cold = free and free[1] < lo - 0.5
            tail = f". Without the aircon the house would range {free[1]:.1f}–{free[2]:.1f}° overnight" if free else ""
            if cold_day or (night_cold and not hot_day):
                t0 = np_["heat_t0"]
                t = min(float(c["warmest"]), max(float(c["heat_temp"]), t0))
                return "heat", round(t * 2) / 2, (f"{src}: top {top:.0f}°, low {low:.0f}°{tail}. It needs to be "
                                                  f"{t0:.1f}° at sundown to stay above {lo:g}°"
                                                  + (f", so heating to the {t:g}° limit" if t < t0 else ""))
            if hot_day or night_hot:
                t0 = np_["cool_t0"]
                t = max(float(c["coolest"]), min(float(c["cool_temp"]), t0))
                return "cool", round(t * 2) / 2, (f"{src}: top {top:.0f}°, low {low:.0f}°{tail}. It needs to be "
                                                  f"{t0:.1f}° at sundown to stay under {hi:g}°"
                                                  + (f", so cooling to the {t:g}° limit" if t > t0 else ""))
            return self.inside_need(c, f"{src}: top {top:.0f}°, low {low:.0f}°{tail}")
        if top >= c["cool_outside"]:
            t, why = float(c["cool_temp"]), f"{src}: top {top:.0f}°"
            if low >= c["hot_night"]:
                t, why = t - c["precool"], why + f". Hot night ahead (low {low:.0f}°), so cooling further"
            elif low <= c["hot_night"] - 6:
                t, why = t + 1, why + f". Cool night ahead (low {low:.0f}°), so cooling less"
            return "cool", max(16.0, min(30.0, t)), why
        if top <= c["heat_outside"]:
            t, why = float(c["heat_temp"]), f"{src}: top {top:.0f}°"
            if low <= c["cold_night"]:
                t, why = t + c["precool"], why + f". Cold night ahead (low {low:.0f}°), so heating further"
            elif low >= c["cold_night"] + 6:
                t, why = t - 1, why + f". Mild night ahead (low {low:.0f}°), so heating less"
            return "heat", max(10.0, min(30.0, t)), why
        return self.inside_need(c, f"{src}: top {top:.0f}°, low {low:.0f}°")

    def weather_holds(self, c, mode, inside, now, hours=0):
        """Why not to start the aircon yet, or None: the house is inside the comfort range and the outside air is on the
        right side of it (cooling: outside cooler than inside; heating: outside warmer), now and for the next `hours`."""
        out = self.outside(now)
        if inside is None or out is None:
            return None
        temps = [out] + (self.wx.temps(now, now + timedelta(hours=hours)) if hours else [])
        lo, hi = float(c["night_min"]), float(c["night_max"])
        tol, gap = (1.5, 1.0) if hours else (0.0, 0.0)     # an evening top-up also waits when only just out of range
        if mode == "cool" and inside <= hi + tol and max(temps) < inside - gap:
            return f"House at {inside:.1f}° and outside {out:.1f}°, cooler: no cooling needed yet"
        if mode == "heat" and inside >= lo - tol and min(temps) > inside + gap:
            return f"House at {inside:.1f}° and outside {out:.1f}°, warmer: no heating needed yet"
        return None

    def inside_need(self, c, fc):
        """The forecast doesn't call for the aircon: still cool / heat if it is warm / cold inside."""
        inside = self.indoor(self.chosen_zones(c))
        if inside is not None and inside > float(c["cool_temp"]) + 1:
            return "cool", float(c["cool_temp"]), f"Inside is {inside:.1f}°, above the {c['cool_temp']:g}° cooling setpoint ({fc})"
        if inside is not None and inside < float(c["heat_temp"]) - 1:
            return "heat", float(c["heat_temp"]), f"Inside is {inside:.1f}°, below the {c['heat_temp']:g}° heating setpoint ({fc})"
        return None, None, f"No aircon needed. {fc}" + (f". Inside {inside:.1f}°" if inside is not None else "")

    def battery_spare(self, ctx, r, now):
        """kWh the battery can give the aircon tonight: above min SoC, less anything still to be exported before
        morning, after the house's usual use until morning (learned profile) and the margin."""
        c, s, d = ctx.config, ctx.settings, self.learnt(ctx)
        cap = float(s["battery_kwh"])
        above = cap * (r["soc"] - float(s["floor_soc"])) / 100
        rh, rm = map(int, s["reserve_until"].split(":"))
        end = (now + timedelta(days=1) if now.hour >= 12 else now).replace(hour=rh, minute=rm, second=0, microsecond=0)
        wh, wm = map(int, s["window_start"].split(":"))
        ws = now.replace(hour=wh, minute=wm, second=0, microsecond=0)
        ws = ws if ws > now or ctx.in_window() else ws + timedelta(days=1)
        if s.get("control_enabled") and s.get("export_enabled", True) and ws < end:
            above -= cap * max(0.0, r["soc"] - ctx.stop_soc) / 100     # it will be exported first
        t, house = now, 0.0
        while t < end:
            nxt = min(t.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1), end)
            house += (d["base"].get(t.strftime("%H")) or r["load"]) / 1000 * (nxt - t).total_seconds() / 3600
            t = nxt
        return above - house - float(c["margin_kwh"]), house

    def night_battery(self, ctx, r, now):
        """Overnight: kWh above min SoC after the house's learned load until morning and the spare,
        plus the hours left. Below zero the house alone would reach the grid."""
        c, s, d = ctx.config, ctx.settings, self.learnt(ctx)
        cap = float(s["battery_kwh"])
        above = cap * (r["soc"] - float(s["floor_soc"])) / 100
        rh, rm = map(int, s["reserve_until"].split(":"))
        end = (now + timedelta(days=1) if now.hour >= 12 else now).replace(hour=rh, minute=rm, second=0, microsecond=0)
        t, house = now, 0.0
        while t < end:
            nxt = min(t.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1), end)
            house += (d["base"].get(t.strftime("%H")) or 400) / 1000 * (nxt - t).total_seconds() / 3600
            t = nxt
        return above - house - float(c.get("night_keep", 1)), house, (end - now).total_seconds() / 3600

    def night_short(self, ctx, r, now):
        """True if the aircon, running as it is, would take the battery to min SoC before morning.
        It only counts the hours the forecast says it is needed: cooling while outside is within 2° of the
        setpoint or above it, heating while outside is 2° or more below it. Unknown hours count as needed."""
        mode = self.info.get("mode")
        mode = mode if mode in ("heat", "cool") else "heat"
        sp = self.info.get("setTemp")
        spare, house, hours = self.night_battery(ctx, r, now)
        draw = self.ac_draw(ctx, mode, self.outside(now)) / 1000
        end, t, need, until = now + timedelta(hours=hours), now, 0.0, None
        while t < end:
            nxt = min(t.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1), end)
            out = self.wx.at(t, "temp")
            if out is None or sp is None or (out >= sp - 2 if mode == "cool" else out <= sp - 2):
                e = draw * (nxt - t).total_seconds() / 3600
                if until is None and spare < need + e:
                    until = t + timedelta(hours=max(0.0, spare - need) / draw) if draw else t
                need += e
            t = nxt
        self.night_info = {"spare": spare, "house": house, "hours": hours, "draw": draw, "need": need, "until": until}
        return spare < need

    def comfortable(self, ctx, now):
        """Overnight: the house is at the setpoint and outside stays on the right side of it for the next 3 h
        (cooler when cooling, warmer when heating), so the aircon can go off. Returns the reason, or None."""
        c, i = ctx.config, self.info
        if not c.get("comfort_off", True) or i.get("state") != "on" or i.get("mode") not in ("cool", "heat"):
            return None
        inside, sp, out = self.indoor(self.night_zones(c)), i.get("setTemp"), self.outside(now)
        if inside is None or sp is None or out is None:
            return None
        ahead = self.bom.temps(now, now + timedelta(hours=3)) or [out]
        if i["mode"] == "cool" and inside <= sp + 0.3 and max([out] + ahead) <= inside - 1:
            return f"House at {inside:.1f}° (set {sp:g}°), outside {out:.1f}° and staying cooler."
        if i["mode"] == "heat" and inside >= sp - 0.3 and min([out] + ahead) >= inside + 1:
            return f"House at {inside:.1f}° (set {sp:g}°), outside {out:.1f}° and staying warmer."
        return None

    def night_rule(self, ctx, r, now):
        """Overnight: off once the house is comfortable and will stay so; battery protection: lower the setpoint
        when the aircon can't run till morning on the battery, turn it off when the battery only covers the house."""
        if self.info.get("state") != "on":
            return
        c = ctx.config
        why = self.comfortable(ctx, now)
        if why:
            self.apply(ctx, "night", {"state": "off"}, why + " Aircon turned off. Turn it back on to override until morning.")
            self.before = None             # don't turn it back on in the morning
            self.cut_at = time.time()
            return
        if not c["night_on"]:
            return
        short = self.night_short(ctx, r, now)
        n = self.night_info
        until = ctx.settings["reserve_until"]
        if not short:
            why = f"Battery covers the aircon and house until {until}."
        else:
            why = f"Battery covers the aircon until {n['until']:%H:%M}."
        self.plan = {"mode": None, "why": why}
        if n["spare"] <= 0:
            self.apply(ctx, "night", {"state": "off"},
                       f"Battery at {r['soc']:.0f}% only covers the house until {until} ({n['house']:.1f} kWh). "
                       f"Turned the aircon off to avoid grid import. Turn it back on to override until morning.")
            self.before = None             # don't turn it back on in the morning
            self.cut_at = time.time()
            return
        mode, sp = self.info.get("mode"), self.info.get("setTemp")
        old = (self.before or {}).get("setTemp")
        if self.did == "night" and old is not None and old != sp and n["spare"] >= n["need"] * 1.2 + n["draw"]:
            self.apply(ctx, "night", {"setTemp": old},
                       f"Battery covers the aircon and house until {until}. Setpoint back to {old:g}°.")
            self.did, self.before, self.set = None, None, None
            return
        if not short:
            return
        target = float(c["night_min"]) if mode == "heat" else float(c["night_max"]) if mode == "cool" else None
        if target is None or sp is None or (self.set or {}).get("setTemp") == target:
            return
        if (mode == "heat" and sp > target) or (mode == "cool" and sp < target):
            self.apply(ctx, "night", {"setTemp": target},
                       f"Battery covers the aircon until {n['until']:%H:%M}. "
                       f"Setpoint {'raised' if mode == 'cool' else 'lowered'} to {target:g}° to extend run time.")

    def topup_rule(self, ctx, r, now, window):
        """Evening: the house has drifted out of the night range -> a short run from the battery, if it can
        afford it. True while running."""
        c = ctx.config
        hm = now.strftime("%H:%M")
        self.topup_plan = None
        if not c["topup_on"] or window or not (c["solar_to"] <= hm < c["topup_until"]):
            return False
        inside = self.indoor(self.night_zones(c))
        if inside is None:
            return False
        lo, hi = float(c["night_min"]), float(c["night_max"])
        running = self.did == "topup"
        mode = (self.set or {}).get("mode") if running else ("heat" if inside < lo - 0.3 else "cool" if inside > hi + 0.5 else None)
        if not mode:
            return False
        hold = None if running else self.weather_holds(c, mode, inside, now, 3)
        if hold:                                  # it will settle by itself: outside stays on the right side for 3 h
            self.topup_plan = {"why": f"No evening top-up needed. {hold}"}
            return False
        spare, house = self.battery_spare(ctx, r, now)
        draw = self.ac_draw(ctx, mode, self.outside(now))
        mins = max(0.0, min(float(c["topup_max"]), spare / (draw / 1000) * 60))
        self.topup_plan = {"mode": mode, "spare": spare, "draw": draw, "mins": mins, "house": house}
        if running:
            done = inside >= lo + 1.5 if mode == "heat" else inside <= hi - 1
            if done or time.time() >= self.topup_end or spare < 0:
                why = (f"the house is back to {inside:.1f}°" if done else "the battery allowance is used"
                       if spare < 0 else "the run time is up")
                self.undo(ctx, f"Evening top-up finished: {why}.")
                return False
            return True
        if time.time() - self.stopped < c["min_off"] * 60:
            return False
        if mins < 15:
            self.topup_plan["why"] = (f"Evening top-up not possible: the battery can't spare enough after the house's "
                                      f"{house:.1f} kWh overnight")
            return False
        temp = float(c["warmest"]) if mode == "heat" else float(c["coolest"])
        zones = {z: {"setTemp": temp} for z in self.night_zones(c)}
        for z in zones:
            if self.zones[z].get("state") != "open":
                zones[z]["state"] = "open"
        self.apply(ctx, "topup", {"state": "on", "mode": mode, "setTemp": temp},
                   f"House at {inside:.1f}°, outside the overnight range of {lo:g}–{hi:g}°. The battery can spare "
                   f"{spare:.1f} kWh: {'heating' if mode == 'heat' else 'cooling'} for up to {mins:.0f} minutes "
                   f"(about {draw / 1000:.1f} kW).", zones)
        self.topup_end = time.time() + mins * 60
        return True

    def solar_rule(self, ctx, r, now, window):
        """True if the solar rule wants the aircon running (and has set it), else False."""
        c = ctx.config
        hm = now.strftime("%H:%M")
        self.plan = None
        if not c["solar_on"] or window or not (c["solar_from"] <= hm < c["solar_to"]):
            return False
        mode, temp, why = self.solar_target(ctx, now)
        zs = self.chosen_zones(c)
        inside = self.indoor(zs)
        plan = self.plan = {"mode": mode, "temp": temp, "why": why, "inside": inside}
        if not mode:
            return False
        running = self.did == "solar"
        # is it actually hot / cold inside?
        if not running and inside is not None and (mode == "cool" and inside <= temp + 0.5 or
                                                   mode == "heat" and inside >= temp - 0.5):
            plan["why"] += f". Inside is already {inside:.1f}°"
            return False
        hold = None if running else self.weather_holds(c, mode, inside, now)
        if hold:                                  # cool house, cooler outside: don't pre-cool in the cold of the morning
            plan["mode"], plan["why"] = None, hold
            return False
        fc = self.forecast(ctx, r, now, mode, c["solar_to"]) if c["smart"] else None
        plan["fc"] = fc
        deficit = max(0, -r["grid"]) + max(0, -r["bat"])

        if running:
            # solar dipped: allow the aircon to ramp down, then ease, then off
            smart_ok = fc is None or fc["ok"] or r["soc"] >= 99
            if deficit > c["cut_import"] or (c["smart"] and fc is not None and not smart_ok and r["grid"] < 200):
                self.bad_since = self.bad_since or time.time()
                if time.time() - self.bad_since >= c["grace"] * 60:
                    if not self.eased:
                        ease = 2 if mode == "cool" else -2
                        new = max(10, min(30, (self.set or {}).get("setTemp", temp) + ease))
                        self.apply(ctx, "solar", {"setTemp": new},
                                   (f"Solar dropped: the house drew {deficit:.0f} W from the grid and battery for "
                                    f"{c['grace']:g} minutes. Easing the aircon off.") if deficit > c["cut_import"] else
                                   "The battery would not be full by sundown with the aircon running. Easing the aircon off.",
                                   {z: {"setTemp": max(10, min(30, (self.zcur(z).get("setTemp") or temp) + ease))}
                                    for z in zs})
                        self.eased, self.bad_since = True, time.time()
                    else:
                        why_off = (f"Solar still low: the house is drawing {deficit:.0f} W from the grid and battery."
                                   if deficit > c["cut_import"] else
                                   "The battery would not be full by sundown with the aircon running.")
                        self.apply(ctx, "solar", {"state": "off"}, why_off)
                        self.did, self.before, self.zbefore, self.set, self.zset = None, None, None, None, {}
                        self.stopped, self.eased, self.bad_since = time.time(), False, None
                        self.cut_at = self.stopped
                        return False
            else:
                self.bad_since = None
            return True

        # not running: may it start?
        if time.time() - self.stopped < c["min_off"] * 60:
            plan["why"] += f". Waiting {c['min_off']:g} minutes after the last run before starting again"
            return False
        exporting = r["grid"] >= c["start_export"]
        draw = (fc or {}).get("draw") or self.ac_draw(ctx, mode, self.outside(now))
        surplus_now = r["pv"] - (self.learnt(ctx)["base"].get(now.strftime("%H")) or r["load"])
        smart_go = c["smart"] and fc is not None and fc["ok"] and surplus_now >= draw * 0.8
        self.solar_ticks = self.solar_ticks + 1 if (exporting or smart_go) else 0
        if self.solar_ticks < 2:
            return False
        reason = (f"Spare solar: exporting {r['grid'] / 1000:.1f} kW" if exporting else
                  f"The battery is forecast to be full by {fc['full_ac']:%H:%M} with the aircon running")
        zones = {z: {"setTemp": max(10, min(30, temp + off))} for z, off in zs.items()}
        if c["close_others"]:
            for z, v in self.zones.items():
                if z not in zs and v.get("state") == "open":
                    zones[z] = {"state": "close"}
        for z in zs:
            if self.zones[z].get("state") != "open":
                zones[z] = {**zones[z], "state": "open"}
        self.apply(ctx, "solar", {"state": "on", "mode": mode, "setTemp": temp}, f"{reason}. {why}.", zones)
        self.started, self.eased, self.bad_since = time.time(), False, None
        return True

    # ---------- each minute ----------
    def tick(self, ctx):
        try:
            self._tick(ctx)
        finally:
            self.save_run(ctx)

    def _tick(self, ctx):
        c = ctx.config
        self.test = bool(c["test"])
        try:
            info = self.read(ctx)
            self.err = None
        except RuntimeError as e:
            self.err = str(e)
            raise
        except Exception as e:
            self.err = (f"Can't reach the aircon tablet at {c['host']}. Check that it is switched on and on the "
                        f"same Wi-Fi.")
            raise RuntimeError(f"{self.err} ({e})")
        on = info.get("state") == "on"
        self.just_on, self.prev_on = on and self.prev_on is False, on
        if not on:
            self.manual = self.mcut = False
        if on and not self.on_since:
            self.on_since, self.off_since = time.time(), None
        elif not on and not self.off_since:
            self.off_since, self.on_since = time.time(), None
        r = ctx.reading
        if not r:
            return
        now = ctx.now()
        if str(c["lat"]).strip():
            try:
                self.wx.get(c)
                self.wx.err = None
            except RuntimeError as e:
                self.wx.err = str(e)
            except Exception as e:
                print(f"[myplace] weather: {e}", flush=True)
                self.wx.err = "The weather forecast could not be loaded. Sundown will try again shortly."
            self.wx.cloud = {**CLOUD, **self.learnt(ctx).get("cloud", {})}
            d = self.learnt(ctx)
            if (not d.get("learned_at") or d.get("v") != 3) and self.wx.hours:
                self.relearn(ctx)
        self.learn_tick(ctx, r, now)
        self.track(ctx, r, now)
        self.drift_tick(ctx, now)

        # you changed it by hand after we did: leave it alone until that rule ends
        self.scene_check(ctx)
        sc = self.did and self.changed_by_hand() and not on and self.scene_off_now(ctx, now)
        if sc:
            ctx.log(f"Aircon turned off by MyPlace scene “{sc[0]}”",
                    f"The scene's timer turns the aircon off at {self.clock(sc[1])}. Sundown will leave it off until "
                    f"the {RULE_NAMES.get(self.did, self.did)} rule ends. Remove that time from the scene in the "
                    f"MyPlace app so it stops cutting Sundown's runs.", ok=False)
            self.hands_off, self.did, self.before, self.zbefore, self.set, self.zset = self.did, None, None, None, None, {}
        elif self.did and self.changed_by_hand():
            if self.did == "solar" and c.get("watch_manual", True):
                ctx.log("Aircon changed by hand", "Now treated as a manual run: it is cut out if the house draws from the grid "
                        "or battery. Turn it back on after a cut-out to override.")
                self.did, self.before, self.zbefore, self.set, self.zset = None, None, None, None, {}
            else:
                ctx.log("Aircon changed by hand", f"Sundown will leave it alone until the {RULE_NAMES.get(self.did, self.did)} rule ends.")
                self.hands_off, self.did, self.before, self.zbefore, self.set, self.zset = self.did, None, None, None, None, {}

        stop = ctx.stop_soc
        window = ctx.in_window()
        hm = now.strftime("%H:%M")
        night = ((c["night_on"] or c.get("comfort_off", True)) and not window and not self._daytime(ctx, hm)
                 and self.did != "topup"
                 and (self.did == "night" or (self.info.get("state") == "on" and (
                      (c["night_on"] and self.night_short(ctx, r, now)) or self.comfortable(ctx, now)))))
        win = c["win_on"] and window
        if night or win:
            want = "night" if night else "window"
        elif self.hands_off == "solar":
            want = "solar" if (c["solar_on"] and c["solar_from"] <= hm < c["solar_to"]) else None
        elif self.hands_off == "topup":
            want = "topup" if (c["topup_on"] and c["solar_to"] <= hm < c["topup_until"]) else None
        else:
            want = None

        if self.hands_off and self.hands_off != want:
            self.hands_off = None          # the rule you overrode has ended
        if want and want == self.hands_off:
            self.plan = {"mode": None, "why": "Override: Sundown leaves the aircon alone until "
                         + (f"{ctx.settings['reserve_until']}." if want == "night" else f"the {RULE_NAMES.get(want, want)} rule ends.")}
            return

        if not want:
            if self.did and self.did not in ("solar", "topup"):
                self.undo(ctx, f"{self.did} rule ended")
            if self.did is None and self.manual_rule(ctx, r, now, window):
                return
            if self.did != "topup" and self.solar_rule(ctx, r, now, window):
                return
            if self.did == "solar":
                self.undo(ctx, "solar rule ended")
            if self.topup_rule(ctx, r, now, window):
                return
            if self.did == "topup":
                self.undo(ctx, "top-up ended")
            return

        if self.did and self.did != want:
            self.undo(ctx, f"{self.did} rule ended")
            if want == "night":
                self.read(ctx)                    # the undo may have switched it off: the night rule must see that
        if want == "night":
            self.night_rule(ctx, r, now)
            return
        if want == self.did:
            return
        on = self.info.get("state") == "on"
        if want == "window" and on:
            mode = self.info.get("mode")
            if c["win_action"] == "turn off":
                self.apply(ctx, "window", {"state": "off"}, "Export window: forced discharge running.")
            elif mode == "cool" and self.info.get("setTemp", 99) < c["win_cool"]:
                self.apply(ctx, "window", {"setTemp": c["win_cool"]}, "Export window: reducing the aircon.")
            elif mode == "heat" and self.info.get("setTemp", 0) > c["win_heat"]:
                self.apply(ctx, "window", {"setTemp": c["win_heat"]}, "Export window: reducing the aircon.")

    def solar_end(self, ctx, now):
        """End of today's solar period (or midnight if it has already passed)."""
        h, m = map(int, ctx.config["solar_to"].split(":"))
        end = now.replace(hour=h, minute=m, second=0, microsecond=0)
        return (end if end > now else now.replace(hour=23, minute=59, second=59)).timestamp()

    def manual_rule(self, ctx, r, now, window):
        """Aircon switched on by hand (not by Sundown). True if it is on, so the other rules leave it alone.
        In the solar period it is cut out like a solar run; switching it back on after a cut-out overrides."""
        c = ctx.config
        t = time.time()
        if t < self.override_until:          # override: no solar starts or cut-outs, on or off
            self.plan = {"mode": None, "why": f"Override: Sundown leaves the aircon alone until "
                                             f"{datetime.fromtimestamp(self.override_until):%H:%M}."}
            return True
        if self.info.get("state") != "on":
            return False
        if self.just_on:
            self.manual, self.mcut, self.bad_since = True, False, None
            if self.cut_at and datetime.fromtimestamp(self.cut_at).date() == now.date():
                self.override_until = self.solar_end(ctx, now)
                ctx.log("Aircon override", f"Turned back on by hand after a cut-out. Sundown leaves it alone until "
                        f"{datetime.fromtimestamp(self.override_until):%H:%M}.")
        self.manual = True
        if t < self.override_until:
            return True
        hm = now.strftime("%H:%M")
        if not c.get("watch_manual", True) or window or self.mcut or not (c["solar_from"] <= hm < c["solar_to"]):
            self.plan = {"mode": None, "why": "Turned on by hand. Sundown is not controlling it."}
            return True
        deficit = max(0, -r["grid"]) + max(0, -r["bat"])
        self.plan = {"mode": None, "why": f"Turned on by hand. It is cut out if the house draws more than "
                                          f"{c['cut_import']:g} W from the grid and battery for {c['grace']:g} min."}
        if deficit <= c["cut_import"]:
            self.bad_since = None
            return True
        self.bad_since = self.bad_since or t
        if t - self.bad_since >= c["grace"] * 60:
            self.send(ctx, {"state": "off"}, f"Aircon turned on by hand, but the house drew {deficit:.0f} W from the grid "
                      f"and battery for {c['grace']:g} min. Turned it off. Turn it back on to override until "
                      f"{datetime.fromtimestamp(self.solar_end(ctx, now)):%H:%M}.")
            self.cut_at = self.stopped = t
            self.mcut, self.bad_since = True, None
        return True

    @staticmethod
    def _daytime(ctx, hm):
        """Morning until the evening starts: the export window, or the end of the solar period if the window
        is set earlier than the morning (so the night rule can't take over at midday)."""
        s = ctx.settings
        end = s["window_start"] if s["window_start"] > s["reserve_until"] else ctx.config["solar_to"]
        return s["reserve_until"] <= hm < end

    # ---------- buttons ----------
    def action(self, ctx, name):
        if name == "find":
            ip = find_tablet(int(ctx.config["port"]))
            if not ip:
                raise RuntimeError("No MyPlace tablet answered on this network. Check that it is on and on the same Wi-Fi.")
            ctx.save_config(host=ip)
            ctx.log("Found the aircon tablet", ip)
            self.read(ctx)
        elif name == "off":
            self.test, was = False, self.test     # a button press is a real request, even in test mode
            try:
                self.send(ctx, {"state": "off"}, "button")
            finally:
                self.test = was
            self.did = self.before = self.zbefore = self.set = None
            self.zset, self.stopped = {}, time.time()
            self.read(ctx)
        elif name == "override":
            self.override_until = self.solar_end(ctx, ctx.now())
            if self.did == "solar":
                self.did = self.before = self.zbefore = self.set = None
                self.zset = {}
            self.manual = self.info is not None and self.info.get("state") == "on"
            ctx.log("Aircon override", f"Sundown leaves the aircon alone until {datetime.fromtimestamp(self.override_until):%H:%M}.")
        elif name == "relearn":
            self.wx.get(ctx.config)
            self.relearn(ctx)
        elif name == "check":
            ctx.log("Forecast check (today so far)", self.check_text(ctx, ctx.now()))

    def status(self):
        if self.err:
            return {"text": self.err, "ok": False}
        i = self.info
        if not i:
            return {"text": "Connecting to the aircon tablet…"}
        temps = [f"{z['name']} {z['measuredTemp']:.1f}°" for z in self.zones.values()
                 if z.get("type") and z.get("measuredTemp")]
        word = {"cool": "cooling to", "heat": "heating to", "dry": "drying at", "vent": "fan only at",
                "myauto": "auto at"}.get(i.get("mode"), f"{i.get('mode')} at")
        t = (f"{i.get('name', 'Aircon')} {word} {i['setTemp']:g}°" if i.get("state") == "on"
             else f"{i.get('name', 'Aircon')} off")
        rule = RULE_NAMES.get(self.did)
        bits = [t + (f" ({rule} rule)" if rule else "")]
        p = self.plan
        if p:
            if p.get("mode"):
                bits.append(f"Plan: {'cool' if p['mode'] == 'cool' else 'heat'} to {p['temp']:g}°. {p['why']}")
            else:
                bits.append(p["why"])
            fc = p.get("fc")
            if fc:
                if fc["full_ac"]:
                    bits.append(f"Battery forecast full by {fc['full_ac']:%H:%M} with the aircon running"
                                + ("" if fc["ok"] else ", with less spare than your margin"))
                else:
                    bits.append(f"With the aircon running the battery would only reach {fc['end_ac']:.0f}%")
        tp = self.topup_plan
        if tp:
            bits.append(tp.get("why") or f"Evening top-up available: the battery can spare {tp['spare']:.1f} kWh "
                                         f"({tp['mins']:.0f} minutes of {'heating' if tp['mode'] == 'heat' else 'cooling'})")
        if self.wx.err:
            bits.append(self.wx.err)
        if self.scene_warn:
            bits.append(self.scene_warn)
        out = self.bom.temp_now()
        if out is not None:
            bits.append(f"Outside {out:.1f}°")
        if self.test:
            bits.append("Test mode: the aircon is not being changed")
        return {"text": " · ".join(bits), "lines": bits, "temps": temps[:6], "use": self.uses, "ok": True}
