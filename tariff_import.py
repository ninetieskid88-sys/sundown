"""
Pull tariffs out of an energy fact sheet (Victorian Energy Fact Sheet PDF, or pasted plan text).
Rule-based, offline, no AI. Always returns a preview for the user to check before applying.
"""
import io
import re

TIME = r"(\d{1,2}(?::\d{2})?\s*(?:am|pm)|midnight|midday|noon)"
RATE_C = r"(\d+(?:\.\d+)?)\s*c(?:ents?)?\s*(?:/|per)\s*kwh"
_T1 = TIME.replace("(", "(?P<t1>", 1)
_T2 = TIME.replace("(", "(?P<t2>", 1)
TIMED = re.compile(rf"^(?P<label>.*?)\b{_T1}\s*(?:-|–|—|to)\s*{_T2}(?P<mid>.*?)(?P<rate>\d+(?:\.\d+)?)\s*c(?:ents?)?\s*(?:/|per)\s*kwh", re.I)
FLAT = re.compile(rf"^(?P<label>[A-Za-z][A-Za-z /()-]{{0,40}}?)\s*{RATE_C}", re.I)
SUPPLY = re.compile(r"(?:daily\s+)?supply(?:\s+charge)?\s*(?:\(.*?\))?\s*:?\s*(?:\$\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*c(?:ents?)?)\s*(?:/|per)\s*day", re.I)
TIER = re.compile(rf"first\s+(\d+(?:\.\d+)?)\s*kwh.{{0,80}}?{RATE_C}", re.I | re.S)


def to_hhmm(t):
    t = t.strip().lower().replace(" ", "")
    if t in ("midnight",):
        return "00:00"
    if t in ("midday", "noon"):
        return "12:00"
    m = re.fullmatch(r"(\d{1,2})(?::(\d{2}))?(am|pm)", t)
    h, mi, ap = int(m.group(1)), int(m.group(2) or 0), m.group(3)
    h = (0 if h == 12 else h) if ap == "am" else (12 if h == 12 else h + 12)
    return f"{h:02d}:{mi:02d}"


def _spans(p):
    a, b = (int(t[:2]) * 60 + int(t[3:]) for t in (p["start"], p["end"]))
    return [(a, b)] if a < b else [(a, 1440), (0, b)]


def overlap(periods):
    """First pair of periods that share any time on a shared day, or None."""
    for i, p in enumerate(periods):
        for q in periods[i + 1:]:
            if "all" not in (p["days"], q["days"]) and p["days"] != q["days"]:
                continue
            if any(a < d and c < b for a, b in _spans(p) for c, d in _spans(q)):
                return p, q
    return None


def minutes(a, b):
    ma, mb = int(a[:2]) * 60 + int(a[3:]), int(b[:2]) * 60 + int(b[3:])
    return (mb - ma) % (24 * 60) or 24 * 60


def days_of(text):
    t = text.lower()
    if "weekend" in t or "sat" in t and "sun" in t:
        return "weekends"
    if "weekday" in t or "mon" in t and "fri" in t:
        return "weekdays"
    return "all"


def pdf_text(data):
    from pypdf import PdfReader
    r = PdfReader(io.BytesIO(data))
    return "\n".join((p.extract_text() or "") for p in r.pages[:10])


def _section(lines, start_pat, stop_pats):
    """Lines after the first line matching start_pat, up to a stop line."""
    out, on = [], False
    for ln in lines:
        if not on and re.search(start_pat, ln, re.I):
            on = True
            rest = re.split(start_pat, ln, maxsplit=1, flags=re.I)[-1]
            if rest.strip():
                out.append(rest.strip())
            continue
        if on:
            if any(re.search(p, ln, re.I) for p in stop_pats):
                break
            out.append(ln)
    return out


