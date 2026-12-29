import {
  useEffect,
  useState,
} from 'react';

import {
  ActivityIndicator,
  View,
} from 'react-native';

import {
  Redirect,
  Stack,
} from 'expo-router';

import AppButton
from '../../../components/ui/AppButton';

import AppText
from '../../../components/ui/AppText';

import Screen
from '../../../components/ui/Screen';

import {
  resolveMyAccess,
} from '../../../features/access/services/resolved-access.service';

import {
  getFamilyErrorMessage,
} from '../../../features/families/utils/family-error';

import {
  SPACING,
} from '../../../theme';

import {
  useUserStore,
} from '../../../store/useUserStore';

type AccessResolution = {
  uid: string;
  status: 'allowed' | 'denied' | 'error';
  message?: string;
};

export default function FamilyManagementLayout() {
  const user = useUserStore((state) => state.user);
  const [resolution, setResolution] = useState<AccessResolution | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!user) return undefined;

    let active = true;
    void resolveMyAccess()
      .then((access) => {
        if (active) {
          setResolution({
            uid: user.id,
            status: access.canManageFamilies ? 'allowed' : 'denied',
          });
        }
      })
      .catch((error: unknown) => {
        if (active) {
          setResolution({
            uid: user.id,
            status: 'error',
            message: getFamilyErrorMessage(error),
          });
        }
      });

    return () => {
      active = false;
    };
  }, [attempt, user]);

  if (!user) {
    return <Redirect href="/login" />;
  }

  const currentResolution = resolution?.uid === user.id ? resolution : null;
  if (!currentResolution) {
    return (
      <Screen>
        <View
          style={{
            flex: 1,
            alignItems: 'center',
            justifyContent: 'center',
            gap: SPACING.md,
          }}
        >
          <ActivityIndicator />
          <AppText>Verificando permisos...</AppText>
        </View>
      </Screen>
    );
  }

  if (currentResolution.status === 'denied') {
    return <Redirect href="/my-family" />;
  }

  if (currentResolution.status === 'error') {
    return (
      <Screen>
        <View
          style={{
            flex: 1,
            justifyContent: 'center',
            padding: SPACING.md,
            gap: SPACING.md,
          }}
        >
          <AppText>{currentResolution.message}</AppText>
          <AppButton
            title="Reintentar"
            onPress={() => setAttempt((value) => value + 1)}
          />
        </View>
      </Screen>
    );
  }

  return <Stack screenOptions={{ headerShown: false }} />;
}
