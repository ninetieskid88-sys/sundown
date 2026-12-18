"""Energy and money from the readings table. Each row = average W over the previous dt seconds."""
import math
import re
import time
from datetime import datetime, timedelta

DT = "COALESCE(dt, 30)"
LT = "'unixepoch', 'localtime'"
HM = f"strftime('%H:%M', ts, {LT})"
DOW = f"strftime('%w', ts, {LT})"  # 0 = Sunday
FMT = {"hour": "%H", "day": "%Y-%m-%d", "month": "%Y-%m"}
ZERO = {"exp": 0, "imp": 0, "exp_usd": 0, "imp_usd": 0, "pv": 0, "load": 0, "chg": 0, "dis": 0, "secs": 0, "saved_usd": 0}
_T = re.compile(r"([01]\d|2[0-3]):[0-5]\d")


# ---------- tariffs -> SQL ----------
def _cond(p):
    a, b = p["start"], p["end"]
    if not (_T.fullmatch(a) and _T.fullmatch(b)):
        raise ValueError("bad tariff time")
    c = f"({HM} >= '{a}' AND {HM} < '{b}')" if a < b else f"({HM} >= '{a}' OR {HM} < '{b}')"
    if p.get("days") == "weekdays":
        c += f" AND {DOW} NOT IN ('0','6')"
    elif p.get("days") == "weekends":
        c += f" AND {DOW} IN ('0','6')"
    return c


def rate_sql(periods, default):
    """SQL expression giving $/kWh for the row's local time."""
    if not periods:
        return repr(float(default))
    whens = " ".join(f"WHEN {_cond(p)} THEN {float(p['rate'])!r}" for p in periods)
    return f"(CASE {whens} ELSE {float(default)!r} END)"


def index_sql(periods):
    if not periods:
        return "-1"
    whens = " ".join(f"WHEN {_cond(p)} THEN {i}" for i, p in enumerate(periods))
    return f"(CASE {whens} ELSE -1 END)"


def rate_at(ts, periods, default):
    """$/kWh at a moment (same rules as rate_sql)."""
    d = datetime.fromtimestamp(ts)
    hm, wk = d.strftime("%H:%M"), d.weekday() >= 5
    for p in periods:
        a, b = p["start"], p["end"]
        if not (a <= hm < b if a < b else (hm >= a or hm < b)):
            continue
        if p.get("days") == "weekdays" and wk or p.get("days") == "weekends" and not wk:
            continue
        return float(p["rate"])
    return float(default)


def inverter_day(db, s, a=None):
    """Today's totals straight from the inverter's own counters (kWh, $), or None before the first sample.
    Solar, battery charge and discharge: the inverter's daily registers. Grid import / export: the meter's
    lifetime totals now minus at midnight (the inverter's daily grid registers read 0 on the SH-RS).
    House = solar + import + discharge - export - charge."""
    a = a or day_bounds()[0]
    rows = db.query("SELECT * FROM inv_totals WHERE ts >= ? AND ts < ? ORDER BY ts", (a - 300, a + 86400))
    today = [r for r in rows if r["ts"] >= a]
    if not today:
        return None
    last = today[-1]
    base = rows[0] if rows[0]["ts"] < a else (today[0] if today[0]["ts"] < a + 300 else None)
    out = {"pv": last["d_pv"], "chg": last["d_chg"], "dis": last["d_dis"], "ts": last["ts"], "grid_ok": bool(base)}
    if base:
        out["imp"], out["exp"] = last["imp"] - base["imp"], last["exp"] - base["exp"]
        iu = eu = 0.0
        for p, q in zip(rows, rows[1:]):
            if q["ts"] < a:
                continue
            iu += (q["imp"] - p["imp"]) * rate_at(q["ts"], s["import_tariffs"], s["import_default"])
            eu += (q["exp"] - p["exp"]) * rate_at(q["ts"], s["export_tariffs"], s["export_default"])
        out["imp_usd"], out["exp_usd"] = iu, eu
        out["load"] = out["pv"] + out["imp"] + out["dis"] - out["exp"] - out["chg"]
    return out


