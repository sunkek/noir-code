import { useCallback, useEffect, useRef, useState } from 'react'
import './App.css'
import { type Dict, type Lang, I18N, loadLang, saveLang } from './i18n'

const API = import.meta.env.VITE_API_BASE ?? '/api/v1'
const MAX_BYTES = 173
const byteLen = (s: string) => new TextEncoder().encode(s).length

// Prefill the encode box from a ?text= (or ?d=) query param, else a sensible default.
// e.g. https://noir-code.suncake.xyz/?text=hello
function initialEncodeText(): string {
  // No window during the build-time prerender (scripts/prerender.mjs).
  if (typeof window === 'undefined') return 'https://noir-code.suncake.xyz'
  const p = new URLSearchParams(window.location.search)
  return p.get('text') ?? p.get('d') ?? 'https://noir-code.suncake.xyz'
}

type DecodeResult = {
  ok: boolean
  text: string | null
  confidence: number
  rotation: number | null
  grid_erasures: number
  motif_erasures: number
  cross_check: boolean | null
  failed_stage: string | null
}

async function errorDetail(res: Response): Promise<string> {
  try {
    const j = await res.json()
    return j.error ?? j.detail ?? `HTTP ${res.status}`
  } catch {
    return `HTTP ${res.status}`
  }
}

function Encoder({ t }: { t: Dict }) {
  const [text, setText] = useState(initialEncodeText)
  const [style, setStyle] = useState(true)
  const [hatch, setHatch] = useState(false)
  const [adaptive, setAdaptive] = useState(true)
  const [caption, setCaption] = useState(true)
  const [png, setPng] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const bytes = byteLen(text)
  const over = bytes > MAX_BYTES

  async function encode() {
    setErr(null)
    setBusy(true)
    try {
      const res = await fetch(`${API}/encode`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // caption on -> omit (sidecar stamps its default); off -> "" forces none.
        body: JSON.stringify({ text, style, hatch_data: hatch, adaptive, caption: caption ? undefined : '' }),
      })
      if (!res.ok) throw new Error(await errorDetail(res))
      const blob = await res.blob()
      setPng((prev) => {
        if (prev) URL.revokeObjectURL(prev)
        return URL.createObjectURL(blob)
      })
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      setPng(null)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="panel">
      <h2>{t.encode}</h2>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={4}
        placeholder={t.textPlaceholder}
      />
      <div className={`counter ${over ? 'over' : ''}`}>{t.bytes(bytes, MAX_BYTES)}</div>
      <div className="opts">
        <label><input type="checkbox" checked={style} onChange={(e) => setStyle(e.target.checked)} /> {t.noirStyle}</label>
        <label><input type="checkbox" checked={hatch} onChange={(e) => setHatch(e.target.checked)} /> {t.hatchedData}</label>
        <label><input type="checkbox" checked={adaptive} onChange={(e) => setAdaptive(e.target.checked)} /> {t.adaptiveSize}</label>
        <label><input type="checkbox" checked={caption} onChange={(e) => setCaption(e.target.checked)} /> {t.caption}</label>
      </div>
      <button onClick={encode} disabled={busy || over || text.trim() === ''}>
        {busy ? t.encoding : t.encodeBtn}
      </button>
      {err && <p className="err">{err}</p>}
      {png && (
        <div className="result">
          <img src={png} alt="NoiR Code panel" />
          <a href={png} download="noircode.png">{t.downloadPng}</a>
        </div>
      )}
    </section>
  )
}

// Thrown when the gateway's per-client limit is spent; seconds until it resets.
class RateLimited extends Error {
  retryAfter: number

  constructor(res: Response, detail: string) {
    super(detail)
    this.retryAfter = Number(res.headers.get('Retry-After')) || 60
  }
}

