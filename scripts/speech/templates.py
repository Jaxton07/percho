"""Closed lexicon, open sequence experiment. Never runs in the desktop app."""
from pathlib import Path
import json
import subprocess
import wave
import sys

import numpy as np

# The decoder only sees isolated words. No sentence templates, grammar or text lookahead.
TEST = {
    "zh": ("Tingting", [
        "请 帮 我 检查 这个 项目",
        "这个 页面 为什么 打不开",
        "请 修改 文件 里面 的 代码",
        "测试 完成 以后 把 结果 告诉 我",
        "我 想 知道 这次 修改 影响 了 哪些 文件",
        "如果 没有 问题 就 继续 测试",
    ]),
    "en": ("Samantha", [
        "please check the current project",
        "why is this page blank",
        "can you change the code in this file",
        "tell me when the tests are done",
        "which files did you change today",
        "if the tests pass please continue",
    ]),
}


def render(path, voice, text):
    if path.exists():
        return
    subprocess.run(["say", "-v", voice, "-r", "175", "-o", str(path),
                    "--file-format=WAVE", "--data-format=LEI16@16000", text], check=True)


def samples(path):
    with wave.open(str(path)) as f:
        assert (f.getframerate(), f.getnchannels(), f.getsampwidth()) == (16000, 1, 2)
        return np.frombuffer(f.readframes(f.getnframes()), dtype="<i2").astype(float)


def mfcc(x):
    x = np.append(x[0], x[1:] - 0.97*x[:-1])
    frames = np.lib.stride_tricks.sliding_window_view(x, 400)[::160]
    power = abs(np.fft.rfft(frames*np.hamming(400), n=512))**2
    energy = power.sum(axis=1)
    voiced = np.flatnonzero(energy > energy.max()*0.001)
    power = power[max(0, voiced[0]-2):voiced[-1]+3]
    edges = 700*(np.exp(np.linspace(np.log1p(60/700), np.log1p(7600/700), 28))-1)
    x = np.fft.rfftfreq(512, 1/16000)[:, None]
    filters = np.maximum(0, np.minimum((x-edges[:-2]) / np.diff(edges)[:-1],
                                       (edges[2:]-x) / np.diff(edges)[1:]))
    dct = np.cos(np.outer(np.arange(26)+0.5, np.pi*np.arange(1, 14)/26))
    c = np.log(power@filters+1)@dct
    return c/np.maximum(np.linalg.norm(c, axis=1, keepdims=True), 1e-6)


def decode(bank, query, penalty):
    # Token passing on a loop of word templates. A frame can stay, advance or skip one state.
    starts = np.cumsum([0]+[len(unit) for unit in bank.values()])[:-1]
    ends = starts + np.array([len(unit) for unit in bank.values()])-1
    d = 1-query@np.vstack(list(bank.values())).T
    prev = np.full(d.shape[1], np.inf)
    best, seq, history = 0., (), []
    for costs in d:
        one, two = np.roll(prev, 1), np.roll(prev, 2)
        one[starts] = best+penalty
        two[starts] = two[starts+1] = np.inf
        paths = np.stack((prev, one, two))
        move = paths.argmin(axis=0)
        prev = paths.min(axis=0)+costs
        back = np.arange(len(prev))-move
        back[starts[move[starts]==1]] = -1
        end = ends[prev[ends].argmin()]
        best = prev[end]
        history.append((back,end))
    names = dict(zip(ends,bank))
    cursor = -1
    for back, end in reversed(history):
        if cursor == -1:
            cursor = end
            seq = (names[end],)+seq
        cursor = back[cursor]
    return " ".join(seq)


