import {
  addDoc,
  collection,
  DocumentData,
  getDocs,
  limit,
  orderBy,
  query,
  QueryDocumentSnapshot,
  serverTimestamp,
  Timestamp,
} from 'firebase/firestore';

import {
  combineSingingAssessmentMetrics,
  SINGING_ASSESSMENT_BPM,
  type SingingAssessmentResult,
} from '@/services/assessment/singingAssessment';
import type {
  ComponentId,
  ComponentScore,
} from '@/services/assessment/assessmentModule';
import {
  auth,
  db,
} from '@/services/firebase/config';

export type SavedSingingAssessmentResult =
  SingingAssessmentResult & {
    id: string;
    timestamp: number;
  };

export async function saveSingingAssessment(
  result: SingingAssessmentResult,
): Promise<string | null> {
  const user = auth.currentUser;

  if (!user) {
    return null;
  }

  const assessmentDoc = await addDoc(
    collection(db, 'users', user.uid, 'singingAssessments'),
    {
      assessmentType: 'maryHadALittleLamb',
      guideMode: 'beat',
      tempoBpm: SINGING_ASSESSMENT_BPM,
      overallScore: result.overallScore,
      scores: result.scores,
      breathControl: result.breathControl,
      pitchAccuracy: result.pitchAccuracy,
      pitchStability: result.pitchStability,
      vocalConsistency: result.vocalConsistency,
      agility: result.agility,
      voicedFrameCount: result.voicedFrameCount,
      detectedNoteCount: result.detectedNoteCount,
      durationSeconds: result.durationSeconds,
      feedback: result.feedback,
      timestamp: serverTimestamp(),
    },
  );

  return assessmentDoc.id;
}

function toTimestampMillis(value: unknown): number {
  if (value instanceof Timestamp) {
    return value.toMillis();
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (value instanceof Date) {
    return value.getTime();
  }

  return 0;
}

function toSavedSingingAssessment(
  documentSnapshot: QueryDocumentSnapshot<DocumentData>,
): SavedSingingAssessmentResult {
  const data = documentSnapshot.data();

  const safeNumber = (value: unknown): number => {
    const numberValue = Number(value ?? 0);

    return Number.isFinite(numberValue) ? numberValue : 0;
  };

  const isComponentId = (value: unknown): value is ComponentId =>
    value === 'breathControl' ||
    value === 'pitch' ||
    value === 'tone' ||
    value === 'volume' ||
    value === 'agility';

  const savedScores = Array.isArray(data.scores)
    ? data.scores.flatMap((value: unknown): ComponentScore[] => {
        if (typeof value !== 'object' || value === null) {
          return [];
        }

        const score = value as Record<string, unknown>;
        const scorePct = Number(score.scorePct);

        if (
          !isComponentId(score.componentId) ||
          !Number.isFinite(scorePct)
        ) {
          return [];
        }

        return [{ componentId: score.componentId, scorePct }];
      })
    : [];

  const scores: ComponentScore[] = savedScores.length
    ? savedScores
    : [
        {
          componentId: 'pitch',
          scorePct: safeNumber(data.pitchAccuracy),
        },
        {
          componentId: 'tone',
          scorePct: safeNumber(data.pitchStability),
        },
        {
          componentId: 'volume',
          scorePct: safeNumber(data.vocalConsistency),
        },
        ...(data.breathControl !== undefined
          ? [
              {
                componentId: 'breathControl' as const,
                scorePct: safeNumber(data.breathControl),
              },
            ]
          : []),
        ...(data.agility !== undefined
          ? [
              {
                componentId: 'agility' as const,
                scorePct: safeNumber(data.agility),
              },
            ]
          : []),
      ];

  const scoreFor = (
    componentId: ComponentId,
    fallback: unknown,
  ): number =>
    scores.find(score => score.componentId === componentId)?.scorePct ??
    safeNumber(fallback);

  const breathControl = scoreFor(
    'breathControl',
    data.breathControl,
  );
  const pitchAccuracy = scoreFor('pitch', data.pitchAccuracy);
  const toneScore = scoreFor('tone', data.pitchStability);
  const rawVocalConsistency = scoreFor('volume', data.vocalConsistency);
  const metrics = combineSingingAssessmentMetrics({
    pitchAccuracy,
    pitchStability: toneScore,
    vocalConsistency: rawVocalConsistency,
    breathControl,
  });

  return {
    id: documentSnapshot.id,
    ...metrics,
    scores,
    breathControl,
    agility: safeNumber(data.agility),
    voicedFrameCount: safeNumber(data.voicedFrameCount),
    detectedNoteCount: safeNumber(data.detectedNoteCount),
    durationSeconds: safeNumber(data.durationSeconds),
    feedback: Array.isArray(data.feedback)
      ? data.feedback.filter(
          (item: unknown): item is string =>
            typeof item === 'string',
        )
      : [],
    timestamp: toTimestampMillis(data.timestamp),
  };
}

export async function getRecentSingingAssessments(
  count: number = 2,
): Promise<SavedSingingAssessmentResult[]> {
  const user = auth.currentUser;

  if (!user) {
    return [];
  }

  const recentQuery = query(
    collection(db, 'users', user.uid, 'singingAssessments'),
    orderBy('timestamp', 'desc'),
    limit(Math.max(1, Math.floor(count))),
  );

  const snapshot = await getDocs(recentQuery);

  return snapshot.docs.map(toSavedSingingAssessment);
}

export async function getLatestSingingAssessment():
  Promise<SavedSingingAssessmentResult | null> {
  const [latest] = await getRecentSingingAssessments(1);

  return latest ?? null;
}