// POST an image blob to the decode endpoint. Throws on HTTP error.
async function postDecode(blob: Blob, filename = 'capture.jpg'): Promise<DecodeResult> {
  const fd = new FormData()
  fd.append('image', blob, filename)
  const res = await fetch(`${API}/decode`, { method: 'POST', body: fd })
  if (res.status === 429) throw new RateLimited(res, await errorDetail(res))
  if (!res.ok) throw new Error(await errorDetail(res))
  return (await res.json()) as DecodeResult
}

// Fraction of the smaller video side covered by the alignment guide. Matches the CSS
// `.scanner-guide` size so the ROI the decoder sees lines up with what the user aims.
const GUIDE_FRACTION = 0.78

// The gateway takes 30 requests a minute from one address, encodes and uploads
// included. The scanner looks at the picture every SCAN_EVERY_MS but sends only
// what this budget allows: a quick burst, since most scans succeed early, then
// one frame every SCAN_REFILL_MS. At most 26 in a minute.
const SCAN_EVERY_MS = 400
const SCAN_BURST = 8
const SCAN_REFILL_MS = 3300

// Variance-of-Laplacian sharpness estimate on a downsampled ROI. Coarse but fast — a
// blurry frame scores well under ~50, a sharp one well above. Sub-threshold frames
// are skipped so the user isn't told "no panel" when really it's just motion blur.
const SHARPNESS_MIN = 60

function roiSharpness(data: Uint8ClampedArray, w: number, h: number): number {
  let sum = 0
  let sum2 = 0
  let n = 0
  const step = 4
  const row = w * 4
  for (let y = step; y < h - step; y += step) {
    for (let x = step; x < w - step; x += step) {
      const i = (y * w + x) * 4
      // Luma approximation, R channel as proxy (cheap, good enough for sharpness).
      const c = data[i]
      const lap = 4 * c - data[i - 4] - data[i + 4] - data[i - row] - data[i + row]
      sum += lap
      sum2 += lap * lap
      n++
    }
  }
  if (n === 0) return 0
  const mean = sum / n
  return sum2 / n - mean * mean
}

// POST a remote image URL; the gateway fetches it (with egress safeguards) and
// decodes it. Throws on HTTP error.
async function postDecodeURL(url: string): Promise<DecodeResult> {
  const res = await fetch(`${API}/decode-url`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  })
  if (!res.ok) throw new Error(await errorDetail(res))
  return (await res.json()) as DecodeResult
}

function ResultView({ result, t }: { result: DecodeResult; t: Dict }) {
  if (!result.ok) return <p className="err">{t.couldNotDecode(result.failed_stage)}</p>
  return (
    <div className="decoded">
      <p className="text">{result.text}</p>
      <dl>
        <div><dt>{t.confidence}</dt><dd>{(result.confidence * 100).toFixed(1)}%</dd></div>
        <div><dt>{t.rotation}</dt><dd>{result.rotation}°</dd></div>
        <div><dt>{t.gridErasures}</dt><dd>{result.grid_erasures}</dd></div>
        <div><dt>{t.crossCheck}</dt><dd>{String(result.cross_check)}</dd></div>
      </dl>
    </div>
  )
}

