import {
  calcLiveStability,
  filterByClarity,
  trackPitchOverTime,
  trackPitchOverTimeAsync,
} from '@/utils/dsp/pitch';

import {
  calcRMS,
  calcRMSConsistency,
} from '@/utils/dsp/rms';

import { computeFFTMagnitudes } from '@/utils/dsp/fft';

import {
  calcCentroidStdSmoothness,
  computeSpectralCentroid,
} from '@/utils/dsp/spectral';

import {
  calcDerivativeSmoothness,
  calcRMSWindows,
  calcVolumeConsistency,
  toDbArray,
} from '@/utils/dsp/volumeAnalysis';

import {
  calcTransitionSpeed,
  extractAgilityNotes,
  extractAgilityPitchFramesAsync,
} from '@/utils/dsp/agility';

import {
  frequencyToMidi,
  getSemitoneDistance,
  midiToFrequency,
  type VocalRange,
} from '@/utils/music/notes';

import { detectOnsetOffset } from '@/utils/dsp/onsetOffset';
import { average, clampPercentage } from '@/utils/utils';

export type { VocalRange };

export type ComponentId =
  | 'breathControl'
  | 'pitch'
  | 'tone'
  | 'volume'
  | 'agility';

export interface ComponentScore {
  componentId: ComponentId;
  scorePct: number;
}

export type RecommendationBand =
  | 'needsSignificantImprovement'
  | 'moderateImprovement'
  | 'goodFoundation';

export interface TargetNotes {
  rootHz: number;
  agilityRun: number[];
}

export interface AssessmentResult {
  vocalRange: VocalRange;
  vocalRangeLowHz: number;
  vocalRangeHighHz: number;
  scores: ComponentScore[];
  recommendations: Record<ComponentId, RecommendationBand>;
  timestamp: number;
}

export interface AssessmentAudioBundle {
  breathSamples: Float32Array;
  pitchSamples: Float32Array;
  toneSamples: Float32Array;
  volumeSamples: Float32Array;
  agilitySamples: Float32Array;
  lowestComfortableNoteSamples: Float32Array;
  highestComfortableNoteSamples: Float32Array;
  sampleRate: number;
}

export const ASSESSMENT_DURATION = {
  breathControl: 10,
  pitch: 5,
  tone: 5,
  volume: 5,
  agility: 8,
  comfortableNote: 4,
} as const;

const COMFORTABLE_NOTE_MIN_HZ = 60;
const COMFORTABLE_NOTE_MAX_HZ = 1200;

const MIN_VOCAL_RMS = 0.002;
export const MIN_NOTE_DURATION_SEC = 1.5;
const ANALYSIS_WINDOW_SIZE = 4096;
const PITCHY_MIN_CLARITY = 0.75;
const MIN_PITCHY_FRAMES = 8;
const MAX_PITCHY_SPREAD_CENTS = 75;

const MIN_AUTOCORRELATION_CONFIDENCE = 0.50;
const MIN_AUTOCORRELATION_RESULTS = 3;
const MAX_AUTOCORRELATION_AGREEMENT_CENTS = 100;
const MIN_AUTOCORRELATION_AGREEMENT_RATIO = 0.50;

const MIN_RANGE_EVIDENCE_SCORE = 0.48;
const PITCH_TOLERANCE_CENTS = 85;

function classifyBand(scorePct: number): RecommendationBand {
  if (scorePct < 60) {
    return 'needsSignificantImprovement';
  }

  if (scorePct < 75) {
    return 'moderateImprovement';
  }

  return 'goodFoundation';
}

function isValidFrequency(frequency: number): boolean {
  return Number.isFinite(frequency) && frequency > 0;
}

function isValidSampleRate(sampleRate: number): boolean {
  return Number.isFinite(sampleRate) && sampleRate > 0;
}

function centsDifference(
  frequencyA: number,
  frequencyB: number,
): number {
  if (
    !isValidFrequency(frequencyA) ||
    !isValidFrequency(frequencyB)
  ) {
    return Infinity;
  }

  return 1200 * Math.log2(frequencyA / frequencyB);
}

function median(values: number[]): number | null {
  const valid = values
    .filter(value => Number.isFinite(value))
    .sort((a, b) => a - b);

  if (valid.length === 0) {
    return null;
  }

  const middle = Math.floor(valid.length / 2);

  if (valid.length % 2 === 0) {
    return (valid[middle - 1] + valid[middle]) / 2;
  }

  return valid[middle];
}

function calculatePitchAccuracy(
  detectedHz: number,
  targetHz: number,
): number {
  if (
    !isValidFrequency(detectedHz) ||
    !isValidFrequency(targetHz)
  ) {
    return 0;
  }

  const deviationCents = Math.abs(
    centsDifference(detectedHz, targetHz),
  );

  const accuracy =
    100 * (1 - deviationCents / PITCH_TOLERANCE_CENTS);

  return clampPercentage(accuracy);
}

