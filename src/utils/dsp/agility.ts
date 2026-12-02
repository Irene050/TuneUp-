import { fftComplex } from '@/utils/dsp/fft';
import { frequencyToMidi } from '@/utils/music/notes';

export interface AgilityPitchOptions {
  minFrequency?: number;
  maxFrequency?: number;
  minRms?: number;
  minCorrelation?: number;
}

export interface AgilityPitchFrame {
  frequency: number;
  timestamp: number;
}

export interface AgilityNote {
  midi: number;
  frequency: number;
  timestampMs: number;
}

const DEFAULT_MIN_FREQUENCY = 70;
const DEFAULT_MAX_FREQUENCY = 1000;
const DEFAULT_MIN_RMS = 0.008;
const DEFAULT_MIN_CORRELATION = 0.3;

type PitchDetectionWorkspace = {
  window: Float64Array;
  processed: Float64Array;
  prefixEnergy: Float64Array;
  real: Float64Array;
  imag: Float64Array;
  correlations: Float64Array;
};

function createPitchDetectionWorkspace(
  length: number,
): PitchDetectionWorkspace {
  let fftSize = 1;

  while (fftSize < length * 2 - 1) {
    fftSize <<= 1;
  }

  const window = new Float64Array(length);

  for (let i = 0; i < length; i++) {
    window[i] =
      0.5 -
      0.5 * Math.cos((2 * Math.PI * i) / (length - 1));
  }

  return {
    window,
    processed: new Float64Array(length),
    prefixEnergy: new Float64Array(length + 1),
    real: new Float64Array(fftSize),
    imag: new Float64Array(fftSize),
    correlations: new Float64Array(length + 1),
  };
}

function detectPitchAutocorrelationWithWorkspace(
  frame: Float32Array,
  sampleRate: number,
  options: AgilityPitchOptions,
  workspace?: PitchDetectionWorkspace,
): number | null {
  const minFrequency =
    options.minFrequency ?? DEFAULT_MIN_FREQUENCY;

  const maxFrequency =
    options.maxFrequency ?? DEFAULT_MAX_FREQUENCY;

  const minRms =
    options.minRms ?? DEFAULT_MIN_RMS;

  const minCorrelation =
    options.minCorrelation ?? DEFAULT_MIN_CORRELATION;

  if (
    !Number.isFinite(sampleRate) ||
    sampleRate <= 0 ||
    frame.length < 3 ||
    !Number.isFinite(minFrequency) ||
    !Number.isFinite(maxFrequency) ||
    !Number.isFinite(minRms) ||
    !Number.isFinite(minCorrelation) ||
    minFrequency <= 0 ||
    maxFrequency <= minFrequency ||
    minRms < 0
  ) {
    return null;
  }

  const length = frame.length;

  let mean = 0;
  let rawEnergy = 0;

  for (let i = 0; i < length; i++) {
    const value = frame[i];

    if (!Number.isFinite(value)) {
      return null;
    }

    mean += value;
    rawEnergy += value * value;
  }

  const rms = Math.sqrt(rawEnergy / length);

  if (!Number.isFinite(rms) || rms < minRms) {
    return null;
  }

  mean /= length;

  const activeWorkspace =
    workspace ?? createPitchDetectionWorkspace(length);
  const { window, processed, prefixEnergy, real, imag, correlations } =
    activeWorkspace;
  prefixEnergy[0] = 0;

  let totalEnergy = 0;

  for (let i = 0; i < length; i++) {
    const centered = frame[i] - mean;
    const value = centered * window[i];

    processed[i] = value;
    totalEnergy += value * value;
    prefixEnergy[i + 1] = totalEnergy;
  }

  if (
    !Number.isFinite(totalEnergy) ||
    totalEnergy <= 0
  ) {
    return null;
  }

  const minLag = Math.max(
    2,
    Math.floor(sampleRate / maxFrequency),
  );

  const maxLag = Math.min(
    length - 2,
    Math.ceil(sampleRate / minFrequency),
  );

  if (minLag > maxLag) {
    return null;
  }

  real.fill(0);
  imag.fill(0);
  real.set(processed);

  fftComplex(real, imag);

  for (let i = 0; i < real.length; i++) {
    const re = real[i];
    const im = imag[i];

    real[i] = re * re + im * im;
    imag[i] = 0;
  }

  fftComplex(real, imag, true);

  correlations.fill(0);

  let bestLag = -1;
  let bestCorrelation = -Infinity;

  for (let lag = minLag; lag <= maxLag; lag++) {
    const overlapLength = length - lag;

    const energyA = prefixEnergy[overlapLength];
    const energyB = totalEnergy - prefixEnergy[lag];

    const denominator = Math.sqrt(
      energyA * energyB,
    );

    if (
      !Number.isFinite(denominator) ||
      denominator <= 0
    ) {
      continue;
    }

    const correlation = real[lag] / denominator;

    if (!Number.isFinite(correlation)) {
      continue;
    }

    correlations[lag] = correlation;

    if (correlation > bestCorrelation) {
      bestCorrelation = correlation;
      bestLag = lag;
    }
  }

  if (
    bestLag < 0 ||
    bestCorrelation < minCorrelation
  ) {
    return null;
  }

  const credibleThreshold = Math.max(
    minCorrelation,
    bestCorrelation * 0.9,
  );

  let selectedLag = bestLag;

  for (let lag = minLag; lag <= maxLag; lag++) {
    const current = correlations[lag];

    if (
      current >= credibleThreshold &&
      current >= correlations[lag - 1] &&
      current >= correlations[lag + 1]
    ) {
      selectedLag = lag;
      break;
    }
  }

  const left = correlations[selectedLag - 1];
  const center = correlations[selectedLag];
  const right = correlations[selectedLag + 1];

  const curvature =
    left - 2 * center + right;

  let refinedLag = selectedLag;

  if (
    Number.isFinite(curvature) &&
    Math.abs(curvature) > 1e-12
  ) {
    const offset =
      0.5 * (left - right) / curvature;

    if (
      Number.isFinite(offset) &&
      Math.abs(offset) <= 1
    ) {
      refinedLag += offset;
    }
  }

  if (
    !Number.isFinite(refinedLag) ||
    refinedLag <= 0
  ) {
    return null;
  }

  const frequency = sampleRate / refinedLag;

  return Number.isFinite(frequency) &&
    frequency >= minFrequency &&
    frequency <= maxFrequency
    ? frequency
    : null;
}

