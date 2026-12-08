#!/usr/bin/env python3
"""
Sundown: logger + controller + dashboard, one process.
  python app.py [inverter-ip]         run (IP from config.json, set from the dashboard), port 8000
  python app.py --set-password       set the dashboard password (needed for phone / other devices)
Open http://localhost:8000 on this PC (no login), or http://<pc-ip>:8000 elsewhere (login).
Control starts OFF (observe + log only) until switched on in the Control tab.
"""
import argparse
import getpass
import json
import os
import re
import secrets
import sys
import threading
import time
from datetime import datetime, timedelta

from flask import Flask, jsonify, redirect, request, send_from_directory, session
from werkzeug.security import check_password_hash, generate_password_hash

import stats
import tariff_import
from commands import Commands
from controller import Controller
from db import DB
import inverter as invmod
from inverter import Inverter, ModbusError
from remote import RemoteLink
from updater import Updater
from modules import ModuleHost

HERE = os.path.dirname(os.path.abspath(__file__))
for _s in (sys.stdout, sys.stderr):  # Windows consoles/log files aren't UTF-8 by default
    if _s and hasattr(_s, "reconfigure"):
        _s.reconfigure(encoding="utf-8", errors="replace")

ap = argparse.ArgumentParser()
_cfg_path = os.path.join(HERE, "config.json")
_cfg = json.load(open(_cfg_path, encoding="utf-8")) if os.path.exists(_cfg_path) else {}
ap.add_argument("host", nargs="?", default=_cfg.get("inverter"), help="inverter / WiNet-S IP (normally set in the dashboard)")
ap.add_argument("--db", default=os.path.join(HERE, "battery.db"))
ap.add_argument("--port", type=int, default=8000)
ap.add_argument("--local-only", action="store_true", help="only listen on this PC")
ap.add_argument("--set-password", action="store_true")
args = ap.parse_args()


def save_cfg(**kw):
    """config.json holds this PC's own settings (inverter IP). Git-ignored."""
    _cfg.update(kw)
    with open(_cfg_path, "w", encoding="utf-8") as f:
        json.dump(_cfg, f, indent=2)


db = DB(args.db)

if args.set_password:
    p1 = getpass.getpass("New dashboard password: ")
    if len(p1) < 6:
        sys.exit("At least 6 characters")
    if getpass.getpass("Again: ") != p1:
        sys.exit("Didn't match")
    db.set_settings({"password_hash": generate_password_hash(p1)})
    db.add_action(db.settings()["owner_name"], "password set", "from command line")
    sys.exit("Password saved. Restart the app if it's running.")

if not db.private("secret_key"):
    db.set_settings({"secret_key": secrets.token_hex(32)})

inv = Inverter(args.host)
ctl = Controller(inv, db)
cmds = Commands(db, ctl)
remote = RemoteLink(db, ctl, cmds)


def restart_for_update(why):
    """After an update: stop controlling, inverter -> self-consumption, exit 3 so run.pyw / systemd start the new code."""
    import failsafe
    ctl.stopped = True
    ctl.busy.acquire(timeout=15)
    failsafe.to_self(why, inv=inv, db=db)
    os._exit(3)


updater = Updater(db, ctl, restart_for_update)
remote.updater = updater
modhost = ModuleHost(db, ctl)
remote.modhost = modhost
app = Flask(__name__, static_folder=os.path.join(HERE, "static"), static_url_path="/static")
app.secret_key = db.private("secret_key")
app.permanent_session_lifetime = timedelta(days=90)
app.config["MAX_CONTENT_LENGTH"] = 8 * 1024 * 1024  # fact sheet uploads


def bad(msg):
    return jsonify({"error": msg}), 400


def num(name, default=None):
    v = request.args.get(name)
    return float(v) if v not in (None, "") else default


# ---------- auth: this PC needs no login; anything else does ----------
def is_local():
    return request.remote_addr in ("127.0.0.1", "::1")


PUBLIC_FILES = {f"/static/{f}" for f in ("icon.svg", "favicon-32.png", "apple-touch-icon.png", "icon-192.png",
                                          "icon-512.png", "icon-maskable-512.png", "manifest.webmanifest")}


