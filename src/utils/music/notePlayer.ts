import { AudioContext } from 'react-native-audio-api';

export interface NoteToPlay {
  frequencyHz: number;
  durationSec: number;
}

const PEAK_GAIN = 0.5;
const ATTACK_SEC = 0.03;
const RELEASE_SEC = 0.08;
const GAP_SEC = 0.12;
const SCHEDULE_LEAD_SEC = 0.02;

export const AGILITY_NOTE_START_DELAY_MS = 1000;

let audioContext: AudioContext | null = null;
let notePlaybackGeneration = 0;
const activeNoteStops = new Set<() => void>();

export function stopNotePlayback(): void {
  notePlaybackGeneration += 1;

  for (const stopActiveNote of activeNoteStops) {
    stopActiveNote();
  }
}

export function getActiveSequenceNoteIndex(
  elapsedSeconds: number,
  noteCount: number,
  noteDurationSec: number,
  gapSec = 0,
): number | null {
  if (
    !Number.isFinite(elapsedSeconds) ||
    elapsedSeconds < 0 ||
    !Number.isInteger(noteCount) ||
    noteCount <= 0 ||
    !Number.isFinite(noteDurationSec) ||
    noteDurationSec <= 0 ||
    !Number.isFinite(gapSec) ||
    gapSec < 0
  ) {
    return null;
  }

  const noteIntervalSec = noteDurationSec + gapSec;
  if (!Number.isFinite(noteIntervalSec)) {
    return null;
  }

  const timingEpsilonSec = 1e-9;
  const noteIndex = Math.floor(
    (elapsedSeconds + timingEpsilonSec) / noteIntervalSec,
  );
  const elapsedWithinNote = elapsedSeconds - noteIndex * noteIntervalSec;

  return noteIndex < noteCount && elapsedWithinNote < noteDurationSec
    ? noteIndex
    : null;
}

async function getAudioContext(): Promise<AudioContext> {
  if (!audioContext || audioContext.state === 'closed') {
    audioContext = new AudioContext();
  }

  if (audioContext.state !== 'running') {
    await audioContext.resume();
  }

  if (audioContext.state !== 'running') {
    throw new Error(
      `AudioContext could not be started. Current state: ${audioContext.state}`,
    );
  }

  return audioContext;
}

export async function playSingleNote(
  frequencyHz: number,
  durationSec = 1.5,
  onPlaybackStart?: () => void,
  onPlaybackEnd?: () => void,
): Promise<void> {
  if (!Number.isFinite(frequencyHz) || frequencyHz <= 0) {
    throw new Error(`Invalid frequency: ${frequencyHz}`);
  }

  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error(`Invalid duration: ${durationSec}`);
  }

  const playbackGeneration = notePlaybackGeneration;
  const context = await getAudioContext();

  if (playbackGeneration !== notePlaybackGeneration) {
    return;
  }

  const oscillator = context.createOscillator();
  const gain = context.createGain();

  oscillator.type = 'sine';
  oscillator.connect(gain);
  gain.connect(context.destination);

  const startTime = context.currentTime + SCHEDULE_LEAD_SEC;
  const endTime = startTime + durationSec;
  const attackDuration = Math.min(ATTACK_SEC, durationSec / 3);
  const releaseDuration = Math.min(RELEASE_SEC, durationSec / 3);
  const attackEnd = startTime + attackDuration;
  const releaseStart = Math.max(
    attackEnd,
    endTime - releaseDuration,
  );

  oscillator.frequency.setValueAtTime(frequencyHz, startTime);
  gain.gain.setValueAtTime(0, startTime);
  gain.gain.linearRampToValueAtTime(PEAK_GAIN, attackEnd);
  gain.gain.setValueAtTime(PEAK_GAIN, releaseStart);
  gain.gain.linearRampToValueAtTime(0, endTime);

  await new Promise<void>(resolve => {
    let playbackFinished = false;
    let fallbackTimeout: ReturnType<typeof setTimeout> | null = null;
    const stopActiveNote = () => oscillator.stop(context.currentTime);

    const finishPlayback = () => {
      if (playbackFinished) {
        return;
      }

      playbackFinished = true;
      activeNoteStops.delete(stopActiveNote);

      if (fallbackTimeout !== null) {
        clearTimeout(fallbackTimeout);
      }

      try {
        oscillator.disconnect();
        gain.disconnect();
        onPlaybackEnd?.();
      } finally {
        resolve();
      }
    };

    activeNoteStops.add(stopActiveNote);
    oscillator.onended = finishPlayback;
    oscillator.start(startTime);
    oscillator.stop(endTime);
    onPlaybackStart?.();

    if (!playbackFinished) {
      fallbackTimeout = setTimeout(
        finishPlayback,
        Math.ceil(
          (durationSec + SCHEDULE_LEAD_SEC) * 1000,
        ) + 100,
      );
    }
  });
}

export async function playNoteSequence(
  notes: NoteToPlay[],
  gapSec = GAP_SEC,
  onNoteChange?: (index: number | null) => void,
  shouldContinue?: () => boolean,
): Promise<void> {
  if (notes.length === 0) return;

  if (!Number.isFinite(gapSec) || gapSec < 0) {
    throw new Error(`Invalid note gap: ${gapSec}`);
  }

  const playbackGeneration = notePlaybackGeneration;

  for (let index = 0; index < notes.length; index++) {
    if (
      playbackGeneration !== notePlaybackGeneration ||
      (shouldContinue && !shouldContinue())
    ) {
      break;
    }

    const note = notes[index];

    await playSingleNote(
      note.frequencyHz,
      note.durationSec,
      () => onNoteChange?.(index),
      () => onNoteChange?.(null),
    );

    if (
      playbackGeneration !== notePlaybackGeneration ||
      (shouldContinue && !shouldContinue())
    ) {
      break;
    }

    if (index < notes.length - 1 && gapSec > 0) {
      await new Promise<void>(resolve => {
        setTimeout(resolve, gapSec * 1000);
      });
    }
  }

}

export async function disposeNotePlayer(): Promise<void> {
  if (!audioContext) return;

  try {
    await audioContext.close();
    console.log('🔇 Note player AudioContext closed');
  } catch (error) {
    console.warn('Failed to close note audio context:', error);
  } finally {
    audioContext = null;
  }
}