export function computeTargetNotes(
  lowHz: number,
  highHz: number,
): TargetNotes {
  if (
    !isValidFrequency(lowHz) ||
    !isValidFrequency(highHz) ||
    lowHz >= highHz
  ) {
    throw new Error(
      'Invalid vocal range for target note generation.',
    );
  }

  const lowMidi = Math.ceil(frequencyToMidi(lowHz));
  const highMidi = Math.floor(frequencyToMidi(highHz));

  if (
    !Number.isFinite(lowMidi) ||
    !Number.isFinite(highMidi) ||
    lowMidi >= highMidi
  ) {
    throw new Error(
      'The detected vocal range is too narrow for target note generation.',
    );
  }

  const centerMidi = Math.max(
    lowMidi,
    Math.min(
      highMidi,
      Math.round((lowMidi + highMidi) / 2),
    ),
  );

  const rootHz = midiToFrequency(centerMidi);

  const clampToRange = (hz: number): number =>
    Math.max(lowHz, Math.min(highHz, hz));

  const semitone = (offset: number): number =>
    clampToRange(rootHz * Math.pow(2, offset / 12));

  return {
    rootHz,
    agilityRun: [
      semitone(-2),
      semitone(0),
      semitone(2),
      semitone(4),
      semitone(2),
      semitone(0),
      semitone(-2),
    ],
  };
}

export function measureBreathControl(
  samples: Float32Array,
  sampleRate: number,
  targetDurationSec: number,
): number {
  if (
    samples.length === 0 ||
    !isValidSampleRate(sampleRate) ||
    !Number.isFinite(targetDurationSec) ||
    targetDurationSec <= 0
  ) {
    return 0;
  }

  const {
    onsetIndex,
    offsetIndex,
    durationSeconds,
  } = detectOnsetOffset(samples, 0.005, sampleRate);

  if (
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0 ||
    offsetIndex < onsetIndex
  ) {
    return 0;
  }

  const durationScore = clampPercentage(
    Math.min(durationSeconds / targetDurationSec, 1) * 100,
  );

  const exhaleSamples = samples.subarray(
    onsetIndex,
    offsetIndex + 1,
  );

  const rawConsistency = calcRMSConsistency(
    exhaleSamples,
    50,
    sampleRate,
  );

  const consistencyScore = Number.isFinite(rawConsistency)
    ? Math.max(0, Math.min(100, rawConsistency))
    : 0;

  const finalScore =
    durationScore * 0.4 +
    consistencyScore * 0.6;

  const score = clampPercentage(finalScore);

  return score;
}

async function measurePitch(
  samples: Float32Array,
  sampleRate: number,
  targetFrequency: number,
): Promise<number> {
  if (
    !isValidSampleRate(sampleRate) ||
    samples.length === 0 ||
    !isValidFrequency(targetFrequency)
  ) {
    return 0;
  }

  let frames: Awaited<ReturnType<typeof trackPitchOverTimeAsync>>;

  try {
    frames = await trackPitchOverTimeAsync(
      samples,
      30,
      sampleRate,
    );
  } catch {
    return 0;
  }

  if (!Array.isArray(frames) || frames.length === 0) {
    return 0;
  }

  const voicedFrames = filterByClarity(frames, 0.82);

  if (!Array.isArray(voicedFrames)) {
    return 0;
  }

  const validFrames = voicedFrames.filter(
    frame =>
      isValidFrequency(frame.frequency) &&
      Number.isFinite(frame.clarity),
  );

  if (validFrames.length < 8) {
    return 0;
  }

  const accuracyValues = validFrames.map(frame =>
    calculatePitchAccuracy(frame.frequency, targetFrequency),
  );

  const accuracy = average(accuracyValues);

  const frequencies = validFrames.map(frame => frame.frequency);

  const stability = clampPercentage(calcLiveStability(frequencies));

  const clarity =
    validFrames.reduce((sum, frame) => sum + frame.clarity, 0) /
    validFrames.length;

  const clarityScore = clampPercentage(clarity * 100);

  const finalScore =
    accuracy * 0.80 +
    stability * 0.12 +
    clarityScore * 0.08;

  const score = clampPercentage(finalScore);

  return score;
}

async function measureTone(
  samples: Float32Array,
  sampleRate: number,
): Promise<number> {
  if (
    !isValidSampleRate(sampleRate) ||
    samples.length === 0
  ) {
    return 0;
  }

  const frameSize = Math.floor(0.05 * sampleRate);

  if (frameSize <= 1) {
    return 0;
  }

  const centroids: number[] = [];
  let batchStartedAt = Date.now();

  for (
    let i = 0;
    i + frameSize <= samples.length;
    i += frameSize
  ) {
    if (Date.now() - batchStartedAt >= 12) {
      await yieldToEventLoop();
      batchStartedAt = Date.now();
    }

    const frame = samples.subarray(i, i + frameSize);

    if (frame.length < 2) {
      continue;
    }

    let fftSize = 1;

    while (fftSize * 2 <= frame.length) {
      fftSize *= 2;
    }

    if (fftSize < 2) {
      continue;
    }

    const fftFrame = frame.subarray(0, fftSize);

    let magnitudes: Float32Array;

    try {
      magnitudes = computeFFTMagnitudes(fftFrame);
    } catch {
      continue;
    }

    if (!magnitudes || magnitudes.length === 0) {
      continue;
    }

    let centroid: number;

    try {
      centroid = computeSpectralCentroid(
        magnitudes,
        sampleRate,
        fftSize,
      );
    } catch {
      continue;
    }

    if (Number.isFinite(centroid) && centroid > 0) {
      centroids.push(centroid);
    }
  }

  if (centroids.length === 0) {
    return 0;
  }

  let smoothness: number;

  try {
    smoothness = calcCentroidStdSmoothness(centroids);
  } catch {
    return 0;
  }

  return clampPercentage(smoothness * 0.98);
}