def _periods(lines):
    timed, flat = [], []
    for ln in lines:
        ln = ln.strip()
        m = TIMED.search(ln)
        if m:
            a, b = to_hhmm(m.group("t1")), to_hhmm(m.group("t2"))
            label = (m.group("label") + " " + m.group("mid")).strip(" :-–")
            timed.append({"name": label[:24] or "", "start": a, "end": b, "days": days_of(ln),
                          "rate": round(float(m.group("rate")) / 100, 5), "src": ln})
            continue
        m = FLAT.search(ln)
        if m:
            flat.append({"name": m.group("label").strip(" :-")[:24], "rate": round(float(m.group(2)) / 100, 5), "src": ln})
    return timed, flat


def _to_tariff(timed, flat, kind):
    """Pick a default rate (flat line, or the timed period covering most hours) + list of the other periods."""
    seen, uniq = set(), []
    for p in timed:  # same period found twice (section + plan text) -> keep one
        key = (p["start"], p["end"], p["days"], p["rate"])
        if key not in seen:
            seen.add(key)
            p["name"] = re.sub(r"\s+", " ", re.sub(r"week ?days?|week ?ends?|mon(day)?\s*-\s*fri(day)?|sat(urday)?|sun(day)?",
                                                   "", p["name"], flags=re.I)).strip(" :-–,")
            uniq.append(p)
    timed = uniq
    if not timed and not flat:
        return [], None
    if flat and not timed:
        return [], flat[0]["rate"]
    if flat:
        default = flat[0]["rate"]
        periods = timed
    else:
        biggest = max(timed, key=lambda p: (minutes(p["start"], p["end"]) if p["days"] == "all" else 0))
        default = biggest["rate"]
        periods = [p for p in timed if p is not biggest]
    rates = sorted({p["rate"] for p in periods})
    for p in periods:
        if not p["name"] or re.fullmatch(r"[\d\s:apm-]*", p["name"], re.I):
            if kind == "export":
                p["name"] = "Peak" if p["rate"] == max(rates) else "Feed-in"
            else:
                p["name"] = "Peak" if p["rate"] == max(rates) else ("Off-peak" if p["rate"] == min(rates) and p["rate"] < default else "Shoulder")
    periods.sort(key=lambda p: -p["rate"])  # dearest first so it wins any overlap
    return [{k: p[k] for k in ("name", "start", "end", "days", "rate")} for p in periods], default


