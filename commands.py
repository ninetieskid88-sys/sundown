"""User commands, shared by the local dashboard and the Firebase remote. Each returns (ok, message)."""
import re
import time
from datetime import datetime, timedelta

from controller import MODES

HHMM = re.compile(r"([01]\d|2[0-3]):[0-5]\d")
EMAIL = re.compile(r"[^@\s]+@[^@\s]+\.[a-z]{2,}", re.I)


class Commands:
    def __init__(self, db, ctl):
        self.db, self.ctl = db, ctl

    def owner(self):
        return self.db.settings()["owner_name"]

    def control(self, on, who=None):
        who = who or self.owner()
        on = bool(on)
        if on and not self.ctl.inv.host:
            return False, "Set the inverter IP first (Control → Inverter)"
        self.db.set_settings({"control_enabled": on, "override": None})
        self.db.add_action(who, "Automatic control on" if on else "Automatic control off",
                           "from remote" if "remote" in who else "from dashboard")
        if not on:
            self.ctl.request_self(who, "control switched off")
        return True, "Auto control on" if on else "Stopped · self-use"

    def override(self, mode, minutes=60, who=None):
        who = who or self.owner()
        if mode not in MODES:
            return False, f"mode must be one of {', '.join(MODES)}"
        if not self.db.settings()["control_enabled"]:
            return False, "Turn automatic control on first"
        if mode != "auto" and self.ctl.read_fails >= 3:
            return False, "The hub can't reach the inverter right now" + (f": {self.ctl.error}" if self.ctl.error else "")
        if mode == "auto":
            self.db.set_settings({"override": None})
            self.db.add_action(who, "override cleared", "back to Auto")
            return True, "Back to Auto"
        if minutes in (None, "", 0, "0"):  # no limit: stays until changed (still cleared on app restart)
            self.db.set_settings({"override": {"mode": mode, "until": None, "who": who}})
            self.db.add_action(who, f"override {mode}", "no time limit, until changed")
            return True, f"{mode.capitalize()} until you change it"
        try:
            mins = float(minutes)
        except (TypeError, ValueError):
            return False, "minutes must be a number"
        if not 1 <= mins <= 720:
            return False, "minutes must be 1–720"
        self.db.set_settings({"override": {"mode": mode, "until": time.time() + mins * 60, "who": who}})
        self.db.add_action(who, f"override {mode}", f"for {mins:g} min, then back to Auto")
        return True, f"{mode.capitalize()} for {mins:g} min"

    def export(self, p, who=None):
        """Export window, how far down to sell, and power. Never touches tariffs."""
        who = who or self.owner()
        s = self.db.settings()
        ch = {}
        ws, we = p.get("window_start", s["window_start"]), p.get("window_end", s["window_end"])
        if not (HHMM.fullmatch(str(ws)) and HHMM.fullmatch(str(we))):
            return False, "times must be HH:MM"
        if ws >= we:
            return False, "start must be before end (same day)"
        ch["window_start"], ch["window_end"] = ws, we
        if "export_enabled" in p:
            ch["export_enabled"] = bool(p["export_enabled"])
        if "morning_mode" in p:
            if p["morning_mode"] not in ("learned", "fixed"):
                return False, "overnight period end must be learned or fixed"
            ch["morning_mode"] = p["morning_mode"]
        if "reserve_until" in p:
            if not HHMM.fullmatch(str(p["reserve_until"])):
                return False, "times must be HH:MM"
            ch["reserve_until"] = p["reserve_until"]
        if "stop" in p:
            if p["stop"] == "smart":
                ch["reserve_mode"] = "smart"
            else:
                try:
                    stop = int(float(p["stop"]))
                except (TypeError, ValueError):
                    return False, "stop SoC must be a number"
                if p.get("lower_floor") and 5 <= stop < s["floor_soc"]:
                    ch["floor_soc"] = stop  # user confirmed lowering the app's floor
                elif not s["floor_soc"] <= stop <= 100:
                    return False, f"sell down to {s['floor_soc']}–100% (floor is {s['floor_soc']}%)"
                ch["reserve_mode"], ch["stop_soc"] = "fixed", stop
        if "max_power" in p:
            try:
                pw = int(float(p["max_power"]))
            except (TypeError, ValueError):
                return False, "power must be a number"
            if not 100 <= pw <= 10000:
                return False, "power 0.1–10 kW"
            ch["max_power"] = pw
        if "charge_power" in p:
            try:
                cp = int(float(p["charge_power"]))
            except (TypeError, ValueError):
                return False, "charge power must be a number"
            if not 100 <= cp <= 10000:
                return False, "charge power 0.1–10 kW"
            ch["charge_power"] = cp
        s = {**s, "reserve_until": s["reserve_until_fixed"]}     # edits the fixed time, not the learned one
        changed = {k: v for k, v in ch.items() if s.get(k) != v}
        if not changed:
            return True, "No change"
        self.db.set_settings(changed)
        self.ctl.reserve_ts = 0
        self.db.add_action(who, "export settings changed", ", ".join(("export on" if v else "export paused") if k == "export_enabled" else f"{k} {s.get(k)} -> {v}" for k, v in changed.items()))
        return True, "Export settings saved"

    def tonight(self, pct, who=None):
        who = who or self.owner()
        """One-night extra reserve on top of the stop SoC (today's window, or tomorrow's if today's is over)."""
        try:
            pct = int(float(pct))
        except (TypeError, ValueError):
            return False, "pct must be a number"
        if not 0 <= pct <= 80:
            return False, "extra must be 0–80%"
        s = self.db.settings()
        now = datetime.now()
        day = now if now.strftime("%H:%M") < s["window_end"] else now + timedelta(days=1)
        self.db.set_settings({"tonight_extra": {"date": day.strftime("%Y-%m-%d"), "pct": pct} if pct else None})
        base, _ = self.ctl.base_stop(s)
        when = "tonight" if day.date() == now.date() else "tomorrow night"
        self.db.add_action(who, f"extra reserve {when} +{pct}%" if pct else "extra reserve cleared",
                           f"stop SoC {min(100, base + pct)}% instead of {base}%" if pct else f"back to {base}%")
        return True, f"Keeping +{pct}% {when}" if pct else "Extra cleared"

    def share(self, p, who=None):
        """Add or remove a view-only email (a mate who can see this battery but not change it)."""
        who = who or self.owner()
        s = self.db.settings()
        viewers = list(s["remote_viewers"])
        add, rem = str(p.get("add") or "").strip().lower(), str(p.get("remove") or "").strip().lower()
        if add:
            if not EMAIL.fullmatch(add):
                return False, "That isn't an email address"
            if add in [e.lower() for e in s["remote_emails"]]:
                return False, "That account already has full control"
            if add in viewers:
                return True, "Already shared"
            if len(viewers) >= 20:
                return False, "Up to 20 view-only people"
            viewers.append(add)
            msg = f"Shared with {add} (view only)"
        elif rem:
            if rem not in viewers:
                return True, "Not shared"
            viewers.remove(rem)
            msg = f"Stopped sharing with {rem}"
        else:
            return False, "Nothing to change"
        self.db.set_settings({"remote_viewers": viewers})
        self.db.add_action(who, "sharing changed", msg)
        return True, msg
