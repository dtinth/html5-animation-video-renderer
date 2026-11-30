# html5-animation-video-renderer

[**Watch the introduction video**](https://www.youtube.com/watch?v=zaSYWktDkAQ)

A Node.js script that renders an HTML5-based animation into a high-quality video, frame by frame, using Puppeteer.
Because every frame is rendered on demand instead of screen-recorded, even very CPU-intensive animations come out without skipped frames.

> This is a fork of [dtinth/html5-animation-video-renderer](https://github.com/dtinth/html5-animation-video-renderer)
> with ProRes alpha output, GPU encoding, a work-queue scheduler, live progress bars and automatic file naming.

## How it works

The renderer opens several headless Chrome instances on your page and calls `seekToFrame(frameNumber)` for each frame.
The page draws that frame, the renderer takes a screenshot, and the frames are piped to `ffmpeg` in order, with no temporary files.

It can render anything a screenshot can capture:

- HTML elements
- SVG elements
- Canvas
- WebGL

The page has to be able to show a frozen frame on request, so it does **not** support:

- CSS animations and transitions
- Nondeterministic animations

## Features

- **MP4 output** (H.264) with any frame rate and size.
- **Alpha channel output** as ProRes 4444 `.mov` with `--alpha`, ready to composite in Premiere, DaVinci Resolve, etc.
- **GPU encoding** of ProRes with `--vulkan` (FFmpeg 8.1+).
- **PNG frame output** with `--png`.
- **Parallel rendering:** the video is split into ~4 second chunks that workers pull from a shared queue.
  A worker that is slow, hangs or crashes doesn't hold up the rest; its frames go back to the queue.
- **Live progress bars** for the overall render, each worker and the ffmpeg encode.
- **Automatic file names** like `20261029105758 Supernova.mov`, using the title your page reports.
- **Framework-agnostic:** GSAP, Pixi.js, Vue.js, React, plain canvas…

## Install

You need **Node.js 22.12+** and **ffmpeg** on your `PATH` (FFmpeg 8.1+ if you want `--vulkan`).

```sh
pnpm install   # or: npm install
```

## Quick start

```sh
# MP4 into a folder, named after the page's title
node render --url="http://localhost:9000/#/" --video_folder=exports

# Transparent ProRes 4444, encoded on the GPU
node render --url="http://localhost:9000/#/" --video_folder=exports --alpha --vulkan
```

While it runs you get a live view like this:

```
Render ▕██████████████████████████████▊░░░░░░░░░░▏  75.0%  5364/7152  41.2 fps  2:10 < 0:43
  W1 ▕████████████▊░░░░▏   812f  172ms  W2 ▕███████▊░░░░░░░░▏   790f  181ms  W3 ▕starting…       ▏     0f     --
Encode ▕█████████████████████████████▎░░░░░░░░░░░▏  73.1%  5228/7152  fps 40  1.68x  905.8 MiB  29213.6kbits/s
```

- **Render:** frames rendered, speed over the last 10 seconds, elapsed < remaining time.
- **Worker grid:** each worker's progress through its current chunk, frames rendered so far and average time per frame.
  A worker shows `starting…` until its browser is ready, green when done and `failed` in red if it crashed.
- **Encode:** frames encoded by ffmpeg, plus its fps, speed, file size and bitrate.
  `waiting` counts frames that are rendered but held until the frames before them are ready.

When the output isn't a terminal (for example when redirected to a log file), a one-line summary is printed every 5 seconds instead.
Set `NO_COLOR=1` to turn off colors.

## Options

Run `node render --help` for the full list.

| Option | Default | Description |
|---|---|---|
| `--url` | bundled GSAP example | Page to render. |
| `--video_folder` | | Folder for the video. The file is named `YYYYMMDDHHmmss <title>` and gets `.mov` with `--alpha`, `.mp4` without. The folder is created if needed. |
| `--video` | | Video path. Without `--overwrite`, only its folder and extension are used and the file is named `YYYYMMDDHHmmss <title>`. |
| `--overwrite` | off | With `--video`, write exactly to that path, replacing the file. |
| `--no-video` | | Don't make a video (use with `--png`). |
| `--png` | | Also write every frame to `<DIR>/frameNNNNNN.png`. |
| `--alpha` | off | Transparent background. Video is ProRes 4444 in a `.mov`. |
| `--vulkan` | off | Encode ProRes on the GPU with `prores_ks_vulkan`. Only with `--alpha`. |
| `--parallelism` | half the CPU threads | Number of headless Chrome workers. |
| `--start` / `--end` | whole video | Range to render, **in seconds**. `--end` is not included. |
| `--frame_start` / `--frame_end` | | Same, in frame numbers. Takes priority over `--start`/`--end`. |
| `--scale` | `1` | Device scale factor, to upscale or downscale the viewport. |
| `--benchmark` | off | Render the video once per parallelism from 1 to `--parallelism` (and per encoder with `--alpha`), then print a timing table. See [Benchmarking](#benchmarking). |

### Output file names

The title comes from the `title` field returned by your page's `getInfo()`.
Characters that aren't allowed in file names are removed. With no title, `html5-render` is used.
The timestamp is the moment the render started, so repeated renders never overwrite each other.

| You pass | The video is written to |
|---|---|
| `--video_folder=exports` | `exports/20261029105758 Supernova.mov` |
| `--video=exports/karaoke.mov` | `exports/20261029105758 Supernova.mov` |
| `--video=exports/karaoke.mov --overwrite` | `exports/karaoke.mov` |
| `--video=exports/karaoke.mov --overwrite`, while the file is open in a player or editor | `exports/20261029105758 Supernova.mov` (with a note in the console) |
| no video option | `./20261029105758 Supernova.mp4` |

### Choosing `--parallelism`

More workers is not always faster.
Each worker is a whole Chrome (a renderer, a GPU/compositor process and a browser process), and every screenshot also costs CPU to compress and transfer.
On a 16-thread machine, rendering 720p frames (no encoding) measured:

| Workers | Speed |
|---|---|
| 4 | ~34 fps |
| 8 | ~46 fps |
| 12 | ~40 fps |

Past roughly half the threads, workers just split the same CPU, and ffmpeg needs its share too.
More workers also take longer to start and are more likely to hang at startup.
That's why the default is half the threads. Try a couple of values on your machine, or let `--benchmark` try them all.

If you use Chrome while a render runs, expect it to feel slow: the workers compete with it for the same CPU and GPU.

### Picking an encoder for `--alpha`

`prores_ks` (CPU) and `prores_ks_vulkan` (`--vulkan`, GPU) produce the same format.
Encoding on its own, the CPU encoder was faster in testing (~121 vs ~72 fps at 720p).
During a real render it competes with Chrome for CPU, so compare full renders on your machine (`--benchmark --alpha` does this for you).

### Benchmarking

`--benchmark` renders the same video several times so you can pick the fastest settings for your machine:

- once for each `--parallelism` from 1 up to `--parallelism` (or the default, half the CPU threads);
- without `--alpha`, with the CPU encoder only;
- with `--alpha`, once with the CPU encoder (`prores_ks`) and once with the GPU encoder (`prores_ks_vulkan`) for every parallelism. `--vulkan` isn't needed.

Every run goes into a new `<YYYYMMDDHHmmss> benchmark` folder inside `--video_folder`
(or the folder of `--video`, or the current folder), and each video's name ends in its settings, like `20261029105758 Supernova p4 cpu.mov`.
`--url`, `--scale`, `--alpha` and the range options (`--start`, `--end`, `--frame_start`, `--frame_end`) are passed on to every run.

When all runs finish it prints a table with each run's wall time (including browser startup), speedup over the first run and file size,
names the fastest combination, and saves the same data to `benchmark.csv` in that folder.

A full benchmark renders the video many times, so use a short range:

```sh
# Try parallelism 1–8 on the first 20 seconds, CPU vs GPU ProRes
node render --url=<URL> --video_folder=exports --benchmark --parallelism=8 --alpha --end=20
```

## Making your page renderable

Your page needs:

- A **`#scene` element** positioned at `top: 0; left: 0;`. Its size becomes the video size.
  [lib/style.css](lib/style.css) is a starting point.

- A global **`getInfo()`** that returns (or resolves to) an object with:

  - `fps`: the video frame rate.
  - `numberOfFrames`: how many frames to render.
  - `title` *(optional)*: used to name the output file.

- A global **`seekToFrame(frameNumber)`** that shows that frame.
  It may return a promise, which the renderer waits for.
  Make sure images and fonts are already loaded.

  If it returns (or resolves to) a string starting with `data:image/png;base64,`,
  that image is used directly instead of taking a screenshot. This can be an order of magnitude faster.

See [examples/gsap-hello-world.html](examples/gsap-hello-world.html) for a minimal page.

## More recipes

```sh
# Only seconds 60–120
node render --url=<URL> --video_folder=exports --start=60 --end=120

# Only PNG frames, no video
node render --url=<URL> --no-video --png=frames

# A single frame
node render --url=<URL> --no-video --png=frames --frame_start=1440 --frame_end=1441

# Render at 2x the page size
node render --url=<URL> --video_folder=exports --scale=2

# Find the fastest --parallelism on the first 10 seconds
node render --url=<URL> --video_folder=exports --benchmark --end=10
```

## Rendering server

`node render server` starts an HTTP server that renders single frames:

```
GET /render?url=<URL>&frame=<N>&alpha=1&scale=1   → image/png
```

It listens on `PORT` (default `8080`). Set `HTML5_ANIMATION_VIDEO_RENDERER_PARALLELIZATION` to use more than one browser.

## Troubleshooting

- **A worker stays at `starting…` or shows `failed`.**
  Sometimes a headless Chrome stops responding while starting, usually when the machine is busy.
  Puppeteer gives up after its timeout (up to 3 minutes for `Network.enable timed out`) and the worker is dropped.
  The other workers keep going, so the render still completes.
  If it happens often, lower `--parallelism`.

- **ffmpeg warnings or errors** are printed above the progress bars, prefixed with `ffmpeg:`.

- **`--vulkan` fails** on older FFmpeg builds. It needs FFmpeg 8.1+ and a Vulkan-capable GPU driver.
  Leave the flag out to use the CPU encoder.

## Examples

| Source | Description |
|---|---|
| [examples/gsap-hello-world.html](examples/gsap-hello-world.html) | A simple but CPU-intensive Hello World using GSAP. Shows the basic structure of a renderable page. |
| [examples/vue-starfield.html](examples/vue-starfield.html) | A very CPU-intensive starfield built with Vue.js. |
| [examples/pixi-dtinth-intro.html](examples/pixi-dtinth-intro.html) | An intro animation built with Pixi.js and GSAP. |
| [examples/jsbangkok-prototype.html](examples/jsbangkok-prototype.html) | A prototype built with Pixi.js and GSAP. |

Alpha output lets you composite the animation over other footage:

![Compositing a transparent render over a video](docs/images/transparent-example.png)

## License

MIT. Original work by [Thai Pangsakulyanont](https://github.com/dtinth).
