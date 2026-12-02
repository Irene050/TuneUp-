import type { ComponentScore } from '@/services/assessment/assessmentModule';
import { analyzePitchFrame } from '@/utils/dsp/pitch';
import { calcRMS, rmsToDb } from '@/utils/dsp/rms';
import { frequencyToMidi } from '@/utils/music/notes';
import { average, clampFinite, median, sleep } from '@/utils/utils';

export const SINGING_ASSESSMENT_BPM = 100;
export const SINGING_ASSESSMENT_SAMPLE_RATE = 44100;
export const SINGING_ASSESSMENT_BUFFER_SIZE = 2048;
export const SINGING_ASSESSMENT_SCORE_WEIGHTS = {
  pitchAgilityBlend: 0.5,
  pitchStabilityBreathBlend: 0.5,
  vocalConsistencyToneBlend: 0.5,
  pitchAccuracy: 0.4,
  pitchStability: 0.25,
  vocalConsistency: 0.2,
} as const;

export const MARY_MELODY = [
  { lyric: 'Ma-', midi: 64, beats: 1 },
  { lyric: 'ry', midi: 62, beats: 1 },
  { lyric: 'had', midi: 60, beats: 1 },
  { lyric: 'a', midi: 62, beats: 1 },
  { lyric: 'lit-', midi: 64, beats: 1 },
  { lyric: '-tle', midi: 64, beats: 1 },
  { lyric: 'lamb', midi: 64, beats: 2 },
  { lyric: 'lit-', midi: 62, beats: 1 },
  { lyric: '-tle', midi: 62, beats: 1 },
  { lyric: 'lamb', midi: 62, beats: 2 },
  { lyric: 'lit-', midi: 64, beats: 1 },
  { lyric: '-tle', midi: 67, beats: 1 },
  { lyric: 'lamb', midi: 67, beats: 2 },
  { lyric: 'Ma-', midi: 64, beats: 1 },
  { lyric: 'ry', midi: 62, beats: 1 },
  { lyric: 'had', midi: 60, beats: 1 },
  { lyric: 'a', midi: 62, beats: 1 },
  { lyric: 'lit-', midi: 64, beats: 1 },
  { lyric: '-tle', midi: 64, beats: 1 },
  { lyric: 'lamb', midi: 64, beats: 1 },
  { lyric: 'its', midi: 64, beats: 1 },
  { lyric: 'fleece', midi: 62, beats: 1 },
  { lyric: 'was', midi: 62, beats: 1 },
  { lyric: 'white', midi: 64, beats: 1 },
  { lyric: 'as', midi: 62, beats: 1 },
  { lyric: 'snow', midi: 60, beats: 2 },
] as const;

export type SingingAssessmentResult = {
  overallScore: number;
  scores: ComponentScore[];
  breathControl: number;
  pitchAccuracy: number;
  pitchStability: number;
  vocalConsistency: number;
  agility: number;
  voicedFrameCount: number;
  detectedNoteCount: number;
  durationSeconds: number;
  feedback: string[];
};

type PitchFrame = {
  midi: number;
  clarity: number;
  db: number;
  timestamp: number;
};

type NoteEvent = {
  midi: number;
  frames: PitchFrame[];
  startTime: number;
  endTime: number;
};

type ReferenceNote = {
  midi: number;
  startTime: number;
  endTime: number;
};

type NoteEvaluation = {
  expectedMidi: number;
  detectedMidi: number | null;
  accuracy: number;
  frameCount: number;
};

