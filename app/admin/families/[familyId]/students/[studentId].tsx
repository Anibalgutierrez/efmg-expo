import { useCallback, useState } from 'react';
import { ActivityIndicator, ScrollView } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';

import AppButton from '../../../../../components/ui/AppButton';
import AppText from '../../../../../components/ui/AppText';
import Header from '../../../../../components/ui/Header';
import Screen from '../../../../../components/ui/Screen';
import useTheme from '../../../../../hooks/useTheme';
import { getFamily } from '../../../../../features/families/services/families.service';
import { getFamilyErrorMessage } from '../../../../../features/families/utils/family-error';
import AdministrativeStudentForm from '../../../../../features/students/components/AdministrativeStudentForm';
import type { AdministrativeStudentFormValues } from '../../../../../features/students/components/AdministrativeStudentForm';
import {
  getAdministrativeStudent,
  STUDENT_UPDATE_BLOCKED_MESSAGE,
  updateAdministrativeStudent,
} from '../../../../../features/students/services/administrative-students.service';
import type { AdministrativeStudent } from '../../../../../features/students/types/administrative-student.types';
import type { Family } from '../../../../../features/families/types/family.types';
import { SPACING } from '../../../../../theme';

export default function AdministrativeStudentDetailsScreen() {
  const router = useRouter();
  const { familyId, studentId } = useLocalSearchParams<{
    familyId: string;
    studentId: string;
  }>();
  const { COLORS } = useTheme();
  const [family, setFamily] = useState<Family | null>(null);
  const [student, setStudent] = useState<AdministrativeStudent | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    setSaved(false);
    try {
      const [loadedFamily, loadedStudent] = await Promise.all([
        getFamily(familyId),
        getAdministrativeStudent(studentId),
      ]);
      if (!loadedFamily) {
        setFamily(null);
        setStudent(null);
        setError('No se encontró la familia solicitada.');
        return;
      }
      if (!loadedStudent || loadedStudent.familyId !== loadedFamily.id) {
        setFamily(loadedFamily);
        setStudent(null);
        setError('La ficha no existe o no pertenece a esta familia.');
        return;
      }
      setFamily(loadedFamily);
      setStudent(loadedStudent);
    } catch (loadError) {
      setError(getFamilyErrorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, [familyId, studentId]);

  useFocusEffect(
    useCallback(() => {
      void loadData();
    }, [loadData]),
  );

  async function handleUpdate(values: AdministrativeStudentFormValues) {
    if (!student || !family) return;
    setSaving(true);
    setSaved(false);
    try {
      await updateAdministrativeStudent(student.id, {
        firstName: values.firstName,
        lastName: values.lastName,
        categoryId: values.categoryId,
        status: values.status,
        enrollmentDate: values.enrollmentDate,
        withdrawalDate: values.withdrawalDate,
        sportsPlayerId: values.sportsPlayerId,
      });
      await loadData();
      setSaved(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Screen>
      <Header
        title="Ficha del alumno"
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
        {!loading && student && family ? (
          <>
            <AppText>Familia: {family.id}</AppText>
            <AppText>{STUDENT_UPDATE_BLOCKED_MESSAGE}</AppText>
            <AdministrativeStudentForm
              key={student.id}
              familyId={student.familyId}
              initialStudent={student}
              saving={saving}
              onSubmit={handleUpdate}
            />
            {saved ? (
              <AppText style={{ color: COLORS.success }}>Cambios guardados.</AppText>
            ) : null}
          </>
        ) : null}
        {error ? <AppText style={{ color: COLORS.danger }}>{error}</AppText> : null}
        {!loading && error ? (
          <AppButton title="Reintentar" onPress={() => void loadData()} />
        ) : null}
      </ScrollView>
    </Screen>
  );
}