function measureVolume(
  samples: Float32Array,
  sampleRate: number,
): number {
  if (
    !isValidSampleRate(sampleRate) ||
    samples.length === 0
  ) {
    return 0;
  }

  const rmsValues = calcRMSWindows(samples, 50, sampleRate);

  if (rmsValues.length < 2) {
    return 0;
  }

  let maxRms = 0;

  for (const rms of rmsValues) {
    if (rms > maxRms) {
      maxRms = rms;
    }
  }

  if (!Number.isFinite(maxRms) || maxRms <= 0) {
    return 0;
  }

  const silenceThreshold = Math.max(0.002, maxRms * 0.08);
  const dbValues = toDbArray(rmsValues);

  const activeWindows = rmsValues.map((rms, index) => ({
    db: dbValues[index],
    active:
      rms >= silenceThreshold &&
      Number.isFinite(dbValues[index]),
  }));

  const third = Math.floor(activeWindows.length / 3);

  const activeDbValues = activeWindows
    .filter(window => window.active)
    .map(window => window.db);

  if (activeDbValues.length < 2) {
    return 0;
  }

  const smoothnessRuns: number[][] = [];
  let currentRun: number[] = [];

  for (const window of activeWindows) {
    if (window.active) {
      currentRun.push(window.db);
    } else {
      if (currentRun.length >= 2) {
        smoothnessRuns.push(currentRun);
      }

      currentRun = [];
    }
  }

  if (currentRun.length >= 2) {
    smoothnessRuns.push(currentRun);
  }

  const runScores = smoothnessRuns.map(run => ({
    score: calcDerivativeSmoothness(run),
    weight: run.length - 1,
  }));

  const totalWeight = runScores.reduce(
    (sum, run) => sum + run.weight,
    0,
  );

  const derivativeSmoothness =
    totalWeight > 0
      ? runScores.reduce(
          (sum, run) => sum + run.score * run.weight,
          0,
        ) / totalWeight
      : 0;

  const volumeConsistency = calcVolumeConsistency(activeDbValues);

  if (third < 1) {
    return 0;
  }

  const getActiveMedian = (
    start: number,
    end: number,
  ): number | null => {
    const values = activeWindows
      .slice(start, end)
      .filter(window => window.active)
      .map(window => window.db);

    return median(values);
  };

  const firstSoft = getActiveMedian(0, third);
  const loud = getActiveMedian(third, third * 2);
  const finalSoft = getActiveMedian(third * 2, activeWindows.length);

  if (
    firstSoft === null ||
    loud === null ||
    finalSoft === null
  ) {
    return 0;
  }

  const loudnessRise = Math.min(
    100,
    Math.max(0, ((loud - firstSoft) / 3) * 100),
  );

  const loudnessFall = Math.min(
    100,
    Math.max(0, ((loud - finalSoft) / 3) * 100),
  );

  const softLevelReturn = Math.min(
    100,
    Math.max(0, (1 - Math.abs(firstSoft - finalSoft) / 6) * 100),
  );

  const patternScore =
    (loudnessRise + loudnessFall + softLevelReturn) / 3;

  const finalScore = clampPercentage(
    derivativeSmoothness * 0.35 +
      volumeConsistency * 0.35 +
      patternScore * 0.30,
  );

  return finalScore;
}