def apply_inverter_day(tot, inv):
    """Replace Sundown's own integrated totals with the inverter's where it has them."""
    if not inv:
        return tot
    tot = dict(tot)
    for k in ("pv", "chg", "dis", "imp", "exp", "imp_usd", "exp_usd", "load"):
        if k in inv:
            tot[k] = round(inv[k], 4)
    tot["net_usd"] = tot["exp_usd"] - tot["imp_usd"] - tot.get("supply_usd", 0)
    tot["source"] = "inverter" if inv["grid_ok"] else "inverter (solar, battery)"
    return tot


def _rates(s):
    return rate_sql(s["export_tariffs"], s["export_default"]), rate_sql(s["import_tariffs"], s["import_default"])


# ---------- queries ----------
def _keys(a, b, bucket):
    t = datetime.fromtimestamp(a)
    end = datetime.fromtimestamp(b)
    keys = []
    while t < end and len(keys) < 2000:
        keys.append(t.strftime(FMT[bucket]))
        if bucket == "hour":
            t += timedelta(hours=1)
        elif bucket == "day":
            t += timedelta(days=1)
        else:
            t = (t.replace(day=1) + timedelta(days=32)).replace(day=1)
    return keys


def supply_days(a, b):
    """Whole days of supply charge in [a, b), counting only days that have started."""
    b = min(b, time.time())
    return 0 if b <= a else math.ceil((b - a) / 86400 - 0.01)


def _breakdown(db, a, b, periods, default, sign):
    """kWh and $ per tariff period. sign +1 = export (grid > 0), -1 = import."""
    flow = "MAX(grid, 0)" if sign > 0 else "MAX(-grid, 0)"
    rows = db.query(
        f"""SELECT {index_sql(periods)} AS i, SUM({flow} * {DT}) / 3.6e6 AS kwh,
                   SUM({flow} * {DT} * {rate_sql(periods, default)}) / 3.6e6 AS usd
            FROM readings WHERE ts >= ? AND ts < ? GROUP BY i""", (a, b))
    got = {r["i"]: r for r in rows}
    out = []
    for i, p in enumerate(periods):
        r = got.get(i, {"kwh": 0, "usd": 0})
        out.append({"name": p["name"], "start": p["start"], "end": p["end"], "days": p.get("days", "all"),
                    "rate": p["rate"], "kwh": r["kwh"] or 0, "usd": r["usd"] or 0})
    r = got.get(-1, {"kwh": 0, "usd": 0})
    out.append({"name": "All other times", "rate": default, "kwh": r["kwh"] or 0, "usd": r["usd"] or 0})
    return out


def energy(db, a, b, bucket, s):
    er, ir = _rates(s)
    rows = db.query(f"""
        SELECT strftime('{FMT[bucket]}', ts, {LT}) AS k,
          SUM(MAX(grid, 0) * {DT}) / 3.6e6 AS exp,
          SUM(MAX(-grid, 0) * {DT}) / 3.6e6 AS imp,
          SUM(MAX(grid, 0) * {DT} * {er}) / 3.6e6 AS exp_usd,
          SUM(MAX(-grid, 0) * {DT} * {ir}) / 3.6e6 AS imp_usd,
          SUM(MAX(MAX(load, 0) - MAX(-grid, 0), 0) * {DT} * {ir}) / 3.6e6 AS saved_usd,
          SUM(MAX(pv, 0) * {DT}) / 3.6e6 AS pv,
          SUM(MAX(load, 0) * {DT}) / 3.6e6 AS load,
          SUM(MAX(bat, 0) * {DT}) / 3.6e6 AS chg,
          SUM(MAX(-bat, 0) * {DT}) / 3.6e6 AS dis,
          SUM({DT}) AS secs
        FROM readings WHERE ts >= ? AND ts < ? GROUP BY k ORDER BY k""", (a, b))
    have = {r["k"]: r for r in rows}
    today = datetime.now().strftime("%Y-%m-%d")
    buckets = []
    for k in _keys(a, b, bucket):
        e = dict(have.get(k) or ZERO)
        e["k"] = k
        if bucket == "day":
            e["supply_usd"] = s["supply_daily"] if k <= today else 0
        buckets.append(e)
    tot = {f: sum(x[f] or 0 for x in buckets) for f in ZERO}
    tot["supply_usd"] = supply_days(a, b) * s["supply_daily"]
    tot["supply_days"] = supply_days(a, b)
    tot["net_usd"] = tot["exp_usd"] - tot["imp_usd"] - tot["supply_usd"]
    tot["gain_usd"] = tot["net_usd"] + tot["saved_usd"]       # plus the import avoided by running the house on solar/battery
    tot["export_by"] = _breakdown(db, a, b, s["export_tariffs"], s["export_default"], +1)
    tot["import_by"] = _breakdown(db, a, b, s["import_tariffs"], s["import_default"], -1)
    return {"bucket": bucket, "buckets": buckets, "total": tot}