const MIN_RMS = 0.002;
const MIN_CLARITY = 0.7;
const MIN_HZ = 60;
const MAX_HZ = 1500;
const MIN_EVENT_FRAMES = 2;
const MAX_FRAME_GAP_SECONDS = 0.12;
const NOTE_CHANGE_SEMITONES = 1.5;
const MIN_DURATION_SECONDS = 5;
const MIN_VOICED_FRAMES = 12;
const MIN_DETECTED_EVENTS = 4;
const MIN_VOICED_COVERAGE = 0.12;
const NOTE_EDGE_IGNORE_RATIO = 0.15;
const MAX_START_OFFSET_SECONDS = 2;
const START_OFFSET_STEP_SECONDS = 0.05;
const CENTS_FOR_ZERO_ACCURACY = 100;
const MIN_FRAMES_PER_REFERENCE_NOTE = 2;
const TRANSITION_PITCH_TOLERANCE_SEMITONES = 0.75;
const TRANSITION_PREVIOUS_NOTE_WINDOW_SECONDS = 0.15;
const TRANSITION_LOOKAHEAD_SECONDS = 0.3;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function combineSingingAssessmentMetrics({
  pitchAccuracy,
  pitchStability: toneScore,
  vocalConsistency: rawVocalConsistency,
  breathControl,
}: Pick<
  SingingAssessmentResult,
  'pitchAccuracy' | 'pitchStability' | 'vocalConsistency' | 'breathControl'
>): Pick<
  SingingAssessmentResult,
  'overallScore' | 'pitchAccuracy' | 'pitchStability' | 'vocalConsistency'
> {
  const safePitchAccuracy = clampFinite(pitchAccuracy);
  const safeToneScore = clampFinite(toneScore);
  const safeVocalConsistency = clampFinite(rawVocalConsistency);
  const safeBreathControl = clampFinite(breathControl);

  const pitchStability = round1(
    safeToneScore *
      (1 - SINGING_ASSESSMENT_SCORE_WEIGHTS.pitchStabilityBreathBlend) +
      safeBreathControl *
        SINGING_ASSESSMENT_SCORE_WEIGHTS.pitchStabilityBreathBlend,
  );
  const vocalConsistency = round1(
    safeVocalConsistency *
      (1 - SINGING_ASSESSMENT_SCORE_WEIGHTS.vocalConsistencyToneBlend) +
      safeToneScore *
        SINGING_ASSESSMENT_SCORE_WEIGHTS.vocalConsistencyToneBlend,
  );

  const overallWeight =
    SINGING_ASSESSMENT_SCORE_WEIGHTS.pitchAccuracy +
    SINGING_ASSESSMENT_SCORE_WEIGHTS.pitchStability +
    SINGING_ASSESSMENT_SCORE_WEIGHTS.vocalConsistency;
  const overallScore = round1(
    clampFinite(
      (safePitchAccuracy *
        SINGING_ASSESSMENT_SCORE_WEIGHTS.pitchAccuracy +
        pitchStability *
          SINGING_ASSESSMENT_SCORE_WEIGHTS.pitchStability +
        vocalConsistency *
          SINGING_ASSESSMENT_SCORE_WEIGHTS.vocalConsistency) /
        overallWeight,
    ),
  );

  return {
    overallScore,
    pitchAccuracy: safePitchAccuracy,
    pitchStability,
    vocalConsistency,
  };
}

function centsDistance(a: number, b: number): number {
  return Math.abs(a - b) * 100;
}

async function getPitchFrames(
  samples: Float32Array,
  sampleRate: number,
): Promise<PitchFrame[]> {
  const frames: PitchFrame[] = [];
  const frameSize = SINGING_ASSESSMENT_BUFFER_SIZE;
  const hopSize = Math.floor(frameSize / 2);
  let frameIndex = 0;

  for (
    let offset = 0;
    offset + frameSize <= samples.length;
    offset += hopSize
  ) {
    if (frameIndex > 0 && frameIndex % 32 === 0) {
      await sleep(0);
    }

    frameIndex += 1;
    const chunk = samples.subarray(offset, offset + frameSize);
    const rms = calcRMS(chunk);

    if (!Number.isFinite(rms) || rms < MIN_RMS) {
      continue;
    }

    let pitchResult: ReturnType<typeof analyzePitchFrame>;

    try {
      pitchResult = analyzePitchFrame(chunk, sampleRate);
    } catch {
      continue;
    }

    const { frequency, clarity } = pitchResult;

    if (
      !Number.isFinite(frequency) ||
      frequency < MIN_HZ ||
      frequency > MAX_HZ ||
      !Number.isFinite(clarity) ||
      clarity < MIN_CLARITY
    ) {
      continue;
    }

    const midi = frequencyToMidi(frequency);

    if (!Number.isFinite(midi)) {
      continue;
    }

    frames.push({
      midi,
      clarity,
      db: rmsToDb(rms),
      timestamp: offset / sampleRate,
    });
  }

  return frames;
}