function alignAgilityNotes(
  detectedNotes: ReturnType<typeof extractAgilityNotes>,
  targetNotes: number[],
): number[] {
  const detectedCount = detectedNotes.length;
  const targetCount = targetNotes.length;
  const dp: number[][] = Array.from(
    { length: detectedCount + 1 },
    () => Array(targetCount + 1).fill(Infinity),
  );

  const previous: (
    | { i: number; j: number; action: 'match' | 'skip' | 'miss' }
    | undefined
  )[][] = Array.from(
    { length: detectedCount + 1 },
    () => Array(targetCount + 1).fill(undefined),
  );

  dp[0][0] = 0;

  const skipDetectionCost = 1;
  const missingTargetCost = 1.5;

  for (let i = 0; i <= detectedCount; i++) {
    for (let j = 0; j <= targetCount; j++) {
      const cost = dp[i][j];

      if (!Number.isFinite(cost)) continue;

      if (
        i < detectedCount &&
        cost + skipDetectionCost < dp[i + 1][j]
      ) {
        dp[i + 1][j] = cost + skipDetectionCost;
        previous[i + 1][j] = {
          i,
          j,
          action: 'skip',
        };
      }

      if (
        j < targetCount &&
        cost + missingTargetCost < dp[i][j + 1]
      ) {
        dp[i][j + 1] = cost + missingTargetCost;
        previous[i][j + 1] = {
          i,
          j,
          action: 'miss',
        };
      }

      if (i < detectedCount && j < targetCount) {
        const detectedMidi = detectedNotes[i].midi;
        const targetMidi = frequencyToMidi(targetNotes[j]);

        const centsError = Math.abs(
          (detectedMidi - targetMidi) * 100,
        );

        const matchCost = Math.min(centsError / 100, 3);

        if (cost + matchCost < dp[i + 1][j + 1]) {
          dp[i + 1][j + 1] = cost + matchCost;
          previous[i + 1][j + 1] = {
            i,
            j,
            action: 'match',
          };
        }
      }
    }
  }

  const matchedIndices = Array<number>(targetCount).fill(-1);

  let i = detectedCount;
  let j = targetCount;

  while (i > 0 || j > 0) {
    const step = previous[i][j];

    if (!step) break;

    if (step.action === 'match') {
      matchedIndices[j - 1] = i - 1;
    }

    i = step.i;
    j = step.j;
  }

  return matchedIndices;
}

async function measureAgility(
  samples: Float32Array,
  sampleRate: number,
  targetNotes: number[],
): Promise<number> {
  if (
    !isValidSampleRate(sampleRate) ||
    samples.length === 0 ||
    targetNotes.length === 0
  ) {
    return 0;
  }

  let frames: Awaited<
    ReturnType<typeof extractAgilityPitchFramesAsync>
  >;

  try {
    frames = await extractAgilityPitchFramesAsync(
      samples,
      sampleRate,
      2048,
      2048,
      {
        minRms: MIN_VOCAL_RMS,
        minCorrelation: 0.3,
      },
    );
  } catch {
    return 0;
  }

  if (frames.length === 0) {
    return 0;
  }

  const detectedNotes = extractAgilityNotes(frames, 3);

  const matchedIndices = alignAgilityNotes(
    detectedNotes,
    targetNotes,
  );

  const notesToScore = matchedIndices.map(
    (detectedIndex) =>
      detectedIndex >= 0
        ? detectedNotes[detectedIndex]
        : undefined,
  );

  if (notesToScore.length === 0) {
    return 0;
  }

  const noteAccuracies: number[] = [];
  const noteStabilities: number[] = [];

  const segmentFramesByNote: (typeof frames)[] =
    Array.from(
      { length: notesToScore.length },
      () => [],
    );

  const matchedNotes = notesToScore
    .map((note, targetIndex) => ({
      note,
      targetIndex,
    }))
    .filter(
      (
        item,
      ): item is {
        note: NonNullable<(typeof notesToScore)[number]>;
        targetIndex: number;
      } => item.note !== undefined,
    )
    .sort(
      (a, b) =>
        a.note.timestampMs - b.note.timestampMs,
    );

  let frameIndex = 0;

  for (let i = 0; i < matchedNotes.length; i++) {
    const { note, targetIndex } = matchedNotes[i];
    const endMs =
      matchedNotes[i + 1]?.note.timestampMs ??
      Infinity;
    const segmentFrames: typeof frames = [];

    while (
      frameIndex < frames.length &&
      frames[frameIndex].timestamp < note.timestampMs
    ) {
      frameIndex++;
    }

    while (
      frameIndex < frames.length &&
      frames[frameIndex].timestamp < endMs
    ) {
      const frame = frames[frameIndex];

      if (isValidFrequency(frame.frequency)) {
        segmentFrames.push(frame);
      }

      frameIndex++;
    }

    segmentFramesByNote[targetIndex] = segmentFrames;
  }

  for (
    let noteIndex = 0;
    noteIndex < targetNotes.length;
    noteIndex++
  ) {
    const detectedNote = notesToScore[noteIndex];

    if (!detectedNote) {
      noteAccuracies.push(0);
      noteStabilities.push(0);
      continue;
    }

    const segmentFrames = segmentFramesByNote[noteIndex] ?? [];

    if (segmentFrames.length === 0) {
      noteAccuracies.push(0);
      noteStabilities.push(0);
      continue;
    }

    const frequencies = segmentFrames.map(frame => frame.frequency);
    const detectedMedian = median(frequencies);

    if (
      detectedMedian === null ||
      !isValidFrequency(detectedMedian)
    ) {
      noteAccuracies.push(0);
      noteStabilities.push(0);
      continue;
    }

    noteAccuracies.push(
      calculatePitchAccuracy(
        detectedMedian,
        targetNotes[noteIndex],
      ),
    );

    noteStabilities.push(calcLiveStability(frequencies));
  }

  const patternAccuracy = average(noteAccuracies);

  const withinNoteStability = average(noteStabilities);

  const durationSec = Math.max(
    samples.length / sampleRate,
    0.001,
  );

  const expectedTransitions = Math.max(targetNotes.length - 1, 1);
  const successfullyDetectedNotes =
    notesToScore.filter(Boolean).length;

  const detectedTransitions = Math.max(
    successfullyDetectedNotes - 1,
    0,
  );

  const expectedTransitionRate =
    expectedTransitions / ASSESSMENT_DURATION.agility;

  const speed = calcTransitionSpeed(
    detectedTransitions,
    durationSec,
  );

  const speedRatio =
    expectedTransitionRate > 0
      ? speed / expectedTransitionRate
      : 0;

  const speedScore = clampPercentage(
    Math.min(speedRatio, 1) * 100,
  );

  const finalScore = clampPercentage(
    patternAccuracy * 0.60 +
      withinNoteStability * 0.20 +
      speedScore * 0.20,
  );

  return finalScore;
}

