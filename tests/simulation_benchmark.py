# Copyright (C) 2026 Boardx contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Boardx source attribution and modified-version terms: see LICENSE-ADDITIONAL.md.

"""Reproduce the offline benchmark with ngspice 47 and Boardx's bundled Python."""

import argparse
import json
import math
import os
from pathlib import Path
import re
from statistics import median
import subprocess
import tempfile
from time import perf_counter

import numpy as np

from boardx.simulation import read_waveform


ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / 'src-tauri/resources/ngspice/Spice64/bin/ngspice_con.exe'
FC = 1 / (2 * math.pi * 1000 * 100e-9)
F0 = 1 / (2 * math.pi * math.sqrt(10e-3 * 100e-9))


def op(wave):
    return float(wave.signal('v(out)')[0])


def at_1ms(wave):
    return float(np.interp(1e-3, wave.axis, wave.signal('v(out)')))


def cutoff(wave, rising, dc_gain=1):
    frequencies = np.log(wave.axis)
    gains = abs(wave.signal('v(out)'))
    if not rising:
        frequencies, gains = frequencies[::-1], gains[::-1]
    return float(np.exp(np.interp(dc_gain / math.sqrt(2), gains, frequencies)))


def switched_mean(wave):
    selected = wave.axis >= 0.0038
    x, v = wave.axis[selected], wave.signal('v(out)')[selected]
    if np.min(wave.signal('i(L1)')[selected]) <= 0:
        raise ValueError('CCM formula does not apply: current reached zero')
    return float(np.trapezoid(v, x) / (x[-1] - x[0]))


# Finite Ron, initial conditions and finite slew are explicit. These are ideal
# topology/regression fixtures, not vendor power-stage models.
BUCK = '''V1 in 0 12
Vgate gate 0 PULSE(0 5 0 5n 5n 4u 10u)
Bbar bar 0 V=5-v(gate)
S1 in sw gate 0 Sideal
S2 sw 0 bar 0 Sideal
L1 sw out 100u IC=.48
C1 out 0 100u IC=4.8
R1 out 0 10
.model Sideal SW(Ron=1m Roff=1G Vt=2.5 Vh=0)
.tran 100n 4m 0 100n uic
.save v(out) i(L1)'''

BOOST = '''V1 in 0 5
Vgate gate 0 PULSE(0 5 0 5n 5n 5u 10u)
Bbar bar 0 V=5-v(gate)
L1 in sw 100u IC=1
S1 sw 0 gate 0 Sideal
S2 sw out bar 0 Sideal
C1 out 0 100u IC=10
R1 out 0 20
.model Sideal SW(Ron=1m Roff=1G Vt=2.5 Vh=0)
.tran 100n 4m 0 100n uic
.save v(out) i(L1)'''

