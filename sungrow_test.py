#!/usr/bin/env python3
"""
Sungrow SH-series READ-ONLY test. Writes nothing to the inverter.
Usage:  python3 sungrow_test.py 192.168.1.50
Needs:  pip3 install pymodbus
"""
import sys
import time
from pymodbus.client import ModbusTcpClient

HOST = sys.argv[1] if len(sys.argv) > 1 else "192.168.1.50"
PORT = 502
UNIT = 1

c = ModbusTcpClient(HOST, port=PORT, timeout=5)
if not c.connect():
    sys.exit(f"Can't connect to {HOST}:{PORT} - check IP / Modbus enabled")


def _read(fn, addr, count):
    # pymodbus renamed 'slave' -> 'device_id' in newer versions
    time.sleep(0.05)  # WiNet-S needs a gap between messages
    r = None
    for kw in ("device_id", "slave", "unit"):
        try:
            r = fn(addr, count=count, **{kw: UNIT})
            break
        except TypeError:
            continue
        except Exception as e:  # timeout / connection drop
            print(f"  read {addr} error: {e}")
            return None
    if r is None or r.isError():
        return None
    return r.registers


def inp(addr, count=1):
    return _read(c.read_input_registers, addr, count)


def hold(addr, count=1):
    return _read(c.read_holding_registers, addr, count)


def s16(v):
    return v - 65536 if v > 32767 else v


def s32(regs):  # Sungrow: low word first
    v = (regs[1] << 16) | regs[0]
    return v - (1 << 32) if v > 0x7FFFFFFF else v


def show(label, val, unit=""):
    print(f"{label:<28} {'FAILED' if val is None else f'{val} {unit}'}")


# Addresses are 0-based (Sungrow docs number = address + 1)
r = inp(4999); show("Device type code", hex(r[0]) if r else None)
r = inp(5000); show("Nominal output", r and r[0] / 10, "kW")
r = inp(5016, 2); show("PV (DC) power", r and s32(r), "W")
r = inp(13007, 2); show("Load power", r and s32(r), "W")
r = inp(13009, 2); show("Export power (+exp/-imp)", r and s32(r), "W")
r = inp(13021); show("Battery power", r and s16(r[0]), "W")
r = inp(13022); show("Battery level", r and r[0] / 10, "%")

print("\n-- Control registers (read only) --")
r = hold(13049); show("EMS mode (0=self, 2=forced)", r and r[0])
r = hold(13050); show("Force cmd (0xAA chg/0xBB dis/0xCC stop)", r and hex(r[0]))
r = hold(13051); show("Force power", r and r[0], "W")

c.close()