def power(db, a, b, step):
    return db.query(
        """SELECT CAST(ts / :st AS INT) * :st AS t, ROUND(AVG(pv)) pv, ROUND(AVG(load)) load,
                  ROUND(AVG(grid)) grid, ROUND(AVG(bat)) bat, ROUND(AVG(soc), 1) soc
           FROM readings WHERE ts >= :a AND ts < :b GROUP BY CAST(ts / :st AS INT) ORDER BY t""",
        {"a": a, "b": b, "st": step})


def nightly(db, a, b, s):
    """Per day: export inside the control window, $ (at the tariff rates), SoC at start/end of window."""
    er, ir = _rates(s)
    rows = db.query(
        f"""SELECT date(ts, {LT}) d, ts, grid, soc, {DT} dt, target, {er} er, {ir} ir FROM readings
            WHERE ts >= :a AND ts < :b AND {HM} >= :ws AND {HM} < :we ORDER BY ts""",
        {"a": a, "b": b, "ws": s["window_start"], "we": s["window_end"]})
    days = {}
    for r in rows:
        d = days.setdefault(r["d"], {"d": r["d"], "kwh": 0, "imp": 0, "usd": 0, "soc_start": r["soc"],
                                     "soc_end": r["soc"], "secs": 0, "forced_secs": 0})
        e, i = max(r["grid"], 0) * r["dt"] / 3.6e6, max(-r["grid"], 0) * r["dt"] / 3.6e6
        d["kwh"] += e
        d["imp"] += i
        d["usd"] += e * r["er"] - i * r["ir"]
        d["soc_end"] = r["soc"]
        d["secs"] += r["dt"]
        if (r["target"] or "").startswith("force discharge"):
            d["forced_secs"] += r["dt"]
    return [days.get(k) or {"d": k, "kwh": 0, "imp": 0, "usd": 0, "soc_start": None, "soc_end": None,
                            "secs": 0, "forced_secs": 0} for k in _keys(a, b, "day")]


def night_hours(s):
    """Overnight = end of the export window -> reserve_until. A window that ends in the morning (testing) falls
    back to 9 pm, so the night is still evening -> morning."""
    we, ru = s["window_end"], s["reserve_until"]
    return (we if we >= "12:00" else "21:00"), ru


def _mins(hm):
    return int(hm[:2]) * 60 + int(hm[3:])