function calculatePeak(samples: Float32Array): number {
  let peak = 0;

  for (let i = 0; i < samples.length; i++) {
    const value = Math.abs(samples[i]);

    if (Number.isFinite(value) && value > peak) {
      peak = value;
    }
  }

  return peak;
}

export interface RecordingLevel {
  rms: number;
  peak: number;
  usable: boolean;
}

export function checkRecordingLevel(
  samples: Float32Array,
): RecordingLevel {
  if (!samples || samples.length === 0) {
    return { rms: 0, peak: 0, usable: false };
  }

  const rms = calcRMS(samples);
  const peak = calculatePeak(samples);
  const rmsOk = Number.isFinite(rms);

  return {
    rms: rmsOk ? rms : 0,
    peak,
    usable: rmsOk && rms >= MIN_VOCAL_RMS,
  };
}

function removeDCOffset(input: Float32Array): Float32Array {
  if (input.length === 0) {
    return input;
  }

  let sum = 0;
  let finiteCount = 0;

  for (let i = 0; i < input.length; i++) {
    const value = input[i];

    if (Number.isFinite(value)) {
      sum += value;
      finiteCount++;
    }
  }

  if (finiteCount === 0) {
    return new Float32Array(input.length);
  }

  const mean = sum / finiteCount;
  const output = new Float32Array(input.length);

  for (let i = 0; i < input.length; i++) {
    const value = input[i];
    output[i] = Number.isFinite(value) ? value - mean : 0;
  }

  return output;
}

function applyHannWindow(input: Float32Array): Float32Array {
  const output = new Float32Array(input.length);

  if (input.length <= 1) {
    return input.slice();
  }

  for (let i = 0; i < input.length; i++) {
    const window =
      0.5 *
      (1 - Math.cos((2 * Math.PI * i) / (input.length - 1)));

    output[i] = input[i] * window;
  }

  return output;
}

interface AutocorrelationResult {
  frequency: number;
  confidence: number;
}

function detectFundamentalByAutocorrelation(
  samples: Float32Array,
  sampleRate: number,
): AutocorrelationResult | null {
  if (
    !isValidSampleRate(sampleRate) ||
    samples.length < 1024
  ) {
    return null;
  }

  const centered = removeDCOffset(samples);
  const rms = calcRMS(centered);

  if (!Number.isFinite(rms) || rms < MIN_VOCAL_RMS) {
    return null;
  }

  const windowed = applyHannWindow(centered);

  const minLag = Math.max(
    2,
    Math.floor(sampleRate / COMFORTABLE_NOTE_MAX_HZ),
  );

  const maxLag = Math.min(
    Math.floor(sampleRate / COMFORTABLE_NOTE_MIN_HZ),
    windowed.length - 2,
  );

  if (maxLag <= minLag) {
    return null;
  }

  const correlations = new Float32Array(maxLag + 1);
  const squaredEnergyPrefix = new Float64Array(windowed.length + 1);

  for (let i = 0; i < windowed.length; i++) {
    const value = windowed[i];
    squaredEnergyPrefix[i + 1] =
      squaredEnergyPrefix[i] + value * value;
  }

  for (let lag = minLag; lag <= maxLag; lag++) {
    let numerator = 0;
    const limit = windowed.length - lag;

    for (let i = 0; i < limit; i++) {
      numerator += windowed[i] * windowed[i + lag];
    }

    const energyA =
      squaredEnergyPrefix[limit] -
      squaredEnergyPrefix[0];

    const energyB =
      squaredEnergyPrefix[windowed.length] -
      squaredEnergyPrefix[lag];

    if (energyA <= 0 || energyB <= 0) {
      continue;
    }

    const correlation =
      numerator / Math.sqrt(energyA * energyB);

    if (Number.isFinite(correlation)) {
      correlations[lag] = correlation;
    }
  }

  const candidates: Array<{
    lag: number;
    frequency: number;
    correlation: number;
  }> = [];

  for (let lag = minLag + 1; lag < maxLag; lag++) {
    const current = correlations[lag];
    const previous = correlations[lag - 1];
    const next = correlations[lag + 1];

    if (
      current >= previous &&
      current >= next &&
      current >= MIN_AUTOCORRELATION_CONFIDENCE
    ) {
      const frequency = sampleRate / lag;

      if (
        isValidFrequency(frequency) &&
        frequency >= COMFORTABLE_NOTE_MIN_HZ &&
        frequency <= COMFORTABLE_NOTE_MAX_HZ
      ) {
        candidates.push({
          lag,
          frequency,
          correlation: current,
        });
      }
    }
  }

    if (candidates.length === 0) {
    return null;
  }

  candidates.sort((a, b) => {
    if (b.correlation !== a.correlation) {
      return b.correlation - a.correlation;
    }

    return a.lag - b.lag;
  });

  const strongestCandidate = candidates[0];

  return {
    frequency: strongestCandidate.frequency,
    confidence: strongestCandidate.correlation,
  };
}