function buildReferenceTimeline(): ReferenceNote[] {
  const secondsPerBeat = 60 / SINGING_ASSESSMENT_BPM;
  let cursor = 0;

  return MARY_MELODY.map((note) => {
    const startTime = cursor;
    const endTime = startTime + note.beats * secondsPerBeat;

    cursor = endTime;

    return {
      midi: note.midi,
      startTime,
      endTime,
    };
  });
}

const REFERENCE_TIMELINE = buildReferenceTimeline();

function getExpectedMelodyDuration(): number {
  if (!REFERENCE_TIMELINE.length) return 0;

  return REFERENCE_TIMELINE[
    REFERENCE_TIMELINE.length - 1
  ].endTime;
}

function segmentNotes(frames: PitchFrame[]): NoteEvent[] {
  const events: NoteEvent[] = [];
  let current: PitchFrame[] = [];
  let sortedMidiValues: number[] = [];

  const getCurrentMedian = (): number => {
    const middle = Math.floor(sortedMidiValues.length / 2);

    return sortedMidiValues.length % 2 === 0
      ? (sortedMidiValues[middle - 1] +
          sortedMidiValues[middle]) /
          2
      : sortedMidiValues[middle];
  };

  const insertMidiInOrder = (midi: number): void => {
    let low = 0;
    let high = sortedMidiValues.length;

    while (low < high) {
      const middle = Math.floor((low + high) / 2);

      if (sortedMidiValues[middle] < midi) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }

    sortedMidiValues.splice(low, 0, midi);
  };

  const flush = () => {
    if (current.length >= MIN_EVENT_FRAMES) {
      events.push({
        midi: getCurrentMedian(),
        frames: [...current],
        startTime: current[0].timestamp,
        endTime: current[current.length - 1].timestamp,
      });
    }

    current = [];
    sortedMidiValues = [];
  };

  for (const frame of frames) {
    if (!current.length) {
      current.push(frame);
      sortedMidiValues.push(frame.midi);
      continue;
    }

    const previous = current[current.length - 1];
    const center = getCurrentMedian();

    const timeGap = frame.timestamp - previous.timestamp;
    const pitchChange = Math.abs(frame.midi - center);

    if (
      timeGap > MAX_FRAME_GAP_SECONDS ||
      pitchChange > NOTE_CHANGE_SEMITONES
    ) {
      flush();
    }

    current.push(frame);
    insertMidiInOrder(frame.midi);
  }

  flush();

  return events;
}

function centsToAccuracy(errorCents: number): number {
  return round1(
    clampFinite(
      100 * (1 - errorCents / CENTS_FOR_ZERO_ACCURACY),
    ),
  );
}

function evaluateReferenceNotes(
  frames: PitchFrame[],
  startOffset: number,
): NoteEvaluation[] {
  const evaluations: NoteEvaluation[] = [];
  let frameIndex = 0;

  for (const referenceNote of REFERENCE_TIMELINE) {
    const duration = referenceNote.endTime - referenceNote.startTime;
    const usableStart =
      referenceNote.startTime +
      duration * NOTE_EDGE_IGNORE_RATIO +
      startOffset;
    const usableEnd =
      referenceNote.endTime -
      duration * NOTE_EDGE_IGNORE_RATIO +
      startOffset;
    const noteMidis: number[] = [];

    while (
      frameIndex < frames.length &&
      frames[frameIndex].timestamp < usableStart
    ) {
      frameIndex += 1;
    }

    while (
      frameIndex < frames.length &&
      frames[frameIndex].timestamp < usableEnd
    ) {
      noteMidis.push(frames[frameIndex].midi);
      frameIndex += 1;
    }

    if (noteMidis.length < MIN_FRAMES_PER_REFERENCE_NOTE) {
      evaluations.push({
        expectedMidi: referenceNote.midi,
        detectedMidi: null,
        accuracy: 0,
        frameCount: noteMidis.length,
      });
      continue;
    }

    const detectedMidi = median(
      noteMidis,
    );

    const errorCents = centsDistance(
      detectedMidi,
      referenceNote.midi,
    );

    evaluations.push({
      expectedMidi: referenceNote.midi,
      detectedMidi,
      accuracy: centsToAccuracy(errorCents),
      frameCount: noteMidis.length,
    });
  }

  return evaluations;
}