def _nights(db, s, since):
    """House use per night since `since`, newest first. A night is labelled by the date it starts."""
    ns, ru = night_hours(s)
    ru_min = _mins(ru)
    rows = db.query(
        f"""SELECT g.*, (SELECT soc FROM readings WHERE ts = g.t0) soc_start,
                        (SELECT soc FROM readings WHERE ts = g.t1) soc_end FROM (
              SELECT date(ts, {LT}, '-{ru_min} minutes') night,
                     SUM(MAX(load, 0) * {DT}) / 3.6e6 AS load,
                     SUM(MAX(-grid, 0) * {DT}) / 3.6e6 AS imp,
                     SUM(MAX(-bat, 0) * {DT}) / 3.6e6 AS dis,
                     MAX(load) AS peak_w,
                     SUM({DT}) AS secs, MIN(ts) t0, MAX(ts) t1
              FROM readings
              WHERE ts >= :a AND ({HM} >= :ns OR {HM} < :ru)
              GROUP BY night) g ORDER BY night DESC""",
        {"a": since, "ns": ns, "ru": ru})
    full = ((24 * 60 - _mins(ns)) + ru_min) * 60
    tonight = (datetime.now() - timedelta(minutes=ru_min)).strftime("%Y-%m-%d")
    for r in rows:
        d = datetime.strptime(r["night"], "%Y-%m-%d")
        r["start"] = at(d, ns)
        r["end"] = at(d + timedelta(days=1), ru)
        r["complete"] = r["secs"] >= 0.9 * full and r["night"] != tonight
        r["running"] = r["night"] == tonight and time.time() < r["end"]
    return rows


def at(d, hm):
    return d.replace(hour=int(hm[:2]), minute=int(hm[3:]), second=0, microsecond=0).timestamp()


def overnight(db, s, nights=None):
    """Smart stop SoC = floor + (average of the last `nights` complete nights + buffer kWh) / battery kWh.
    Only finished nights with >= 90% data count."""
    nights = int(nights or s["learn_nights"])
    rows = _nights(db, s, time.time() - (nights * 3 + 3) * 86400)[:nights * 3 + 1]
    good = [r for r in rows if r["complete"]][:nights]
    avg = sum(r["load"] for r in good) / len(good) if good else None
    smart = need = None
    if avg is not None:
        need = avg + s["reserve_buffer_kwh"]
        smart = min(100, max(s["floor_soc"], int(math.ceil(s["floor_soc"] + need / s["battery_kwh"] * 100))))
    ns, ru = night_hours(s)
    return {"nights": rows[:14], "avg": avg, "count": len(good), "learn_nights": nights, "need_kwh": need,
            "smart_stop": smart, "ready": len(good) >= nights, "from": ns, "until": ru}


def overnight_log(db, s, days=30):
    """Last `days` nights, newest first, each with the running average of the `learn_nights` complete nights
    up to and including it (what smart reserve would have used the next evening)."""
    days = max(1, min(int(days), 400))
    n = int(s["learn_nights"])
    rows = _nights(db, s, time.time() - (days + n + 2) * 86400)
    have = {r["night"]: r for r in rows}
    ns, ru = night_hours(s)
    newest = datetime.now() - timedelta(minutes=_mins(ru))
    out = []
    for i in range(days + n):
        d = (newest - timedelta(days=i)).replace(hour=0, minute=0, second=0, microsecond=0)
        k = d.strftime("%Y-%m-%d")
        out.append(have.get(k) or {"night": k, "load": 0, "imp": 0, "dis": 0, "peak_w": None, "secs": 0,
                                   "soc_start": None, "soc_end": None, "start": at(d, ns),
                                   "end": at(d + timedelta(days=1), ru), "complete": False, "running": False})
    for i, r in enumerate(out):  # running average over older nights (list is newest first)
        good = [x["load"] for x in out[i:] if x["complete"]][:n]
        r["avg"] = sum(good) / len(good) if good else None
        r["avg_n"] = len(good)
    out = out[:days]
    good = [r for r in out if r["complete"]]
    loads = [r["load"] for r in good]
    summary = {"count": len(good), "avg": sum(loads) / len(loads) if loads else None,
               "min": min(good, key=lambda r: r["load"]) if good else None,
               "max": max(good, key=lambda r: r["load"]) if good else None,
               "imp": sum(r["imp"] for r in good), "last": good[0] if good else None,
               "running": out[0]["avg"] if out else None, "running_n": n, "from": ns, "until": ru, "days": days}
    return {"nights": out, "summary": summary}