CASES = [
    ('divider', 'V1 in 0 5\nR1 in out 1k\nR2 out 0 1k\n.op\n.save v(out)', op, 2.5, 1e-8, 'V'),
    ('rc-charge', 'V1 in 0 5\nR1 in out 1k\nC1 out 0 1u IC=0\n.tran 2u 3m uic\n.save v(out)', at_1ms, 5 * (1 - math.exp(-1)), .001, 'V'),
    ('rc-discharge', 'R1 out 0 1k\nC1 out 0 1u IC=5\n.tran 2u 3m uic\n.save v(out)', at_1ms, 5 * math.exp(-1), .001, 'V'),
    ('rc-lowpass', 'V1 in 0 AC 1\nR1 in out 1k\nC1 out 0 100n\n.ac dec 100 10 1Meg\n.save v(out)', lambda w: cutoff(w, False), FC, .25, 'Hz'),
    ('rc-highpass', 'V1 in 0 AC 1\nC1 in out 100n\nR1 out 0 1k\n.ac dec 100 10 1Meg\n.save v(out)', lambda w: cutoff(w, True), FC, .25, 'Hz'),
    ('series-rlc', 'V1 in 0 AC 1\nL1 in x 10m\nC1 x out 100n\nR1 out 0 10\n.ac lin 2001 4800 5200\n.save v(out)',
     lambda w: float(w.axis[np.argmax(abs(w.signal('v(out)')))]), F0, .11, 'Hz'),
    ('inverting-vcvs', 'V1 in 0 1\nR1 in fb 1k\nR2 out fb 10k\nEop out 0 0 fb 1000000\n.op\n.save v(out)', op, -10 / (1 + 11 / 1e6), 1e-6, 'V'),
    ('noninverting-vcvs', 'V1 in 0 1\nR1 fb 0 1k\nR2 out fb 10k\nEop out 0 in fb 1000000\n.op\n.save v(out)', op, 11 / (1 + 11 / 1e6), 1e-6, 'V'),
    ('active-lowpass', 'V1 in 0 AC 1\nR1 in filtered 1k\nC1 filtered 0 100n\nE1 out 0 filtered 0 2\n.ac dec 100 10 1Meg\n.save v(out)',
     lambda w: cutoff(w, False, dc_gain=2), FC, .25, 'Hz'),
    ('comparator-swing', 'V1 in 0 0\nV2 threshold 0 1\nB1 out 0 V=2.5*(1+tanh((v(in)-v(threshold))/0.01))\n.dc V1 0 2 0.1\n.save v(out)',
     lambda w: float(np.ptp(w.signal('v(out)'))), 5, 5e-6, 'V'),
    ('bjt-collector', 'V1 in 0 5\nV2 base 0 .65\nR1 in out 1k\nQ1 out base 0 QN\n.model QN NPN(Is=1e-15 Bf=100)\n.temp 27\n.op\n.save v(out)',
     op, 5 - 1e-12 * math.expm1(.65 / (1.380649e-23 * 300.15 / 1.602176634e-19)), .002, 'V'),
    ('linear-regulator', 'V1 in 0 5\nB1 regulator 0 V=min(v(in)-.2,3.3)\nR1 regulator out .2\nR2 out 0 33\n.op\n.save v(out)',
     op, 3.3 * 33 / 33.2, 1e-7, 'V'),
    ('rectifier-filter', 'V1 in 0 PULSE(0 5 0 10n 10n 100u 1m)\nVg gate 0 PULSE(0 5 10n 10n 10n 99u 1m)\nS1 in out gate 0 SIDEAL\n.model SIDEAL SW(Ron=1m Roff=1G Vt=2.5 Vh=0)\nR1 out 0 1k\nC1 out 0 1u\n.tran 1u 7m 0 1u uic\n.save v(out)',
     lambda w: float(np.interp(.005999, w.axis, w.signal('v(out)'))), 5 * math.exp(-(.999 - .099025)), .005, 'V'),
    ('mosfet-switch-on', 'V1 in 0 10\nVg gate 0 5\nR1 in out 1k\nM1 out gate 0 0 MN\n.model MN NMOS(Level=1 Vto=2 Kp=1m Lambda=0)\n.op\n.save v(out)',
     op, 5.5, .005, 'V'),
    ('buck-synchronous', BUCK, switched_mean, 12 * .4, .06, 'V'),
    ('boost-synchronous', BOOST, switched_mean, 5 / .5, .10, 'V'),
    ('large-transient', 'V1 in 0 5\nR1 in out 1k\nC1 out 0 1u IC=0\n.tran 10n 2m uic\n.save v(out)', at_1ms, 5 * (1 - math.exp(-1)), .001, 'V'),
]


def run(engine, directory, name, deck, *, raw=False):
    folder = directory / name
    folder.mkdir()
    if raw:
        deck += '\n.control\nset filetype=binary\n.endc'
    (folder / 'input.cir').write_text(deck + '\n.end\n', encoding='ascii')
    args = [str(engine), '-n', '-b', '-o', 'engine.log']
    if raw:
        args.extend(['-r', 'waveform.raw'])
    started = perf_counter()
    proc = subprocess.run([*args, 'input.cir'], cwd=folder, env={**os.environ, 'OMP_NUM_THREADS': '1'}, capture_output=True, timeout=90)
    elapsed = round((perf_counter() - started) * 1000, 2)
    (folder / 'stdout').write_bytes(proc.stdout)
    (folder / 'stderr').write_bytes(proc.stderr)
    return folder, proc.returncode, elapsed, (folder / 'engine.log').read_text(encoding='ascii', errors='replace')


