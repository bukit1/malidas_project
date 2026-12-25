#!/usr/bin/env python3
"""
MALIDAS Modbus TCP simulator (sterilisasi uap, chamber).

Peta register (Holding Register, alamat berbasis 0, unit id 1):
  0   temperature          int16   x10   (°C)
  1   setpoint             int16   x10   (°C)
  2   pressure             uint16  x100  (bar absolut)
  3   jacket_temperature   int16   x10   (°C)
  4   pid_output           uint16  x10   (%)
  5   cycle_state          uint16        0 IDLE, 1 CONDITIONING, 2 HOLDING, 3 EXHAUST,
                                         4 DRYING, 5 AIR_BREAK, 6 COMPLETE, 7 STOPPED, 8 ALARM
  6-7 cycle_elapsed        uint32  detik (word tinggi di 6, word rendah di 7)
  8-9 phase_elapsed        uint32  detik (word tinggi di 8, word rendah di 9)
  10  status bits          bit0 heater, bit1 alarm, bit2 door_open
  11  valve bits           bit0 BV1 ... bit7 BV8, bit8 BV10, bit9 BV12, bit10 VP1
  12-17 thermocouple #1..#6  int16  x10   (°C)
  18  jacket_pressure      uint16  x100  (kg/cm2)
  19  air_seal_pressure    uint16  x100  (kg/cm2)
  100 command word (tulis) 1 START, 2 STOP, 3 RESET, 4 ACK   (diproses setiap kali ada penulisan; nilai tidak dikosongkan)

Jalankan:  python3 malidas_simulator.py --port 1502 --speed 10
Butuh:     pip install pymodbus   (diuji dengan pymodbus 3.16; memakai API SimDevice/SimData)
"""
import argparse
import asyncio
import logging

from pymodbus.server import StartAsyncTcpServer
from pymodbus.simulator import DataType, SimData, SimDevice

IDLE, CONDITIONING, HOLDING, EXHAUST, DRYING, AIR_BREAK, COMPLETE, STOPPED, ALARM = range(9)
RUNNING = {CONDITIONING, HOLDING, EXHAUST, DRYING, AIR_BREAK}
VALVES = ["BV1", "BV2", "BV3", "BV4", "BV5", "BV6", "BV7", "BV8", "BV10", "BV12", "VP1"]
VMAP = {
    "vac":   ["BV4", "BV5", "BV6", "BV8", "VP1"],
    "steam": ["BV1", "BV2"],
    "heat":  ["BV1", "BV2"],
    "hold":  ["BV1"],
    "exh":   ["BV10", "BV12"],
    "dry":   ["BV4", "BV5", "BV6", "BV8", "VP1"],
    "air":   ["BV3"],
}
CMD_REG = 100


