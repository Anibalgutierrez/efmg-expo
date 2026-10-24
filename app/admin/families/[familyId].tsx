import {
  useCallback,
  useState,
} from 'react';

import {
  ActivityIndicator,
  ScrollView,
  View,
} from 'react-native';

import {
  useFocusEffect,
  useLocalSearchParams,
  useRouter,
} from 'expo-router';

import AppButton
from '../../../components/ui/AppButton';

import AppText
from '../../../components/ui/AppText';

import Card
from '../../../components/ui/Card';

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
  getFamily,
  updateFamilyStatus,
} from '../../../features/families/services/families.service';

import {
  getFamilyErrorMessage,
} from '../../../features/families/utils/family-error';

import type {
  Family,
} from '../../../features/families/types/family.types';

function formatTimestamp(value: Family['createdAt']): string {
  return value.toDate().toLocaleString();
}

export default function FamilyDetailsScreen() {
  const router = useRouter();
  const { familyId } = useLocalSearchParams<{ familyId: string }>();
  const { COLORS } = useTheme();
  const [family, setFamily] = useState<Family | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadFamily = useCallback(async () => {
    setLoading(true);
    setError(null);

    try {
      const loadedFamily = await getFamily(familyId);
      if (!loadedFamily) {
        setError('No se encontró la familia solicitada.');
        setFamily(null);
      } else {
        setFamily(loadedFamily);
      }
    } catch (loadError) {
      setError(getFamilyErrorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, [familyId]);

  useFocusEffect(
    useCallback(() => {
      void loadFamily();
    }, [loadFamily]),
  );

  async function handleArchive() {
    if (!family || family.status !== 'active' || saving) return;
    setSaving(true);
    setError(null);

    try {
      await updateFamilyStatus(family.id, 'archived');
      setFamily({ ...family, status: 'archived' });
    } catch (archiveError) {
      setError(getFamilyErrorMessage(archiveError));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Screen>
      <Header
        title="Detalle de familia"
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
          paddingBottom: SPACING.xxl,
        }}
      >
        {loading ? (
          <ActivityIndicator color={COLORS.primary} />
        ) : family ? (
          <>
            <Card>
              <View style={{ gap: SPACING.md }}>
                <AppText style={{ fontWeight: '700' }}>ID: {family.id}</AppText>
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
                <AppText>Creada: {formatTimestamp(family.createdAt)}</AppText>
                <AppText>Última actualización: {formatTimestamp(family.updatedAt)}</AppText>
                <AppText>Creada por: {family.createdBy}</AppText>
              </View>
            </Card>

            <AppText
              style={{
                fontSize: 20,
                fontWeight: '700',
                marginBottom: SPACING.md,
              }}
            >
              Alumnos
            </AppText>
            <FamilyModuleCard
              description="Gestionar las fichas administrativas vinculadas a esta familia."
              actionLabel="Abrir alumnos"
              onPress={() => router.push(`/admin/families/${family.id}/students`)}
            />

            <AppText
              style={{
                fontSize: 20,
                fontWeight: '700',
                marginBottom: SPACING.md,
              }}
            >
              Responsables
            </AppText>
            <FamilyModuleCard
              description="Gestionar los vínculos de responsables con esta familia."
              actionLabel="Abrir responsables"
              onPress={() => router.push(`/admin/families/${family.id}/guardians`)}
            />

            <AppText
              style={{
                fontSize: 20,
                fontWeight: '700',
                marginBottom: SPACING.md,
              }}
            >
              Cuenta corriente
            </AppText>
            <FamilyModuleCard
              description="Este módulo estará disponible próximamente."
            />

            {family.status === 'active' && (
              <AppButton
                title="Archivar familia"
                onPress={() => void handleArchive()}
                loading={saving}
                disabled={saving}
              />
            )}
          </>
        ) : null}

        {error && (
          <AppText style={{ color: COLORS.danger, marginTop: SPACING.md }}>
            {error}
          </AppText>
        )}

        {!loading && error && !family && (
          <AppButton
            title="Reintentar"
            onPress={() => void loadFamily()}
          />
        )}
      </ScrollView>
    </Screen>
  );
}

function FamilyModuleCard({
  description,
  actionLabel = 'Próximamente',
  onPress,
}: {
  description: string;
  actionLabel?: string;
  onPress?: () => void;
}) {
  return (
    <Card>
      <View style={{ gap: SPACING.sm }}>
        <AppText>{description}</AppText>
        <AppButton
          title={actionLabel}
          onPress={onPress}
          disabled={!onPress}
        />
      </View>
    </Card>
  );
}
