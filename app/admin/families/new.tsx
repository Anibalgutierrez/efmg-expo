import {
  useState,
} from 'react';

import {
  Pressable,
  ScrollView,
  View,
} from 'react-native';

import {
  useRouter,
} from 'expo-router';

import AppButton
from '../../../components/ui/AppButton';

import AppText
from '../../../components/ui/AppText';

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
  createFamily,
} from '../../../features/families/services/families.service';

import {
  getFamilyErrorMessage,
} from '../../../features/families/utils/family-error';

import type {
  FamilyStatus,
} from '../../../features/families/types/family.types';

export default function CreateFamilyScreen() {
  const router = useRouter();
  const { COLORS } = useTheme();
  const [status, setStatus] = useState<FamilyStatus>('active');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleCreate() {
    if (saving) return;
    setSaving(true);
    setError(null);

    try {
      await createFamily(status);
      router.replace('/admin/families');
    } catch (createError) {
      setError(getFamilyErrorMessage(createError));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Screen>
      <Header
        title="Nueva familia"
        onBack={() => {
          if (router.canGoBack()) {
            router.back();
          } else {
            router.replace('/admin/families');
          }
        }}
      />

      <ScrollView
        contentContainerStyle={{
          padding: SPACING.md,
          gap: SPACING.md,
        }}
      >
        <AppText>
          El único campo editable en esta etapa es el estado. El ID, la fecha y el usuario creador se generan automáticamente.
        </AppText>

        <AppText style={{ fontWeight: '700' }}>Estado inicial</AppText>
        <View style={{ flexDirection: 'row', gap: SPACING.sm }}>
          {(['active', 'archived'] as const).map((option) => {
            const selected = status === option;
            return (
              <Pressable
                key={option}
                onPress={() => setStatus(option)}
                accessibilityRole="radio"
                accessibilityState={{ selected }}
                style={{
                  flex: 1,
                  padding: SPACING.md,
                  borderWidth: 1,
                  borderRadius: 10,
                  borderColor: selected ? COLORS.primary : COLORS.border,
                  backgroundColor: selected ? COLORS.surfaceLight : COLORS.surface,
                  alignItems: 'center',
                }}
              >
                <AppText style={{ fontWeight: selected ? '700' : '400' }}>
                  {option === 'active' ? 'Activa' : 'Archivada'}
                </AppText>
              </Pressable>
            );
          })}
        </View>

        {error && <AppText style={{ color: COLORS.danger }}>{error}</AppText>}

        <AppButton
          title="Crear familia"
          onPress={() => void handleCreate()}
          loading={saving}
          disabled={saving}
        />
      </ScrollView>
    </Screen>
  );
}
