"""
Firebase remote link (optional).

Each PC signs in to Firebase *anonymously*; its anonymous user id is its site id. It writes its status to
sites/{siteId} together with the Google emails allowed to control it (emails) or only view it (viewers), and polls
sites/{siteId}/commands for new commands. Security rules (remote/firestore.rules) make sure a PC can only write
its own site and only the listed emails can read it or send commands. No admin key, no inbound ports.

Several people can share one Firebase project: they only ever see their own site.
Config (Firebase web config + emails) is set in the dashboard: Control -> Remote access.
"""
import json
import os
import socket
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

import stats

STATUS_EVERY = 300     # s between status pushes when no remote page is open (plus straight after a command / change)
POLL_EVERY = 10        # s between command polls
LIVE_EVERY = 5         # s between pushes and polls while a remote page is open ("live")
LIVE_FOR = 90          # s of live mode after each 'refresh' (the page re-sends one every 60 s while visible)
# Free Spark plan budget is 20k writes + 50k reads a day per project: idle this is ~300 writes and ~8.6k reads
# per PC, plus ~840 writes and ~1.4k reads per hour that someone has the remote page open.
LOG_EVERY = 300        # s between pushes of the log doc (30 nights + actions), only while a remote page is open
# data/* docs for the remote page's charts, also only while a page is open: (doc, seconds between pushes)
DATA_EVERY = {"recent": 300, "history": 1800, "profile": 3600}
PROFILE_DAYS = (7, 30, 90, 180, 365)
# data/day_<date> (5-min series of one day) is written ALWAYS, not just while a page is open, so past days load straight
# from Firestore: today every DAY_EVERY s, finished days once more at the end, missing days backfilled from the hub's
# database (up to DAY_BACKFILL back, DAY_PER_RUN per run). ~300 writes/day, ~12 KB a day, 4.4 MB a year.
DAY_EVERY = 300
DAY_KEEP = 400
DAY_BACKFILL = 90
DAY_PER_RUN = 10
SUN_SINCE = 1797594022      # day docs written before this have no sun times: rewrite them
VIEWER_CMDS = ("refresh", "day")   # commands view-only accounts may send
MAX_AGE = 120          # commands older than this are ignored (PC was offline when it was sent)
CMD_TYPES = ("control", "override", "tonight", "export", "share", "update", "module")
BUILTIN = os.path.join(os.path.dirname(os.path.abspath(__file__)), "remote_config.json")


