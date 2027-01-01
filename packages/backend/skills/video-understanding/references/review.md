# Review procedures

Use the final exported file. Choose the checks that bear on the request. Keep large logs and intermediate frames in the task directory. Replace INPUT with a quoted absolute path. These examples address the first moving picture and first audio track. Adjust maps for alternate angles, languages or commentary.

## Delivery and timing

Compare actual duration (including the audio tail), display dimensions after rotation, pixel aspect ratio, codec, frame rate, pixel format and required tracks with the brief. For variable frame rate use presentation timestamps. Do not turn an average rate into exact frame numbers. Decode all requested tracks to catch a truncated tail.

```sh
ffmpeg -nostdin -v error -xerror -i "INPUT" -map 0:V:0 -map "0:a?" -f null -
```

For exact boundaries inspect adjacent timestamps. Subtract the container start time when comparing original PTS to playback seconds. For a long file narrow the probe with `-read_intervals` and allow for keyframe seek preroll.

```sh
ffprobe -v error -select_streams V:0 -show_entries frame=best_effort_timestamp_time,pict_type -of csv "INPUT"
```

## Locate, then verify

For a fast scan use reduced resolution. Tune the thresholds to frame duration, fades and the intended pacing. A near-black single frame can fall between overview samples. Review the preceding and following frames at full density. Check a suspected cut at source resolution before calling it a defect.

```sh
ffmpeg -nostdin -hide_banner -i "INPUT" -map 0:V:0 -vf "scale=320:-2,blackdetect=d=0:pix_th=0.08,freezedetect=n=-50dB:d=0.7,select='gt(scene,0.25)',showinfo" -an -f null -
```

Look for unexpected gaps or repeats, unreadable holds, title clipping, wrong glyphs, discontinuous motion and accidental blank endings. Check the first and last intended content separately from fades. For each finding give time, visible symptom, confidence and proposed fix. A still title card or deliberate blackout may be correct.

## Audio

```sh
ffmpeg -nostdin -hide_banner -nostats -i "INPUT" -map 0:a:0 -af "silencedetect=n=-45dB:d=0.4,ebur128=peak=true:framelog=verbose" -f null -
```

Compare track start, duration, silence windows, integrated loudness and true peak to the requested target. Distinguish no stream from measured silence. To test drift, compare identifiable cues near the beginning, middle and end with matching visual events or a known reference. Report offsets and uncertainty. Track lengths alone cannot establish lip sync. For spoken content use available timed captions, authorized transcription or actual audio input, identifying the source. Without these, leave speech and listening quality unassessed.