@app.before_request
def auth():
    if request.endpoint in ("login", "login_post") or is_local() or session.get("ok"):
        return None
    if request.path in PUBLIC_FILES:  # icons for the login page / home screen
        return None
    if request.path.startswith("/api/"):
        return jsonify({"error": "login required"}), 401
    return redirect("/login")


LOGIN = """<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sundown · login</title><link rel="icon" href="/static/icon.svg" type="image/svg+xml"><style>
:root{--bg:#F5F6F8;--card:#fff;--ink:#111827;--ink2:#4B5563;--line:#D1D5DB;--field:#fff;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#0E1013;--card:#171A1F;--ink:#E6E8EB;--ink2:#A0A6AF;--line:#363B44;--field:#1E2228}}
body{margin:0;background:var(--bg);font-family:system-ui,sans-serif;color:var(--ink);display:grid;place-items:center;min-height:100vh}
form{background:var(--card);border-radius:16px;padding:24px;width:300px;display:grid;gap:12px}
.b{display:flex;align-items:center;gap:10px}.b img{width:36px;height:36px}
h1{font-size:22px;margin:0}input,button{font:inherit;font-size:16px;padding:12px;border-radius:10px;border:1px solid var(--line);background:var(--field);color:var(--ink)}
button{background:#2563EB;color:#fff;border:0;font-weight:600}p{margin:0;font-size:14px;color:var(--ink2)}.e{color:#EA580C}
</style></head><body><form method="post"><div class="b"><img src="/static/icon.svg" alt=""><h1>Sundown</h1></div>%s</form></body></html>"""


@app.get("/login")
def login():
    if not db.private("password_hash"):
        return LOGIN % "<p>No password set yet. On the PC run:<br><b>python app.py --set-password</b></p>"
    return LOGIN % '<input type="password" name="pw" placeholder="Password" autofocus><button>Log in</button>'


_fails = {}


@app.post("/login")
def login_post():
    ip = request.remote_addr
    n, t = _fails.get(ip, (0, 0))
    if n >= 5 and time.time() - t < 300:
        return LOGIN % "<p class=e>Too many tries. Wait 5 minutes.</p>", 429
    h = db.private("password_hash")
    if h and check_password_hash(h, request.form.get("pw", "")):
        _fails.pop(ip, None)
        session.permanent = True
        session["ok"] = True
        db.add_action(db.settings()["owner_name"], "login", f"from {ip}")
        return redirect("/")
    _fails[ip] = (n + 1, time.time())
    return LOGIN % '<p class=e>Wrong password</p><input type="password" name="pw" autofocus><button>Log in</button>', 401


@app.get("/logout")
def logout():
    session.clear()
    return redirect("/login")


@app.after_request
def no_stale_pages(resp):
    # always revalidate the page/JS/CSS so updates show without a hard refresh (vendor files can cache)
    if request.path == "/" or (request.path.startswith("/static/") and "/vendor/" not in request.path):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


# ---------- pages ----------
@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html", max_age=0)


# ---------- data ----------
@app.get("/api/live")
def api_live():
    st = ctl.status()
    r = st["reading"]
    st["age"] = round(time.time() - r["ts"], 1) if r else None
    st["now"] = time.time()
    st["settings"] = public_settings()
    st["morning"] = db.morning_info()
    st["inverter"] = inv.host
    return jsonify(st)


@app.get("/api/summary")
def api_summary():
    s = db.settings()
    a, b = stats.day_bounds()
    today = stats.apply_inverter_day(stats.energy(db, a, b, "day", s)["total"], stats.inverter_day(db, s, a))
    ya, yb = a - 86400, a
    night = stats.nightly(db, ya, b, s)
    return jsonify({"today": today, "nights": night, "overnight": stats.overnight(db, s)})


@app.get("/api/energy")
def api_energy():
    a, b, bucket = num("start"), num("end"), request.args.get("bucket", "day")
    if a is None or b is None or b <= a or bucket not in stats.FMT:
        return bad("need start, end, bucket=hour|day|month")
    return jsonify(stats.energy(db, a, b, bucket, db.settings()))


