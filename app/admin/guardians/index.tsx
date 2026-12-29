import { useCallback, useState } from 'react';
import { ActivityIndicator, ScrollView, View } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';

import AppButton from '../../../components/ui/AppButton';
import AppText from '../../../components/ui/AppText';
import Card from '../../../components/ui/Card';
import EmptyState from '../../../components/ui/EmptyState';
import Header from '../../../components/ui/Header';
import Screen from '../../../components/ui/Screen';
import useTheme from '../../../hooks/useTheme';
import { getFamilyErrorMessage } from '../../../features/families/utils/family-error';
import { listGuardianProfiles } from '../../../features/families/services/guardians.service';
import type { Guardian } from '../../../features/families/types/guardian.types';
import { SPACING } from '../../../theme';

function getStatusLabel(status: Guardian['status']): string {
  if (status === 'active') return 'Activo';
  if (status === 'inactive') return 'Inactivo';
  return 'Deshabilitado (registro anterior)';
}

export default function GuardiansScreen() {
  const router = useRouter();
  const { COLORS } = useTheme();
  const [guardians, setGuardians] = useState<Guardian[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadGuardians = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setGuardians(await listGuardianProfiles());
    } catch (loadError) {
      setError(getFamilyErrorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void loadGuardians();
    }, [loadGuardians]),
  );

  return (
    <Screen>
      <Header
        title="Responsables"
        onBack={() => {
          if (router.canGoBack()) router.back();
          else router.replace('/admin');
        }}
      />
      <ScrollView
        contentContainerStyle={{
          padding: SPACING.md,
          paddingBottom: SPACING.xxl,
        }}
      >
        <AppButton
          title="Registrar responsable"
          onPress={() => router.push('/admin/guardians/new')}
        />
        <AppText style={{ color: COLORS.textSecondary, marginVertical: SPACING.md }}>
          Los responsables registrados son perfiles administrativos independientes de las cuentas de acceso.
        </AppText>
        {loading ? (
          <ActivityIndicator color={COLORS.primary} style={{ marginTop: SPACING.xl }} />
        ) : error ? (
          <View style={{ gap: SPACING.md }}>
            <AppText style={{ color: COLORS.danger }}>{error}</AppText>
            <AppButton title="Reintentar" onPress={() => void loadGuardians()} />
          </View>
        ) : guardians.length === 0 ? (
          <EmptyState title="Todavía no hay responsables registrados." />
        ) : guardians.map((guardian) => (
          <Card key={guardian.id}>
            <View style={{ gap: SPACING.sm }}>
              <AppText style={{ fontSize: 18, fontWeight: '700' }}>
                {[guardian.firstName, guardian.lastName].filter(Boolean).join(' ') || 'Perfil anterior sin nombre'}
              </AppText>
              <AppText
                style={{
                  color: guardian.status === 'active' ? COLORS.success : COLORS.textSecondary,
                  fontWeight: '700',
                }}
              >
                Estado: {getStatusLabel(guardian.status)}
              </AppText>
              {guardian.phone ? <AppText>Teléfono: {guardian.phone}</AppText> : null}
              {guardian.email ? <AppText>Email: {guardian.email}</AppText> : null}
              <AppText>ID: {guardian.id}</AppText>
              <AppButton
                title="Consultar y administrar cuenta"
                onPress={() => router.push(`/admin/guardians/${encodeURIComponent(guardian.id)}`)}
              />
            </View>
          </Card>
        ))}
      </ScrollView>
    </Screen>
  );
}
