import {
  ScrollView,
  View,
} from 'react-native';

import {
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
  SPACING,
} from '../../theme';

export default function AdministrationDashboardScreen() {
  const router = useRouter();
  const user = useUserStore((state) => state.user);
  const canAccessAdministration = user?.role === 'admin';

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
        {!canAccessAdministration ? (
          <Card>
            <AppText>
              No tenés acceso al panel de administración.
            </AppText>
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

            <ModuleCard
              title="Familias"
              description="Gestionar las familias registradas."
              onPress={() => router.push('/admin/families')}
            />

            <ModuleCard
              title="Alumnos"
              description="Módulo futuro."
              disabled
            />

            <ModuleCard
              title="Responsables"
              description="Consultar y registrar responsables."
              onPress={() => router.push('/admin/guardians')}
            />

            <ModuleCard
              title="Tesorería"
              description="Módulo futuro."
              disabled
            />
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