def load_profile(db, days):
    """Average house and solar W per local half hour (48 slots) over the last `days` days,
    plus how many days of data that covers."""
    rows = db.query(
        f"""SELECT CAST(strftime('%H', ts, {LT}) AS INT) * 2 + CAST(strftime('%M', ts, {LT}) AS INT) / 30 AS slot,
                   SUM(MAX(load, 0) * {DT}) / SUM({DT}) AS load, SUM(MAX(pv, 0) * {DT}) / SUM({DT}) AS pv,
                   SUM({DT}) AS secs
            FROM readings WHERE ts >= ? GROUP BY slot""", (time.time() - days * 86400,))
    got = {r["slot"]: r for r in rows}
    load = [int(round(got[i]["load"])) if i in got else None for i in range(48)]
    pv = [int(round(got[i]["pv"])) if i in got else None for i in range(48)]
    return {"load": load, "pv": pv, "days": round(sum(r["secs"] for r in rows) / 86400, 1)}


_tail_prof = [0.0, None]


def window_tail(db, s, soc, stop, now=None):
    """kWh the house still takes from the battery between reaching the stop SoC and the end of the export
    window (the smart stop only covers the night after the window). Net of solar, from the 7-day profile; for
    the next 2 h the house's live load counts if it's higher (aircon on, oven...)."""
    now = now or time.time()
    if not s.get("export_enabled", True) or soc is None or not (s["window_start"] <= _hm(now) < s["window_end"]):
        return 0.0
    if time.time() - _tail_prof[0] > 3600 or _tail_prof[1] is None:
        _tail_prof[0], _tail_prof[1] = time.time(), load_profile(db, 7)
    prof = _tail_prof[1]
    C, P = float(s["battery_kwh"]), max((s["max_power"] or 5000) / 1000, 0.5)
    end = at(datetime.fromtimestamp(now), s["window_end"])
    r = db.query("SELECT AVG(MAX(load, 0)) AS l FROM readings WHERE ts >= ?", (now - 900,))
    load_now = r[0]["l"] if r and r[0]["l"] is not None else None        # last 15 min, so a kettle doesn't count
    tail = 0.0
    for _ in range(4):
        hit = now + max(0.0, soc - stop - tail / C * 100) / 100 * C / P * 3600
        tail, t = 0.0, hit
        while t < end:
            dt = min(300, end - t)
            i = _slot(t)
            load, pv = prof["load"][i], prof["pv"][i] or 0
            if load_now is not None and t < now + 7200:
                load = max(load or 0, load_now)
            if load is not None:
                tail += max(0.0, load - pv) / 1000 * dt / 3600
            t += dt
    return min(tail, (100 - stop) / 100 * C)


def day_bounds(t=None):
    d = datetime.fromtimestamp(t or time.time()).replace(hour=0, minute=0, second=0, microsecond=0)
    return d.timestamp(), (d + timedelta(days=1)).timestamp()


# ---------- Tonight chart (worked out here; the remote page only draws it) ----------
SLOT = 1800          # 30 min
BAT_KW = 10.0        # the inverter's own battery limit: self-consumption isn't capped by the export/charge power


def _hm(t):
    return datetime.fromtimestamp(t).strftime("%H:%M")


def _slot(t):
    d = datetime.fromtimestamp(t)
    return d.hour * 2 + (1 if d.minute >= 30 else 0)


