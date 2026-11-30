const puppeteer = require('puppeteer')
const { spawn } = require('child_process')
const os = require('os')
const { once } = require('events')
const tkt = require('tkt')
const fs = require('fs')
const path = require('path')
const readline = require('readline')
const { createProgress } = require('./lib/progress')

// Windows named pipes reject large writes (errno -4094 / UNKNOWN).
const PIPE_CHUNK_SIZE = 64 * 1024

// Frames per work unit handed to a worker (seconds of video)
const CHUNK_SECONDS = 4

// Half the threads: each headless Chrome uses several processes, and past
// that point more workers only split the same CPU (and ffmpeg needs some too)
function defaultParallelism() {
  return Math.max(1, Math.floor(os.cpus().length / 2))
}

const DEFAULT_TITLE = 'html5-render'

// YYYYMMDDHHmmss
function timestamp(date) {
  const pad = (n) => String(n).padStart(2, '0')
  return (
    date.getFullYear() +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    pad(date.getHours()) +
    pad(date.getMinutes()) +
    pad(date.getSeconds())
  )
}

function fileTitle(title) {
  const clean = String(title || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 120)
  return clean || DEFAULT_TITLE
}

// True when another process (a player, an editor...) has the file open
function isFileLocked(file) {
  try {
    fs.closeSync(fs.openSync(file, 'r+'))
    return false
  } catch (err) {
    return ['EBUSY', 'EPERM', 'EACCES'].includes(err.code)
  }
}

// --video_folder: <folder>/<stamp> <title>.<ext>
// --video --overwrite: that exact path, unless the file is open elsewhere
// --video: <stamp> <title> next to that path, keeping its extension
// neither: <stamp> <title>.<ext> in the current directory
function resolveVideoPath(args, title, startedAt) {
  if (args.video === false || args.video === '') return null
  const ext = args.alpha ? '.mov' : '.mp4'
  const label = args.benchmark_label ? ` ${args.benchmark_label}` : ''
  const name = `${timestamp(startedAt)} ${fileTitle(title)}${label}`
  if (args.video_folder) {
    require('mkdirp').sync(args.video_folder)
    return path.join(args.video_folder, name + ext)
  }
  if (!args.video) return path.resolve(name + ext)
  if (args.overwrite) {
    if (!isFileLocked(args.video)) return args.video
    const fallback = path.join(path.dirname(args.video), name + path.extname(args.video))
    console.log(`${args.video} is open in another program, writing to ${fallback} instead`)
    return fallback
  }
  return path.join(path.dirname(args.video), name + (path.extname(args.video) || ext))
}

function createRendererFactory(
  url,
  { scale = 1, alpha = false, launchArgs = [] } = {},
) {
  const DATA_URL_PREFIX = 'data:image/png;base64,'
  return function createRenderer({ name = 'Worker' } = {}) {
    let launched = null
    const promise = (async () => {
      const browser = (launched = await puppeteer.launch({
        args: launchArgs,
      }))
      const page = await browser.newPage()
      page.on('console', (msg) => console.log('PAGE LOG:', msg.text()))
      page.on('pageerror', (msg) => console.log('PAGE ERROR:', msg))
      await page.goto(url, { waitUntil: 'load' })
      const dimensions = await page.evaluate(`(async () => {
        let deadline = Date.now() + 10000
        while (Date.now() < deadline) {
          const scene = document.querySelector('#scene')
          if (scene && scene.offsetWidth && scene.offsetHeight) {
            return { width: scene.offsetWidth, height: scene.offsetHeight }
          }
          await new Promise(r => setTimeout(r, 100))
        }
        throw new Error('Timed out waiting for #scene dimensions')
      })()`)
      await page.setViewport({
        width: dimensions.width,
        height: dimensions.height,
        deviceScaleFactor: scale,
      })
      const info = await page.evaluate(
        async (width, height) => {
          let deadline = Date.now() + 10000
          while (Date.now() < deadline) {
            if (typeof getInfo === 'function') {
              break
            }
            await new Promise((r) => setTimeout(r, 100))
          }
          if (typeof getInfo !== 'function') {
            throw new Error('Timed out waiting for getInfo()')
          }
          const info = await getInfo()
          Object.assign(info, { width, height })
          return info
        },
        dimensions.width,
        dimensions.height,
      )
      return { browser, page, info }
    })()
    let ready = false
    promise.then(
      () => (ready = true),
      // Startup failed after launch: don't leak the Chrome process
      () => launched && launched.process() && launched.process().kill(),
    )
    let rendering = false
    let lastTiming = []
    return {
      async getInfo() {
        return (await promise).info
      },
      async render(i) {
        if (rendering) {
          throw new Error('render() may not be called concurrently!')
        }
        rendering = true
        try {
          const marks = [Date.now()]
          const { page, info } = await promise
          marks.push(Date.now())
          const result = await page.evaluate(frame => seekToFrame(frame), i)
          marks.push(Date.now())
          const buffer =
            typeof result === 'string' && result.startsWith(DATA_URL_PREFIX)
              ? Buffer.from(result.substr(DATA_URL_PREFIX.length), 'base64')
              : Buffer.from(
                  await page.screenshot({
                    clip: { x: 0, y: 0, width: info.width, height: info.height },
                    omitBackground: alpha,
                  }),
                )
          marks.push(Date.now())
          lastTiming = marks.slice(1).map((v, i) => v - marks[i])
          return buffer
        } finally {
          rendering = false
        }
      },
      // [wait, seek, capture] ms of the most recent render()
      getLastTiming() {
        return lastTiming
      },
      async end() {
        if (!ready) {
          // Still starting (or hung): close it whenever it comes up, don't wait
          promise.then(({ browser }) => browser.close(), () => {})
          return
        }
        try {
          const { browser } = await promise
          await browser.close()
        } catch (_) {
          // Browser never started or is already gone
        }
      },
    }
  }
}

