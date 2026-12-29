"""Prepare local development and independent evaluation sets. Requires pyarrow and ffmpeg."""
from collections import Counter
import json
from pathlib import Path
import subprocess
import sys

import pyarrow.parquet as pq


def extract(root, dataset, offset=0):
    rows = pq.ParquetFile(root / f"{dataset}.parquet").iter_batches(batch_size=16)
    speakers = Counter()
    index = 0
    for batch in rows:
        for row in batch.to_pylist():
            i = index
            index += 1
            if dataset == "zh" and i % 32 != offset:
                continue
            if dataset == "clean":
                speaker = row["speaker_id"]
                speakers[speaker] += 1
                if speakers[speaker] not in (2, 8, 18):
                    continue
            audio, label = ("context", "answer") if dataset == "zh" else ("audio", "text")
            name = f"{dataset}-{i}.wav"
            subprocess.run(
                ["ffmpeg", "-loglevel", "error", "-y", "-i", "pipe:0", "-ar", "16000",
                 "-ac", "1", "-c:a", "pcm_s16le", str(root / name)],
                input=row[audio]["bytes"], check=True,
            )
            record = dict(file=name, lang="zh" if dataset == "zh" else "en", reference=row[label])
            if dataset == "clean":
                record["speaker"] = str(row["speaker_id"])
            yield record


if __name__ == "__main__":
    path = Path(sys.argv[1])
    if "--held-out" in sys.argv:
        manifest = path / "held-out.json"
        samples = [*extract(path, "zh", 16), *extract(path, "clean")]
    else:
        manifest = path / "samples.json"
        samples = [*extract(path, "zh"), *extract(path, "en")]
    manifest.write_text(json.dumps(samples, ensure_ascii=False, indent=2))
    print(len(samples), "utterances")