function analyzeAutocorrelationWindows(
  samples: Float32Array,
  sampleRate: number,
): AutocorrelationResult[] {
  const results: AutocorrelationResult[] = [];

  if (
    !isValidSampleRate(sampleRate) ||
    samples.length === 0
  ) {
    return results;
  }

  const durationSec = samples.length / sampleRate;

  if (durationSec < MIN_NOTE_DURATION_SEC) {
    return results;
  }

  const normalizedTimes = [0.22, 0.36, 0.50, 0.64, 0.78];
  const halfWindow = Math.floor(ANALYSIS_WINDOW_SIZE / 2);

  for (const normalizedTime of normalizedTimes) {
    const center = Math.floor(
      durationSec * normalizedTime * sampleRate,
    );

    let start = center - halfWindow;
    let end = center + halfWindow;

    if (start < 0) {
      start = 0;
      end = Math.min(samples.length, ANALYSIS_WINDOW_SIZE);
    }

    if (end > samples.length) {
      end = samples.length;
      start = Math.max(0, end - ANALYSIS_WINDOW_SIZE);
    }

    if (end - start < 2048) {
      continue;
    }

    const frame = samples.subarray(start, end);

    const detected = detectFundamentalByAutocorrelation(
      frame,
      sampleRate,
    );

    if (detected && isValidFrequency(detected.frequency)) {
      results.push(detected);
    }
  }

  return results;
}

interface RangeCandidate {
  frequency: number;
  pitchySupport: number;
  autoSupport: number;
  autoConfidence: number;
  evidenceScore: number;
}

function calculateFrequencySupport(
  frequencies: number[],
  candidateFrequency: number,
  toleranceCents: number,
): number {
  if (
    frequencies.length === 0 ||
    !isValidFrequency(candidateFrequency)
  ) {
    return 0;
  }

  const matching = frequencies.filter(
    frequency =>
      Math.abs(centsDifference(frequency, candidateFrequency)) <=
      toleranceCents,
  ).length;

  return matching / frequencies.length;
}

interface ComfortableNoteMeasurement {
  frequency: number;
  clarity: number;
  stabilityPct: number;
  rms: number;
  confidence: number;
}