class Plant:
    def __init__(self, speed):
        self.speed = speed
        self.recipe = dict(sp=127.0, hold_min=30, vac_s=40, steam_s=40, dry_min=60, air_s=40, pulses=4)
        self.reset()
        self.temp, self.pres, self.jacket = 30.0, 1.013, 30.0

    def reset(self):
        self.state, self.steps, self.i = IDLE, [], -1
        self.sub_el = self.state_el = self.cycle_el = 0.0
        self.pid, self.alarm = 0.0, False

    def build(self):
        r, s = self.recipe, []
        for k in range(1, r["pulses"] + 1):
            s += [(CONDITIONING, "vac", r["vac_s"]), (CONDITIONING, "steam", r["steam_s"])]
        s += [(CONDITIONING, "heat", None), (HOLDING, "hold", r["hold_min"] * 60),
              (EXHAUST, "exh", 60), (DRYING, "dry", r["dry_min"] * 60), (AIR_BREAK, "air", r["air_s"])]
        return s

    def command(self, cmd):
        if cmd == 1 and self.state in (IDLE, COMPLETE, STOPPED):
            self.steps, self.i = self.build(), 0
            self.sub_el = self.state_el = self.cycle_el = 0.0
            self.state = self.steps[0][0]
        elif cmd == 2 and self.state in RUNNING:
            self.state = STOPPED
        elif cmd == 3 and self.state not in RUNNING:
            self.reset()
        elif cmd == 4:
            self.alarm = False

    def step(self, dt_real):
        dt = dt_real * self.speed
        phase = "idle"
        if self.state in RUNNING:
            st, phase, dur = self.steps[self.i]
            self.sub_el += dt; self.state_el += dt; self.cycle_el += dt
            done = (self.temp >= self.recipe["sp"] - 0.5) if dur is None else (self.sub_el >= dur)
            if done:
                self.i += 1; self.sub_el = 0.0
                if self.i >= len(self.steps):
                    self.state, self.i = COMPLETE, -1
                    phase = "idle"
                else:
                    nst, phase, _ = self.steps[self.i]
                    if nst != self.state:
                        self.state, self.state_el = nst, 0.0
        sp = self.recipe["sp"]
        sat = 1.013 + max(0.0, sp - 100) * 0.052
        t_tgt = dict(idle=30, vac=60, steam=105, heat=sp + 4, hold=sp, exh=70, dry=60, air=40)[phase]
        p_tgt = dict(idle=1.013, vac=0.2, steam=1.6, heat=sat, hold=sat, exh=1.0, dry=0.2, air=1.0)[phase]
        k = min(1.0, 0.2 * dt_real * self.speed / 10)
        self.temp += (t_tgt - self.temp) * k
        self.pres += (p_tgt - self.pres) * min(1.0, 0.35 * dt_real * self.speed / 10)
        self.jacket += ((30 if phase == "idle" else sp + 8) - self.jacket) * min(1.0, 0.1 * dt_real * self.speed / 10)
        self.pid = min(100.0, 5 * (sp - self.temp)) if phase == "heat" else (22.0 if phase == "hold" else 0.0)
        self.phase = phase
        self.heater = phase in ("heat", "hold")

    def registers(self):
        u16 = lambda v: max(0, min(65535, int(round(v))))
        s16 = lambda v: int(round(v)) & 0xFFFF
        ce, pe = int(self.cycle_el), int(self.state_el)
        on = set(VMAP.get(self.phase, [])) if self.state in RUNNING else set()
        vbits = sum(1 << i for i, name in enumerate(VALVES) if name in on)
        return [
            s16(self.temp * 10), s16(self.recipe["sp"] * 10), u16(self.pres * 100), s16(self.jacket * 10),
            u16(self.pid * 10), self.state, (ce >> 16) & 0xFFFF, ce & 0xFFFF, (pe >> 16) & 0xFFFF, pe & 0xFFFF,
            (1 if self.heater else 0) | (2 if self.alarm else 0), vbits,
        ] + [s16((self.temp + off) * 10) for off in (-0.4, -1.2, 0.3, 0.6, 0.9, -0.2)] + [
            u16(max(0.0, self.jacket - 100) * 0.06 * 100),   # jacket pressure kg/cm2
            u16(300),                                         # air seal 3.00 kg/cm2
        ]


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=1502)
    ap.add_argument("--unit", type=int, default=1, help="Modbus unit id")
    ap.add_argument("--speed", type=float, default=10.0, help="detik proses per detik nyata")
    a = ap.parse_args()
    logging.basicConfig(level=logging.ERROR)

    plant = Plant(a.speed)
    plant.phase, plant.heater = "idle", False

    async def action(function_code, start_address, address, count, current_registers, set_values):
        """Dipanggil tiap ada akses register: isi nilai terbaru saat dibaca, tangani perintah saat ditulis."""
        regs = plant.registers()
        full = regs + [0] * (CMD_REG - len(regs)) + [0]
        if set_values is None:                                   # baca
            for i in range(count):
                idx = address + i
                if 0 <= idx - start_address < len(current_registers) and idx < len(full):
                    current_registers[idx - start_address] = full[idx]
        elif address == CMD_REG and set_values:                  # tulis command word (diproses tiap penulisan)
            plant.command(int(set_values[0]))
            print(f"command {int(set_values[0])} -> state {plant.state}", flush=True)
        return None

    device = SimDevice(
        id=a.unit,
        simdata=[SimData(0, count=20, values=0, datatype=DataType.REGISTERS),
                 SimData(CMD_REG, count=1, values=0, datatype=DataType.REGISTERS)],
        action=action,
    )

    async def loop():
        while True:
            plant.step(0.5)
            await asyncio.sleep(0.5)

    print(f"MALIDAS simulator Modbus TCP di {a.host}:{a.port}, unit {a.unit} (speed x{a.speed:g})", flush=True)
    await asyncio.gather(StartAsyncTcpServer(context=device, address=(a.host, a.port)), loop())


if __name__ == "__main__":
    asyncio.run(main())
