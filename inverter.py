"""Sungrow SH10RS over Modbus TCP (WiNet-S). Thread-safe, retries WiNet-S 'busy' replies."""
import ipaddress
import socket
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from pymodbus.client import ModbusTcpClient

EMS_MODE, FORCE_CMD, FORCE_POWER = 13049, 13050, 13051
SELF, FORCED = 0, 2
CHARGE, DISCHARGE, STOP = 0xAA, 0xBB, 0xCC
CMD_FOR = {"discharge": DISCHARGE, "charge": CHARGE, "stop": STOP}


class ModbusError(Exception):
    pass


def _s16(v):
    return v - 65536 if v > 32767 else v


def _s32(lo, hi):  # Sungrow: low word first
    v = (hi << 16) | lo
    return v - (1 << 32) if v > 0x7FFFFFFF else v


def describe(target):
    if target is None:
        return "not controlling"
    k = target[0]
    if k == "self":
        return "self-consumption"
    if k == "stop":
        return "hold (battery idle)"
    return f"force {k} {target[1]} W"


def matches(r, target):
    """Does the inverter reading already match the target state?"""
    k = target[0]
    if k == "self":
        return r["mode"] == SELF
    if r["mode"] != FORCED or r["cmd"] != CMD_FOR[k]:
        return False
    return k == "stop" or r["fpow"] == int(target[1])


def _why(host, port):
    """Plain reason a TCP connect fails (pymodbus only says 'failed')."""
    try:
        socket.create_connection((host, port), timeout=2).close()
        return ""
    except PermissionError:
        return " (blocked by this PC: a VPN without LAN access, or a firewall)"
    except socket.timeout:
        return " (no answer: inverter/WiNet-S off the network?)"
    except OSError as e:
        return f" ({e.strerror or e})"


class Inverter:
    def __init__(self, host, port=502, unit=1):
        self.port, self.unit = port, unit
        self.lock = threading.Lock()
        self._kw = None  # pymodbus unit kwarg name, found on first call
        self.host, self.c = None, None
        self.set_host(host)

    def set_host(self, host):
        """Switch to another inverter IP (or None = not set up yet)."""
        with self.lock:
            if self.c:
                try:
                    self.c.close()
                except Exception:
                    pass
            self.host = host or None
            self.c = ModbusTcpClient(host, port=self.port, timeout=3) if host else None

    def close(self):
        self.set_host(None)

    def _invoke(self, fn, *a, **kw):
        if self._kw:
            return fn(*a, **kw, **{self._kw: self.unit})
        for k in ("device_id", "slave", "unit"):
            try:
                r = fn(*a, **kw, **{k: self.unit})
                self._kw = k
                return r
            except TypeError:
                continue
        raise ModbusError("pymodbus call signature not recognised")

    def _call(self, fn, *a, tries=4, **kw):
        last = None
        for attempt in range(tries):
            time.sleep(0.15 if attempt == 0 else 0.5)  # WiNet-S message gap / back-off
            try:
                if not self.c.connected and not self.c.connect():
                    last = "can't connect" + _why(self.host, self.port)
                    continue
                r = self._invoke(fn, *a, **kw)
            except ModbusError:
                raise
            except Exception as e:
                last = str(e)
                self.c.close()
                continue
            if not r.isError():
                return r
            last = str(r)
        raise ModbusError(f"{fn.__name__}{a}: {last}")

    def read(self):
        with self.lock:
            if not self.c:
                raise ModbusError("no inverter IP set")
            ir = lambda a, n: self._call(self.c.read_input_registers, a, count=n).registers
            pv = ir(5016, 2)
            lg = ir(13007, 4)  # load (s32), export (s32)
            bs = ir(13021, 2)  # battery W, SoC
            hr = self._call(self.c.read_holding_registers, EMS_MODE, count=3).registers
        pv = _s32(*pv)
        load = _s32(lg[0], lg[1])
        grid = _s32(lg[2], lg[3])
        bat_raw = _s16(bs[0])
        # 13021 seems to be magnitude only; take direction from energy balance (+ charging, − discharging)
        bat = abs(bat_raw) if pv - load - grid >= 0 else -abs(bat_raw)
        return {"ts": time.time(), "pv": pv, "load": load, "grid": grid, "bat": bat, "bat_raw": bat_raw,
                "soc": bs[1] / 10, "mode": hr[0], "cmd": hr[1], "fpow": hr[2]}

    def read_totals(self):
        """The inverter's own energy counters, kWh: today's solar / battery charge / discharge, and lifetime
        totals (solar, charge, discharge, grid import, grid export). One read of 13001-13046."""
        with self.lock:
            if not self.c:
                raise ModbusError("no inverter IP set")
            g = self._call(self.c.read_input_registers, 13001, count=46).registers
        v = lambda a: g[a - 13001] / 10
        u = lambda a: (g[a - 13001] + (g[a - 13000] << 16)) / 10
        return {"ts": time.time(), "d_pv": v(13001), "d_chg": v(13039), "d_dis": v(13025),
                "pv": u(13002), "chg": u(13040), "dis": u(13026), "imp": u(13036), "exp": u(13045)}

    def apply(self, target):
        """target: ('self',) | ('stop',) | ('discharge', W) | ('charge', W)"""
        with self.lock:
            if not self.c:
                raise ModbusError("no inverter IP set")
            w = lambda a, v: self._call(self.c.write_register, a, int(v))
            k = target[0]
            if k == "self":
                w(FORCE_CMD, STOP)
                w(EMS_MODE, SELF)
            else:
                w(EMS_MODE, FORCED)
                w(FORCE_CMD, CMD_FOR[k])
                if k != "stop":
                    w(FORCE_POWER, target[1])


# ---------- setup helpers ----------
def probe(host):
    """One read from an inverter at host. Returns the reading; raises ModbusError."""
    inv = Inverter(host)
    try:
        return inv.read()
    finally:
        inv.close()


def local_subnet():
    """This PC's LAN address as a /24, e.g. 192.168.1.0/24 (no packets are sent)."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))
        ip = s.getsockname()[0]
    finally:
        s.close()
    return ipaddress.ip_network(f"{ip}/24", strict=False), ip


def scan(port=502, timeout=0.4):
    """Devices on this PC's /24 with the Modbus TCP port open (where a WiNet-S listens)."""
    net, me = local_subnet()

    def open_(h):
        try:
            with socket.create_connection((str(h), port), timeout=timeout):
                return str(h)
        except OSError:
            return None

    with ThreadPoolExecutor(64) as ex:
        found = [h for h in ex.map(open_, (h for h in net.hosts() if str(h) != me)) if h]
    return {"subnet": str(net), "found": found}
