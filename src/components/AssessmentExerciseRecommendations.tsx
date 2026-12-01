import Ionicons from '@expo/vector-icons/Ionicons';
import { router } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { COLORS } from '@/constants/appConstants';
import type {
  ComponentId,
  ComponentScore,
} from '@/services/assessment/assessmentModule';

type ExercisePath =
  | '/exercises/agility'
  | '/exercises/breath-control'
  | '/exercises/pitch'
  | '/exercises/tone'
  | '/exercises/volume';

export type RecommendedExercise = {
  title: string;
  detail: string;
  componentId: ComponentId;
  templateId: string;
};

export type RecommendationArea = {
  componentId: ComponentId;
  label: string;
  scorePct: number;
  detail?: string;
  exercises: readonly RecommendedExercise[];
};

export const COMPONENT_LABELS: Record<ComponentId, string> = {
  breathControl: 'Breath Control',
  pitch: 'Pitch',
  tone: 'Tone',
  volume: 'Volume',
  agility: 'Agility',
};

export const COMPONENT_EXERCISES: Record<
  ComponentId,
  readonly RecommendedExercise[]
> = {
  breathControl: [
    {
      title: 'Sustained Exhale',
      detail: 'Practice maintaining a steady, controlled exhale.',
      componentId: 'breathControl',
      templateId: 'sustainedExhale',
    },
    {
      title: 'Steady Airflow Maintenance',
      detail: 'Build consistent airflow throughout a sustained phrase.',
      componentId: 'breathControl',
      templateId: 'steadyAirflowMaintenance',
    },
    {
      title: 'Controlled Breath Release',
      detail: 'Practice releasing breath evenly and deliberately.',
      componentId: 'breathControl',
      templateId: 'controlledBreathRelease',
    },
  ],
  pitch: [
    {
      title: 'Note Matching Exercise',
      detail: 'Practice matching a reference pitch accurately.',
      componentId: 'pitch',
      templateId: 'noteMatchingExercise',
    },
    {
      title: 'Sustained Note Stability',
      detail: 'Practice holding a target pitch steadily.',
      componentId: 'pitch',
      templateId: 'sustainedNoteStability',
    },
    {
      title: 'Scale Accuracy Drill',
      detail: 'Build accuracy while moving through a scale.',
      componentId: 'pitch',
      templateId: 'scaleAccuracyDrill',
    },
  ],
  tone: [
    {
      title: 'Vowel Consistency Exercise',
      detail: 'Practice keeping your vowel sound consistent.',
      componentId: 'tone',
      templateId: 'vowelConsistencyExercise',
    },
    {
      title: 'Tone Consistency Exercise',
      detail: 'Practice producing a steady, consistent tone.',
      componentId: 'tone',
      templateId: 'toneConsistencyExercise',
    },
    {
      title: 'Steady Tone Holding',
      detail: 'Practice sustaining a clear tone.',
      componentId: 'tone',
      templateId: 'steadyToneHolding',
    },
  ],
  volume: [
    {
      title: 'Volume Control Stability',
      detail: 'Practice maintaining a controlled volume.',
      componentId: 'volume',
      templateId: 'volume-control-stability',
    },
    {
      title: 'Volume Band Targeting',
      detail: 'Practice singing within a comfortable target volume.',
      componentId: 'volume',
      templateId: 'volume-band-targeting',
    },
    {
      title: 'Dynamic Range Exercise',
      detail: 'Practice changing volume with control.',
      componentId: 'volume',
      templateId: 'dynamic-range',
    },
  ],
  agility: [
    {
      title: 'Rapid Note-Transition Exercise',
      detail: 'Practice moving cleanly between notes.',
      componentId: 'agility',
      templateId: 'rapidNoteTransition',
    },
    {
      title: 'Arpeggio Speed Drill',
      detail: 'Build speed and accuracy across an arpeggio.',
      componentId: 'agility',
      templateId: 'arpeggioSpeed',
    },
    {
      title: 'Vocal Run Accuracy Task',
      detail: 'Practice singing a short run of notes accurately.',
      componentId: 'agility',
      templateId: 'vocalRunAccuracy',
    },
  ],
};