def _parse_inline(text):
    text = text.replace(" ", " ")
    lines = [re.sub(r"\s+", " ", ln).strip() for ln in text.splitlines() if ln.strip()]
    res = {"plan": None, "offer_id": None, "retailer": None, "release_date": None, "distributor": None,
           "supply_daily": None, "import_tariffs": [], "import_default": None,
           "export_tariffs": [], "export_default": None, "warnings": [], "matched": []}

    m = re.search(r"([A-Z][\w&. ]+?Pty Ltd|[A-Z][\w&. ]+?Pty Limited|[A-Z][\w&. ]+?Limited)\s*[—–-]\s*(.+?)\s*Offer ID:\s*(\w+)", text)
    if m:
        res["retailer"], res["plan"], res["offer_id"] = m.group(1).strip(), m.group(2).strip(), m.group(3)
    else:
        m = re.search(r"Offer ID:?\s*(\w+)", text)
        res["offer_id"] = m.group(1) if m else None
    for k, pat in (("release_date", r"Release date\s+([\d/-]+)"), ("distributor", r"Distributor\s+([A-Za-z ]+?)(?:\s{2,}|$|\n)")):
        m = re.search(pat, text)
        res[k] = m.group(1).strip() if m else None

    m = SUPPLY.search(text)
    if m:
        res["supply_daily"] = round(float(m.group(1)) if m.group(1) else float(m.group(2)) / 100, 5)
        res["matched"].append(m.group(0))
    else:
        res["warnings"].append("No daily supply charge found.")

    # buy: "Usage charge" block (fact sheet) up to the feed-in section
    usage = _section(lines, r"usage charges?|electricity charges|usage rates?", [r"feed-?in", r"^daily supply charge:", r"greenpower", r"^kwh:"])
    timed, flat = _periods(usage)
    if not timed and not flat:  # plain text: any rate line that isn't feed-in / supply
        timed, flat = _periods([ln for ln in lines if not re.search(r"feed|solar|export|supply|greenpower", ln, re.I)])
    res["import_tariffs"], res["import_default"] = _to_tariff(timed, flat, "import")
    res["matched"] += [p["src"] for p in timed + flat]
    if res["import_default"] is None:
        res["warnings"].append("No usage (buy) rates found.")

    # sell: feed-in section(s)
    fit = _section(lines, r"feed-?in tariff options|feed-?in tariffs?|solar feed-?in", [r"greenpower", r"this fact sheet", r"^fees"])
    timed, flat = _periods([ln for ln in fit if not re.search(r"greenpower", ln, re.I)])
    flat = [f for f in flat if re.search(r"feed|retailer|solar|export|tariff|anytime|other", f["name"], re.I)] or flat
    if not flat:  # plain text: "Feed-in 5c/kWh", "Solar export 3c per kWh"
        for ln in lines:
            if re.search(r"feed|solar|export|sell", ln, re.I) and not TIMED.search(ln):
                _, f2 = _periods([ln])
                flat += f2
    # timed feed-in can also be written in the incentives/plan text, e.g. "5pm - 9pm ... 25c/kWh"
    for ln in lines:
        if re.search(r"feed|export|sell|battery", ln, re.I) and TIMED.search(ln) and ln not in usage:
            t2, _ = _periods([ln])
            new = [t for t in t2 if not any((t["start"], t["end"], t["rate"]) == (o["start"], o["end"], o["rate"]) for o in timed)]
            for t in new:
                t["name"] = ""
                res["warnings"].append(f"Feed-in period read from plan text, please check: “{ln[:90]}”")
            timed += new
    res["export_tariffs"], res["export_default"] = _to_tariff(timed, flat, "export")
    res["matched"] += [p["src"] for p in timed + flat]
    if res["export_default"] is None:
        res["warnings"].append("No feed-in rate found.")

    tier = TIER.search(text)
    if tier:
        res["warnings"].append(f"Tiered rate found (first {tier.group(1)} kWh/day at {tier.group(2)}c). "
                               "Tiers aren't modelled yet: the standard rate is used for all kWh.")
    if res["import_tariffs"] and any(p["days"] != "all" for p in res["import_tariffs"]):
        res["warnings"].append("Some periods are weekday/weekend only: check the days.")
    return res


# ---------- layout 2: retailer web pages / plan pages ----------
# Label, unit and number on separate lines, times described in sentences, e.g.
#   Evening peak FiT / c/kWh excl GST. / 25.5
#   "Evening peak feed-in tariff (FiT) applies from 5pm to 9pm every day."
#   "Off peak is all other times."
NUM_LINE = re.compile(r"^\$?\s*(\d+(?:\.\d+)?)\s*(c|¢|cents?)?$", re.I)
UNIT = re.compile(r"(c|¢|cents?|\$)\s*(/|per)\s*(kwh|day)", re.I)
SELL = re.compile(r"\b(fit|feed|export|solar|buy ?back|sell)", re.I)
SENT_TIME = re.compile(r"^(?P<who>.+?)\s+(?:charges?\s+|rates?\s+)?(?:appl(?:y|ies)|is|are|runs?)\s+(?:from\s+|between\s+)?"
                       r"(?P<t1>\d{1,2}(?::\d{2})?\s*(?:am|pm)|midnight|midday|noon)\s*(?:to|-|–|and|until)\s*"
                       r"(?P<t2>\d{1,2}(?::\d{2})?\s*(?:am|pm)|midnight|midday|noon)(?P<rest>.*)$", re.I)
SENT_OTHER = re.compile(r"^(?P<who>.+?)\s+(?:charges?\s+|rates?\s+)?(?:appl(?:y|ies)\s+(?:at\s+)?|is\s+|are\s+)?(?:at\s+)?all other times", re.I)


def _norm(label):
    t = label.lower().replace("-", " ")
    t = re.sub(r"\(.*?\)|\bfeed ?in\b|\btariffs?\b|\bfit\b|\bcharges?\b|\brates?\b|\bthe\b|\bsolar\b|\bexport\b", " ", t)
    return re.sub(r"\s+", " ", t).strip()