@app.get("/api/power")
def api_power():
    a, b = num("start"), num("end")
    if a is None or b is None or b <= a:
        return bad("need start, end")
    step = max(30, int(num("step", 0) or (b - a) / 300))
    return jsonify(stats.power(db, a, b, step))


@app.get("/api/nightly")
def api_nightly():
    a, b = num("start"), num("end")
    if a is None or b is None or b <= a:
        return bad("need start, end")
    return jsonify(stats.nightly(db, a, b, db.settings()))


@app.get("/api/overnight")
def api_overnight():
    return jsonify(stats.overnight(db, db.settings(), int(num("nights", 14))))


@app.get("/api/overnight/log")
def api_overnight_log():
    return jsonify(stats.overnight_log(db, db.settings(), int(num("days", 30))))


@app.get("/api/actions")
def api_actions():
    return jsonify(db.actions(int(num("limit", 200)), num("since", 0), num("until")))


@app.get("/api/system")
def api_system():
    r = db.query("SELECT COUNT(*) n, MIN(ts) first, MAX(ts) last FROM readings")[0]
    size = sum(os.path.getsize(args.db + x) for x in ("", "-wal") if os.path.exists(args.db + x))
    return jsonify({"inverter": inv.host, "started": ctl.started, "db": args.db, "db_mb": round(size / 1e6, 2),
                    "readings": r["n"], "first": r["first"], "last": r["last"], "error": ctl.error,
                    "read_fails": ctl.read_fails, "python": sys.version.split()[0],
                    "password_set": bool(db.private("password_hash")),
                    "remote": getattr(getattr(ctl, "remote", None), "state", "off"),
                    "remote_error": getattr(getattr(ctl, "remote", None), "error", None),
                    "remote_push": getattr(getattr(ctl, "remote", None), "last_push", 0),
                    "update": updater.status()})


@app.get("/api/modules")
def api_modules():
    return jsonify(modhost.listing())


@app.post("/api/modules/<mid>")
def api_module_save(mid):
    """{"enabled": bool} and/or {"config": {...}}, or {"action": name}"""
    b = request.get_json(force=True) or {}
    who = db.settings()["owner_name"]
    try:
        if b.get("action"):
            modhost.action(mid, b["action"], who)
        else:
            modhost.save(mid, b.get("enabled"), b.get("config"), who)
    except (ValueError, TypeError) as e:
        return bad(str(e))
    return jsonify(modhost.listing())


@app.post("/api/update")
def api_update():
    """{"action": "check"} or {"action": "now"}"""
    a = (request.get_json(force=True) or {}).get("action")
    if a == "check":
        return jsonify(updater.check())
    if a == "now":
        ok, msg = updater.update(db.settings()["owner_name"])
        return (jsonify({"ok": True, "msg": msg}) if ok else bad(msg))
    return bad("action must be check or now")


# ---------- control ----------
NUMERIC = {"stop_soc", "floor_soc", "max_power", "charge_power", "battery_kwh", "export_default", "import_default", "supply_daily",
           "learn_nights", "reserve_buffer_kwh"}
TARIFFS = {"export_tariffs", "import_tariffs"}
EDITABLE = NUMERIC | TARIFFS | {"window_start", "window_end", "reserve_until", "morning_mode", "reserve_mode", "learn_then_auto", "plan_name", "auto_update", "export_enabled",
                                 "setup_done"}
HHMM = re.compile(r"([01]\d|2[0-3]):[0-5]\d")


class BadInput(ValueError):
    pass


