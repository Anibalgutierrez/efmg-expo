import {
  useRef,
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

import Input
from '../../../components/ui/Input';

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
  createFamilyIdempotencyKey,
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
  const [displayName, setDisplayName] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const idempotencyKey = useRef<string | null>(null);

  async function handleCreate() {
    if (saving) return;
    setError(null);

    const normalizedDisplayName = displayName.trim();
    if (normalizedDisplayName.length === 0 || normalizedDisplayName.length > 100) {
      setError('Ingresá un nombre de referencia de hasta 100 caracteres.');
      return;
    }

    setSaving(true);
    try {
      idempotencyKey.current ??= createFamilyIdempotencyKey();
      await createFamily(normalizedDisplayName, status, idempotencyKey.current);
      idempotencyKey.current = null;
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
        <Input
          label="Nombre de referencia"
          placeholder="Familia González"
          value={displayName}
          onChangeText={setDisplayName}
          maxLength={100}
        />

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