function Decoder({ t }: { t: Dict }) {
  const [mode, setMode] = useState<'upload' | 'camera' | 'url'>('upload')
  const [result, setResult] = useState<DecodeResult | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [url, setUrl] = useState('')
  const [scanning, setScanning] = useState(false)
  const [scanPaused, setScanPaused] = useState(false)
  // Counts the "scan again" presses; each one starts the camera afresh.
  const [scanRun, setScanRun] = useState(0)
  const [facing, setFacing] = useState<'environment' | 'user'>('environment')
  const [torchSupported, setTorchSupported] = useState(false)
  const [torchOn, setTorchOn] = useState(false)
  const [steady, setSteady] = useState(true)
  const [flash, setFlash] = useState(false)

  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const streamRef = useRef<MediaStream | null>(null)

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((tr) => tr.stop())
    streamRef.current = null
    setScanning(false)
    setTorchSupported(false)
    setTorchOn(false)
  }, [])

  // Torch (flashlight) is a non-standard MediaTrack constraint; gate on capability.
  const toggleTorch = useCallback(async () => {
    const track = streamRef.current?.getVideoTracks()[0]
    if (!track) return
    const next = !torchOn
    try {
      await track.applyConstraints({ advanced: [{ torch: next }] } as unknown as MediaTrackConstraints)
      setTorchOn(next)
    } catch {
      setTorchSupported(false)
    }
  }, [torchOn])

  async function decodeFile(file: File) {
    setErr(null)
    setResult(null)
    setBusy(true)
    try {
      setResult(await postDecode(file))
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function decodeUrl() {
    const target = url.trim()
    if (!target) return
    let safeURL: URL
    try {
      safeURL = new URL(target)
    } catch {
      setErr(t.invalidUrl)
      return
    }
    if (safeURL.protocol !== 'http:' && safeURL.protocol !== 'https:') {
      setErr(t.invalidUrl)
      return
    }
    setErr(null)
    setResult(null)
    setBusy(true)
    try {
      setResult(await postDecodeURL(safeURL.href))
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  // Start/stop the camera stream when entering/leaving camera mode (or flipping).
  useEffect(() => {
    if (mode !== 'camera') {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      stopCamera()
      return
    }
    let cancelled = false
    setErr(null)
    setResult(null)
    // Browsers leave mediaDevices out on plain HTTP and in some in-app views.
    const devices = navigator.mediaDevices
      ? Promise.resolve(navigator.mediaDevices)
      : Promise.reject(new Error('no camera API'))
    devices
      .then((d) => d.getUserMedia({
        video: {
          facingMode: facing,
          width: { ideal: 1920 },
          height: { ideal: 1920 },
        },
        audio: false,
      }))
      .then(async (stream) => {
        if (cancelled) {
          stream.getTracks().forEach((tr) => tr.stop())
          return
        }
        streamRef.current = stream
        if (videoRef.current) {
          videoRef.current.srcObject = stream
        }
        const track = stream.getVideoTracks()[0]
        const caps = (track?.getCapabilities?.() ?? {}) as {
          torch?: boolean
          focusMode?: string[]
          whiteBalanceMode?: string[]
        }
        setTorchSupported('torch' in caps)
        // Ask the device for continuous focus + auto white balance when supported. Both
        // are non-standard advanced constraints — wrap in try/catch since unsupported
        // values throw on some browsers rather than degrading silently.
        const advanced: MediaTrackConstraintSet[] = []
        if (caps.focusMode?.includes('continuous')) {
          advanced.push({ focusMode: 'continuous' } as MediaTrackConstraintSet)
        }
        if (caps.whiteBalanceMode?.includes('continuous')) {
          advanced.push({ whiteBalanceMode: 'continuous' } as MediaTrackConstraintSet)
        }
        if (advanced.length > 0) {
          try {
            await track.applyConstraints({ advanced } as MediaTrackConstraints)
          } catch {
            /* unsupported on this device — fall through with defaults */
          }
        }
        setScanning(true)
      })
      .catch((e) => {
        setErr(e instanceof Error && e.name === 'NotAllowedError' ? t.camDenied : t.camUnavailable)
      })
    return () => {
      cancelled = true
      stopCamera()
    }
  }, [mode, facing, scanRun, stopCamera, t])

  // Tap-to-focus: ask the device to focus + meter on the tapped point. Falls back
  // silently when the camera doesn't support pointsOfInterest. The video is shown
  // with `object-fit: cover` over a 1:1 box, so the displayed region is the central
  // square of the native frame — map the tap back into native normalized coords.
  const tapFocus = useCallback(async (e: React.MouseEvent<HTMLVideoElement>) => {
    const video = e.currentTarget
    const track = streamRef.current?.getVideoTracks()[0]
    if (!track) return
    const rect = video.getBoundingClientRect()
    const u = (e.clientX - rect.left) / rect.width
    const v = (e.clientY - rect.top) / rect.height
    const vw = video.videoWidth
    const vh = video.videoHeight
    if (!vw || !vh) return
    let x: number
    let y: number
    if (vw >= vh) {
      const crop = vh
      const cropX0 = (vw - vh) / 2
      x = (cropX0 + u * crop) / vw
      y = v
    } else {
      const crop = vw
      const cropY0 = (vh - vw) / 2
      x = u
      y = (cropY0 + v * crop) / vh
    }
    try {
      await track.applyConstraints({
        advanced: [
          { pointsOfInterest: [{ x, y }], focusMode: 'single-shot' },
        ] as unknown as MediaTrackConstraintSet[],
      } as MediaTrackConstraints)
    } catch {
      /* unsupported — ignore */
    }
  }, [])

  // Grab the alignment-guide ROI, gate on sharpness, send as PNG within the budget.
  useEffect(() => {
    if (!scanning) return
    let active = true
    let inFlight = false
    let budget = SCAN_BURST
    let refilledAt = Date.now()
    let pausedUntil = 0
    const tick = async () => {
      const now = Date.now()
      budget = Math.min(SCAN_BURST, budget + (now - refilledAt) / SCAN_REFILL_MS)
      refilledAt = now
      setScanPaused(now < pausedUntil)
      if (now < pausedUntil) return
      const video = videoRef.current
      const canvas = canvasRef.current
      if (inFlight || !active || !video || !canvas || video.readyState < 2) return
      inFlight = true
      try {
        const vw = video.videoWidth
        const vh = video.videoHeight
        // Crop a centered square ROI matching the on-screen guide: smaller payload,
        // fewer distractors for the frame detector, no background clutter.
        const side = Math.floor(Math.min(vw, vh) * GUIDE_FRACTION)
        const sx = Math.floor((vw - side) / 2)
        const sy = Math.floor((vh - side) / 2)
        canvas.width = side
        canvas.height = side
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        if (!ctx) return
        ctx.drawImage(video, sx, sy, side, side, 0, 0, side, side)
        // Cheap motion-blur gate: variance-of-Laplacian on the ROI. Strided inside
        // roiSharpness so cost stays bounded at any capture resolution.
        const probe = ctx.getImageData(0, 0, side, side)
        const sharp = roiSharpness(probe.data, side, side)
        const ok = sharp >= SHARPNESS_MIN
        if (active) setSteady(ok)
        if (!ok || budget < 1) return
        // PNG is lossless — JPEG ringing on hatched data was killing decodes. Trade
        // ~5x bandwidth at this cadence for a much higher success rate.
        const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'))
        if (!active || !blob) return
        budget--
        const res = await postDecode(blob, 'capture.png')
        if (active && res.ok) {
          setFlash(true)
          setTimeout(() => setFlash(false), 500)
          setResult(res)
          stopCamera()
        }
      } catch (e) {
        // Keep scanning on transient errors, but wait out the limit.
        if (e instanceof RateLimited) pausedUntil = Date.now() + e.retryAfter * 1000
      } finally {
        inFlight = false
      }
    }
    const id = setInterval(tick, SCAN_EVERY_MS)
    return () => {
      active = false
      clearInterval(id)
    }
  }, [scanning, stopCamera])

  return (
    <section className="panel">
      <h2>{t.decode}</h2>
      <div className="tabs">
        <button className={mode === 'upload' ? 'tab active' : 'tab'} onClick={() => setMode('upload')}>
          {t.upload}
        </button>
        <button className={mode === 'camera' ? 'tab active' : 'tab'} onClick={() => setMode('camera')}>
          {t.scanCamera}
        </button>
        <button className={mode === 'url' ? 'tab active' : 'tab'} onClick={() => setMode('url')}>
          {t.fromUrl}
        </button>
      </div>

      {mode === 'upload' && (
        <input
          type="file"
          accept="image/*"
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) decodeFile(f)
          }}
        />
      )}

      {mode === 'camera' && (
        <div className="scanner">
          <div className={`scanner-stage${flash ? ' flash' : ''}`}>
            <video ref={videoRef} autoPlay playsInline muted onClick={tapFocus} />
            <div className="scanner-guide" aria-hidden>
              <span className="g tl" />
              <span className="g tr" />
              <span className="g bl" />
              <span className="g br" />
            </div>
          </div>
          <canvas ref={canvasRef} hidden />
          <div className="cam-controls">
            {!scanning && (result?.ok || err) ? (
              <button className="tab" onClick={() => setScanRun((n) => n + 1)}>
                {t.scanAgain}
              </button>
            ) : (
              <span className="hint">
                {!scanning ? t.startingCamera : scanPaused ? t.scanPaused : steady ? t.pointAtPanel : t.holdSteady}
              </span>
            )}
            <div className="cam-buttons">
              {torchSupported && (
                <button className={torchOn ? 'tab active' : 'tab'} onClick={toggleTorch}>
                  {t.torch}
                </button>
              )}
              <button
                className="tab"
                onClick={() => setFacing((f) => (f === 'environment' ? 'user' : 'environment'))}
              >
                {t.flip}
              </button>
            </div>
          </div>
          <span className="hint cam-tip">{t.tapToFocus}</span>
        </div>
      )}

      {mode === 'url' && (
        <div className="url-input">
          <input
            type="url"
            inputMode="url"
            placeholder={t.urlPlaceholder}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') decodeUrl()
            }}
          />
          <button className="tab" onClick={decodeUrl} disabled={busy || !url.trim()}>
            {t.decodeUrlBtn}
          </button>
        </div>
      )}

      {busy && <p>{t.decoding}</p>}
      {err && <p className="err">{err}</p>}
      {result && <ResultView result={result} t={t} />}
    </section>
  )
}

