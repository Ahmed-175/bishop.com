let audioContext: AudioContext | null = null
let noiseBuffer: AudioBuffer | null = null

function getContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  if (!audioContext) audioContext = new Ctor()
  if (audioContext.state === 'suspended') void audioContext.resume()
  return audioContext
}

function getNoise(context: AudioContext): AudioBuffer {
  if (noiseBuffer) return noiseBuffer
  const length = Math.floor(context.sampleRate * 0.2)
  const buffer = context.createBuffer(1, length, context.sampleRate)
  const data = buffer.getChannelData(0)
  for (let i = 0; i < length; i += 1) {
    data[i] = Math.random() * 2 - 1
  }
  noiseBuffer = buffer
  return buffer
}

// A short wooden "knock": filtered noise transient plus a soft low body.
function knock(
  frequency: number,
  gain: number,
  duration: number,
  thump: number,
  delay = 0,
): void {
  const context = getContext()
  if (!context) return
  const start = context.currentTime + delay

  const noise = context.createBufferSource()
  noise.buffer = getNoise(context)
  const filter = context.createBiquadFilter()
  filter.type = 'bandpass'
  filter.Q.value = 1.2
  filter.frequency.setValueAtTime(frequency, start)
  filter.frequency.exponentialRampToValueAtTime(frequency * 0.5, start + duration)

  const noiseGain = context.createGain()
  noiseGain.gain.setValueAtTime(0.0001, start)
  noiseGain.gain.exponentialRampToValueAtTime(gain, start + 0.004)
  noiseGain.gain.exponentialRampToValueAtTime(0.0001, start + duration)

  noise.connect(filter)
  filter.connect(noiseGain)
  noiseGain.connect(context.destination)
  noise.start(start)
  noise.stop(start + duration + 0.02)

  const body = context.createOscillator()
  body.type = 'sine'
  body.frequency.setValueAtTime(thump, start)
  body.frequency.exponentialRampToValueAtTime(thump * 0.7, start + duration * 1.2)

  const bodyGain = context.createGain()
  bodyGain.gain.setValueAtTime(0.0001, start)
  bodyGain.gain.exponentialRampToValueAtTime(gain * 0.8, start + 0.006)
  bodyGain.gain.exponentialRampToValueAtTime(0.0001, start + duration * 1.3)

  body.connect(bodyGain)
  bodyGain.connect(context.destination)
  body.start(start)
  body.stop(start + duration * 1.4)
}

export function playMove(): void {
  knock(1500, 0.12, 0.05, 190)
}

export function playCapture(): void {
  knock(2000, 0.08, 0.03, 320)
  knock(780, 0.17, 0.085, 120, 0.028)
}
