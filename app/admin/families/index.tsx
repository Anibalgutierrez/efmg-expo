import {
  useCallback,
  useState,
} from 'react';

import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  View,
} from 'react-native';

import {
  useFocusEffect,
  useRouter,
} from 'expo-router';

import AppButton
from '../../../components/ui/AppButton';

import AppText
from '../../../components/ui/AppText';

import Card
from '../../../components/ui/Card';

import EmptyState
from '../../../components/ui/EmptyState';

import Header
from '../../../components/ui/Header';

import Screen
from '../../../components/ui/Screen';

import useTheme
from '../../../hooks/useTheme';

import {
  SPACING,
} from '../../../theme';

import {
  getFamilyErrorMessage,
} from '../../../features/families/utils/family-error';

import {
  listFamilies,
} from '../../../features/families/services/families.service';

import type {
  Family,
} from '../../../features/families/types/family.types';

export default function FamiliesScreen() {
  const router = useRouter();
  const { COLORS } = useTheme();
  const [families, setFamilies] = useState<Family[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadFamilies = useCallback(async () => {
    setLoading(true);
    setError(null);

    try {
      setFamilies(await listFamilies());
    } catch (loadError) {
      setError(getFamilyErrorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void loadFamilies();
    }, [loadFamilies]),
  );

  return (
    <Screen>
      <Header
        title="Familias"
        onBack={() => {
          if (router.canGoBack()) {
            router.back();
          } else {
            router.replace('/(tabs)/profile');
          }
        }}
      />

      <ScrollView
        contentContainerStyle={{
          padding: SPACING.md,
          paddingBottom: SPACING.xxl,
        }}
      >
        <AppButton
          title="Crear familia"
          onPress={() => router.push('/admin/families/new')}
        />

        <AppText
          style={{
            color: COLORS.textSecondary,
            marginVertical: SPACING.md,
          }}
        >
          El identificador y los datos de auditoría se generan automáticamente.
        </AppText>

        {loading ? (
          <ActivityIndicator
            color={COLORS.primary}
            style={{ marginTop: SPACING.xl }}
          />
        ) : error ? (
          <View style={{ gap: SPACING.md }}>
            <AppText style={{ color: COLORS.danger }}>{error}</AppText>
            <AppButton title="Reintentar" onPress={() => void loadFamilies()} />
          </View>
        ) : families.length === 0 ? (
          <EmptyState title="Todavía no hay familias." />
        ) : (
          families.map((family) => (
            <Pressable
              key={family.id}
              onPress={() => router.push(`/admin/families/${family.id}`)}
              accessibilityRole="button"
            >
              <Card>
                <View style={{ gap: SPACING.sm }}>
                  <AppText style={{ fontWeight: '700' }}>
                    {family.displayName ?? `Familia (ID: ${family.id})`}
                  </AppText>
                  {family.displayName && (
                    <AppText style={{ color: COLORS.textSecondary }}>
                      ID: {family.id}
                    </AppText>
                  )}
                  <AppText
                    style={{
                      color: family.status === 'active'
                        ? COLORS.success
                        : COLORS.textSecondary,
                      fontWeight: '700',
                    }}
                  >
                    Estado: {family.status === 'active' ? 'Activa' : 'Archivada'} ({family.status})
                  </AppText>
                </View>
              </Card>
            </Pressable>
          ))
        )}
      </ScrollView>
    </Screen>
  );
}