# Additional unseen sentences rearrange the same vocabulary. Do not tune on these.
HELD_OUT = {
    "zh": ("Meijia", [
        "请 检查 这个 文件",
        "请 告诉 我 测试 结果",
        "我 想 知道 这个 项目 影响 了 哪些 页面",
        "请 帮 我 修改 这个 项目 里面 的 代码",
        "如果 测试 没有 问题 就 继续",
        "这个 文件 为什么 打不开",
    ]),
    "en": ("Daniel", [
        "please check this file",
        "which tests did you change",
        "why is the current page blank",
        "tell me if the tests pass",
        "can you check the code in this project",
        "please continue when the tests are done",
    ]),
}


def features(c, delta):
    if not delta:
        return c
    pad = np.pad(c, ((2, 2), (0, 0)), mode="edge")
    x = np.column_stack([c, (pad[4:]-pad[:-4])*delta])
    return x/np.maximum(np.linalg.norm(x, axis=1, keepdims=True), 1e-6)


def errors(xs, ys):
    a, b = xs.split(), ys.split()
    row = list(range(len(b)+1))
    for i, token in enumerate(a, 1):
        old, row = row, [i]
        for j, y in enumerate(b, 1):
            row.append(min(old[j]+1, row[-1]+1, old[j-1]+int(y != token)))
    return row[-1]


def evaluate(folder, lang, manifest):
    voice, phrases = TEST[lang]
    other, held_out = HELD_OUT[lang]
    words = sorted(set(" ".join(phrases).split()))
    assert set(" ".join(held_out).split()).issubset(words)
    bank = {}
    for word in words:
        f = folder/f"{lang}-{word}.wav"
        render(f, voice, word)
        bank[word] = mfcc(samples(f))
    print(lang, len(bank), "words,", sum(x.size*4 for x in bank.values()), "bytes if float32")
    # Sweep on the six development phrases only. A shorter template compensates
    # for the compressed vowels of fluent English compared to isolated speech.
    def score(group, refs, queries, stride=1, delta=0., penalty=0.5, verbose=False):
        templates = {w: features(c, delta)[::stride] for w, c in bank.items()}
        predictions = [decode(templates, features(x, delta), penalty) for x in queries]
        counts = [errors(y, p) for y, p in zip(refs, predictions)]
        if verbose:
            print(lang, group, (stride, delta, penalty), "exact", counts.count(0), "/", len(refs),
                  "token edits", sum(counts), "/", sum(len(y.split()) for y in refs))
            for ref, result in zip(refs, predictions):
                if ref != result:
                    print(" ", ref, "->", result)
        return sum(counts), -counts.count(0)

    spliced = []
    for phrase in phrases:
        trimmed = []
        for word in phrase.split():
            x = samples(folder/f"{lang}-{word}.wav")
            voiced = np.flatnonzero(abs(x)>abs(x).max()*0.015)
            trimmed.append(x[max(0, voiced[0]-480):voiced[-1]+480])
        spliced.append(mfcc(np.concatenate(trimmed)))
    score("spliced", phrases, spliced, verbose=True)

    def generate(group, speaker, refs):
        data = []
        for i, ref in enumerate(refs):
            f = folder/f"{lang}-{group}-{i}.wav"
            text = ref.replace(" ", "") if lang == "zh" else ref
            render(f, speaker, text)
            data.append(mfcc(samples(f)))
            manifest.append(dict(file=f.name, lang=lang, reference=text))
        return data

    dev = generate("sentence", voice, phrases)
    score("baseline", phrases, dev, verbose=True)
    options = [(s, d, p) for s in (1, 2, 3) for d in (0., 0.45) for p in (0., 0.25, 0.5, 1.)]
    best = min(options, key=lambda config: score("sweep", phrases, dev, *config))
    score("tuned", phrases, dev, *best, verbose=True)
    for group, speaker in [("unseen", voice), ("new-speaker", other)]:
        score(group, held_out, generate(group, speaker, held_out), *best, verbose=True)


if __name__ == "__main__":
    folder = Path(sys.argv[1])
    folder.mkdir(exist_ok=True, parents=True)
    manifest = []
    for language in TEST:
        evaluate(folder, language, manifest)
    (folder/"synthetic.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