function createParallelRender(max, rendererFactory) {
  const available = []
  const working = new Set()
  let nextWorkerId = 1
  let waiting = null
  function obtainWorker() {
    if (available.length + working.size < max) {
      const id = nextWorkerId++
      const worker = { id, renderer: rendererFactory(`Worker ${id}`) }
      available.push(worker)
      console.log('Spawn worker %d', worker.id)
      if (waiting) waiting.nudge()
    }
    if (available.length > 0) {
      const worker = available.shift()
      working.add(worker)
      return worker
    }
    return null
  }
  const work = async (fn, taskDescription) => {
    for (;;) {
      const worker = obtainWorker()
      if (!worker) {
        if (!waiting) {
          let nudge
          const promise = new Promise((resolve) => {
            nudge = () => {
              waiting = null
              resolve()
            }
          })
          waiting = { promise, nudge }
        }
        await waiting.promise
        continue
      }
      try {
        console.log('Worker %d: %s', worker.id, taskDescription)
        const result = await fn(worker.renderer)
        available.push(worker)
        if (waiting) waiting.nudge()
        return result
      } catch (e) {
        worker.renderer.end()
        throw e
      } finally {
        working.delete(worker)
      }
    }
  }
  return {
    async getInfo() {
      return work((r) => r.getInfo(), 'getInfo')
    },
    async render(i) {
      return work((r) => r.render(i), `render(${i})`)
    },
    async end() {
      return Promise.all(
        [...available, ...working].map((r) => r.renderer.end()),
      )
    },
  }
}