def _blocks(lines):
    """[(label, unit, value)] from label / unit / number line groups."""
    out, pending = [], []
    for ln in lines:
        m = NUM_LINE.match(ln)
        if m and pending:
            unit = next((p for p in pending if UNIT.search(p)), "")
            names = [p for p in pending if not UNIT.search(p)]
            label = names[-1] if names else unit
            out.append((label, unit or " ".join(pending), float(m.group(1)), " / ".join(pending + [ln])))
            pending = []
        elif not m:
            pending = (pending + [ln])[-3:]
    return out


def _parse_blocks(text):
    # a table copied from a web page comes as tab-separated cells: one cell per line
    text = re.sub(r"\t|[ \u00a0]{3,}", "\n", text.replace("\u00a0", " "))
    lines = [re.sub(r"\s+", " ", ln).strip() for ln in text.splitlines() if ln.strip()]
    res = {"plan": None, "offer_id": None, "retailer": None, "release_date": None, "distributor": None,
           "supply_daily": None, "import_tariffs": [], "import_default": None,
           "export_tariffs": [], "export_default": None, "warnings": [], "matched": []}
    m = re.search(r"Offer ID:?\s*(\w+)", text)
    res["offer_id"] = m.group(1) if m else None

    # time sentences: name -> (start, end, days) or "other"
    times = {}
    for ln in lines:
        m = SENT_TIME.match(ln.rstrip("."))
        if m:
            times[(_norm(m.group("who")), bool(SELL.search(m.group("who"))))] = (
                to_hhmm(m.group("t1")), to_hhmm(m.group("t2")), days_of(m.group("rest")))
            continue
        m = SENT_OTHER.match(ln.rstrip("."))
        if m:
            times[(_norm(m.group("who")), bool(SELL.search(m.group("who"))))] = "other"

    buy, sell = [], []
    for label, unit, val, src in _blocks(lines):
        u = unit.lower()
        if "day" in u:
            if res["supply_daily"] is None:
                res["supply_daily"] = round(val if "$" in u else val / 100, 5)
                res["matched"].append(src)
            continue
        if "kwh" not in u:
            continue
        rate = round(val / 100 if "$" not in u else val, 5)
        is_sell = bool(SELL.search(label) or SELL.search(unit))
        key = (_norm(label), is_sell)
        when = times.get(key)
        if when is None:  # e.g. "Peak" vs sentence "Peak charges": try the same name ignoring buy/sell
            when = next((v for (n, s), v in times.items() if n == key[0] and s == is_sell), None)
        (sell if is_sell else buy).append({"label": label, "rate": rate, "when": when, "src": src})
        res["matched"].append(src)

    for kind, items in (("import", buy), ("export", sell)):
        periods, default = [], None
        for it in items:
            if it["when"] == "other":
                default = it["rate"]
            elif isinstance(it["when"], tuple):
                a, b, d = it["when"]
                periods.append({"name": it["label"][:24], "start": a, "end": b, "days": d, "rate": it["rate"]})
            elif default is None:
                default = it["rate"]
                if len(items) > 1:
                    res["warnings"].append(f"No times found for “{it['label']}”: used as the rate for all other times.")
            else:
                res["warnings"].append(f"No times found for “{it['label']}” ({it['rate'] * 100:g}c): skipped, add it by hand.")
        if default is None and periods:  # every rate was timed: cheapest-covering one becomes the default
            big = max(periods, key=lambda p: minutes(p["start"], p["end"]))
            default = big["rate"]
            periods.remove(big)
        periods.sort(key=lambda p: -p["rate"])
        res[f"{kind}_tariffs"], res[f"{kind}_default"] = periods, default

    for k, msg in (("supply_daily", "No daily supply charge found."), ("import_default", "No usage (buy) rates found."),
                   ("export_default", "No feed-in rate found.")):
        if res[k] is None:
            res["warnings"].append(msg)
    return res


def _score(r):
    return sum(r[k] is not None for k in ("supply_daily", "import_default", "export_default")) * 10 + \
        len(r["import_tariffs"]) + len(r["export_tariffs"])