// Plain-language description under the tool. Visitors and search engines read
// the same text: it is prerendered into index.html along with the rest of the app.
function About({ t }: { t: Dict }) {
  return (
    <section className="panel about">
      <h2>{t.aboutTitle}</h2>
      <p className="about-lead">{t.aboutLead}</p>
      <p>{t.aboutBody}</p>
      <ul>
        {t.aboutPoints.map((point) => (
          <li key={point}>{point}</li>
        ))}
      </ul>
      {t.aboutFaq.map(({ q, a }) => (
        <div key={q}>
          <h3>{q}</h3>
          <p>{a}</p>
        </div>
      ))}
      <a href={t.howItWorksHref}>{t.aboutMore}</a>
    </section>
  )
}

export default function App() {
  const [lang, setLang] = useState<Lang>(loadLang)
  const t = I18N[lang]

  useEffect(() => {
    document.documentElement.lang = lang
    saveLang(lang)
  }, [lang])

  return (
    <main>
      <header>
        <div className="topbar">
          <h1>NoiR Code</h1>
          <div className="lang">
            <button className={lang === 'en' ? 'tab active' : 'tab'} onClick={() => setLang('en')}>
              EN
            </button>
            <button className={lang === 'ru' ? 'tab active' : 'tab'} onClick={() => setLang('ru')}>
              RU
            </button>
          </div>
        </div>
        <p>
          {t.sloganPre}
          <em>{t.sloganEm}</em>
          {t.sloganPost}
        </p>
      </header>
      <div className="grid">
        <Encoder t={t} />
        <Decoder t={t} />
      </div>
      <About t={t} />
      <footer className="site-footer">
        <a href={t.howItWorksHref}>{t.howItWorks}</a>
        <span className="foot-sep" aria-hidden="true">·</span>
        <a href="https://github.com/sunkek/noir-code" target="_blank" rel="noopener noreferrer">
          {t.sourceCode}
        </a>
        <span className="foot-sep" aria-hidden="true">·</span>
        <a href="https://suncake.xyz/" target="_blank" rel="noopener noreferrer">
          {t.madeBy}
        </a>
        <span className="foot-sep" aria-hidden="true">·</span>
        <a href="https://whileyouwait.suncake.xyz/" target="_blank" rel="noopener noreferrer">
          WhileYouWait ↗
        </a>
      </footer>
    </main>
  )
}