function ffmpegOutput(fps, outPath, { alpha, vulkan, onProgress }) {
  const useVulkan = Boolean(alpha && vulkan)
  const encoder = useVulkan
    ? 'prores_ks_vulkan (GPU)'
    : alpha
      ? 'prores_ks (CPU)'
      : 'libx264 (CPU)'
  console.log('ffmpeg encoder:', encoder)

  const ffmpeg = spawn('ffmpeg', [
    ...['-hide_banner', '-nostats', '-loglevel', 'warning'],
    ...['-progress', 'pipe:1'],
    ...(useVulkan
      ? ['-init_hw_device', 'vulkan=vk', '-filter_hw_device', 'vk']
      : []),
    ...['-f', 'image2pipe'],
    ...['-framerate', `${fps}`],
    ...['-i', '-'],
    ...(alpha
      ? useVulkan
        ? [
            ...['-vf', 'format=yuva444p10le,hwupload'],
            ...['-c:v', 'prores_ks_vulkan'],
            ...['-profile:v', '4444'],
          ]
        : [
            // https://stackoverflow.com/a/12951156/559913
            // ...['-c:v', 'qtrle'],

            // https://unix.stackexchange.com/a/111897
            // premiere friendly
            ...['-c:v', 'prores_ks'],
            ...['-pix_fmt', 'yuva444p10le'],
            ...['-profile:v', '4444'],
            // https://www.ffmpeg.org/ffmpeg-codecs.html#Speed-considerations
            // ...['-qscale', '4']
          ]
      : [
          ...['-c:v', 'libx264'],
          ...['-crf', '16'],
          ...['-preset', 'ultrafast'],
          // https://trac.ffmpeg.org/wiki/Encode/H.264#Encodingfordumbplayers
          ...['-pix_fmt', 'yuv420p'],
        ]),
    '-y',
    outPath,
  ])
  // Route through console so warnings print above the progress bars
  readline
    .createInterface({ input: ffmpeg.stderr })
    .on('line', (line) => console.error('ffmpeg:', line))

  // -progress emits key=value blocks terminated by progress=continue|end
  let stats = {}
  readline.createInterface({ input: ffmpeg.stdout }).on('line', (line) => {
    const eq = line.indexOf('=')
    if (eq < 0) return
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim()
    stats[key] = value
    if (key === 'progress') {
      if (onProgress) {
        onProgress({
          frame: parseInt(stats.frame, 10) || 0,
          fps: parseFloat(stats.fps) || 0,
          speed: stats.speed !== 'N/A' ? stats.speed : null,
          bitrate: stats.bitrate !== 'N/A' ? stats.bitrate : null,
          totalSize: parseInt(stats.total_size, 10) || 0,
          outTime: stats.out_time,
        })
      }
      stats = {}
    }
  })

  let stdinError = null
  ffmpeg.stdin.on('error', (err) => {
    stdinError = err
  })
  ffmpeg.on('error', (err) => {
    stdinError = stdinError || err
  })

  async function writeFully(buffer) {
    if (stdinError) throw stdinError
    if (!ffmpeg.stdin.writable) {
      throw stdinError || new Error('ffmpeg stdin is closed')
    }
    for (let offset = 0; offset < buffer.length; ) {
      if (stdinError) throw stdinError
      const chunk = buffer.subarray(
        offset,
        Math.min(offset + PIPE_CHUNK_SIZE, buffer.length),
      )
      offset += chunk.length
      let ok
      try {
        ok = ffmpeg.stdin.write(chunk)
      } catch (err) {
        throw stdinError || err
      }
      if (!ok) await once(ffmpeg.stdin, 'drain')
    }
  }

  return {
    async writePNGFrame(buffer, _frameNumber) {
      await writeFully(buffer)
    },
    async end() {
      if (ffmpeg.stdin.writable) {
        ffmpeg.stdin.end()
      }
      const [code, signal] = await once(ffmpeg, 'close')
      if (code && code !== 0) {
        throw new Error(
          `ffmpeg exited with code ${code}${signal ? ` signal ${signal}` : ''}`,
        )
      }
    },
    destroy() {
      try {
        if (ffmpeg.stdin.writable) ffmpeg.stdin.destroy()
      } catch (_) {}
      if (!ffmpeg.killed) ffmpeg.kill()
    },
  }
}

function pngFileOutput(dirname) {
  require('mkdirp').sync(dirname)
  return {
    writePNGFrame(buffer, frameNumber) {
      const basename = 'frame' + `${frameNumber}`.padStart(6, '0') + '.png'
      fs.writeFileSync(path.join(dirname, basename), buffer)
    },
    end() {},
  }
}

function formatDuration(ms) {
  const diff = Math.floor(ms / 1000)
  return `${Math.floor(diff / 60)}:${(diff % 60).toString().padStart(2, '0')}`
}