HEAD_BUY = re.compile(r"^(buy|buying|usage|import|consumption|general usage|electricity usage)(\s*[·:-].*)?$", re.I)
HEAD_SELL = re.compile(r"^(sell|selling|feed[- ]?in|export|solar|fit)(\s*[·:-].*)?$", re.I)
HEAD_SUPPLY = re.compile(r"^supply$", re.I)
RANGE_LINE = re.compile(rf"^{TIME.replace('(', '(?:', 1)}\s*(?:-|–|—|to)\s*{TIME.replace('(', '(?:', 1)}(.*)$", re.I)
RATE_LINE = re.compile(r"^(\$)?\s*(\d+(?:\.\d+)?)\s*(c|¢|cents?)?\s*(?:/|per)?\s*(kwh|day)?\s*(?:excl\.? gst|incl\.? gst)?$", re.I)
OTHER = re.compile(r"^(all other times|any ?time|other times|off[- ]?peak.*other.*)$", re.I)


def _parse_list(text):
    """List layout, e.g. copied from this app's preview or a comparison site:
    Buy / Peak / 3 pm–9 pm / 33.968c / All other times / 19.459c / Sell / ... / Daily supply charge / $1.19/day"""
    text = re.sub(r"\t|[  ]{3,}", "\n", text.replace(" ", " "))
    lines = [re.sub(r"\s+", " ", ln).strip() for ln in text.splitlines() if ln.strip()]
    res = {"plan": None, "offer_id": None, "retailer": None, "release_date": None, "distributor": None,
           "supply_daily": None, "import_tariffs": [], "import_default": None,
           "export_tariffs": [], "export_default": None, "warnings": [], "matched": []}
    side, name, when, supply_next = None, None, None, False
    for ln in lines:
        if HEAD_BUY.match(ln):
            side, name, when = "import", None, None
            continue
        if HEAD_SELL.match(ln):
            side, name, when = "export", None, None
            continue
        if HEAD_SUPPLY.match(ln) or re.search(r"supply", ln, re.I) and not re.search(r"\d", ln):
            supply_next = True
            continue
        m = RANGE_LINE.match(ln)
        if m:
            t1, t2 = re.findall(TIME, ln, re.I)[:2]
            when = (to_hhmm(t1), to_hhmm(t2), days_of(m.group(m.lastindex) or ""))
            continue
        m = RATE_LINE.match(ln)
        if m and (m.group(1) or m.group(3) or m.group(4)):
            dollars, val, unit = bool(m.group(1)), float(m.group(2)), (m.group(4) or "").lower()
            if supply_next or unit == "day":
                if res["supply_daily"] is None:
                    res["supply_daily"] = round(val if dollars else val / 100, 5)
                    res["matched"].append(ln)
                supply_next = False
                continue
            rate = round(val if dollars else val / 100, 5)
            if side and name:
                if when:
                    res[f"{side}_tariffs"].append({"name": name, "start": when[0], "end": when[1],
                                                   "days": when[2], "rate": rate})
                elif OTHER.match(name) or res[f"{side}_default"] is None:
                    res[f"{side}_default"] = rate
                res["matched"].append(f"{name} {ln}")
            name, when = None, None
            continue
        name, when = ln, None
        if not side and SELL.search(ln):
            side = "export"
    if res["supply_daily"] is None:
        res["warnings"].append("No daily supply charge found.")
    if not res["import_tariffs"] and res["import_default"] is None:
        res["warnings"].append("No usage (buy) rates found.")
    if not res["export_tariffs"] and res["export_default"] is None:
        res["warnings"].append("No feed-in rate found.")
    return res


def parse(text):
    """Try each layout, keep whichever found most."""
    best = _parse_inline(text)
    for fn in (_parse_blocks, _parse_list):
        try:
            r = fn(text)
        except Exception:
            continue
        if _score(r) > _score(best):
            best = r
    for k, label in (("import_tariffs", "Buy"), ("export_tariffs", "Sell")):
        clash = overlap(best[k])
        if clash:
            a, b = clash
            best["warnings"].append(f"{label}: '{a['name']}' overlaps '{b['name']}'. Check the plan text.")
            best["overlap"] = True
    return best
