"""Render the two Zareg cues offline into a directory passed on the command line.

The checked-in PCM files are standalone. This tool is only for editing the sound
design, never for running the app or its build. Reference renderer uses Python 3.13,
numpy 2.5.5, scipy 1.18.1 and pyloudnorm 0.2.0.
"""

import argparse
from pathlib import Path

import numpy as np
import pyloudnorm as pyln
from scipy import signal
from scipy.io import wavfile

S = 48000
T = 2 * np.pi


def hz(m):
    return 440 * 2 ** ((m - 69) / 12)


def samples(length):
    return np.arange(round(S * length)) / S


def norm(x):
    return x / max(1e-8, np.sqrt(np.mean(x * x)))


def smooth(t):
    return 0.5 - 0.5 * np.cos(np.clip(t, 0, 1) * np.pi)


def drift(t, speed, offset=0):
    return (
        0.55 * np.sin(T * speed * t + offset)
        + 0.3 * np.sin(T * 0.323 * speed * t + 0.4 + offset)
        + 0.15 * np.sin(T * 1.593 * speed * t + 0.822 - offset)
    )


def filt(x, cutoff, typ="low", order=2):
    return signal.sosfilt(
        signal.butter(order, cutoff, btype=typ, fs=S, output="sos"), x, axis=0
    )


def air(rng, t, a, b):
    return norm(filt(rng.standard_normal(len(t)), [a, b], "band", 2))


def room(rng, x, amount, tail):
    # Early wall returns with independent filtered diffuse tails.
    size = len(x)
    t = samples(tail * 1.21)
    mix = np.zeros_like(x)
    for ch in range(2):
        impulse = np.zeros_like(t)
        for k, d in enumerate(
            [0.010, 0.018, 0.024, 0.031, 0.045, 0.067, 0.082, 0.097, 0.117, 0.144]
        ):
            impulse[round((d + rng.uniform(-0.002, 0.002)) * S)] = (
                (0.84**k) * rng.choice([-1, 1]) * rng.uniform(0.24, 0.45)
            )
        for lo, hi, fac, power in [
            (85, 420, 1, 0.60),
            (430, 1350, 0.86, 0.54),
            (1350, 3700, 0.62, 0.44),
            (3700, 7600, 0.45, 0.28),
        ]:
            v = (
                air(rng, t, lo, hi)
                * smooth((t - 0.026) / 0.037)
                * np.exp(-6.9 * np.maximum(0, t - 0.05) / (tail * fac))
            )
            impulse += power * v / np.sqrt(np.sum(v * v)) * np.sqrt(2 * (hi - lo) / S)
        source = x[:, ch] * 0.83 + x[:, 1 - ch] * 0.17
        mix[:, ch] = signal.fftconvolve(source, impulse)[:size]
    mix = filt(filt(mix, 145, "high"), 3600)
    return x + mix * (amount * np.std(x) / np.std(mix))


