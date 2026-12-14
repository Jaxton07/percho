---
name: video-creation
description: Create or revise a video, storyboard, code animation, soundtrack or cover. Plan shots, render, check and deliver playable files. 视频创作、宣传片、动画、配乐、渲染与封面制作。
---

# Produce from a brief

Honor the requested deliverable. Stop at a storyboard when that is the assignment. When commissioned to make a film, carry the plan through rendering and review. Work in the user's language.

1. Establish the audience, one takeaway, brand hierarchy, allowed and excluded assets, tone, target length, hard limit, aspect ratio, sound and delivery location. Resolve only material ambiguities. Translate the brief into timed beats with an action, camera, copy and sound cue per shot. Reserve time for the ending inside the limit.
2. Check the actual execution host, available tools, fonts, codecs, storage and permissions. Keep sources intact. Work in a dedicated writable directory. Resolve bundled resources relative to this Skill's entry, pass quoted absolute paths and never write into the installation. Use authorized assets. Do not move material between hosts, download dependencies or send it to additional services without appropriate permission.
3. Choose a rendering method that fits the content. Use [production notes](references/production.md) for animation, score, compositing and covers. For a headless starting point, run [the editable two-shot example](scripts/render.mjs) with Node.js 18.3+ and FFmpeg with libx264 and AAC on PATH.

   ```sh
   node "ABSOLUTE_SCRIPT" "NEW_OUTPUT.mp4" --seconds 4 --size 960x540
   ```

   This is a timing study. Copy the script into the task directory before editing. Replace its shapes, palette, cue and timing with the actual design. The sample takes whole seconds from 1 to 120, even dimensions from 128 to 4096, and optional `--silent`. These limits belong only to the example. Use a fresh filename on each attempt.
4. Preview representative frames, both sides of cuts, densest copy and final hold. Check framing, text, motion and sound against the timeline. Render the finished work to the requested destination.
5. Check the **exported file**. If available use `video-understanding` for sampled visual review and targeted checks, following its actual location in the session. Independently verify duration including audio, dimensions, streams and decode with the commands below. Correct defects and repeat affected checks. Without image input or audio playback, state exactly what remained unreviewed.

   ```sh
   ffprobe -v error -show_format -show_streams -of json "OUTPUT"
   ffmpeg -nostdin -v error -xerror -i "OUTPUT" -map 0:V:0 -map "0:a?" -f null -
   ```

6. Deliver the accessible path, parameters, checks and limits. Include covers or a rebuildable project when requested. If blocked, identify the missing permission, tool or asset and give the useful partial deliverable with its actual status. Never present an example render as the user's completed film.
