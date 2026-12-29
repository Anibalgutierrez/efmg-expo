import { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  View,
} from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';

import AppButton from '../components/ui/AppButton';
import AppText from '../components/ui/AppText';
import Card from '../components/ui/Card';
import Container from '../components/ui/Container';
import EmptyState from '../components/ui/EmptyState';
import Header from '../components/ui/Header';
import Screen from '../components/ui/Screen';
import useTheme from '../hooks/useTheme';
import { SPACING } from '../theme';
import { listFamilies } from '../features/families/services/families.service';
import { getFamilyErrorMessage } from '../features/families/utils/family-error';
import type { Family } from '../features/families/types/family.types';
import { listFamilyStudents } from '../features/students/services/family-students.service';
import type { AdministrativeStudent } from '../features/students/types/administrative-student.types';

type FamilyWithStudents = {
  family: Family;
  students: AdministrativeStudent[];
};

export default function MyFamilyScreen() {
  const router = useRouter();
  const { COLORS } = useTheme();
  const [families, setFamilies] = useState<FamilyWithStudents[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadMyFamilies = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const linkedFamilies = await listFamilies();
      const familiesWithStudents = await Promise.all(
        linkedFamilies.map(async (family) => ({
          family,
          students: await listFamilyStudents(family.id),
        })),
      );
      setFamilies(familiesWithStudents);
    } catch (loadError) {
      setError(getFamilyErrorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void loadMyFamilies();
    }, [loadMyFamilies]),
  );

  return (
    <Screen>
      <Header
        title="Mi familia"
        onBack={() => {
          if (router.canGoBack()) router.back();
          else router.replace('/(tabs)/profile');
        }}
      />
      <ScrollView
        contentContainerStyle={{
          padding: SPACING.md,
          paddingBottom: SPACING.xxl,
        }}
      >
        {loading ? (
          <ActivityIndicator
            color={COLORS.primary}
            style={{ marginTop: SPACING.xl }}
          />
        ) : error ? (
          <Container>
            <AppText
              style={{
                color: COLORS.danger,
                marginBottom: SPACING.md,
                textAlign: 'center',
              }}
            >
              {error}
            </AppText>
            <AppButton title="Reintentar" onPress={() => void loadMyFamilies()} />
          </Container>
        ) : families.length === 0 ? (
          <EmptyState title="Todavía no tenés una familia vinculada" />
        ) : (
          families.map(({ family, students }) => (
            <Card key={family.id}>
              <AppText style={{ fontSize: 18, fontWeight: '700' }}>
                Familia {family.id}
              </AppText>
              <AppText
                style={{
                  color: COLORS.textSecondary,
                  marginTop: SPACING.xs,
                  marginBottom: SPACING.md,
                }}
              >
                {family.status === 'active' ? 'Activa' : 'Archivada'}
              </AppText>

              <AppText style={{ fontWeight: '700', marginBottom: SPACING.sm }}>
                Alumnos
              </AppText>
              {students.length === 0 ? (
                <AppText style={{ color: COLORS.textSecondary }}>
                  Esta familia todavía no tiene alumnos registrados.
                </AppText>
              ) : (
                students.map((student) => (
                  <View
                    key={student.id}
                    style={{
                      borderTopWidth: 1,
                      borderTopColor: COLORS.border,
                      paddingVertical: SPACING.sm,
                    }}
                  >
                    <AppText>
                      {student.firstName} {student.lastName}
                    </AppText>
                    <AppText style={{ color: COLORS.textSecondary }}>
                      {student.status === 'active'
                        ? 'Activo'
                        : student.status === 'withdrawn'
                          ? 'Baja'
                          : 'Archivado'}
                    </AppText>
                  </View>
                ))
              )}
            </Card>
          ))
        )}
      </ScrollView>
    </Screen>
  );
}