def tonight(db, s, st, profiles, now=None):
    """Noon -> reserve_until in 30-min slots: what happened so far (from the readings) and what is expected from
    now on, simulated from the live SoC with the house's average load per half hour over 7/30/90/180/365 days.
    Same rules as the controller: export window -> forced discharge to the stop SoC, overrides, else
    self-consumption down to min SoC, then grid import."""
    now = now or time.time()
    r = st.get("reading")
    if not r:
        return None
    ru = s["reserve_until"]
    ns, _ = night_hours(s)
    nd = datetime.fromtimestamp(now)
    base = nd - timedelta(days=1) if now < at(nd, ru) else nd     # before 7 am it's last night's
    start, end = at(base, "12:00"), at(base + timedelta(days=1), ru)
    if now < start:
        start = math.floor(now / SLOT) * SLOT
    slots = []
    t = start
    while t <= end + 1:
        slots.append(t)
        t += SLOT
    n = len(slots)
    now_f = (now - slots[0]) / SLOT
    now_i = min(n - 1, max(0, math.floor(now_f)))
    # actual: 5-min rows averaged into the slots
    acc = [{"n": 0, "load": 0.0, "exp": 0.0, "imp": 0.0, "soc": None} for _ in slots]
    sold_k = sold_usd = night_a = used_k = 0.0
    rows = power(db, slots[0], now + 1, 300)
    win_day = base if at(base, s["window_start"]) >= slots[0] - 1 else base + timedelta(days=1)
    for x in rows:
        if x["load"] is None:
            continue
        k = math.floor((x["t"] - slots[0]) / SLOT)
        if 0 <= k < n:
            a = acc[k]
            a["n"] += 1
            a["load"] += x["load"]
            a["exp"] += max(x["grid"] or 0, 0)
            a["imp"] += max(-(x["grid"] or 0), 0)
            a["soc"] = x["soc"]
        d, hm = datetime.fromtimestamp(x["t"]), _hm(x["t"])
        e = max(x["grid"] or 0, 0) * 300 / 3.6e6
        if s["window_start"] <= hm < s["window_end"] and d.date() == win_day.date():
            sold_k += e
            used_k += x["load"] * 300 / 3.6e6
            sold_usd += e * rate_at(x["t"], s["export_tariffs"], s["export_default"])
        if (hm >= ns and d.date() == base.date()) or (hm < ru and d.date() > base.date()):
            night_a += x["load"] * 300 / 3.6e6
    actual = [None] * n
    for k, a in enumerate(acc):
        if a["n"] and k <= now_i:
            actual[k] = [round(a["load"] / a["n"] / 1000, 3), round(a["exp"] / a["n"] / 1000, 3),
                         round(a["imp"] / a["n"] / 1000, 3), a["soc"]]
    cols = lambda rows: {f: [x[j] if x else None for x in rows] for j, f in enumerate(("load", "exp", "imp", "soc"))}
    live = [round(r["load"] / 1000, 3), round(max(r["grid"], 0) / 1000, 3), round(max(-r["grid"], 0) / 1000, 3), r["soc"]]
    if actual[now_i] is None:
        actual[now_i] = live
    # projection, once per averaging period
    C = float(s["battery_kwh"])
    max_p = (s["max_power"] or 5000) / 1000
    ch_p = (s.get("charge_power") or s["max_power"] or 5000) / 1000
    floor_k = float(s["floor_soc"]) / 100 * C
    res = st.get("reserve") or {}
    # base stop (night need) + tonight's extra; what the house takes before the window ends is added per slot below,
    # the same as the controller does (it is not in res["stop"] before the window starts)
    stop = res.get("base") if res.get("base") is not None else res.get("stop")
    stop_k = float(stop if stop is not None else s["stop_soc"]) / 100 * C + float(res.get("extra") or 0) / 100 * C
    wend = at(win_day.replace(hour=0, minute=0, second=0, microsecond=0), s["window_end"])
    ov, ctl, ex = st.get("override"), st.get("control_enabled"), s.get("export_enabled", True)
    proj = {}
    for key, prof in profiles.items():
        if not prof or all(v is None for v in prof["load"]):
            continue
        known = [v for v in prof["load"] if v is not None]
        avg = sum(known) / len(known)
        soc = r["soc"] / 100 * C
        pj = [None] * n
        pj[now_i] = live
        to_sell = to_sell_usd = grid_k = grid_usd = night_p = win_load = 0.0
        runs_out = None
        for k in range(now_i, n - 1):
            t0, t1 = max(now, slots[k]), slots[k + 1]
            dt = (t1 - t0) / 3600
            if dt <= 0:
                continue
            i, hm = _slot(t0), _hm(t0)
            load = (prof["load"][i] if prof["load"][i] is not None else avg) / 1000
            pv = (prof["pv"][i] or 0) / 1000
            mode = "self"
            if ctl:
                if ov and (not ov.get("until") or ov["until"] > t0):
                    mode = ov["mode"] if ov["mode"] in ("sell", "hold", "charge") else "self"
                elif ex and s["window_start"] <= hm < s["window_end"]:
                    mode = "sell"
            exp = imp = 0.0
            if mode == "sell" and soc > stop_k + 0.01:
                if s.get("export_spread", True):    # same as the controller: spread over the hours left, min the house's need
                    hrs = max((wend - t0) / 3600, 0.05)
                    out = min(max_p, max((soc - stop_k) / hrs, load - pv, 0.5))
                    out = min(out, (soc - stop_k) / dt)
                else:
                    out = min(max_p, (soc - stop_k) / dt)
                soc -= out * dt
                net = out + pv - load
                exp, imp = (net, 0.0) if net >= 0 else (0.0, -net)
            elif mode == "charge":
                inn = min(ch_p, (C - soc) / dt)
                soc += inn * dt
                imp = inn + load - pv
                if imp < 0:
                    exp, imp = -imp, 0.0
            elif mode == "hold":
                net = pv - load
                exp, imp = (net, 0.0) if net >= 0 else (0.0, -net)
            else:
                net = pv - load
                if net >= 0:
                    c = min(net, BAT_KW, (C - soc) / dt)
                    soc += c * dt
                    exp = net - c
                else:
                    dis = min(-net, BAT_KW, max(0.0, soc - floor_k) / dt)
                    soc -= dis * dt
                    imp = -net - dis
            in_win = s["window_start"] <= hm < s["window_end"]
            if in_win:
                win_load += load * dt
                to_sell += exp * dt
                to_sell_usd += exp * dt * rate_at(t0, s["export_tariffs"], s["export_default"])
            if hm >= ns or hm < ru:
                night_p += load * dt
            if imp > 0.02:
                grid_k += imp * dt
                grid_usd += imp * dt * rate_at(t0, s["import_tariffs"], s["import_default"])
                if runs_out is None and not in_win and mode == "self":
                    runs_out = t0
            pj[k + 1] = [round(load, 3), round(exp, 3), round(imp, 3), round(soc / C * 100, 1)]
        proj[key] = {**cols(pj), "days": prof["days"],
                     "sum": {"win_load": round(win_load, 2), "to_sell": round(to_sell, 2), "to_sell_usd": round(to_sell_usd, 2),
                             "grid_kwh": round(grid_k, 2), "grid_usd": round(grid_usd, 2), "runs_out": runs_out,
                             "night_kwh": round(night_a + night_p, 2), "end_soc": round(soc / C * 100, 1),
                             "spare_kwh": round(soc - floor_k, 2)}}
    wd = win_day.replace(hour=0, minute=0, second=0, microsecond=0)
    fi = lambda hm: (at(wd, hm) - slots[0]) / SLOT
    return {"t0": slots[0], "n": n, "now_f": round(now_f, 3), "now_ts": now,
            "actual": cols(actual), "proj": proj, "sold_kwh": round(sold_k, 2), "used_kwh": round(used_k, 2), "sold_usd": round(sold_usd, 2),
            "window": {"from": fi(s["window_start"]), "to": fi(s["window_end"]),
                       "end_ts": at(wd, s["window_end"])} if ex else None,
            "night_from": ns, "night_until": ru}