// --benchmark: renders the same range once per parallelism (1..N) and
// encoder (CPU, Vulkan), each in its own process so runs don't share state
async function runBenchmark(args) {
  const maxParallelism = args.parallelism || defaultParallelism()
  const encoders = [false]
  if (args.alpha) {
    encoders.push(true)
  } else {
    console.log('Note: --vulkan only applies with --alpha; benchmarking CPU only')
  }
  const baseFolder =
    args.video_folder || (args.video ? path.dirname(args.video) : process.cwd())
  const folder = path.join(baseFolder, `${timestamp(new Date())} benchmark`)
  require('mkdirp').sync(folder)
  console.log('Benchmark folder:', folder)

  const forwarded = ['--url', args.url, '--scale', String(args.scale)]
  for (const key of ['start', 'end', 'frame_start', 'frame_end']) {
    if (args[key] != null) forwarded.push(`--${key}`, String(args[key]))
  }
  if (args.alpha) forwarded.push('--alpha')

  const results = []
  for (const vulkan of encoders) {
    for (let parallelism = 1; parallelism <= maxParallelism; parallelism++) {
      const label = `p${parallelism} ${vulkan ? 'vulkan' : 'cpu'}`
      console.log(`\n=== Benchmark: ${label} ===`)
      const before = new Set(fs.readdirSync(folder))
      const runStart = Date.now()
      const child = spawn(
        process.execPath,
        [
          __filename,
          ...forwarded,
          ...['--parallelism', String(parallelism)],
          ...['--video_folder', folder],
          ...['--benchmark_label', label],
          ...(vulkan ? ['--vulkan'] : []),
        ],
        { stdio: 'inherit' },
      )
      const [code] = await once(child, 'close')
      const ms = Date.now() - runStart
      const file = fs.readdirSync(folder).find((f) => !before.has(f))
      const size = file ? fs.statSync(path.join(folder, file)).size : 0
      results.push({ parallelism, vulkan, ms, ok: code === 0, file, size })
    }
  }

  const baseline = results.find((r) => r.ok)
  const rows = results.map((r) => ({
    parallelism: r.parallelism,
    encoder: r.vulkan ? 'vulkan' : 'cpu',
    time: r.ok ? formatDuration(r.ms) : 'FAILED',
    seconds: +(r.ms / 1000).toFixed(1),
    speedup: r.ok && baseline ? +(baseline.ms / r.ms).toFixed(2) : null,
    sizeMB: +(r.size / 1048576).toFixed(1),
  }))
  console.log('\nBenchmark results (wall time, including browser startup):')
  console.table(rows)
  const best = results.filter((r) => r.ok).sort((a, b) => a.ms - b.ms)[0]
  if (best) {
    console.log(
      `Fastest: --parallelism ${best.parallelism}${best.vulkan ? ' --vulkan' : ''} (${formatDuration(best.ms)})`,
    )
  }
  const csv = [
    'parallelism,encoder,seconds,speedup,size_bytes,ok,file',
    ...results.map((r, i) =>
      [r.parallelism, rows[i].encoder, rows[i].seconds, rows[i].speedup ?? '', r.size, r.ok, `"${r.file || ''}"`].join(','),
    ),
  ].join('\n')
  fs.writeFileSync(path.join(folder, 'benchmark.csv'), csv + '\n')
  console.log('Saved:', path.join(folder, 'benchmark.csv'))
}

