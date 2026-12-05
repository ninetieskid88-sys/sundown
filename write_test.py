#!/usr/bin/env python3
"""
Sungrow SH10RS WRITE test: forced discharge for N minutes, then ALWAYS reverts to self-consumption.
Usage:  python write_test.py 192.168.1.50 [--power 3000] [--minutes 2]
Ctrl+C at any time -> reverts immediately.
"""
import argparse
import sys
import time
from datetime import datetime

from pymodbus.client import ModbusTcpClient

UNIT = 1
EMS_MODE, FORCE_CMD, FORCE_POWER = 13049, 13050, 13051
SELF, FORCED = 0, 2
CHARGE, DISCHARGE, STOP = 0xAA, 0xBB, 0xCC
MIN_SOC = 25.0  # refuse to start below this

ap = argparse.ArgumentParser()
ap.add_argument("host")
ap.add_argument("--power", type=int, default=3000, help="discharge watts (default 3000)")
ap.add_argument("--minutes", type=float, default=2)
args = ap.parse_args()
if not 100 <= args.power <= 10000:
    sys.exit("power must be 100-10000 W")
if not 0 < args.minutes <= 10:
    sys.exit("minutes must be 0-10")

c = ModbusTcpClient(args.host, port=502, timeout=5)
LOG = open("write_test.log", "a", encoding="utf-8")


def log(msg):
    line = f"{datetime.now():%Y-%m-%d %H:%M:%S}  {msg}"
    print(line)
    LOG.write(line + "\n")
    LOG.flush()


def _call(fn, *a, tries=4, **kw):
    """Call a pymodbus fn, coping with slave/device_id rename.
    WiNet-S often answers 'exception 4' when busy, so retry. Returns response or None."""
    for attempt in range(tries):
        time.sleep(0.15 if attempt == 0 else 0.5)  # WiNet-S message gap / back-off
        if not c.connected:
            c.connect()
        r = None
        for k in ("device_id", "slave", "unit"):
            try:
                r = fn(*a, **kw, **{k: UNIT})
                break
            except TypeError:
                continue
            except Exception as e:
                log(f"  modbus error: {e}")
                c.close()
                break
        if r is not None and not r.isError():
            return r
        if r is not None:
            log(f"  {fn.__name__}{a} -> {r} (try {attempt + 1}/{tries})")
    return None


def inp(addr, n=1):
    r = _call(c.read_input_registers, addr, count=n)
    return r.registers if r else None


def hold(addr):
    r = _call(c.read_holding_registers, addr, count=1)
    return r.registers[0] if r else None


def write(addr, val):
    return _call(c.write_register, addr, val) is not None


def s16(v):
    return v - 65536 if v > 32767 else v


def s32(r):
    v = (r[1] << 16) | r[0]
    return v - (1 << 32) if v > 0x7FFFFFFF else v


def status():
    soc = inp(13022)
    bat = inp(13021)
    exp = inp(13009, 2)
    load = inp(13007, 2)
    pv = inp(5016, 2)
    return {
        "soc": soc and soc[0] / 10,
        "bat": bat and s16(bat[0]),
        "exp": exp and s32(exp),
        "load": load and s32(load),
        "pv": pv and s32(pv),
        "mode": hold(EMS_MODE),
        "cmd": hold(FORCE_CMD),
    }


def fmt(s):
    cmd = hex(s["cmd"]) if s["cmd"] is not None else None
    return (f"SoC {s['soc']}%  batt {s['bat']} W  export {s['exp']} W  "
            f"load {s['load']} W  PV {s['pv']} W  mode {s['mode']} cmd {cmd}")


def revert():
    """Back to self-consumption. Retry until the inverter confirms it."""
    for attempt in range(1, 31):
        write(FORCE_CMD, STOP)
        write(EMS_MODE, SELF)
        time.sleep(1)
        if hold(EMS_MODE) == SELF:
            log(f"REVERTED to self-consumption (attempt {attempt})")
            return True
        log(f"revert not confirmed, retry {attempt}")
        time.sleep(2)
    log("!!! REVERT FAILED - set self-consumption manually in iSolarCloud NOW !!!")
    return False


# ---- pre-checks ----
if not c.connect():
    sys.exit(f"Can't connect to {args.host}:502")
s = status()
print("Before:", fmt(s))
if s["soc"] is None or s["mode"] is None:
    sys.exit("Can't read SoC/mode - aborting, nothing written")
if s["soc"] < MIN_SOC:
    sys.exit(f"SoC {s['soc']}% < {MIN_SOC}% - aborting, nothing written")
if s["mode"] != SELF:
    print(f"WARNING: EMS mode is {s['mode']}, not 0 (self-consumption). Something else may be in control.")

ans = input(f"\nForce DISCHARGE at {args.power} W for {args.minutes} min? Type yes: ")
if ans.strip().lower() != "yes":
    sys.exit("Cancelled, nothing written")

# ---- test ----
try:
    log(f"WRITE test start: discharge {args.power} W for {args.minutes} min (who: manual, why: write test)")
    ok = write(EMS_MODE, FORCED) and write(FORCE_CMD, DISCHARGE) and write(FORCE_POWER, args.power)
    if not ok:
        log("A write was rejected/failed")
        raise RuntimeError("write failed")
    time.sleep(2)
    m, cmd, p = hold(EMS_MODE), hold(FORCE_CMD), hold(FORCE_POWER)
    log(f"Readback: mode {m}  cmd {hex(cmd) if cmd is not None else None}  power {p} W")
    if m != FORCED or cmd != DISCHARGE:
        raise RuntimeError("inverter did not accept forced discharge")

    end = time.time() + args.minutes * 60
    fails = 0
    while time.time() < end:
        s = status()
        log(fmt(s))
        fails = fails + 1 if s["soc"] is None else 0
        if fails >= 3:
            raise RuntimeError("lost contact with inverter")
        if s["soc"] is not None and s["soc"] < MIN_SOC:
            raise RuntimeError("SoC below minimum")
        if s["mode"] is not None and s["mode"] != FORCED:
            log(f"Mode changed to {s['mode']} by something else (retailer battery control? iSolarCloud?)")
        time.sleep(10)
except KeyboardInterrupt:
    log("Ctrl+C - stopping")
except Exception as e:
    log(f"ERROR: {e}")
finally:
    revert()
    time.sleep(5)
    log("After: " + fmt(status()))
    c.close()
    LOG.close()