function findBestMelodyAlignment(
  frames: PitchFrame[],
  durationSeconds: number,
): {
  startOffset: number;
  evaluations: NoteEvaluation[];
} {
  const expectedDuration = getExpectedMelodyDuration();

  const latestUsefulOffset = Math.max(
    0,
    Math.min(
      MAX_START_OFFSET_SECONDS,
      durationSeconds - expectedDuration * 0.5,
    ),
  );

  let bestOffset = 0;
  let bestEvaluations = evaluateReferenceNotes(frames, 0);
  let bestScore = scoreEvaluations(bestEvaluations);

  for (
    let offset = START_OFFSET_STEP_SECONDS;
    offset <= latestUsefulOffset + 0.0001;
    offset += START_OFFSET_STEP_SECONDS
  ) {
    const evaluations = evaluateReferenceNotes(frames, offset);
    const score = scoreEvaluations(evaluations);

    if (score > bestScore) {
      bestScore = score;
      bestOffset = offset;
      bestEvaluations = evaluations;
    }
  }

  return {
    startOffset: bestOffset,
    evaluations: bestEvaluations,
  };
}

function scoreEvaluations(
  evaluations: NoteEvaluation[],
): number {
  if (!evaluations.length) return 0;

  const total = evaluations.reduce(
    (sum, evaluation) => sum + evaluation.accuracy,
    0,
  );

  return total / evaluations.length;
}

function calculateMelodyAccuracy(
  evaluations: NoteEvaluation[],
): number {
  return round1(clampFinite(scoreEvaluations(evaluations)));
}

function calculateBreathControl(
  evaluations: NoteEvaluation[],
  sampleRate: number,
): number {
  const hopSeconds =
    Math.floor(SINGING_ASSESSMENT_BUFFER_SIZE / 2) / sampleRate;

  const noteDurationScores = evaluations.map((evaluation, index) => {
    const note = REFERENCE_TIMELINE[index];
    const duration = note.endTime - note.startTime;
    const usableDuration =
      duration * (1 - 2 * NOTE_EDGE_IGNORE_RATIO);

    if (usableDuration <= 0) {
      return 0;
    }

    const detectedDuration = evaluation.frameCount * hopSeconds;

    return clampFinite(
      (detectedDuration / usableDuration) * 100,
      0,
      100,
    );
  });

  return round1(clampFinite(average(noteDurationScores), 0, 100));
}

