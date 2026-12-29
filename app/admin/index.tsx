import { useEffect, useState } from 'react';
import { ActivityIndicator, ScrollView, View } from 'react-native';

import {
  Redirect,
  useRouter,
} from 'expo-router';

import AppButton
from '../../components/ui/AppButton';

import AppText
from '../../components/ui/AppText';

import Card
from '../../components/ui/Card';

import Header
from '../../components/ui/Header';

import Screen
from '../../components/ui/Screen';

import {
  useUserStore,
} from '../../store/useUserStore';

import {
  resolveMyAccess,
} from '../../features/access/services/resolved-access.service';

import {
  getFamilyErrorMessage,
} from '../../features/families/utils/family-error';

import {
  SPACING,
} from '../../theme';

export default function AdministrationDashboardScreen() {
  const router = useRouter();
  const user = useUserStore((state) => state.user);
  const [access, setAccess] = useState<{
    uid: string;
    canManageFamilies: boolean;
    canManageFamilyGuardians: boolean;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!user) return undefined;
    let active = true;
    setAccess(null);
    setError(null);
    void resolveMyAccess()
      .then((resolved) => {
        if (active) {
          setAccess({
            uid: user.id,
            canManageFamilies: resolved.canManageFamilies,
            canManageFamilyGuardians: resolved.canManageFamilyGuardians,
          });
        }
      })
      .catch((resolutionError: unknown) => {
        if (active) setError(getFamilyErrorMessage(resolutionError));
      });
    return () => {
      active = false;
    };
  }, [attempt, user]);

  if (!user) return <Redirect href="/login" />;
  const currentAccess = access?.uid === user.id ? access : null;

  return (
    <Screen>
      <Header
        title="Administración"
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
        {error ? (
          <Card>
            <View style={{ gap: SPACING.md }}>
              <AppText>{error}</AppText>
              <AppButton
                title="Reintentar"
                onPress={() => setAttempt((value) => value + 1)}
              />
            </View>
          </Card>
        ) : !currentAccess ? (
          <View style={{ alignItems: 'center', gap: SPACING.md, padding: SPACING.xl }}>
            <ActivityIndicator />
            <AppText>Verificando permisos administrativos...</AppText>
          </View>
        ) : !currentAccess.canManageFamilies && !currentAccess.canManageFamilyGuardians ? (
          <Card>
            <AppText>No tenés acceso al panel de administración.</AppText>
          </Card>
        ) : (
          <>
            <AppText
              style={{
                fontSize: 24,
                fontWeight: '700',
                marginBottom: SPACING.lg,
              }}
            >
              Administración
            </AppText>

            {currentAccess.canManageFamilies ? (
              <ModuleCard
                title="Familias"
                description="Gestionar las familias registradas."
                onPress={() => router.push('/admin/families')}
              />
            ) : null}
            {currentAccess.canManageFamilyGuardians ? (
              <ModuleCard
                title="Responsables"
                description="Consultar perfiles y administrar invitaciones."
                onPress={() => router.push('/admin/guardians')}
              />
            ) : null}
          </>
        )}
      </ScrollView>
    </Screen>
  );
}

type ModuleCardProps = {
  title: string;
  description: string;
  onPress?: () => void;
  disabled?: boolean;
};

function ModuleCard({
  title,
  description,
  onPress,
  disabled = false,
}: ModuleCardProps) {
  return (
    <Card>
      <View style={{ gap: SPACING.sm }}>
        <AppText style={{ fontSize: 18, fontWeight: '700' }}>
          {title}
        </AppText>
        <AppText>{description}</AppText>
        <AppButton
          title={disabled ? 'Próximamente' : 'Abrir'}
          onPress={onPress}
          disabled={disabled}
        />
      </View>
    </Card>
  );
}