# ---------- morning: when solar covers the house again (the end of "overnight") ----------
def sun_times(db, a, b, now=None):
    """Sun for one day from the logged solar: up = solar first at 50 W or more for 15 min, covers = solar first
    at or above the house load for 15 min, down = solar last at 50 W or more (only once it has stayed below that for
    30 min after 3 pm). Epoch seconds or None. Worked out here on the hub, the phone only draws it."""
    now = now or time.time()
    rows = power(db, a, b, 300)

    def first_run(ok):
        run = []
        for r in rows:
            if ok(r) and (not run or r["t"] - run[-1] == 300):
                run.append(r["t"])
                if len(run) == 3:
                    return run[0]
            else:
                run = [r["t"]] if ok(r) else []
        return None
    up = first_run(lambda r: (r["pv"] or 0) >= 50)
    cover = first_run(lambda r: r["pv"] is not None and r["load"] is not None and r["pv"] >= max(r["load"], 50))
    down = None
    good, run = [], []                 # end of the last stretch of 15+ min of solar (ignores a one-off blip)
    for r in rows + [{"t": None, "pv": 0}]:
        if (r["pv"] or 0) >= 50 and (not run or r["t"] - run[-1] == 300):
            run.append(r["t"])
        else:
            if len(run) >= 3:
                good = run
            run = [r["t"]] if (r["pv"] or 0) >= 50 else []
    if up and good:
        last = good[-1] + 300
        if b <= now or (now - last > 1800 and datetime.fromtimestamp(now).hour >= 15):
            down = last
    return {"up": up, "cover": cover, "down": down}


