// Multi-bar console progress display (no dependencies).
// While active it patches console.* so other logs print above the bars.

const PARTIALS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉']
const ANSI = /\x1b\[[0-9;]*m/g

function formatDuration(ms) {
  if (!isFinite(ms) || ms < 0) return '--:--'
  const total = Math.round(ms / 1000)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = (total % 60).toString().padStart(2, '0')
  return h ? `${h}:${m.toString().padStart(2, '0')}:${s}` : `${m}:${s}`
}

function formatBytes(n) {
  if (!isFinite(n) || n <= 0) return '-'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return `${n.toFixed(i ? 1 : 0)} ${units[i]}`
}

function drawBar(ratio, width) {
  const r = Math.max(0, Math.min(1, ratio || 0))
  const exact = r * width
  const full = Math.floor(exact)
  const partial = full < width ? PARTIALS[Math.floor((exact - full) * 8)] : ''
  const empty = width - full - (partial ? 1 : 0)
  return { done: '█'.repeat(full) + partial, todo: '░'.repeat(empty) }
}

function createProgress({ totalFrames, workers, stream = process.stdout }) {
  const tty = Boolean(stream.isTTY)
  const color = tty && !process.env.NO_COLOR
  const paint = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s)
  const visibleLength = (s) => s.replace(ANSI, '').length

  const startedAt = Date.now()
  // status: starting | rendering | done | failed; done/total track the current chunk
  const workerState = Array.from({ length: workers }, () => ({
    status: 'starting',
    done: 0,
    total: 0,
    frames: 0,
    totalMs: 0,
  }))
  let rendered = 0
  let written = 0
  let encode = null
  const samples = [[startedAt, 0]] // [time, rendered] for a rolling rate

  let drawnLines = 0
  let dirty = false
  let timer = null
  const original = {}

  function rate() {
    const now = Date.now()
    while (samples.length > 2 && now - samples[0][0] > 10000) samples.shift()
    const [t0, n0] = samples[0]
    return now - t0 >= 1000 ? ((rendered - n0) * 1000) / (now - t0) : 0
  }

  // Main bars share one width so they line up: [label, ratio, suffix, color]
  function progressLines(specs, cols) {
    const tails = specs.map(
      ([, ratio, suffix]) =>
        ` ${(Math.min(1, ratio) * 100).toFixed(1).padStart(5)}%  ${suffix}`,
    )
    const longest = Math.max(...tails.map((t) => t.length))
    const width = Math.max(10, cols - 7 - longest - 2)
    return specs.map(([label, ratio, , barColor], i) => {
      const { done, todo } = drawBar(ratio, width)
      return `${paint('1', label.padEnd(6) + ' ')}▕${paint(barColor, done)}${paint('90', todo)}▏${tails[i]}`
    })
  }

  function workerGrid(cols) {
    const cellWidth = 34
    const perRow = Math.max(1, Math.floor((cols + 2) / (cellWidth + 2)))
    const idWidth = String(workerState.length).length
    const cells = workerState.map((w, i) => {
      const label = `W${String(i + 1).padStart(idWidth)}`
      const avg = w.frames ? `${Math.round(w.totalMs / w.frames)}ms` : '--'
      const tail = ` ${String(w.frames).padStart(5)}f ${avg.padStart(6)}`
      const barWidth = cellWidth - label.length - tail.length - 3
      let inner
      if (w.status === 'starting' || w.status === 'failed') {
        const text = (w.status === 'starting' ? 'starting…' : 'failed').padEnd(barWidth)
        inner = paint(w.status === 'starting' ? '90' : '31', text)
      } else {
        const ratio = w.status === 'done' ? 1 : w.total ? w.done / w.total : 0
        const { done, todo } = drawBar(ratio, barWidth)
        inner = paint(w.status === 'done' ? '32' : '36', done) + paint('90', todo)
      }
      return `${paint('2', label)} ▕${inner}▏${tail}`
    })
    const rows = []
    for (let i = 0; i < cells.length; i += perRow) {
      rows.push('  ' + cells.slice(i, i + perRow).join('  '))
    }
    return rows
  }

  function buildLines() {
    const cols = Math.max(40, (stream.columns || 100) - 1)
    const elapsed = Date.now() - startedAt
    const fps = rate()
    const eta = fps > 0 ? ((totalFrames - rendered) / fps) * 1000 : NaN
    const encoded = encode ? encode.frame : written
    const waiting = rendered - written
    const encodeInfo = encode
      ? `fps ${encode.fps.toFixed(0)}  ${encode.speed || '-'}  ${formatBytes(encode.totalSize)}  ${encode.bitrate || ''}`
      : ''
    const [renderLine, encodeLine] = progressLines(
      [
        [
          'Render',
          totalFrames ? rendered / totalFrames : 1,
          `${rendered}/${totalFrames}  ${fps.toFixed(1)} fps  ${formatDuration(elapsed)} < ${formatDuration(eta)}`,
          '36',
        ],
        [
          encode ? 'Encode' : 'Write',
          totalFrames ? encoded / totalFrames : 1,
          `${encoded}/${totalFrames}  ${encodeInfo}${waiting > 0 ? `  waiting ${waiting}` : ''}`,
          '35',
        ],
      ],
      cols,
    )
    const lines = [renderLine, ...workerGrid(cols), encodeLine]
    return lines.map((l) => (visibleLength(l) > cols ? l.replace(ANSI, '').slice(0, cols) : l))
  }

  function clear() {
    if (drawnLines) {
      stream.write(`\r\x1b[${drawnLines}A\x1b[0J`)
      drawnLines = 0
    }
  }

  function draw() {
    if (!tty) return
    const lines = buildLines()
    clear()
    stream.write(lines.join('\n') + '\n')
    drawnLines = lines.length
    dirty = false
  }

  function plainReport() {
    const pct = totalFrames ? ((rendered / totalFrames) * 100).toFixed(1) : '100'
    const encoded = encode ? encode.frame : written
    original.log(
      `[${formatDuration(Date.now() - startedAt)}] rendered ${rendered}/${totalFrames} (${pct}%) ${rate().toFixed(1)} fps, encoded ${encoded}/${totalFrames}`,
    )
  }

  function patchConsole() {
    for (const method of ['log', 'info', 'warn', 'error']) {
      original[method] = console[method]
      console[method] = (...args) => {
        if (tty) clear()
        original[method].apply(console, args)
        if (tty) draw()
      }
    }
  }

  return {
    start() {
      patchConsole()
      if (tty) {
        draw()
        timer = setInterval(() => dirty && draw(), 100)
      } else {
        timer = setInterval(plainReport, 5000)
      }
      return this
    },
    chunkStarted(workerIndex, from, to) {
      Object.assign(workerState[workerIndex], {
        status: 'rendering',
        done: 0,
        total: to - from,
      })
      dirty = true
    },
    workerDone(workerIndex) {
      workerState[workerIndex].status = 'done'
      dirty = true
    },
    workerFailed(workerIndex) {
      workerState[workerIndex].status = 'failed'
      dirty = true
    },
    frameRendered(workerIndex, ms = 0) {
      const w = workerState[workerIndex]
      w.done++
      w.frames++
      w.totalMs += ms
      rendered++
      samples.push([Date.now(), rendered])
      dirty = true
    },
    frameWritten() {
      written++
      dirty = true
    },
    encodeProgress(stats) {
      encode = stats
      dirty = true
    },
    stop() {
      clearInterval(timer)
      if (tty) draw()
      else plainReport()
      drawnLines = 0
      Object.assign(console, original)
    },
  }
}

module.exports = { createProgress, formatDuration }