# ---------- Firestore REST value encoding ----------
def enc(v):
    if v is None:
        return {"nullValue": None}
    if isinstance(v, bool):
        return {"booleanValue": v}
    if isinstance(v, int):
        return {"integerValue": str(v)}
    if isinstance(v, float):
        return {"doubleValue": v}
    if isinstance(v, datetime):
        return {"timestampValue": v.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")}
    if isinstance(v, dict):
        return {"mapValue": {"fields": {str(k): enc(x) for k, x in v.items()}}}
    if isinstance(v, (list, tuple)):
        return {"arrayValue": {"values": [enc(x) for x in v]}}
    return {"stringValue": str(v)}


def dec(v):
    (k, x), = v.items()
    if k == "mapValue":
        return {a: dec(b) for a, b in (x.get("fields") or {}).items()}
    if k == "arrayValue":
        return [dec(b) for b in (x.get("values") or [])]
    if k == "integerValue":
        return int(x)
    if k == "timestampValue":
        return datetime.fromisoformat(x.replace("Z", "+00:00"))
    return x


class HttpError(Exception):
    def __init__(self, code, body):
        super().__init__(f"HTTP {code}: {body[:200]}")
        self.code = code


FRIENDLY = {
    "ADMIN_ONLY_OPERATION": "Anonymous sign-in is off in this Firebase project (Authentication → Sign-in method → Anonymous).",
    "CONFIGURATION_NOT_FOUND": "Authentication isn't set up in this Firebase project yet.",
    "API_KEY_INVALID": "The Firebase apiKey is wrong.",
    "does not exist for project": "No Firestore database in this Firebase project yet.",
    "PERMISSION_DENIED": "Firebase refused the write: deploy the security rules (remote/deploy.ps1).",
}


def friendly(e):
    t = str(e)
    for k, v in FRIENDLY.items():
        if k in t:
            return v
    return t[:240]


def http(method, url, body=None, token=None, form=False):
    data, headers = None, {}
    if body is not None:
        if form:
            data = urllib.parse.urlencode(body).encode()
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        else:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            raw = r.read()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        raise HttpError(e.code, e.read().decode("utf-8", "replace"))



class RemoteLink:
    def __init__(self, db, ctl, cmds):
        self.db, self.ctl, self.cmds = db, ctl, cmds
        self.state, self.error, self.last_push, self.site = "off", None, 0, None
        self.live_until = 0
        self.last_log = 0
        self.last_data = {}
        self.days = None            # {date: pc_ts of its last write}, read from Firestore once
        self.wake = threading.Event()
        self.token, self.token_exp = None, 0
        self.last_target = None
        self.gen = 0  # bumped by reload() so an old loop stops
        ctl.remote = self

    # ---------- config ----------
    def config(self):
        return self.config_source()[0]

    def config_source(self):
        """A config pasted in the dashboard wins; otherwise remote_config.json next to the app
        (handed out with a shared copy, never in the public repo)."""
        c = self.db.private("remote_config")
        if c:
            return c, "pasted"
        try:
            with open(BUILTIN, encoding="utf-8") as f:
                c = json.load(f)
            if c.get("apiKey") and c.get("projectId"):
                return c, "file"
        except (OSError, ValueError):
            pass
        return {}, None

    def enabled(self):
        s = self.db.settings()
        c = self.config()
        return bool(s["remote_enabled"] and c.get("apiKey") and c.get("projectId") and s["remote_emails"])

    def start(self):
        self.reload()

    def reload(self):
        """(Re)start the link after settings change."""
        self.gen += 1
        self.token, self.token_exp = None, 0
        if not self.enabled():
            self.state, self.error = "off", None
            return
        self.state = "starting"
        threading.Thread(target=self.run, args=(self.gen,), daemon=True, name="remote").start()

    # ---------- auth (anonymous site account, kept in the db) ----------
    def id_token(self):
        if self.token and time.time() < self.token_exp - 120:
            return self.token
        key = self.config()["apiKey"]
        a = self.db.private("remote_auth") or {}
        if a.get("refresh") and a.get("apiKey") == key:
            r = http("POST", f"https://securetoken.googleapis.com/v1/token?key={key}",
                     {"grant_type": "refresh_token", "refresh_token": a["refresh"]}, form=True)
            self.token, uid, refresh, exp = r["id_token"], r["user_id"], r["refresh_token"], int(r["expires_in"])
        else:
            r = http("POST", f"https://identitytoolkit.googleapis.com/v1/accounts:signUp?key={key}", {"returnSecureToken": True})
            self.token, uid, refresh, exp = r["idToken"], r["localId"], r["refreshToken"], int(r["expiresIn"])
            self.db.add_action("Auto", "remote site created", f"site id {uid[:8]}…")
        self.token_exp = time.time() + exp
        self.site = uid
        self.db.set_settings({"remote_auth": {"apiKey": key, "uid": uid, "refresh": refresh}})
        return self.token

    def base(self):
        return (f"https://firestore.googleapis.com/v1/projects/{self.config()['projectId']}"
                f"/databases/(default)/documents")

    def fs(self, method, path, body=None, query=""):
        url = f"{self.base()}/{path}{query}"
        try:
            return http(method, url, body, self.id_token())
        except HttpError as e:
            if e.code == 401:  # token expired early: refresh once
                self.token = None
                return http(method, url, body, self.id_token())
            raise

    # ---------- loop ----------
    def run(self, gen):
        last_poll = last_clean = 0
        while gen == self.gen:
            try:
                self.id_token()
                live = time.time() < self.live_until
                if time.time() - self.last_push >= (LIVE_EVERY if live else STATUS_EVERY) or self.changed():
                    self.push()
                if time.time() - last_poll >= (LIVE_EVERY if live else POLL_EVERY):
                    last_poll = time.time()
                    if self.poll():
                        self.push()
                if time.time() < self.live_until:
                    self.push_extras()
                self.push_days()
                if time.time() - last_clean > 3600:
                    last_clean = time.time()
                    self.cleanup()
                self.state, self.error, self.fails = "connected", None, 0
            except Exception as e:
                # a dropped Wi-Fi packet / DNS blip: retry in a few seconds, only report after 3 in a row
                blip = isinstance(e, (urllib.error.URLError, TimeoutError, ConnectionError, socket.timeout)) \
                    and not isinstance(e, HttpError)
                self.fails = getattr(self, "fails", 0) + 1
                if not blip or self.fails >= 3:
                    self.state, self.error = "error", friendly(e)
                    print(f"[remote] {e}", flush=True)
                    if not isinstance(e, HttpError) and not blip:
                        traceback.print_exc()
                time.sleep(3 if blip and self.fails < 3 else 30)
                continue
            self.wake.wait(5)
            self.wake.clear()

    def changed(self):
        t = (self.ctl.target, self.db.settings()["control_enabled"])
        if t != self.last_target:
            self.last_target = t
            return True
        return False

    # ---------- commands ----------
    def poll(self):
        q = {"structuredQuery": {"from": [{"collectionId": "commands"}],
                                 "where": {"fieldFilter": {"field": {"fieldPath": "status"}, "op": "EQUAL",
                                                           "value": {"stringValue": "new"}}},
                                 "limit": 10}}
        rows = self.fs("POST", f"sites/{self.site}:runQuery", q)
        did = False
        for row in rows:
            d = row.get("document")
            if d:
                self.handle(d)
                did = True
        return did

    def handle(self, d):
        f = {k: dec(v) for k, v in (d.get("fields") or {}).items()}
        t, p = f.get("type"), f.get("params") or {}
        created = f.get("created")
        age = (datetime.now(timezone.utc) - created).total_seconds() if isinstance(created, datetime) else 1e9
        who = f"{self.db.settings()['owner_name']} (remote{', ' + f['by'] if f.get('by') else ''})"
        name = d["name"].split("/documents/", 1)[1]
        if t == "refresh":  # a remote page is open: go live for a bit; no log entry, just delete the command
            if age <= MAX_AGE:
                self.live_until = time.time() + LIVE_FOR
            self.fs("DELETE", name)
            return
        if t == "day":  # a past day for the Usage tab (viewers allowed): write data/day_<date>, no log entry
            if age <= MAX_AGE:
                self.live_until = time.time() + LIVE_FOR
                try:
                    self.push_day(str(p.get("date", "")))
                except ValueError:
                    pass
            self.fs("DELETE", name)
            return
        if str(f.get("by", "")).lower() not in [e.lower() for e in self.db.settings()["remote_emails"]]:
            ok, msg = False, "This account is view only"
        elif age > MAX_AGE:
            ok, msg = False, f"Ignored: sent {int(age // 60)} min ago while the hub was offline"
        elif t == "control":
            ok, msg = self.cmds.control(p.get("enabled"), who)
        elif t == "override":
            ok, msg = self.cmds.override(p.get("mode"), p.get("minutes", 60), who)
        elif t == "tonight":
            ok, msg = self.cmds.tonight(p.get("pct", 0), who)
        elif t == "export":
            ok, msg = self.cmds.export(p, who)
        elif t == "share":
            ok, msg = self.cmds.share(p, who)
        elif t == "module" and getattr(self, "modhost", None):
            try:
                mid = str(p.get("id", ""))
                if p.get("action"):
                    self.modhost.action(mid, str(p["action"]), who)
                    ok, msg = True, "Sent"
                else:
                    self.modhost.save(mid, p.get("enabled"), p.get("config"), who)
                    ok, msg = True, "Saved"
            except (ValueError, TypeError) as e:
                ok, msg = False, str(e)
            self.wake.set()
        elif t == "update" and getattr(self, "updater", None):
            a = p.get("action")
            if a == "check":
                ok, msg = True, "Checked for updates"
                self.updater.check()
            elif a == "now":
                ok, msg = self.updater.update(who)
            elif a == "auto":
                self.db.set_settings({"auto_update": bool(p.get("on"))})
                self.db.add_action(who, "auto-update " + ("on" if p.get("on") else "off"), "from remote")
                ok, msg = True, "Auto-update " + ("on" if p.get("on") else "off")
            else:
                ok, msg = False, "Unknown update action"
            self.wake.set()   # push the new status now
        else:
            ok, msg = False, "Unknown command"
        if not ok:
            self.db.add_action(who, f"remote {t} rejected", msg, False)
        self.fs("PATCH", name, {"fields": {"status": enc("done" if ok else "rejected"), "msg": enc(msg),
                                           "done": enc(datetime.now(timezone.utc))}},
                "?updateMask.fieldPaths=status&updateMask.fieldPaths=msg&updateMask.fieldPaths=done")

    def cleanup(self):
        old = datetime.now(timezone.utc) - timedelta(days=2)
        q = {"structuredQuery": {"from": [{"collectionId": "commands"}],
                                 "where": {"fieldFilter": {"field": {"fieldPath": "created"}, "op": "LESS_THAN",
                                                           "value": enc(old)}}, "limit": 100}}
        for row in self.fs("POST", f"sites/{self.site}:runQuery", q):
            if row.get("document"):
                self.fs("DELETE", row["document"]["name"].split("/documents/", 1)[1])
        # day docs: keep DAY_KEEP days
        self.days = None
        self.list_days()
        cut = (datetime.now() - timedelta(days=DAY_KEEP)).strftime("%Y-%m-%d")
        for date in [d for d in (self.days or {}) if d < cut]:
            self.fs("DELETE", f"sites/{self.site}/data/day_{date}")
            self.days.pop(date, None)

    # ---------- status ----------
    def push(self):
        st = self.ctl.status()
        s = self.db.settings()
        a, b = stats.day_bounds()
        t = stats.apply_inverter_day(stats.energy(self.db, a, b, "day", s)["total"], stats.inverter_day(self.db, s, a))
        n = stats.nightly(self.db, a, b, s)
        n = n[0] if n else {}
        doc = {
            "emails": [e.lower() for e in s["remote_emails"]],      # full control
            "viewers": [e.lower() for e in s["remote_viewers"]],    # view only
            "members": [e.lower() for e in s["remote_emails"] + s["remote_viewers"]],  # for the sign-in lookup
            "site_name": s["site_name"],
            "owner_email": (s["remote_emails"][0].lower() if s["remote_emails"] else ""),
            "owner_name": s["owner_name"], "pc_ts": time.time(), "updated": datetime.now(timezone.utc),
            "reading": st["reading"], "error": st["error"], "target": st["target"], "confirmed": st["confirmed"],
            "control_enabled": st["control_enabled"], "override": st["override"], "in_window": st["in_window"],
            "reserve": st["reserve"],
            "tonight_chart": self.tonight_chart(s, st),     # worked out here; the page only draws it
            "today": {k: round(float(t[k]), 4) for k in ("exp", "imp", "exp_usd", "imp_usd", "pv", "load", "supply_usd", "net_usd", "saved_usd", "gain_usd")},
            "tonight": {k: n.get(k) for k in ("kwh", "usd", "soc_start", "soc_end")},
            "settings": {k: s[k] for k in ("window_start", "window_end", "battery_kwh", "floor_soc", "stop_soc",
                                           "max_power", "export_tariffs", "export_default", "tonight_extra",
                                           "reserve_mode", "plan_name", "import_tariffs", "import_default",
                                           "supply_daily", "plan_start", "projection_start", "reserve_until", "learn_nights", "reserve_buffer_kwh",
                                           "export_enabled", "charge_power", "reserve_until_fixed", "morning_mode")},
            "morning": self.db.morning_info(s),             # when solar covered the load on recent mornings
            "actions": [{k: x[k] for k in ("ts", "who", "action", "why", "ok")} for x in self.db.actions(10)],
            "app": self.updater.status() if getattr(self, "updater", None) else None,   # hub software version / updates
            "modules": [{k: v for k, v in m.items() if k not in ("file", "last")} for m in self.modhost.listing()]
                       if getattr(self, "modhost", None) else [],   # add-on modules: settings form, config, status
        }
        self.fs("PATCH", f"sites/{self.site}", {"fields": {k: enc(v) for k, v in doc.items()}})
        self.last_push = time.time()

    def push_log(self):
        """Log tab of the remote page: overnight draw for 30 nights (with a 20-min power series each) + actions."""
        s = self.db.settings()
        o = stats.overnight_log(self.db, s, 30)
        keep = ("night", "load", "imp", "dis", "peak_w", "secs", "soc_start", "soc_end", "start", "end",
                "complete", "running", "avg", "avg_n")
        nights = []
        for r in o["nights"]:
            n = {k: (round(r[k], 3) if isinstance(r[k], float) else r[k]) for k in keep}
            if r["secs"] > 0:
                rows = stats.power(self.db, r["start"], r["end"], 1200)
                n["series"] = {"t": [int(x["t"]) for x in rows], "load": [int(x["load"] or 0) for x in rows],
                               "grid": [int(x["grid"] or 0) for x in rows], "pv": [int(x["pv"] or 0) for x in rows]}
            nights.append(n)
        m = o["summary"]
        summary = {k: m[k] for k in ("count", "avg", "imp", "running", "running_n", "from", "until", "days")}
        for k in ("min", "max", "last"):
            summary[k] = {"night": m[k]["night"], "load": m[k]["load"]} if m[k] else None
        acts = [{k: x[k] for k in ("ts", "who", "action", "why", "ok")} for x in self.db.actions(200)]
        doc = {"updated": datetime.now(timezone.utc), "pc_ts": time.time(), "nights": nights, "summary": summary,
               "actions": acts}
        self.fs("PATCH", f"sites/{self.site}/log/main", {"fields": {k: enc(v) for k, v in doc.items()}})
        self.last_log = time.time()

    # ---------- chart data for the remote page (only while a page is open) ----------
    def push_extras(self):
        jobs = [("log", LOG_EVERY, self.push_log)] + [(k, v, getattr(self, "push_" + k)) for k, v in DATA_EVERY.items()]
        for key, every, fn in jobs:
            if time.time() - self.last_data.get(key, 0) < every:
                continue
            self.last_data[key] = time.time()
            if key == "log":
                self.last_log = time.time()
            try:
                fn()
            except HttpError as e:  # e.g. rules not redeployed yet: never let these stall status/commands
                print(f"[remote] {key} push failed: {e}", flush=True)

    def put(self, name, doc):
        doc = dict(doc, updated=datetime.now(timezone.utc), pc_ts=time.time())
        self.fs("PATCH", f"sites/{self.site}/data/{name}", {"fields": {k: enc(v) for k, v in doc.items()}})

    @staticmethod
    def series(rows, step=300):
        """5-min series; a gap in the readings (hub off, no inverter) becomes a null point so charts show a break."""
        out = {"t": [], "pv": [], "load": [], "grid": [], "bat": [], "soc": []}
        prev = None
        for r in rows:
            t = int(r["t"])
            if prev is not None and t - prev > 2 * step:
                out["t"].append(prev + step)
                for k in ("pv", "load", "grid", "bat", "soc"):
                    out[k].append(None)
            out["t"].append(t)
            for k in ("pv", "load", "grid", "bat"):
                out[k].append(int(r[k] or 0))
            out["soc"].append(round(r["soc"] or 0, 1))
            prev = t
        return out

    def push_recent(self):
        """Last 31 h at 5 min: today's Usage day view and the actual part of the Tonight chart (noon -> 7 am)."""
        b = time.time()
        d0 = datetime.fromtimestamp(b).replace(hour=0, minute=0, second=0, microsecond=0)
        self.put("recent", {**self.series(stats.power(self.db, b - 31 * 3600, b + 60, 300)),
                            "sun": stats.sun_times(self.db, d0.timestamp(), (d0 + timedelta(days=1)).timestamp(), b)})

    def profiles(self):
        """House load per half hour over 7/30/90/180/365 days, refreshed hourly."""
        if time.time() - getattr(self, "_prof_ts", 0) > 3600:
            self._prof = {f"d{n}": stats.load_profile(self.db, n) for n in PROFILE_DAYS}
            self._prof_ts = time.time()
        return self._prof

    def tonight_chart(self, s, st):
        try:
            return stats.tonight(self.db, s, st, self.profiles())
        except Exception as e:      # never let the chart stop the status push
            print(f"[remote] tonight chart failed: {e!r}", flush=True)
            return None

    def push_profile(self):
        self.put("profile", self.profiles())

    def push_history(self):
        """Daily totals for the last 400 days (Usage week/month/year, Money) + export-window results per day."""
        s = self.db.settings()
        a0, b = stats.day_bounds()
        a = a0 - 399 * 86400
        e = stats.energy(self.db, a, b, "day", s)["buckets"]
        n = {r["d"]: r for r in stats.nightly(self.db, a, b, s)}
        f = ("exp", "imp", "exp_usd", "imp_usd", "saved_usd", "pv", "load", "chg", "dis")
        have = [x for x in e if x["secs"]]
        days = {"d": [x["k"] for x in have], **{k: [round(x[k] or 0, 3) for x in have] for k in f},
                "hours": [round(x["secs"] / 3600, 1) for x in have],
                "win_kwh": [round(n.get(x["k"], {}).get("kwh", 0), 3) for x in have],
                "win_usd": [round(n.get(x["k"], {}).get("usd", 0), 3) for x in have],
                "soc0": [n.get(x["k"], {}).get("soc_start") for x in have],
                "soc1": [n.get(x["k"], {}).get("soc_end") for x in have]}
        self.put("history", {"days": days, "supply_daily": s["supply_daily"]})

    def push_day(self, date):
        d = datetime.strptime(date, "%Y-%m-%d")
        a = d.timestamp()
        b = (d + timedelta(days=1)).timestamp()
        self.put("day_" + date, {"date": date, **self.series(stats.power(self.db, a, b, 300)), "sun": stats.sun_times(self.db, a, b)})

    def list_days(self):
        """{date: pc_ts} of the data/day_<date> docs already in Firestore."""
        out, tok = {}, ""
        while True:
            r = self.fs("GET", f"sites/{self.site}/data", query="?pageSize=300&mask.fieldPaths=pc_ts" + tok)
            for d in r.get("documents", []):
                name = d["name"].rsplit("/", 1)[1]
                if name.startswith("day_"):
                    out[name[4:]] = float(dec((d.get("fields") or {}).get("pc_ts", {"doubleValue": 0})) or 0)
            if not r.get("nextPageToken"):
                break
            tok = "&pageToken=" + r["nextPageToken"]
        self.days = out
        return out

    def push_days(self):
        now = time.time()
        if now - self.last_data.get("days", 0) < DAY_EVERY:
            return
        self.last_data["days"] = now
        try:
            if self.days is None:
                self.list_days()
            today = datetime.now().replace(hour=0, minute=0, second=0, microsecond=0)
            first = self.db.query("SELECT MIN(ts) AS t FROM readings")[0]["t"]
            todo = [today.strftime("%Y-%m-%d")]
            d = today - timedelta(days=1)
            while first and d.timestamp() >= first - 86400 and (today - d).days <= DAY_BACKFILL:
                date = d.strftime("%Y-%m-%d")
                if self.days.get(date, 0) < max((d + timedelta(days=1)).timestamp(), SUN_SINCE):   # missing, or written before the day ended
                    todo.append(date)
                d -= timedelta(days=1)
            for date in todo[:DAY_PER_RUN]:
                self.push_day(date)
                self.days[date] = time.time()
        except HttpError as e:
            print(f"[remote] day docs failed: {e}", flush=True)