function detectComfortableNote(
  samples: Float32Array,
  sampleRate: number,
): ComfortableNoteMeasurement | null {
  if (
    !isValidSampleRate(sampleRate) ||
    samples.length === 0
  ) {
    return null;
  }

  const durationSec = samples.length / sampleRate;

  if (durationSec < MIN_NOTE_DURATION_SEC) {
    return null;
  }

  const overallRms = calcRMS(samples);

  if (
    !Number.isFinite(overallRms) ||
    overallRms < MIN_VOCAL_RMS
  ) {
    return null;
  }

  let pitchyFrames: ReturnType<typeof trackPitchOverTime> = [];

  try {
    pitchyFrames = trackPitchOverTime(samples, 30, sampleRate);
  } catch (error) {
    console.warn(
      '⚠️ Pitchy comfortable-note analysis failed:',
      error,
    );
  }

  if (!Array.isArray(pitchyFrames) || pitchyFrames.length === 0) {
    return null;
  }

  const usablePitchyFrames = pitchyFrames.filter(
    frame =>
      frame.timestamp >= 0.35 &&
      frame.timestamp <= durationSec - 0.35,
  );

  const validPitchyFrames = usablePitchyFrames.filter(
    frame =>
      isValidFrequency(frame.frequency) &&
      frame.frequency >= COMFORTABLE_NOTE_MIN_HZ &&
      frame.frequency <= COMFORTABLE_NOTE_MAX_HZ &&
      Number.isFinite(frame.clarity) &&
      frame.clarity >= PITCHY_MIN_CLARITY,
  );

  const pitchyFrequencies = validPitchyFrames.map(
    frame => frame.frequency,
  );

  if (validPitchyFrames.length < MIN_PITCHY_FRAMES) {
    return null;
  }

  const pitchyMedian = median(pitchyFrequencies);

  

  if (
    pitchyMedian === null ||
    !isValidFrequency(pitchyMedian)
  ) {
    return null;
  }

  const pitchyCandidates = [
    pitchyMedian / 2,
    pitchyMedian,
    pitchyMedian * 2,
  ].filter(
    frequency =>
      frequency >= COMFORTABLE_NOTE_MIN_HZ &&
      frequency <= COMFORTABLE_NOTE_MAX_HZ,
  );

  const autocorrelationResults = analyzeAutocorrelationWindows(
    samples,
    sampleRate,
  );

  if (
    autocorrelationResults.length <
    MIN_AUTOCORRELATION_RESULTS
  ) {
    return null;
  }

  const autoFrequencies = autocorrelationResults.map(
    result => result.frequency,
  );

  const autoConfidence =
    autocorrelationResults.reduce(
      (sum, result) => sum + result.confidence,
      0,
    ) / autocorrelationResults.length;

  if (autoConfidence < MIN_AUTOCORRELATION_CONFIDENCE) {
    return null;
  }

  const candidates: RangeCandidate[] = pitchyCandidates.map(
    candidateFrequency => {
      const pitchySupport = calculateFrequencySupport(
        pitchyFrequencies,
        candidateFrequency,
        MAX_PITCHY_SPREAD_CENTS,
      );

      const autoSupport = calculateFrequencySupport(
        autoFrequencies,
        candidateFrequency,
        MAX_AUTOCORRELATION_AGREEMENT_CENTS,
      );

      const evidenceScore =
        pitchySupport * 0.45 +
        autoSupport * 0.55;

      return {
        frequency: candidateFrequency,
        pitchySupport,
        autoSupport,
        autoConfidence,
        evidenceScore,
      };
    },
  );

  candidates.sort((a, b) => b.evidenceScore - a.evidenceScore);

  const bestCandidate = candidates[0];

  if (
    !bestCandidate ||
    bestCandidate.evidenceScore < MIN_RANGE_EVIDENCE_SCORE
  ) {
    return null;
  }

  const selectedPitchyFrequencies = pitchyFrequencies.filter(
    frequency =>
      Math.abs(
        centsDifference(frequency, bestCandidate.frequency),
      ) <= MAX_PITCHY_SPREAD_CENTS,
  );

  const selectedPitchyMedian = median(selectedPitchyFrequencies);

  const selectedAutoFrequencies = autoFrequencies.filter(
    frequency =>
      Math.abs(
        centsDifference(frequency, bestCandidate.frequency),
      ) <= MAX_AUTOCORRELATION_AGREEMENT_CENTS,
  );

  const selectedAutoMedian = median(selectedAutoFrequencies);

  const finalFrequency =
    selectedPitchyMedian ??
    selectedAutoMedian ??
    bestCandidate.frequency;

  if (!isValidFrequency(finalFrequency)) {
    return null;
  }

  const finalPitchySupport = calculateFrequencySupport(
    pitchyFrequencies,
    finalFrequency,
    MAX_PITCHY_SPREAD_CENTS,
  );

  const finalAutoSupport = calculateFrequencySupport(
    autoFrequencies,
    finalFrequency,
    MAX_AUTOCORRELATION_AGREEMENT_CENTS,
  );

  if (
    finalAutoSupport < MIN_AUTOCORRELATION_AGREEMENT_RATIO ||
    finalPitchySupport < 0.50
  ) {
    return null;
  }

  if (
    finalFrequency < COMFORTABLE_NOTE_MIN_HZ ||
    finalFrequency > COMFORTABLE_NOTE_MAX_HZ
  ) {
    return null;
  }

  const selectedClarityFrames = validPitchyFrames.filter(
    frame =>
      Math.abs(
        centsDifference(frame.frequency, finalFrequency),
      ) <= MAX_PITCHY_SPREAD_CENTS,
  );

  const clarityValues = selectedClarityFrames
    .map(frame => frame.clarity)
    .filter(value => Number.isFinite(value));

  const pitchyClarity = average(clarityValues);

  if (pitchyClarity < PITCHY_MIN_CLARITY) {
    return null;
  }

  const stabilityPct = clampPercentage(finalPitchySupport * 100);

  return {
    frequency: finalFrequency,
    clarity: Math.max(0, Math.min(1, pitchyClarity)),
    stabilityPct,
    rms: overallRms,
    confidence: autoConfidence,
  };
}

export function getVocalRange(
  audio: AssessmentAudioBundle,
): VocalRange {
  if (!audio) {
    throw new Error('No assessment audio was provided.');
  }

  if (!isValidSampleRate(audio.sampleRate)) {
    throw new Error(
      'Invalid audio sample rate for vocal-range detection.',
    );
  }

  const low = detectComfortableNote(
    audio.lowestComfortableNoteSamples,
    audio.sampleRate,
  );

  const high = detectComfortableNote(
    audio.highestComfortableNoteSamples,
    audio.sampleRate,
  );

  if (!low || !high) {
    throw new Error(
      'We could not detect both comfortable notes accurately. Please sing each note steadily for the full recording and keep the same pitch without changing notes.',
    );
  }

  if (low.frequency >= high.frequency) {
    throw new Error(
      'The highest comfortable note must be above the lowest comfortable note. Please make the second recording clearly higher than the first.',
    );
  }

  const semitoneSpan = getSemitoneDistance(
    high.frequency,
    low.frequency,
  );

  if (!Number.isFinite(semitoneSpan) || semitoneSpan < 3) {
    throw new Error(
      'The two notes are too close together. Please choose a clearly lower comfortable note and a clearly higher comfortable note.',
    );
  }

  return {
    lowHz: low.frequency,
    highHz: high.frequency,
  };
}