tkt
  .cli()
  .command(
    '$0',
    'Renders a video',
    {
      url: {
        description: 'The URL to render',
        type: 'string',
        default: `file://${__dirname}/examples/gsap-hello-world.html?render`,
      },
      video: {
        description:
          'Video file path. The file is named "YYYYMMDDHHmmss <title>" in that folder unless --overwrite is set. Without `--alpha` use .mp4, with `--alpha` use .mov',
        type: 'string',
      },
      video_folder: {
        description:
          'Folder for the video, named "YYYYMMDDHHmmss <title>" with the extension picked from --alpha',
        type: 'string',
      },
      overwrite: {
        description:
          'Write exactly to --video, replacing it. Falls back to the generated name if the file is open in another program',
        type: 'boolean',
      },
      parallelism: {
        description:
          'How many headless Chrome processes to use to render in parallel (default: half the CPU threads)',
        type: 'number',
      },
      start: {
        description: 'Time in seconds to start rendering',
        type: 'number',
        default: 0,
      },
      end: {
        description:
          'Time in seconds to end rendering (that time will not be rendered)',
        type: 'number',
      },
      frame_start: {
        description: 'Frame number to start rendering',
        type: 'number',
      },
      frame_end: {
        description:
          'Frame number to end rendering (that frame number will not be rendered)',
        type: 'number',
      },
      png: {
        description: 'Directory for PNG frame output',
        type: 'string',
      },
      alpha: {
        description:
          'Renders a image/video with alpha transparency. For video, the file extension MUST be .mov',
        type: 'boolean',
      },
      vulkan: {
        description:
          'Encode ProRes 4444 with prores_ks_vulkan (GPU). Requires --alpha and FFmpeg 8.1+',
        type: 'boolean',
      },
      scale: {
        description: 'Device scale factor',
        type: 'number',
        default: 1,
      },
      benchmark: {
        description:
          'Render one video per parallelism (1 to --parallelism or the default) and per encoder (CPU, plus Vulkan with --alpha) into a "<stamp> benchmark" folder, then print a timing table and save benchmark.csv',
        type: 'boolean',
      },
      benchmark_label: {
        description: 'Internal: appended to the video name by --benchmark',
        type: 'string',
        hidden: true,
      },
    },
    async function main(args) {
      if (args.benchmark) return runBenchmark(args)
      const startTime = Date.now()
      if (args.vulkan && !args.alpha) {
        console.log(
          'Note: --vulkan only applies to ProRes with --alpha; ignoring for this run',
        )
      }
      const requestedParallelism = args.parallelism || defaultParallelism()

      // 1) Prepara la fábrica de renderers y un renderer para obtener info
      const mkRenderer = createRendererFactory(args.url, {
        scale: args.scale,
        alpha: args.alpha,
      })

      const infoRenderer = mkRenderer({ name: 'Info' })
      const info = await infoRenderer.getInfo()
      console.log('Movie info:', info)

      let progress = null
      const outputs = []
      const videoPath = resolveVideoPath(args, info.title, new Date(startTime))
      if (videoPath) {
        console.log('Video output:', videoPath)
        outputs.push(
          ffmpegOutput(info.fps, videoPath, {
            alpha: args.alpha,
            vulkan: args.vulkan,
            onProgress: (stats) => progress && progress.encodeProgress(stats),
          }),
        )
      }
      if (args.png != null) {
        outputs.push(pngFileOutput(args.png))
      }

      const fps = info.fps
      const frameStart = args.frame_start != null ? args.frame_start : args.frameStart
      const frameEnd = args.frame_end != null ? args.frame_end : args.frameEnd
      const start =
        frameStart != null
          ? frameStart
          : Math.round((args.start || 0) * fps)
      const end =
        frameEnd != null
          ? frameEnd
          : args.end != null
            ? Math.round(args.end * fps)
            : info.numberOfFrames
      console.log(
        'Render range: frames [%d, %d] @ %d fps',
        start,
        end,
        fps,
      )
      const totalFrames = Math.max(0, end - start)
      if (totalFrames === 0) {
        for (const o of outputs) await o.end()
        await infoRenderer.end()
        return
      }

      // 2) Crea N workers y una cola de chunks pequeños: cada worker toma el
      //    siguiente chunk libre, así uno lento o que no arranca no bloquea a nadie
      const parallelism = Math.min(requestedParallelism, totalFrames)
      const workers = new Array(parallelism)
      workers[0] = infoRenderer // Reaprovechamos el que ya abrió el browser
      for (let w = 1; w < parallelism; w++) {
        workers[w] = mkRenderer({ name: `Worker ${w + 1}` })
      }

      const chunkSize = Math.max(
        1,
        Math.min(Math.ceil(totalFrames / parallelism), Math.round(fps * CHUNK_SECONDS)),
      )
      const chunks = []
      for (let from = start; from < end; from += chunkSize) {
        chunks.push({ from, to: Math.min(end, from + chunkSize) })
      }

      // 3) Esquema de escritura en orden (coordinador)
      const pending = new Map()         // frameNumber -> Buffer
      let nextToWrite = start
      let writeQueue = Promise.resolve()

      function deliver(frame, buffer) {
        pending.set(frame, buffer)
        writeQueue = writeQueue.then(async () => {
          while (pending.has(nextToWrite)) {
            const buf = pending.get(nextToWrite)
            pending.delete(nextToWrite)
            for (const o of outputs) await o.writePNGFrame(buf, nextToWrite)
            progress.frameWritten()
            nextToWrite++
          }
        })
        return writeQueue
      }

      progress = createProgress({ totalFrames, workers: parallelism }).start()
      try {
        // 4) Lanza un job por worker: toma chunks de la cola hasta vaciarla.
        //    Si el worker falla, devuelve lo que le faltaba a la cola y se retira.
        let busy = 0
        let lastError = null
        const waiters = []
        const notify = () => waiters.splice(0).forEach((resolve) => resolve())
        let markIdle
        const idle = new Promise((resolve) => (markIdle = resolve))
        // Mientras otro worker siga ocupado puede devolver frames a la cola
        async function takeChunk() {
          for (;;) {
            if (chunks.length) {
              busy++
              return chunks.shift()
            }
            if (busy === 0) {
              markIdle()
              return null
            }
            await new Promise((resolve) => waiters.push(resolve))
          }
        }
        const jobs = workers.map(async (renderer, idx) => {
          // No tomar chunks hasta que el browser esté listo: uno que tarda en
          // arrancar retendría frames y frenaría la escritura en orden
          try {
            const started = await Promise.race([
              renderer.getInfo().then(() => true),
              idle.then(() => false),
            ])
            if (!started) {
              progress.workerFailed(idx)
              return
            }
          } catch (err) {
            progress.workerFailed(idx)
            console.log(`Worker ${idx + 1} failed to start: ${err.message}`)
            return
          }
          for (;;) {
            const chunk = await takeChunk()
            if (!chunk) break
            progress.chunkStarted(idx, chunk.from, chunk.to)
            let i = chunk.from
            try {
              for (; i < chunk.to; i++) {
                const buffer = await renderer.render(i)
                const timing = renderer.getLastTiming()
                progress.frameRendered(idx, timing.reduce((a, b) => a + b, 0))
                await deliver(i, buffer)
              }
              busy--
              notify()
            } catch (err) {
              chunks.push({ from: i, to: chunk.to })
              chunks.sort((a, b) => a.from - b.from)
              busy--
              notify()
              lastError = err
              progress.workerFailed(idx)
              console.log(
                `Worker ${idx + 1} failed, its frames go back to the queue: ${err.message}`,
              )
              renderer.end()
              return
            }
          }
          progress.workerDone(idx)
        })

        // 5) Espera a que terminen todos los workers y se vacíe el pipe a ffmpeg
        await Promise.all(jobs)
        if (chunks.length) {
          throw lastError || new Error('All workers failed')
        }
        await writeQueue

        // 6) Cierra salidas
        for (const o of outputs) await o.end()
      } catch (err) {
        for (const o of outputs) {
          if (typeof o.destroy === 'function') o.destroy()
        }
        throw err
      } finally {
        progress.stop()
        await Promise.all(workers.map((w) => w.end()))
      }
      const endTime = Date.now()
      const diff = Math.floor((endTime - startTime)/1000)
      const mins = Math.floor(diff / 60)
      const secs = (diff % 60).toString().padStart(2, '0')
      console.log(`Render time: ${mins}:${secs}`)
      if (videoPath) console.log('Saved:', videoPath)
      // A browser that is still starting would keep Node alive; puppeteer
      // kills its child processes on exit
      process.exit(0)
    },
  )
  .command('server', 'Starts a rendering server', {}, async () => {
    const express = require('express')
    const app = express()
    app.use(require('body-parser').json())
    let currentRenderer
    app.get('/render', async (req, res, next) => {
      try {
        const options = {
          url: String(req.query.url),
          alpha: req.query.alpha === '1',
          scale: +req.query.scale || 1,
        }
        const optionsString = JSON.stringify(options)
        if (!currentRenderer || currentRenderer.options !== optionsString) {
          if (currentRenderer) {
            currentRenderer.renderer.end()
          }
          currentRenderer = {
            renderer: createParallelRender(
              +process.env.HTML5_ANIMATION_VIDEO_RENDERER_PARALLELIZATION || 1,
              createRendererFactory(options.url, {
                scale: options.scale,
                alpha: options.alpha,
                launchArgs: ['--no-sandbox', '--disable-dev-shm-usage'],
              }),
            ),
            options: optionsString,
          }
        }
        const result = await currentRenderer.renderer.render(
          +req.query.frame || 0,
        )
        res.set('Content-Type', 'image/png')
        res.send(result)
      } catch (error) {
        next(error)
      }
    })
    const port = +process.env.PORT || 8080
    const server = await new Promise((resolve) =>
      app.listen(port, function () {
        resolve(this)
      }),
    )
    console.log('Now listening on port ' + port)
    return new Promise(() => {})
  })
  .parse()
