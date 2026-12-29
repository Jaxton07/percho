"""Probe the decoder under synthetic noise. This offline filter is not shipped in the app."""
import json
from pathlib import Path
import sys
import wave

import numpy as np


def denoise(audio):
    # Estimate a stationary noise floor from the quiet frames of the whole utterance.
    # This deliberately uses future context, so it is only an offline comparison.
    hop = 160
    width = 512
    window = np.sqrt(np.hanning(width))
    padded = np.pad(audio, width)
    frames = np.lib.stride_tricks.sliding_window_view(padded, width)[::hop]
    bins = np.fft.rfft(frames * window)
    energy = abs(bins)**2
    floor = np.quantile(energy[3:-3], .2, axis=0) / -np.log(.8)
    power = np.pad(energy, ((2, 2), (0, 0)), mode="edge")
    averaged = sum(power[i:i+len(energy)] for i in range(5)) / 5
    gain = np.clip(1 - 1.4*floor/(averaged+1e-8), .12, 1.)
    filtered = np.fft.irfft(bins * gain) * window
    out = np.zeros_like(padded)
    for i, frame in enumerate(filtered):
        out[i*hop:i*hop+width] += frame
    return out[width:-width] * (hop / (window @ window))


def save(path, samples):
    with wave.open(str(path), "wb") as out:
        out.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        out.writeframes(np.clip(np.round(samples), -32767, 32767).astype("<i2").tobytes())


def generate(folder):
    data = json.loads((folder/"samples.json").read_text())[::4]
    gen = np.random.default_rng(20261228)
    groups = {"snr10": [], "filtered": [], "filtered-clean": []}
    for row in data:
        with wave.open(str(folder/row["file"])) as f:
            x = np.frombuffer(f.readframes(f.getnframes()), dtype="<i2").astype(float)
        noise = gen.standard_normal(len(x))
        y = x + noise*np.sqrt(np.mean(x**2)/np.mean(noise**2)/10)
        y *= min(1, 32766/np.max(abs(y)))
        for label, signal in [("snr10", y), ("filtered", denoise(y)), ("filtered-clean", denoise(x))]:
            name = label+"-"+row["file"]
            save(folder/name, signal)
            groups[label].append({**row, "file": name})
    for label, rows in groups.items():
        (folder/(label+".json")).write_text(json.dumps(rows, ensure_ascii=False))


if __name__ == "__main__":
    generate(Path(sys.argv[1]))