class Scene:
    def __init__(self, length, seed=139):
        self.x = np.zeros((round(S * length), 2))
        self.r = np.random.default_rng(seed)

    def place(self, start, wave, level=1, pan=0):
        i = round(S * start)
        n = min(len(wave), len(self.x) - i)
        if n <= 0:
            return
        pan = np.clip(pan, -1, 1)
        p = T * (1 + pan) / 8
        self.x[i : i + n, :] += (
            wave[:n, None] * np.array([np.cos(p), np.sin(p)]) * level
        )

    def felt(self, start, note, g=1, pan=0, life=0.4, a=0.026, dark=0.8, bend=0.006):
        # Paired strings with different stiffness and a felted attack.
        r = self.r
        f = hz(note)
        t = samples(life * 6)
        wave = t * 0
        for line, cents in enumerate([-2.8, 2.1]):
            phase = (
                T
                * f
                * 2 ** (cents / 1200)
                * (
                    t
                    + bend * 0.024 * (1 - np.exp(-t / 0.024))
                    + 0.000025 * drift(t, 2.1, r.random())
                )
            )
            w = 0
            for j, mag in enumerate([1, 0.39, 0.22, 0.11, 0.08, 0.04, 0.031, 0.016], 1):
                detune = np.sqrt(1 + 0.000147 * j * j)
                decay = np.exp(-t * (1 + 0.28 * (j - 1)) / life)
                env = (1 - np.exp(-t / (a * (0.27 + 0.29 / j)))) ** 2 * decay
                w += (
                    np.sin(phase * j * detune + r.uniform(-0.37, 0.37))
                    * env
                    * mag
                    * dark ** (j - 1)
                )
            wave += w * (0.56 if line == 0 else 0.44)
        wave += air(r, t, 410, 1930) * 0.042 * smooth(t / 0.011) * np.exp(-t / 0.023)
        wave += air(r, t, 70, 260) * 0.094 * smooth(t / 0.009) * np.exp(-t / 0.044)
        wave *= smooth((t[-1] - t) / 0.055)
        self.place(start, wave, g, pan)

    def velvet(
        self,
        start,
        notes,
        g=0.22,
        attack=0.4,
        hold=0.2,
        tail=1.2,
        wide=0.65,
        breath=0.045,
    ):
        # Gently moving chord with a soft edge and a short airy texture.
        r = self.r
        t = samples(attack + hold + tail)
        slow = smooth(t / attack) * smooth((t[-1] - t) / tail) ** 1.65
        for j, key in enumerate(notes):
            n, level = key if isinstance(key, tuple) else (key, 1.0)
            freq = hz(n)
            for k, det in enumerate([-0.058, 0.011, 0.048]):
                p = r.uniform(0, T)
                phase = (
                    T
                    * freq
                    * 2 ** (det / 12)
                    * (t + 0.000094 * (drift(t, 1.3, p) - drift(0, 1.3, p)))
                    + p
                )
                osc = (
                    np.sin(phase)
                    + (0.18 + 0.05 * drift(t, 1, p)) * np.sin(2 * phase - 0.2)
                    + 0.052 * np.sin(phase * 3)
                )
                env = slow * (0.9 + 0.16 * drift(t, 2.5, p))
                self.place(
                    start + r.uniform(0, 0.026),
                    osc * env,
                    level * g * 0.54,
                    (k - 1) * wide * (-1) ** j,
                )
        for p in [-0.70, 0.70]:
            self.place(
                start,
                air(r, t, 410, 2300) * slow * (1 + 0.4 * drift(t, 3.8, 3 * p)),
                g * breath,
                p,
            )

    def brush(self, start, g, pan, length=0.22, lo=380, hi=3400):
        t = samples(length)
        noise = air(self.r, t, lo, hi)
        env = smooth(t / (length * 0.64)) * smooth((t[-1] - t) / (length * 0.36)) ** 2
        w = env * noise * (1 + 0.35 * drift(t, 27))
        self.place(start, w, g, pan)

    def master(self, lufs=-25, amb=0.28, tail=1.23, cut=5600):
        x = filt(self.x, 88, "high")
        x = room(self.r, x, amb, tail)
        x = filt(x, cut, order=3)
        x = np.tanh(0.94 * x / np.max(np.abs(x)))
        x = signal.resample_poly(x, 1, 2, axis=0)
        t = np.arange(len(x)) / (S / 2)
        x *= (smooth(t / 0.009) * smooth((t[-1] - t) / 0.45))[:, None]
        loud = pyln.Meter(S // 2).integrated_loudness(x)
        x *= 10 ** ((lufs - loud) / 20)
        return x

    def nylon(self, start, note, g=1, pan=0, life=0.4, a=0.012, colour=1, pick=0.28):
        t = samples(life * 7)
        f = hz(note)
        r = self.r
        phase = (
            T
            * f
            * (
                t
                + 0.00046 * (1 - np.exp(-43 * t))
                + 0.00004 * drift(t, 1.34, start * 76)
            )
        )
        wave = t * 0
        for j in range(1, 21):
            # Weight harmonics by string position and body radiance.
            df = np.sqrt(1 + 0.000031 * j * j)
            h = f * j
            rad = (
                1
                + 0.8 * np.exp(-(((h - 421) / 93) ** 2))
                + 0.55 * np.exp(-(((h - 939) / 262) ** 2))
            )
            amp = (
                rad
                * np.sin(j * pick * np.pi)
                / (j**1.05)
                * np.exp(-((h / (3970 * colour)) ** 1.45))
            )
            mag = amp * r.uniform(0.86, 1.16)
            env = smooth(t / (a * (0.77 + 0.28 / j))) * np.exp(
                -t * (1 + 0.27 * (j - 1)) / life
            )
            wave += (
                mag * env * np.sin(phase * j * df + r.uniform(-0.45, 0.45) - 0.21 * j)
            )
        # Finger release, soundboard bloom, string contact.
        wave += air(r, t, 1150, 4800) * 0.05 * smooth(t / 0.003) * np.exp(-t / 0.021)
        wave += air(r, t, 115, 365) * 0.09 * smooth(t / 0.005) * np.exp(-t / 0.044)
        wave += air(r, t, 1830, 5700) * 0.007 * smooth(t / 0.014) * np.exp(-t / 0.111)
        wave += (
            np.sin(2 * np.pi * (127 * t + 0.4 * (1 - np.exp(-t * 82))))
            * 0.125
            * smooth(t / 0.009)
            * np.exp(-t / 0.063)
        )
        wave *= smooth((t[-1] - t) / 0.042)
        self.place(start, wave, g, pan)

    def softpad(self, start, notes, g=0.22, attack=0.4, hold=0.2, tail=1.2):
        self.velvet(start, notes, g, attack, hold, tail, wide=0.58, breath=0.012)

    def pearl(self, start, note, g, pan, life=0.28, hard=0.74):
        t = samples(life * 6)
        f = hz(note)
        phase = T * f * (t + 0.00079 * (1 - np.exp(-62 * t)))
        wave = t * 0
        for m, l, d in [
            (1, 0.95, 1),
            (2.005, 0.53, 0.74),
            (2.996, 0.22, 0.52),
            (4.034, 0.118, 0.41),
            (5.05, 0.055, 0.34),
            (6.613, 0.063, 0.22),
            (8.212, 0.027, 0.24),
        ]:
            env = np.exp(-t / (life * d)) * smooth(t / (0.023 - 0.017 * hard))
            wave += np.sin(phase * m + 0.33 * m) * env * l * hard ** (m - 1)
        wave += (
            0.08 * air(self.r, t, 250, 1400) * np.exp(-t / 0.021) * smooth(t / 0.009)
        )
        wave += (
            0.021 * air(self.r, t, 1580, 4790) * np.exp(-t / 0.05) * smooth(t / 0.011)
        )
        self.place(start, wave * smooth((t[-1] - t) / 0.036), g, pan)

    def mist(self, t, pan, g, length=0.32):
        self.brush(t, g * 0.6, pan, length, 470, 2200)
        self.brush(t + 0.024, g * 0.27, -pan, length * 0.83, 1700, 6000)

    def halo(self, start, keys, level=0.22, attack=0.29, tail=1.2):
        r = self.r
        t = samples(attack + tail)
        env = smooth(t / attack) * smooth((t[-1] - t) / tail) ** 1.37
        for j, key in enumerate(keys):
            n, vol = key if isinstance(key, tuple) else (key, 1.0)
            freq = hz(n)
            for k, det in enumerate([-0.068, -0.01, 0.035, 0.074]):
                p = r.uniform(0, T)
                phase = (
                    T
                    * freq
                    * 2 ** (det / 12)
                    * (
                        t
                        + 0.000068 * (drift(t, 1.81, p) - drift(0, 1.81, p))
                        - 0.00068 * (1 - np.exp(-21 * t))
                    )
                    + p
                )
                osc = (
                    np.sin(phase)
                    + (0.26 + 0.083 * drift(t, 1, p)) * np.sin(2 * phase - 0.2)
                    + 0.174 * np.sin(phase * 3)
                    + 0.052 * np.sin(phase * 4 - 0.32)
                    + 0.03 * np.sin(phase * 5)
                )
                e = env * (1 + 0.12 * drift(t, 4.27, p))
                self.place(
                    start + r.uniform(0, 0.026),
                    osc * e,
                    vol * level * 0.418,
                    [-0.54, -0.055, 0.165, 0.49][k] * (-1) ** j,
                )

    def hush(self, start, note, g=1, pan=0, life=0.18, a=0.019, s=0.12):
        t = samples(life * 6)
        f = hz(note)
        phase = T * f * (t + s * 0.031 * (1 - np.exp(-t / 0.031)))
        wave = t * 0
        for m, l, d in [
            (1, 0.95, 1),
            (1.997, 0.39, 0.825),
            (3.001, 0.24, 0.63),
            (3.97, 0.094, 0.5),
            (4.97, 0.06, 0.36),
            (6.613, 0.028, 0.245),
            (8.2, 0.018, 0.235),
        ]:
            env = np.exp(-t / (life * d)) * smooth(t / a)
            wave += np.sin(phase * m + 0.28 * m) * env * l
        # A tiny thumb-like air transient around the onset.
        for band, d, mag in [
            ((600, 2100), 0.026, 0.041),
            ((1100, 6200), 0.02, 0.024),
            ((105, 390), 0.073, 0.10),
        ]:
            wave += (
                mag * air(self.r, t, *band) * np.exp(-t / d) * smooth(t / (a * 0.67))
            )
        self.place(start, wave * smooth((t[-1] - t) / 0.036), g, pan)


def incoming():
    s = Scene(4.5, 97)
    s.halo(0.018, [(50, 0.64), 57, (62, 0.48), (64, 0.34)], 0.116, 0.23, 1.13)
    s.hush(0.048, 57, 0.349, -0.171, 0.134, 0.016, 0.083)
    s.pearl(0.06, 64, 0.188, -0.142, 0.174, 0.802)
    s.hush(0.256, 50, 0.31, 0.05, 0.22, 0.031, 0.129)
    s.nylon(0.245, 66, 0.246, 0.148, 0.247, 0.024, 0.73, 0.208)
    s.pearl(0.25, 57, 0.148, 0.139, 0.228, 0.77)
    s.mist(0.032, -0.24, 0.003, 0.295)
    s.halo(
        0.817, [(50, 0.66), (57, 0.74), (61, 0.32), 64, (66, 0.33)], 0.124, 0.303, 1.27
    )
    s.hush(0.913, 57, 0.275, -0.16, 0.155, 0.018, 0.089)
    s.pearl(0.927, 64, 0.134, -0.128, 0.155, 0.794)
    s.hush(1.102, 50, 0.271, 0.06, 0.244, 0.029, 0.126)
    s.nylon(1.114, 62, 0.218, 0.153, 0.363, 0.022, 0.7, 0.21)
    s.felt(1.141, 57, 0.143, 0.083, 0.301, 0.034, 0.78)
    s.mist(0.888, 0.26, 0.004, 0.296)
    return s.master(-25, 0.295, 1.512, 5200)


def outgoing():
    s = Scene(3.84, 322)
    s.softpad(0.068, [50, 57, (64, 0.54)], 0.115, 0.24, 0.193, 1.1)
    s.pearl(0.061, 57, 0.367, -0.184, 0.175, 0.84)
    s.pearl(0.269, 61, 0.241, 0.17, 0.23, 0.81)
    s.pearl(0.292, 50, 0.221, 0.14, 0.22, 0.76)
    s.pearl(0.638, 57, 0.09, 0.34, 0.155, 0.64)
    return s.master(-29, 0.286, 1.41)


def render(directory):
    directory.mkdir(parents=True, exist_ok=True)
    for name, cue in (("incoming", incoming()), ("outgoing", outgoing())):
        # Keep the samples in standalone demos identical to those played by
        # default in the client (80% effects volume times 80% ringtone gain).
        preview = np.rint(cue * 32767)
        asset = np.rint(preview / 0.64)
        if not np.isfinite(asset).all() or np.max(np.abs(asset)) >= 32767:
            raise ValueError("Invalid audio level")
        wavfile.write(directory / (name + ".wav"), S // 2, asset.astype("<i2"))
        wavfile.write(
            directory / ("Zareg-" + name + ".wav"),
            S // 2,
            np.tile(preview.astype("<i2"), (2, 1)),
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    render(parser.parse_args().directory)