def clean_tariffs(lst, label):
    """Validate + normalise a list of tariff periods. Raises ValueError with a readable message."""
    if not isinstance(lst, list) or len(lst) > 10:
        raise BadInput(f"{label}: up to 10 periods")
    out = []
    for n, p in enumerate(lst, 1):
        name = str(p.get("name") or f"Period {n}").strip()[:24]
        start, end = str(p.get("start", "")), str(p.get("end", ""))
        if not (HHMM.fullmatch(start) and HHMM.fullmatch(end)) or start == end:
            raise BadInput(f"{label} '{name}': times must be HH:MM and different")
        days = p.get("days", "all")
        if days not in ("all", "weekdays", "weekends"):
            raise BadInput(f"{label} '{name}': days must be all/weekdays/weekends")
        try:
            rate = float(p.get("rate"))
        except (TypeError, ValueError):
            raise BadInput(f"{label} '{name}': rate must be a number")
        if not 0 <= rate <= 5:
            raise BadInput(f"{label} '{name}': rate looks wrong")
        out.append({"name": name, "start": start, "end": end, "days": days, "rate": round(rate, 5)})
    clash = tariff_import.overlap(out)
    if clash:
        a, b = clash
        raise BadInput(f"{label}: '{a['name']}' {a['start']}–{a['end']} overlaps '{b['name']}' {b['start']}–{b['end']}")
    return out


def describe_change(k, old, new):
    if k in TARIFFS:
        f = lambda l: "; ".join(f"{p['name']} {p['start']}-{p['end']} {p['days']} {p['rate'] * 100:g}c" for p in l) or "none"
        return f"{k}: {f(new)}"
    if k == "export_enabled":
        return "export on" if new else "export paused"
    return f"{k} {old} → {new}"


def public_settings():
    return db.settings()


@app.route("/api/settings", methods=["GET", "POST"])
def api_settings():
    if request.method == "GET":
        return jsonify(public_settings())
    ch = request.get_json(force=True) or {}
    unknown = set(ch) - EDITABLE
    if unknown:
        return bad(f"not editable here: {sorted(unknown)}")
    old = db.settings()
    try:
        for k in ch:
            if k in NUMERIC:
                ch[k] = float(ch[k])
                if k in ("stop_soc", "floor_soc", "max_power", "charge_power", "learn_nights"):
                    ch[k] = int(ch[k])
            elif k in TARIFFS:
                ch[k] = clean_tariffs(ch[k], "Sell" if k == "export_tariffs" else "Buy")
    except BadInput as e:
        return bad(str(e))
    except (TypeError, ValueError):
        return bad("numbers only")
    s = {**old, **ch}
    if "learn_then_auto" in ch:
        ch["learn_then_auto"] = s["learn_then_auto"] = bool(ch["learn_then_auto"])
        if ch["learn_then_auto"] and not old["learn_then_auto"]:
            ch["learn_started"] = time.time()
    if "setup_done" in ch:
        ch["setup_done"] = bool(ch["setup_done"])
    if "auto_update" in ch:
        ch["auto_update"] = bool(ch["auto_update"])
    if "export_enabled" in ch:
        ch["export_enabled"] = s["export_enabled"] = bool(ch["export_enabled"])
    if "plan_name" in ch:
        ch["plan_name"] = s["plan_name"] = str(ch["plan_name"])[:100]
    if s["morning_mode"] not in ("learned", "fixed"):
        return bad("Overnight period end must be learned or fixed.")
    if s["reserve_mode"] not in ("fixed", "smart"):
        return bad("reserve mode must be fixed or smart")
    if not 1 <= s["learn_nights"] <= 30:
        return bad("learn over 1–30 nights")
    if not 0 <= s["reserve_buffer_kwh"] <= 20:
        return bad("buffer 0–20 kWh")
    for k in ("window_start", "window_end", "reserve_until"):
        if not HHMM.fullmatch(str(s[k])):
            return bad("times must be HH:MM (24 h)")
    if s["window_start"] >= s["window_end"]:
        return bad("window start must be before window end")
    if not (5 <= s["floor_soc"] <= 100 and s["floor_soc"] <= s["stop_soc"] <= 100):
        return bad("Stop SoC must be between min SoC and 100%, and min SoC at least 5%.")
    if not 100 <= s["max_power"] <= 10000:
        return bad("Discharge power must be 100–10000 W.")
    if not 100 <= s["charge_power"] <= 10000:
        return bad("Charge power must be 100–10000 W.")
    if not 1 <= s["battery_kwh"] <= 100:
        return bad("battery size 1–100 kWh")
    for k, lbl in (("export_default", "sell price"), ("import_default", "buy price"), ("supply_daily", "supply charge")):
        if not 0 <= s[k] <= 5:
            return bad(f"{lbl} looks wrong")
    old = {**old, "reserve_until": old["reserve_until_fixed"]}    # the form edits the fixed time, not the learned one
    changed = {k: v for k, v in ch.items() if old.get(k) != v}
    if changed:
        db.set_settings(changed)
        db.add_action(db.settings()["owner_name"], "settings changed", ", ".join(describe_change(k, old.get(k), v) for k, v in changed.items()
                                                           if k != "learn_started"))
        ctl.reserve_ts = 0  # recalculate smart reserve with the new settings
    return jsonify(public_settings())