export function detectVocalRangeFromHums(
  lowestComfortableNoteSamples: Float32Array,
  highestComfortableNoteSamples: Float32Array,
  sampleRate: number,
): VocalRange {
  return getVocalRange({
    breathSamples: new Float32Array(0),
    pitchSamples: new Float32Array(0),
    toneSamples: new Float32Array(0),
    volumeSamples: new Float32Array(0),
    agilitySamples: new Float32Array(0),
    lowestComfortableNoteSamples,
    highestComfortableNoteSamples,
    sampleRate,
  });
}

async function safeMetric(
  calculate: () => number | Promise<number>,
): Promise<number> {
  try {
    const score = await calculate();

    if (!Number.isFinite(score)) {
      return 0;
    }

    return clampPercentage(score);
  } catch {
    return 0;
  }
}

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

export async function calculateAssessmentComponentScore(
  componentId: ComponentId,
  samples: Float32Array,
  sampleRate: number,
  vocalRange: VocalRange,
): Promise<ComponentScore> {
  if (!isValidSampleRate(sampleRate)) {
    throw new Error('Invalid audio sample rate.');
  }

  const targetNotes = computeTargetNotes(
    vocalRange.lowHz,
    vocalRange.highHz,
  );

  const scorePct = await safeMetric(async () => {
    switch (componentId) {
      case 'breathControl':
        return measureBreathControl(
          samples,
          sampleRate,
          ASSESSMENT_DURATION.breathControl,
        );
      case 'pitch':
        return measurePitch(
          samples,
          sampleRate,
          targetNotes.rootHz,
        );
      case 'tone':
        return measureTone(samples, sampleRate);
      case 'volume':
        return measureVolume(samples, sampleRate);
      case 'agility':
        return measureAgility(
          samples,
          sampleRate,
          targetNotes.agilityRun,
        );
    }
  });

  return { componentId, scorePct };
}

export async function runAssessment(
  audio: AssessmentAudioBundle,
  precomputedRange?: VocalRange,
  precomputedScores?: Partial<Record<ComponentId, number>>,
): Promise<AssessmentResult> {
  console.log('🧪 RUNNING VOICE ASSESSMENT...');

  if (!audio) {
    throw new Error('No assessment audio was provided.');
  }

  if (!isValidSampleRate(audio.sampleRate)) {
    throw new Error('Invalid audio sample rate.');
  }

  await yieldToEventLoop();

  const vocalRange = precomputedRange ?? getVocalRange(audio);

  const getScore = async (
    componentId: ComponentId,
    samples: Float32Array,
  ): Promise<number> => {
    const savedScore = precomputedScores?.[componentId];

    if (
      typeof savedScore === 'number' &&
      Number.isFinite(savedScore)
    ) {
      return clampPercentage(savedScore);
    }

    return (
      await calculateAssessmentComponentScore(
        componentId,
        samples,
        audio.sampleRate,
        vocalRange,
      )
    ).scorePct;
  };

  const breathScore = await getScore(
    'breathControl',
    audio.breathSamples,
  );
  const pitchScore = await getScore('pitch', audio.pitchSamples);
  const toneScore = await getScore('tone', audio.toneSamples);

  await yieldToEventLoop();
  const volumeScore = await getScore('volume', audio.volumeSamples);
  const agilityScore = await getScore(
    'agility',
    audio.agilitySamples,
  );

  console.log('🧪 Assessment scores:', {
    breathControl: breathScore,
    pitch: pitchScore,
    tone: toneScore,
    volume: volumeScore,
    agility: agilityScore,
  });

  const scores: ComponentScore[] = [
    { componentId: 'breathControl', scorePct: breathScore },
    { componentId: 'pitch', scorePct: pitchScore },
    { componentId: 'tone', scorePct: toneScore },
    { componentId: 'volume', scorePct: volumeScore },
    { componentId: 'agility', scorePct: agilityScore },
  ];

  const recommendations = Object.fromEntries(
    scores.map(score => [
      score.componentId,
      classifyBand(score.scorePct),
    ]),
  ) as Record<ComponentId, RecommendationBand>;

  const result: AssessmentResult = {
    vocalRange,
    vocalRangeLowHz: vocalRange.lowHz,
    vocalRangeHighHz: vocalRange.highHz,
    scores,
    recommendations,
    timestamp: Date.now(),
  };

  console.log('✅ VOICE ASSESSMENT COMPLETE', result);

  return result;
}