def compare_sweep(engine, directory):
    resistances = list(range(1000, 2200, 100))
    expected = [5000 / (1000 + resistance) for resistance in resistances]
    separate, grouped = [], []
    for repetition in range(3):
        once = []
        for index, resistance in enumerate(resistances):
            _, code, ms, log = run(engine, directory, f'sweep-{repetition}-{index}',
                f'Sweep\nV1 in 0 5\nR1 in out {resistance}\nR2 out 0 1k\n.op')
            measurement = re.search(r'^\s*out\s+([-+0-9.eE]+)\s*$', log, flags=re.M)
            if code or not measurement or not math.isclose(float(measurement[1]), expected[index], abs_tol=6e-7):
                raise RuntimeError(f'separate sweep failed at {resistance} Ω')
            once.append(ms)
        separate.append(round(sum(once), 2))
        _, code, ms, log = run(engine, directory, f'grouped-{repetition}', '''Sweep batch
V1 in 0 5
R1 in out 1000
R2 out 0 1k
.control
set numdgt=9
let r = 1000
repeat 12
alter R1 $&r
op
print v(out)
destroy $curplot
let r = r + 100
end
quit
.endc''')
        values = [float(value) for value in re.findall(r'^v\(out\)\s*=\s*([-+0-9.eE]+)', log, flags=re.M)]
        if code or len(values) != len(expected) or any(not math.isclose(v, e, abs_tol=6e-7) for v, e in zip(values, expected, strict=True)):
            raise RuntimeError('grouped sweep failed')
        grouped.append(ms)
    return {'simulations_each': 12, 'engine_starts_separate': 12, 'engine_starts_grouped': 1,
            'separate_ms': separate, 'grouped_ms': grouped, 'median_separate_ms': median(separate), 'median_grouped_ms': median(grouped)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--engine', type=Path, default=ENGINE)
    parser.add_argument('--output', type=Path, help='new directory to retain actual decks, logs and raw outputs')
    parser.add_argument('--sweep', action='store_true', help='also compare separate and grouped engine starts')
    args = parser.parse_args()
    engine = args.engine.resolve(strict=True)
    directory = args.output.resolve() if args.output else Path(tempfile.mkdtemp(prefix='boardx-simulation-'))
    if args.output:
        directory.mkdir(parents=True, exist_ok=False)
    version = subprocess.run([str(engine), '--version'], cwd=directory, check=True, capture_output=True, text=True, timeout=10).stdout
    results = []
    for name, deck, measure, expected, tolerance, unit in CASES:
        folder, code, ms, log = run(engine, directory, name, name + '\n' + deck, raw=True)
        entry = dict(name=name, unit=unit, expected=expected, tolerance=tolerance, elapsed_ms=ms, exit_code=code, passed=False)
        try:
            if code or re.search(r'error[: ]|singular matrix|timestep too small', log, re.I):
                raise ValueError('ngspice reported a failure; see engine.log')
            path = folder / 'waveform.raw'
            started = perf_counter()
            wave = read_waveform(path)
            actual = measure(wave)
            difference = abs(actual - expected)
            entry.update(actual=actual, error=difference, passed=difference <= tolerance,
                         points=len(wave.values), raw_bytes=path.stat().st_size, measurement_ms=round((perf_counter() - started) * 1000, 2))
        except (OSError, ValueError, KeyError) as error:
            entry.update(diagnostic=str(error))
        results.append(entry)
    report = dict(engine=version.strip(), artifacts=str(directory), results=results)
    if args.sweep:
        report['sweep'] = compare_sweep(engine, directory)
    (directory / 'report.json').write_text(json.dumps(report, indent=2), encoding='utf8')
    print(json.dumps(report, indent=2))
    return 0 if all(entry['passed'] for entry in results) else 1


if __name__ == '__main__':
    raise SystemExit(main())