@app.post("/api/tariffs/parse")
def api_tariff_parse():
    """Fact sheet PDF / text file upload, or pasted text -> tariff preview (nothing is saved here)."""
    f = request.files.get("file")
    text = request.form.get("text", "")
    try:
        if f and f.filename:
            data = f.read()
            text = tariff_import.pdf_text(data) if data[:5] == b"%PDF-" else data.decode("utf-8", "replace")
        if not text.strip():
            return bad("Upload the fact sheet PDF or paste the plan text")
        return jsonify(tariff_import.parse(text))
    except Exception as e:
        return bad(f"Couldn't read that: {e}")


# ---------- inverter connection (setup) ----------
HOSTNAME = re.compile(r"(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?")


def clean_host(h):
    h = str(h or "").strip()
    if not HOSTNAME.fullmatch(h):
        raise BadInput("Enter the inverter's IP address, e.g. 192.168.1.50")
    return h


def reading_json(r):
    return {k: r[k] for k in ("pv", "load", "grid", "bat", "soc", "mode")}


@app.post("/api/inverter/test")
def api_inverter_test():
    try:
        h = clean_host((request.get_json(force=True) or {}).get("host"))
        r = inv.read() if h == inv.host else invmod.probe(h)
    except BadInput as e:
        return bad(str(e))
    except ModbusError as e:
        msg = (f"Nothing answered at {h} on port 502. Check the IP, and that the WiNet-S is on your Wi-Fi."
               if "can't connect" in str(e) else f"{h} answered but the read failed: {e}")
        return jsonify({"ok": False, "error": msg})
    return jsonify({"ok": True, "reading": reading_json(r)})


@app.post("/api/inverter/scan")
def api_inverter_scan():
    try:
        return jsonify(invmod.scan())
    except OSError as e:
        return bad(f"Couldn't scan the network: {e}")


@app.route("/api/inverter", methods=["GET", "POST"])
def api_inverter():
    if request.method == "POST":
        try:
            h = clean_host((request.get_json(force=True) or {}).get("host"))
        except BadInput as e:
            return bad(str(e))
        if h != inv.host:
            if db.settings()["control_enabled"]:
                return bad("Turn automatic control off before changing the inverter")
            old = inv.host
            inv.set_host(h)
            ctl.latest, ctl.read_fails, ctl.error = None, 0, None
            save_cfg(inverter=h)
            db.add_action(db.settings()["owner_name"], "inverter changed", f"{old or 'none'} → {h}")
    return jsonify({"host": inv.host, "port": inv.port, "error": ctl.error,
                    "reading": reading_json(ctl.latest) if ctl.latest else None})


EMAIL = re.compile(r"[^@\s,;]+@[^@\s,;]+\.[a-z]{2,}", re.I)


def parse_fb_config(text):
    """Accept the Firebase web config as JSON or as the JS snippet from the console."""
    out = {}
    for k in ("apiKey", "authDomain", "projectId", "appId"):
        m = re.search(rf"[\"']?{k}[\"']?\s*:\s*[\"']([^\"']+)[\"']", text or "")
        if m:
            out[k] = m.group(1).strip()
    return out


