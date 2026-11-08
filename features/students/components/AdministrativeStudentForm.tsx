import { useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import { Timestamp } from 'firebase/firestore';

import AppButton from '../../../components/ui/AppButton';
import AppText from '../../../components/ui/AppText';
import Input from '../../../components/ui/Input';
import SelectModal from '../../../components/ui/SelectModal';
import { allPlayers, categories } from '../../categories/data';
import { getFamilyErrorMessage } from '../../families/utils/family-error';
import type { AdministrativeStudent, AdministrativeStudentStatus } from '../types/administrative-student.types';
import useTheme from '../../../hooks/useTheme';
import { SPACING } from '../../../theme';

export type AdministrativeStudentFormValues = {
  familyId: string;
  firstName: string;
  lastName: string;
  categoryId: string;
  status: AdministrativeStudentStatus;
  enrollmentDate: Timestamp;
  withdrawalDate: Timestamp | null;
  sportsPlayerId: string | null;
};

type Props = {
  familyId: string;
  initialStudent?: AdministrativeStudent;
  saving: boolean;
  onSubmit: (values: AdministrativeStudentFormValues) => Promise<void>;
};

function formatDate(value?: Timestamp): string {
  return value ? value.toDate().toISOString().slice(0, 10) : '';
}

function parseDate(value: string): Timestamp | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T12:00:00-03:00`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) return null;
  return Timestamp.fromDate(date);
}

export default function AdministrativeStudentForm({
  familyId,
  initialStudent,
  saving,
  onSubmit,
}: Props) {
  const { COLORS } = useTheme();
  const [firstName, setFirstName] = useState(initialStudent?.firstName ?? '');
  const [lastName, setLastName] = useState(initialStudent?.lastName ?? '');
  const [categoryId, setCategoryId] = useState(initialStudent?.categoryId ?? '');
  const [status, setStatus] = useState<AdministrativeStudentStatus>(
    initialStudent?.status ?? 'active',
  );
  const [enrollmentDate, setEnrollmentDate] = useState(
    formatDate(initialStudent?.enrollmentDate),
  );
  const [withdrawalDate, setWithdrawalDate] = useState(
    formatDate(initialStudent?.withdrawalDate),
  );
  const [sportsPlayerId, setSportsPlayerId] = useState(
    initialStudent?.sportsPlayerId ?? '',
  );
  const [playerPickerVisible, setPlayerPickerVisible] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setFirstName(initialStudent?.firstName ?? '');
    setLastName(initialStudent?.lastName ?? '');
    setCategoryId(initialStudent?.categoryId ?? '');
    setStatus(initialStudent?.status ?? 'active');
    setEnrollmentDate(formatDate(initialStudent?.enrollmentDate));
    setWithdrawalDate(formatDate(initialStudent?.withdrawalDate));
    setSportsPlayerId(initialStudent?.sportsPlayerId ?? '');
  }, [initialStudent]);

  const selectedPlayer = allPlayers.find((player) => player.id === sportsPlayerId);
  const playerOptions = allPlayers.map((player) => ({
    id: player.id,
    name: `${player.firstName} ${player.lastName} · ${
      categories.find((category) => category.id === player.categoryId)?.name ?? player.categoryId
    }`,
  }));

  async function handleSubmit() {
    setError(null);
    const cleanFirstName = firstName.trim();
    const cleanLastName = lastName.trim();
    const parsedEnrollmentDate = parseDate(enrollmentDate.trim());
    const parsedWithdrawalDate = withdrawalDate.trim()
      ? parseDate(withdrawalDate.trim())
      : null;

    if (!cleanFirstName || cleanFirstName.length > 100) {
      setError('Ingresá un nombre de hasta 100 caracteres.');
      return;
    }
    if (!cleanLastName || cleanLastName.length > 100) {
      setError('Ingresá un apellido de hasta 100 caracteres.');
      return;
    }
    if (!categories.some((category) => category.id === categoryId)) {
      setError('Seleccioná una categoría válida.');
      return;
    }
    if (!parsedEnrollmentDate) {
      setError('Ingresá una fecha de ingreso válida con formato AAAA-MM-DD.');
      return;
    }
    if (withdrawalDate.trim() && !parsedWithdrawalDate) {
      setError('Ingresá una fecha de egreso válida con formato AAAA-MM-DD.');
      return;
    }
    if (status === 'withdrawn' && !parsedWithdrawalDate) {
      setError('Para marcar el alumno como retirado, ingresá la fecha de egreso.');
      return;
    }
    if (parsedWithdrawalDate && parsedWithdrawalDate.toMillis() < parsedEnrollmentDate.toMillis()) {
      setError('La fecha de egreso no puede ser anterior a la fecha de ingreso.');
      return;
    }
    if (sportsPlayerId && !allPlayers.some((player) => player.id === sportsPlayerId)) {
      setError('El jugador deportivo seleccionado ya no está disponible.');
      return;
    }

    try {
      await onSubmit({
        familyId,
        firstName: cleanFirstName,
        lastName: cleanLastName,
        categoryId,
        status,
        enrollmentDate: parsedEnrollmentDate,
        withdrawalDate: parsedWithdrawalDate,
        sportsPlayerId: sportsPlayerId || null,
      });
    } catch (submitError) {
      setError(getFamilyErrorMessage(submitError));
    }
  }

  return (
    <View style={{ gap: SPACING.md }}>
      <Input label="Nombre *" value={firstName} onChangeText={setFirstName} />
      <Input label="Apellido *" value={lastName} onChangeText={setLastName} />

      <AppText style={{ fontWeight: '700' }}>Categoría *</AppText>
      <View style={{ gap: SPACING.sm }}>
        {categories.map((category) => {
          const selected = categoryId === category.id;
          return (
            <Pressable
              key={category.id}
              onPress={() => setCategoryId(category.id)}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
              style={{
                padding: SPACING.md,
                borderWidth: 1,
                borderRadius: 10,
                borderColor: selected ? COLORS.primary : COLORS.border,
                backgroundColor: selected ? COLORS.surfaceLight : COLORS.surface,
              }}
            >
              <AppText style={{ fontWeight: selected ? '700' : '400' }}>
                {category.name}
              </AppText>
            </Pressable>
          );
        })}
      </View>

      <AppText style={{ fontWeight: '700' }}>Estado</AppText>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm }}>
        {([
          ['active', 'Activo'],
          ['withdrawn', 'Retirado'],
          ['archived', 'Archivado'],
        ] as const).map(([value, label]) => {
          const selected = status === value;
          return (
            <Pressable
              key={value}
              onPress={() => setStatus(value)}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
              style={{
                padding: SPACING.sm,
                borderWidth: 1,
                borderRadius: 10,
                borderColor: selected ? COLORS.primary : COLORS.border,
                backgroundColor: selected ? COLORS.surfaceLight : COLORS.surface,
              }}
            >
              <AppText style={{ fontWeight: selected ? '700' : '400' }}>{label}</AppText>
            </Pressable>
          );
        })}
      </View>

      <Input
        label="Fecha de ingreso * (AAAA-MM-DD)"
        placeholder="2026-03-01"
        value={enrollmentDate}
        onChangeText={setEnrollmentDate}
      />
      <Input
        label="Fecha de egreso (AAAA-MM-DD)"
        placeholder="2026-12-15"
        value={withdrawalDate}
        onChangeText={setWithdrawalDate}
      />

      <AppText style={{ fontWeight: '700' }}>Jugador deportivo vinculado (opcional)</AppText>
      <AppButton
        title={selectedPlayer
          ? `${selectedPlayer.firstName} ${selectedPlayer.lastName} · Cambiar`
          : 'Seleccionar jugador existente'}
        onPress={() => setPlayerPickerVisible(true)}
        disabled={allPlayers.length === 0}
      />
      {sportsPlayerId ? (
        <AppButton
          title="Quitar vínculo deportivo"
          onPress={() => setSportsPlayerId('')}
        />
      ) : null}
      <AppText>
        Solo se puede vincular un jugador de las listas deportivas existentes. Esta ficha no modifica esos datos.
      </AppText>

      {error ? <AppText style={{ color: COLORS.danger }}>{error}</AppText> : null}
      <AppButton
        title={initialStudent ? 'Guardar cambios' : 'Crear ficha'}
        onPress={() => void handleSubmit()}
        loading={saving}
        disabled={saving}
      />

      <SelectModal
        visible={playerPickerVisible}
        title="Seleccionar jugador deportivo"
        items={playerOptions}
        onClose={() => setPlayerPickerVisible(false)}
        onSelect={(player) => setSportsPlayerId(player.id)}
      />
    </View>
  );
}