function lowerBoundFrameTimestamp(
  frames: PitchFrame[],
  timestamp: number,
): number {
  let low = 0;
  let high = frames.length;

  while (low < high) {
    const middle = Math.floor((low + high) / 2);

    if (frames[middle].timestamp < timestamp) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  return low;
}

function upperBoundFrameTimestamp(
  frames: PitchFrame[],
  timestamp: number,
): number {
  let low = 0;
  let high = frames.length;

  while (low < high) {
    const middle = Math.floor((low + high) / 2);

    if (frames[middle].timestamp <= timestamp) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  return low;
}

function calculateAgility(
  frames: PitchFrame[],
  startOffset: number,
  sampleRate: number,
): number {
  const hopSeconds =
    Math.floor(SINGING_ASSESSMENT_BUFFER_SIZE / 2) / sampleRate;
  const transitionScores: number[] = [];

  for (let index = 1; index < REFERENCE_TIMELINE.length; index += 1) {
    const previousNote = REFERENCE_TIMELINE[index - 1];
    const nextNote = REFERENCE_TIMELINE[index];

    if (previousNote.midi === nextNote.midi) {
      continue;
    }

    const boundary = nextNote.startTime + startOffset;
    const previousStartIndex = lowerBoundFrameTimestamp(
      frames,
      boundary - TRANSITION_PREVIOUS_NOTE_WINDOW_SECONDS,
    );
    const previousEndIndex = lowerBoundFrameTimestamp(
      frames,
      boundary,
    );
    const nextStartIndex = previousEndIndex;
    const nextEndIndex = upperBoundFrameTimestamp(
      frames,
      boundary + TRANSITION_LOOKAHEAD_SECONDS,
    );

    let lastPreviousFrameIndex = previousEndIndex - 1;

    while (
      lastPreviousFrameIndex >= previousStartIndex &&
      Math.abs(frames[lastPreviousFrameIndex].midi - previousNote.midi) >
        TRANSITION_PITCH_TOLERANCE_SEMITONES
    ) {
      lastPreviousFrameIndex -= 1;
    }

    let firstNextFrameIndex = nextStartIndex;

    while (
      firstNextFrameIndex < nextEndIndex &&
      Math.abs(frames[firstNextFrameIndex].midi - nextNote.midi) >
        TRANSITION_PITCH_TOLERANCE_SEMITONES
    ) {
      firstNextFrameIndex += 1;
    }

    if (
      lastPreviousFrameIndex < previousStartIndex ||
      firstNextFrameIndex >= nextEndIndex
    ) {
      transitionScores.push(0);
      continue;
    }

    const lastPreviousNoteFrame = frames[lastPreviousFrameIndex];
    const firstNextNoteFrame = frames[firstNextFrameIndex];
    const transitionDuration =
      firstNextNoteFrame.timestamp - lastPreviousNoteFrame.timestamp;
    const transitionFrameCount =
      firstNextFrameIndex - lastPreviousFrameIndex + 1;
    const expectedFrameCount = Math.max(
      1,
      Math.round(transitionDuration / hopSeconds),
    );
    const continuityScore = clampFinite(
      ((transitionFrameCount - 1) / expectedFrameCount) * 100,
      0,
      100,
    );
    const responseDelay = firstNextNoteFrame.timestamp - boundary;
    const responseScore = clampFinite(
      (1 - responseDelay / TRANSITION_LOOKAHEAD_SECONDS) * 100,
      0,
      100,
    );

    transitionScores.push(
      responseScore * 0.75 + continuityScore * 0.25,
    );
  }

  return round1(clampFinite(average(transitionScores), 0, 100));
}

function calculateStability(events: NoteEvent[]): number {
  const usableEvents = events.filter(
    (event) => event.frames.length >= MIN_EVENT_FRAMES,
  );

  if (!usableEvents.length) return 0;

  let totalVariation = 0;
  let totalFrames = 0;

  for (const event of usableEvents) {
    const center = median(
      event.frames.map((frame) => frame.midi),
    );

    for (const frame of event.frames) {
      totalVariation += centsDistance(frame.midi, center);
      totalFrames += 1;
    }
  }

  if (!totalFrames) return 0;

  const averageVariation = totalVariation / totalFrames;

  return round1(
    clampFinite(100 - averageVariation),
  );
}

function calculateVocalConsistency(
  frames: PitchFrame[],
): number {
  if (frames.length < 5) return 0;

  const levels = frames.map((frame) => frame.db);

  const mean = average(levels);

  const variance =
    levels.reduce(
      (sum, value) => sum + (value - mean) ** 2,
      0,
    ) / levels.length;

  const standardDeviation = Math.sqrt(variance);

  return round1(clampFinite(100 - standardDeviation * 5));
}

function createFeedback(
  breathControl: number,
  pitchAccuracy: number,
  pitchStability: number,
  vocalConsistency: number,
  agility: number,
  voicedCoverage: number,
  evaluations: NoteEvaluation[],
): string[] {
  const feedback: string[] = [];

  const missingNotes = evaluations.filter(
    (evaluation) => evaluation.detectedMidi === null,
  ).length;

  if (voicedCoverage < 0.35 || missingNotes > 0) {
    const noteMessage =
      missingNotes > 0
        ? `${missingNotes} note${missingNotes === 1 ? ' was' : 's were'} unclear. `
        : 'Some singing was unclear. ';

    feedback.push(
      `${noteMessage}Sing the full melody near the microphone in a quiet room.`,
    );
  }

  if (pitchAccuracy < 75 || agility < 75) {
    feedback.push(
      'Practice matching each pitch and moving smoothly to the next note.',
    );
  } else {
    feedback.push(
      'Pitch matching and note transitions were generally strong.',
    );
  }

  if (pitchStability < 75 || breathControl < 75) {
    feedback.push(
      'Aim for steady notes, held through each beat.',
    );
  } else {
    feedback.push(
      'Your notes were mostly steady and sustained.',
    );
  }

  if (vocalConsistency < 50) {
    feedback.push(
      'Keep a steady distance from the microphone; automatic gain can affect this reading.',
    );
  } else {
    feedback.push(
      'Microphone level was fairly consistent; it is not a direct measure of vocal quality.',
    );
  }

  return feedback;
}

export async function calculateSingingAssessmentScore(
  samples: Float32Array,
  sampleRate = SINGING_ASSESSMENT_SAMPLE_RATE,
): Promise<SingingAssessmentResult> {
  if (
    !Number.isFinite(sampleRate) ||
    sampleRate <= 0 ||
    !(samples instanceof Float32Array) ||
    samples.length === 0
  ) {
    throw new Error(
      'The recording is invalid. Please record the song again.',
    );
  }

  const durationSeconds = samples.length / sampleRate;

  if (
    !Number.isFinite(durationSeconds) ||
    durationSeconds < MIN_DURATION_SECONDS
  ) {
    throw new Error(
      'The recording is too short to score reliably. Please record the complete melody and try again.',
    );
  }

  const frames = await getPitchFrames(samples, sampleRate);
  await sleep(0);
  const events = segmentNotes(frames);

  const hopSize = Math.floor(
    SINGING_ASSESSMENT_BUFFER_SIZE / 2,
  );

  const voicedDurationEstimate = Math.min(
    durationSeconds,
    frames.length * (hopSize / sampleRate),
  );

  const voicedCoverage = clampFinite(
    (voicedDurationEstimate / Math.max(durationSeconds, 0.001)) * 100,
    0,
    100,
  ) / 100;

  if (
    frames.length < MIN_VOICED_FRAMES ||
    events.length < MIN_DETECTED_EVENTS ||
    voicedCoverage < MIN_VOICED_COVERAGE
  ) {
    throw new Error(
      'We could not detect enough clear singing to score this recording reliably. Please sing the complete melody closer to the microphone in a quiet room and try again.',
    );
  }

  const alignment = findBestMelodyAlignment(
    frames,
    durationSeconds,
  );

  const melodyPitchAccuracy = calculateMelodyAccuracy(
    alignment.evaluations,
  );

  const toneScore = calculateStability(events);

  const rawVocalConsistency = calculateVocalConsistency(frames);

  const breathControl = calculateBreathControl(
    alignment.evaluations,
    sampleRate,
  );
  const agility = calculateAgility(
    frames,
    alignment.startOffset,
    sampleRate,
  );

  const pitchAccuracy = round1(
    melodyPitchAccuracy *
      (1 - SINGING_ASSESSMENT_SCORE_WEIGHTS.pitchAgilityBlend) +
      agility * SINGING_ASSESSMENT_SCORE_WEIGHTS.pitchAgilityBlend,
  );

  const metrics = combineSingingAssessmentMetrics({
    pitchAccuracy,
    pitchStability: toneScore,
    vocalConsistency: rawVocalConsistency,
    breathControl,
  });

  const scores: ComponentScore[] = [
    { componentId: 'breathControl', scorePct: breathControl },
    { componentId: 'pitch', scorePct: pitchAccuracy },
    { componentId: 'tone', scorePct: toneScore },
    { componentId: 'volume', scorePct: rawVocalConsistency },
    { componentId: 'agility', scorePct: agility },
  ];

  const feedback = createFeedback(
    breathControl,
    metrics.pitchAccuracy,
    metrics.pitchStability,
    metrics.vocalConsistency,
    agility,
    voicedCoverage,
    alignment.evaluations,
  );

  return {
    ...metrics,
    scores,
    breathControl,
    agility,
    voicedFrameCount: frames.length,
    detectedNoteCount: events.length,
    durationSeconds: round1(durationSeconds),
    feedback,
  };
}

export function getSingingScoreMessage(score: number): string {
  if (score >= 90) {
    return 'Excellent work! Keep building consistency with regular practice.';
  }

  if (score >= 75) {
    return 'Good foundation. Focus on the areas highlighted below.';
  }

  if (score >= 60) {
    return 'You are developing your singing skills. Practice the melody slowly and repeat the assessment.';
  }

  return 'Keep practicing. Listen to the reference, then focus on matching one note at a time.';
}