def mornings(db, days=30):
    """Each morning in the last `days`: the first time PV stayed at or above the house load for 15 minutes
    (03:00-12:00, 5-min averages). [{"d": "YYYY-MM-DD", "m": minutes after midnight}], oldest first."""
    rows = db.query(
        f"""SELECT CAST(ts / 300 AS INT) * 300 AS t, AVG(pv) pv, AVG(load) load FROM readings
            WHERE ts >= ? AND CAST(strftime('%H', ts, {LT}) AS INT) BETWEEN 3 AND 11
            GROUP BY CAST(ts / 300 AS INT) ORDER BY t""", (time.time() - days * 86400,))
    out, start, last, cnt = [], None, None, 0
    for r in rows:
        k = datetime.fromtimestamp(r["t"]).strftime("%Y-%m-%d")
        if out and out[-1]["d"] == k:
            continue
        ok = r["pv"] is not None and r["load"] is not None and r["pv"] >= max(r["load"], 50)
        if not ok:
            cnt = 0
        elif cnt and r["t"] - last == 300:
            cnt += 1
        else:
            start, cnt = r["t"], 1
        last = r["t"]
        if cnt == 3:
            s0 = datetime.fromtimestamp(start)
            out.append({"d": k, "m": s0.hour * 60 + s0.minute})
            cnt = 0
    return out


def morning(db, s, n=7):
    """Learned end of the night: average of the last n mornings (needs 3), rounded up to 5 min.
    Falls back to the fixed reserve_until. Also the chart groups: days (last 14), weeks (last 12, once there are
    14 mornings) and months (last 12, once there are 60)."""
    ms = mornings(db, 400)
    last = ms[-n:]
    learned = avg = None
    if len(last) >= 3:
        avg = sum(x["m"] for x in last) / len(last)
        m = int(math.ceil(avg / 5) * 5)
        learned = f"{m // 60:02d}:{m % 60:02d}"
    mean = lambda xs: round(sum(x["m"] for x in xs) / len(xs), 1)
    days = [{"d": x["d"], "m": x["m"], "diff": round(x["m"] - avg) if avg is not None else None} for x in ms[-14:]]
    weeks = None
    if len(ms) >= 14:
        weeks, end = [], datetime.strptime(ms[-1]["d"], "%Y-%m-%d")
        for w in range(11, -1, -1):
            b = end - timedelta(days=7 * w)
            a0 = b - timedelta(days=6)
            xs = [x for x in ms if a0.strftime("%Y-%m-%d") <= x["d"] <= b.strftime("%Y-%m-%d")]
            if xs:
                weeks.append({"d": a0.strftime("%Y-%m-%d"), "d2": b.strftime("%Y-%m-%d"), "m": mean(xs), "n": len(xs)})
    months = None
    if len(ms) >= 60:
        by = {}
        for x in ms:
            by.setdefault(x["d"][:7], []).append(x)
        months = [{"d": k, "m": mean(v), "n": len(v)} for k, v in sorted(by.items())[-12:]]
    if avg is not None:
        avg = int(math.ceil(avg / 5) * 5)     # the time actually used, so the chart, headline and differences agree
        for x in days:
            x["diff"] = x["m"] - avg
    return {"learned": learned, "avg": avg, "n": len(last), "need": 3,
            "total": len(ms), "groups": {"days": days, "weeks": weeks, "months": months}}
