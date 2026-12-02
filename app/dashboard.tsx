import { router, useLocalSearchParams } from 'expo-router';
import {
  useCallback,
  useState,
  type ComponentType,
} from 'react';
import Ionicons from '@expo/vector-icons/Ionicons';
import { Modal, Pressable, Text, View } from 'react-native';

import DashboardLayout, {
  type DashboardTab,
} from '@/components/DashboardLayout';
import { COLORS } from '@/constants/appConstants';
import { exerciseStyles } from '@/constants/exerciseStyles';
import AssessmentScreen from '@/screens/dashboard/AssessmentScreen';
import DashboardScreen from '@/screens/dashboard/DashboardScreen';
import ExercisesScreen from '@/screens/dashboard/ExercisesScreen';
import ProfileScreen from '@/screens/dashboard/ProfileScreen';
import ProgressScreen from '@/screens/dashboard/ProgressScreen';
import SingingAssessmentScreen from '@/screens/dashboard/SingingAssessmentScreen';

const screens: Record<DashboardTab, ComponentType> = {
  index: DashboardScreen,
  exercises: ExercisesScreen,
  profile: ProfileScreen,
  assessment: AssessmentScreen,
  progress: ProgressScreen,
  singing: SingingAssessmentScreen,
};

export default function DashboardRoute() {
  const [showAssessmentReadyModal, setShowAssessmentReadyModal] =
    useState(false);
  const { tab } = useLocalSearchParams<{ tab?: string }>();
  const requestedTab: DashboardTab =
    tab === 'exercises' ||
    tab === 'profile' ||
    tab === 'assessment' ||
    tab === 'singing' ||
    tab === 'progress'
      ? tab
      : 'index';
  const [tabSelection, setTabSelection] = useState({
    routeTab: requestedTab,
    activeTab: requestedTab,
  });
  if (tabSelection.routeTab !== requestedTab) {
    setTabSelection({
    routeTab: requestedTab,
    activeTab: requestedTab,
    });
  }
  const activeTab = tabSelection.activeTab;

  const selectTab = useCallback(
    (selectedTab: DashboardTab) => {
    setTabSelection({
      routeTab: requestedTab,
      activeTab: selectedTab,
    });
    router.setParams({ tab: selectedTab });
    },
    [requestedTab],
  );

  const Screen = screens[activeTab];
  const isAssessmentTab = activeTab === 'assessment';
  const handleScoresReady = useCallback(() => {
    setShowAssessmentReadyModal(true);
  }, []);

  return (
    <>
      <DashboardLayout activeTab={activeTab} onSelectTab={selectTab}>
        <View
          pointerEvents={isAssessmentTab ? 'auto' : 'none'}
          style={{
            flex: 1,
            display: isAssessmentTab ? 'flex' : 'none',
          }}
        >
          <AssessmentScreen
            isActive={isAssessmentTab}
            onNavigateToTab={selectTab}
            onScoresReady={handleScoresReady}
          />
        </View>
        {isAssessmentTab ? null : <Screen />}
      </DashboardLayout>

      <Modal
        visible={showAssessmentReadyModal}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => setShowAssessmentReadyModal(false)}
      >
        <View style={exerciseStyles.quitModalOverlay}>
          <View
            accessibilityRole="alert"
            accessibilityLabel="Assessment scores are ready"
            style={exerciseStyles.quitModalCard}
          >
            <View style={exerciseStyles.quitModalIconCircle}>
              <Ionicons
                name="checkmark-circle"
                size={32}
                color={COLORS.brown}
              />
            </View>
            <Text style={exerciseStyles.quitModalTitle}>
              Your assessment is ready
            </Text>
            <Text style={exerciseStyles.quitModalMessage}>
              Your vocal assessment has finished scoring.
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setShowAssessmentReadyModal(false);
                selectTab('assessment');
              }}
              style={exerciseStyles.primaryButton}
            >
              <Text style={exerciseStyles.cardTitle}>
                View Assessment Score
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => setShowAssessmentReadyModal(false)}
              style={exerciseStyles.secondaryButton}
            >
              <Text style={exerciseStyles.cardTitle}>Not now</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </>
  );
}