@app.route("/api/remote", methods=["GET", "POST"])
def api_remote():
    """Remote access settings (Firebase). The config itself never leaves this PC except to Firebase."""
    if request.method == "POST":
        d = request.get_json(force=True) or {}
        ch = {}
        if "config" in d and str(d["config"]).strip():
            c = parse_fb_config(str(d["config"]))
            if not (c.get("apiKey") and c.get("projectId")):
                return bad("That doesn't look like a Firebase config (need apiKey and projectId)")
            db.set_settings({"remote_config": c})
        for k, key, most in (("emails", "remote_emails", 10), ("viewers", "remote_viewers", 20)):
            if k in d:
                raw = d[k] if isinstance(d[k], list) else [d[k]]
                lst = list(dict.fromkeys(e.lower() for e in EMAIL.findall(" ".join(map(str, raw)))))
                if len(lst) > most:
                    return bad(f"Up to {most} emails here")
                ch[key] = lst
        # someone on both lists just has full control
        full = ch.get("remote_emails", db.settings()["remote_emails"])
        viewers = [e for e in ch.get("remote_viewers", db.settings()["remote_viewers"]) if e not in full]
        if viewers != db.settings()["remote_viewers"]:
            ch["remote_viewers"] = viewers
        if "site_name" in d:
            ch["site_name"] = str(d["site_name"]).strip()[:40] or "Battery"
        if "owner_name" in d:
            ch["owner_name"] = str(d["owner_name"]).strip()[:24] or "Me"
        if "enabled" in d:
            ch["remote_enabled"] = bool(d["enabled"])
        on = ch.get("remote_enabled", db.settings()["remote_enabled"])
        if on and not ch.get("remote_emails", db.settings()["remote_emails"]):
            return bad("Remote needs at least one full-control email" if "remote_emails" in ch
                       else "Add your Google email under Full control first")
        db.set_settings(ch)
        db.add_action(db.settings()["owner_name"], "remote access changed",
                      ", ".join(f"{k} {v}" for k, v in ch.items()) or "config updated")
        remote.reload()
    s, (c, src) = db.settings(), remote.config_source()
    return jsonify({"enabled": s["remote_enabled"], "emails": s["remote_emails"], "viewers": s["remote_viewers"],
                    "site_name": s["site_name"],
                    "owner_name": s["owner_name"], "project": c.get("projectId"), "config_source": src,
                    "url": f"https://{c['projectId']}.web.app" if c.get("projectId") else None,
                    "state": remote.state, "error": remote.error, "last_push": remote.last_push,
                    "site": (db.private("remote_auth") or {}).get("uid")})


def run_cmd(result):
    ok, msg = result
    return (jsonify(ctl.status()) if ok else bad(msg))


@app.post("/api/tonight")
def api_tonight():
    return run_cmd(cmds.tonight((request.get_json(force=True) or {}).get("pct", 0)))


@app.post("/api/control")
def api_control():
    return run_cmd(cmds.control((request.get_json(force=True) or {}).get("enabled")))


@app.post("/api/override")
def api_override():
    d = request.get_json(force=True) or {}
    return run_cmd(cmds.override(d.get("mode"), d.get("minutes", 60)))


def shutdown(signum=None, frame=None):
    """Ctrl+C / SIGTERM (e.g. systemctl stop): stop controlling, inverter -> self-consumption, exit."""
    import failsafe
    ctl.stopped = True
    ctl.busy.acquire(timeout=15)  # let a running step finish so it can't re-command after us
    failsafe.to_self(f"app stopped ({signal.Signals(signum).name if signum else 'exit'})", inv=inv, db=db)
    os._exit(0)


if __name__ == "__main__":
    import signal
    for sig in ("SIGINT", "SIGTERM", "SIGBREAK"):
        if hasattr(signal, sig):
            signal.signal(getattr(signal, sig), shutdown)
    threading.Thread(target=ctl.run, daemon=True).start()
    remote.start()
    updater.start()
    modhost.start()
    host = "127.0.0.1" if args.local_only else "0.0.0.0"
    print(f"Sundown: http://localhost:{args.port}  (inverter {inv.host or 'not set'}, db {args.db})", flush=True)
    try:
        from waitress import serve
        serve(app, host=host, port=args.port, threads=8)
    except ImportError:
        app.run(host=host, port=args.port, debug=False, threaded=True)