function* iterateAgilityPitchFrames(
  samples: Float32Array,
  sampleRate: number,
  frameSize = 2048,
  hopSize = 1024,
  options: AgilityPitchOptions = {},
): Generator<AgilityPitchFrame | null> {
  if (
    !Number.isFinite(sampleRate) ||
    sampleRate <= 0 ||
    !Number.isInteger(frameSize) ||
    frameSize < 2 ||
    !Number.isInteger(hopSize) ||
    hopSize < 1 ||
    samples.length < frameSize
  ) {
    return;
  }

  const workspace = createPitchDetectionWorkspace(frameSize);

  for (
    let start = 0;
    start + frameSize <= samples.length;
    start += hopSize
  ) {
    const frame = samples.subarray(
      start,
      start + frameSize,
    );

    const frequency = detectPitchAutocorrelationWithWorkspace(
      frame,
      sampleRate,
      options,
      workspace,
    );

    if (frequency === null) {
      yield null;
      continue;
    }

    yield {
      frequency,
      timestamp: (start / sampleRate) * 1000,
    };
  }
}

export function extractAgilityPitchFrames(
  samples: Float32Array,
  sampleRate: number,
  frameSize = 2048,
  hopSize = 1024,
  options: AgilityPitchOptions = {},
): AgilityPitchFrame[] {
  const frames: AgilityPitchFrame[] = [];

  for (const frame of iterateAgilityPitchFrames(
    samples,
    sampleRate,
    frameSize,
    hopSize,
    options,
  )) {
    if (frame !== null) {
      frames.push(frame);
    }
  }

  return frames;
}

export async function extractAgilityPitchFramesAsync(
  samples: Float32Array,
  sampleRate: number,
  frameSize = 2048,
  hopSize = 1024,
  options: AgilityPitchOptions = {},
): Promise<AgilityPitchFrame[]> {
  const frames: AgilityPitchFrame[] = [];
  let batchStartedAt = Date.now();

  for (const frame of iterateAgilityPitchFrames(
    samples,
    sampleRate,
    frameSize,
    hopSize,
    options,
  )) {
    if (Date.now() - batchStartedAt >= 12) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      batchStartedAt = Date.now();
    }

    if (frame !== null) {
      frames.push(frame);
    }
  }

  return frames;
}

export function extractAgilityNotes(
  frames: AgilityPitchFrame[],
  confirmationFrames = 1,
  minimumNoteChangeSemitones = 2,
): AgilityNote[] {
  const requiredFrames = Math.max(
    1,
    Math.floor(confirmationFrames),
  );

  const notes: AgilityNote[] = [];

  let candidateMidi: number | null = null;
  let candidateCount = 0;
  let candidateTimestampMs = 0;
  let currentMidi: number | null = null;
  let previousTimestampMs: number | null = null;

  for (const frame of frames) {
    if (
      !Number.isFinite(frame.frequency) ||
      frame.frequency <= 0 ||
      !Number.isFinite(frame.timestamp)
    ) {
      candidateMidi = null;
      candidateCount = 0;
      previousTimestampMs = null;
      continue;
    }

    if (
      previousTimestampMs !== null &&
      frame.timestamp - previousTimestampMs > 120
    ) {
      candidateMidi = null;
      candidateCount = 0;
    }

    previousTimestampMs = frame.timestamp;

    const midiFloat = frequencyToMidi(
      frame.frequency,
    );

    if (!Number.isFinite(midiFloat)) {
      candidateMidi = null;
      candidateCount = 0;
      continue;
    }

    const midi = Math.round(midiFloat);

    if (
      currentMidi !== null &&
      Math.abs(midi - currentMidi) < minimumNoteChangeSemitones
    ) {
      candidateMidi = null;
      candidateCount = 0;
      continue;
    }

    if (midi !== candidateMidi) {
      candidateMidi = midi;
      candidateCount = 1;
      candidateTimestampMs = frame.timestamp;
      continue;
    }

    candidateCount++;

    const isOctaveJump =
      currentMidi !== null &&
      Math.abs(
        Math.abs(midi - currentMidi) - 12,
      ) <= 1;

    const confirmationRequired = isOctaveJump
      ? Math.max(requiredFrames, 5)
      : requiredFrames;

    if (candidateCount >= confirmationRequired) {
      notes.push({
        midi,
        frequency: frame.frequency,
        timestampMs: candidateTimestampMs,
      });

      currentMidi = midi;
      candidateMidi = null;
      candidateCount = 0;
    }
  }

  return notes;
}

export function calcTransitionSpeed(
  transitionCount: number,
  durationSec: number,
): number {
  return durationSec > 0 &&
    Number.isFinite(durationSec) &&
    Number.isFinite(transitionCount)
    ? transitionCount / durationSec
    : 0;
}