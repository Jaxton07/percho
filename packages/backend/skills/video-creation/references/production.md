# From storyboard to delivery

## Plan the edit

Give each beat a start and end frame, the audience question it answers, a visible change and a transition motivated by that change. For a product launch, try a recognizable silhouette, one action with a visible result, then a quiet brand hold. Weight the longest clear shot toward the user's main message. Remove ornamental cuts that compete with it.

Choose a single time base. With a 30 fps output and a 120 BPM score, each beat spans 15 frames. Derive cue and animation time from the same timeline. Use half-open frame intervals. Subtract any overlapping transitions from total duration. Leave room for encoded audio padding if there is a strict maximum. Read the titles at normal speed before locking the edit.

## Build and preview

- For interfaces or typography, use a deterministic canvas or a frame-based composition such as Remotion when available. Load fonts before measuring line breaks. Test actual Chinese glyphs, longest strings, small screens and contrast over the moving background.
- For dimensional objects, animate camera, geometry, light and material together. Give physical motion acceleration and settling. Keep a single focal point through a cut. Use simple FFmpeg compositing when the story needs only editing or graphic motion.
- The bundled script uses two background fields and two animated overlays. The squares meet at half duration, aligned with a decaying two-tone chord. Change position curves, colors, layers and cue times in a working copy. For a richer score, arrange distinct motifs with envelopes and headroom, place impacts at specific frames and lower competing layers under speech. Use silence intentionally.
- Render short, low-resolution transition tests before the full export. For independent image sequences and a finished mix, the following example assumes zero-based, contiguous PNGs at 30 fps and audio already trimmed to the edit. Inspect both lengths before muxing. Drop the second input, audio map and audio encoder for silent delivery.

```sh
ffmpeg -nostdin -n -framerate 30 -start_number 0 -i "FRAMES/%06d.png" -i "MIX.wav" -map 0:v:0 -map 1:a:0 -c:v libx264 -crf 18 -pix_fmt yuv420p -c:a aac -b:a 192k -movflags +faststart "NEW.mp4"
```

## Covers and handoff

Compare several sharp moments without transition blur. Recompose the subject, title and mark for each requested ratio. For example, a centered 4:3 crop retains only the middle 75% of a 16:9 frame's width. Move text or rebuild layers when cropping would cut content. Inspect each actual output as a thumbnail and at full size. Keep source files, exact dependency versions, font and asset requirements, seed values and rebuild instructions together when handing off an editable project.
