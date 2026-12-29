import { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';

import AppText from '../../../../../components/ui/AppText';
import Header from '../../../../../components/ui/Header';
import Screen from '../../../../../components/ui/Screen';
import AppButton from '../../../../../components/ui/AppButton';
import useTheme from '../../../../../hooks/useTheme';
import { getFamily } from '../../../../../features/families/services/families.service';
import { getFamilyErrorMessage } from '../../../../../features/families/utils/family-error';
import AdministrativeStudentForm from '../../../../../features/students/components/AdministrativeStudentForm';
import {
  createAdministrativeStudent,
  createAdministrativeStudentIdempotencyKey,
} from '../../../../../features/students/services/administrative-students.service';
import type { Family } from '../../../../../features/families/types/family.types';
import { SPACING } from '../../../../../theme';

export default function CreateAdministrativeStudentScreen() {
  const router = useRouter();
  const { familyId } = useLocalSearchParams<{ familyId: string }>();
  const { COLORS } = useTheme();
  const [family, setFamily] = useState<Family | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const idempotencyKey = useRef<string | null>(null);

  const loadFamily = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const loadedFamily = await getFamily(familyId);
      if (!loadedFamily) {
        setFamily(null);
        setError('No se encontró la familia solicitada.');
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

  async function handleCreate(
    values: Parameters<typeof createAdministrativeStudent>[0],
  ) {
    setSaving(true);
    try {
      idempotencyKey.current ??= createAdministrativeStudentIdempotencyKey();
      await createAdministrativeStudent(values, idempotencyKey.current);
      idempotencyKey.current = null;
      router.replace(`/admin/families/${familyId}/students`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Screen>
      <Header
        title="Nuevo alumno"
        onBack={() => {
          if (router.canGoBack()) router.back();
          else router.replace(`/admin/families/${familyId}/students`);
        }}
      />
      <ScrollView
        contentContainerStyle={{
          padding: SPACING.md,
          paddingBottom: SPACING.xxl,
          gap: SPACING.md,
        }}
      >
        {loading ? <ActivityIndicator color={COLORS.primary} /> : null}
        {!loading && family?.status === 'active' ? (
          <>
            <AppText>Crear ficha para la familia {family.id}.</AppText>
            <AdministrativeStudentForm
              familyId={family.id}
              saving={saving}
              onSubmit={async (values) => {
                await handleCreate({
                  familyId: values.familyId,
                  firstName: values.firstName,
                  lastName: values.lastName,
                  categoryId: values.categoryId,
                  status: values.status,
                  enrollmentDate: values.enrollmentDate,
                  ...(values.withdrawalDate ? { withdrawalDate: values.withdrawalDate } : {}),
                  ...(values.sportsPlayerId ? { sportsPlayerId: values.sportsPlayerId } : {}),
                });
              }}
            />
          </>
        ) : null}
        {!loading && family && family.status !== 'active' ? (
          <AppText style={{ color: COLORS.danger }}>
            No se pueden dar de alta alumnos porque esta familia está archivada.
          </AppText>
        ) : null}
        {error ? <AppText style={{ color: COLORS.danger }}>{error}</AppText> : null}
        {!loading && error ? (
          <AppButton title="Reintentar" onPress={() => void loadFamily()} />
        ) : null}
      </ScrollView>
    </Screen>
  );
}