const exercisePaths: Record<ComponentId, ExercisePath> = {
  breathControl: '/exercises/breath-control',
  pitch: '/exercises/pitch',
  tone: '/exercises/tone',
  volume: '/exercises/volume',
  agility: '/exercises/agility',
};

const styles = StyleSheet.create({
  container: {
    backgroundColor: COLORS.background,
    borderColor: COLORS.border,
    borderRadius: 18,
    borderWidth: 1,
    marginBottom: 16,
    padding: 18,
  },
  title: {
    color: COLORS.brown,
    fontFamily: 'FredokaBold',
    fontSize: 18,
  },
  description: {
    color: COLORS.muted,
    fontFamily: 'FredokaRegular',
    fontSize: 13,
    lineHeight: 19,
    marginBottom: 12,
    marginTop: 4,
  },
  exerciseButton: {
    alignItems: 'center',
    backgroundColor: COLORS.white,
    borderColor: COLORS.border,
    borderRadius: 12,
    borderWidth: 1,
    flexDirection: 'row',
    marginTop: 8,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  exerciseText: {
    flex: 1,
    paddingRight: 8,
  },
  exerciseTitle: {
    color: COLORS.brown,
    fontFamily: 'FredokaBold',
    fontSize: 14,
  },
  exerciseDetail: {
    color: COLORS.muted,
    fontFamily: 'FredokaRegular',
    fontSize: 12,
    lineHeight: 17,
    marginTop: 2,
  },
});

function getExercisePath(componentId: ComponentId): ExercisePath {
  return exercisePaths[componentId];
}

export function createRecommendationAreas(
  scores: readonly ComponentScore[],
  details: Partial<Record<ComponentId, string>> = {},
): RecommendationArea[] {
  return scores.map(({ componentId, scorePct }) => ({
    componentId,
    label: COMPONENT_LABELS[componentId],
    scorePct,
    detail: details[componentId],
    exercises: COMPONENT_EXERCISES[componentId],
  }));
}

export function getWeakestRecommendationArea(
  areas: readonly RecommendationArea[],
): RecommendationArea | null {
  if (areas.length === 0) {
    return null;
  }

  return areas.reduce((weakest, area) =>
    area.scorePct < weakest.scorePct ? area : weakest,
  );
}

export default function AssessmentExerciseRecommendations({
  areas,
  compact = false,
}: {
  areas: readonly RecommendationArea[];
  compact?: boolean;
}) {
  const weakestArea = getWeakestRecommendationArea(areas);

  if (!weakestArea) {
    return null;
  }

  return (
    <View style={styles.container}>
      <Text style={styles.title}>
        {compact
          ? `Try ${weakestArea.label} next`
          : `Practice ${weakestArea.label} next - ${Math.round(weakestArea.scorePct)}%`}
      </Text>
      {!compact && (
        <Text style={styles.description}>
          {weakestArea.detail ??
            'This was your lowest-scoring area. Try one of these exercises to focus your practice.'}
        </Text>
      )}

      {weakestArea.exercises.map((exercise) => (
        <Pressable
          accessibilityRole="button"
          key={exercise.templateId}
          style={styles.exerciseButton}
          onPress={() =>
            router.push({
              pathname: getExercisePath(exercise.componentId),
              params: { templateId: exercise.templateId },
            })
          }
        >
          <View style={styles.exerciseText}>
            <Text style={styles.exerciseTitle}>{exercise.title}</Text>
            {!compact && (
              <Text style={styles.exerciseDetail}>{exercise.detail}</Text>
            )}
          </View>
          <Ionicons name="arrow-forward" size={20} color={COLORS.brown} />
        </Pressable>
      ))}
    </View>
  );
}
