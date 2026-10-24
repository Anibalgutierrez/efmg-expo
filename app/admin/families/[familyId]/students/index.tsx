import { useCallback, useState } from 'react';
import { ActivityIndicator, ScrollView, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';

import AppButton from '../../../../../components/ui/AppButton';
import AppText from '../../../../../components/ui/AppText';
import Card from '../../../../../components/ui/Card';
import Header from '../../../../../components/ui/Header';
import Screen from '../../../../../components/ui/Screen';
import useTheme from '../../../../../hooks/useTheme';
import { getFamily } from '../../../../../features/families/services/families.service';
import { getFamilyErrorMessage } from '../../../../../features/families/utils/family-error';
import { listAdministrativeStudentsByFamily } from '../../../../../features/students/services/administrative-students.service';
import type { AdministrativeStudent } from '../../../../../features/students/types/administrative-student.types';
import type { Family } from '../../../../../features/families/types/family.types';
import { SPACING } from '../../../../../theme';

function getStudentStatusLabel(status: AdministrativeStudent['status']): string {
  if (status === 'active') return 'Activo';
  if (status === 'withdrawn') return 'Retirado';
  return 'Archivado';
}

export default function FamilyStudentsScreen() {
  const router = useRouter();
  const { familyId } = useLocalSearchParams<{ familyId: string }>();
  const { COLORS } = useTheme();
  const [family, setFamily] = useState<Family | null>(null);
  const [students, setStudents] = useState<AdministrativeStudent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const loadedFamily = await getFamily(familyId);
      if (!loadedFamily) {
        setFamily(null);
        setStudents([]);
        setError('No se encontró la familia solicitada.');
        return;
      }
      setFamily(loadedFamily);
      setStudents(await listAdministrativeStudentsByFamily(loadedFamily.id));
    } catch (loadError) {
      setError(getFamilyErrorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, [familyId]);

  useFocusEffect(
    useCallback(() => {
      void loadData();
    }, [loadData]),
  );

  return (
    <Screen>
      <Header
        title="Alumnos de la familia"
        onBack={() => {
          if (router.canGoBack()) router.back();
          else router.replace(`/admin/families/${familyId}`);
        }}
      />
      <ScrollView
        contentContainerStyle={{
          padding: SPACING.md,
          paddingBottom: SPACING.xxl,
        }}
      >
        {loading ? <ActivityIndicator color={COLORS.primary} /> : null}
        {!loading && family ? (
          <>
            <AppText style={{ marginBottom: SPACING.md }}>
              Familia: {family.id} · {family.status === 'active' ? 'Activa' : 'Archivada'}
            </AppText>
            {family.status === 'active' ? (
              <AppButton
                title="Agregar alumno"
                onPress={() => router.push(`/admin/families/${family.id}/students/new`)}
              />
            ) : (
              <Card>
                <AppText>
                  Esta familia está archivada. No se pueden crear nuevas fichas.
                </AppText>
              </Card>
            )}
            {students.length === 0 ? (
              <Card>
                <AppText>Esta familia todavía no tiene fichas administrativas de alumnos.</AppText>
              </Card>
            ) : students.map((student) => (
              <Card key={student.id}>
                <View style={{ gap: SPACING.sm }}>
                  <AppText style={{ fontSize: 18, fontWeight: '700' }}>
                    {student.firstName} {student.lastName}
                  </AppText>
                  <AppText>
                    Categoría: {student.categoryId} · Estado: {getStudentStatusLabel(student.status)}
                  </AppText>
                  <AppButton
                    title="Ver y editar ficha"
                    onPress={() => router.push(
                      `/admin/families/${family.id}/students/${student.id}`,
                    )}
                  />
                </View>
              </Card>
            ))}
          </>
        ) : null}
        {error ? (
          <AppText style={{ color: COLORS.danger, marginTop: SPACING.md }}>{error}</AppText>
        ) : null}
        {!loading && error ? (
          <AppButton title="Reintentar" onPress={() => void loadData()} />
        ) : null}
      </ScrollView>
    </Screen>
  );
}
