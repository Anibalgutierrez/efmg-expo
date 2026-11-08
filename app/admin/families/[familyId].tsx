import {
  useCallback,
  useMemo,
  useState,
} from 'react';

import {
  ActivityIndicator,
  Alert,
  Platform,
  ScrollView,
  View,
} from 'react-native';

import {
  useFocusEffect,
  useLocalSearchParams,
  useRouter,
} from 'expo-router';

import {
  collection,
  getDocs,
  Timestamp,
} from 'firebase/firestore';

import {
  db,
} from '../../../firebase/config';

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
  RADIUS,
  SPACING,
} from '../../../theme';

import {
  getFamily,
  updateFamilyStatus,
} from '../../../features/families/services/families.service';

import {
  listAdministrativeStudentsByFamily,
} from '../../../features/students/services/administrative-students.service';

import {
  getGuardianProfile,
  listFamilyGuardianLinks,
} from '../../../features/families/services/guardians.service';

import {
  calculateFamilyFee,
  type FamilyFeeCalculation,
} from '../../../features/treasury/utils/calculate-family-fee';

import FamilyLedgerSection
from '../../../features/treasury/components/FamilyLedgerSection';

import {
  useFamilyLedger,
} from '../../../features/treasury/hooks/useFamilyLedger';

import {
  getFamilyErrorMessage,
} from '../../../features/families/utils/family-error';

import {
  categories,
} from '../../../features/categories/data/categories';

import type {
  Family,
} from '../../../features/families/types/family.types';

import type {
  AdministrativeStudent,
} from '../../../features/students/types/administrative-student.types';

import type {
  FamilyGuardianLink,
} from '../../../features/families/types/family-guardian-link.types';

import type {
  Guardian,
} from '../../../features/families/types/guardian.types';

import type {
  FeeScheduleDefinition,
} from '../../../features/treasury/types/fee-schedule.types';

function formatTimestamp(value: Family['createdAt']): string {
  return value.toDate().toLocaleString();
}

function getCategoryName(categoryId: string): string {
  const match = categories.find((c) => c.id === categoryId);
  return match ? match.name : categoryId;
}

function getStudentStatusLabel(status: AdministrativeStudent['status']): string {
  if (status === 'active') return 'Activo';
  if (status === 'withdrawn') return 'Retirado';
  return 'Archivado';
}

export default function FamilyDetailsScreen() {
  const router = useRouter();
  const { familyId } = useLocalSearchParams<{ familyId: string }>();
  const { COLORS } = useTheme();

  const [family, setFamily] = useState<Family | null>(null);
  const [students, setStudents] = useState<AdministrativeStudent[]>([]);
  const [studentsError, setStudentsError] = useState<string | null>(null);

  const [guardianLinks, setGuardianLinks] = useState<FamilyGuardianLink[]>([]);
  const [guardiansError, setGuardiansError] = useState<string | null>(null);
  const [guardiansMap, setGuardiansMap] = useState<Record<string, Guardian>>({});

  const [feeCalculation, setFeeCalculation] = useState<FamilyFeeCalculation | null>(null);
  const [feeScheduleStatus, setFeeScheduleStatus] = useState<
    'loading' | 'loaded' | 'none' | 'error'
  >('loading');

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ledger = useFamilyLedger(familyId);

  const loadFamilyData = useCallback(async () => {
    setLoading(true);
    setError(null);
    setStudentsError(null);
    setGuardiansError(null);
    setFeeScheduleStatus('loading');

    try {
      const loadedFamily = await getFamily(familyId);
      if (!loadedFamily) {
        setError('No se encontró la familia solicitada.');
        setFamily(null);
        setStudents([]);
        setGuardianLinks([]);
        setGuardiansMap({});
        return;
      }
      setFamily(loadedFamily);

      // 1. Carga aislada de alumnos
      let loadedStudents: AdministrativeStudent[] = [];
      try {
        loadedStudents = await listAdministrativeStudentsByFamily(familyId);
        setStudents(loadedStudents);
        setStudentsError(null);
      } catch (stErr) {
        setStudentsError(getFamilyErrorMessage(stErr));
      }

      // 2. Carga aislada de responsables y tutores vinculados
      let loadedLinks: FamilyGuardianLink[] = [];
      let linksFailed = false;
      try {
        loadedLinks = await listFamilyGuardianLinks(familyId);
        setGuardianLinks(loadedLinks);
        setGuardiansError(null);
      } catch (gErr) {
        linksFailed = true;
        setGuardiansError(getFamilyErrorMessage(gErr));
      }

      // Consulta optimizada: solo perfiles de los tutores vinculados a esta familia
      if (!linksFailed) {
        const profileMap: Record<string, Guardian> = {};
        await Promise.all(
          loadedLinks.map(async (link) => {
            try {
              const profile = await getGuardianProfile(link.guardianId);
              if (profile) {
                profileMap[link.guardianId] = profile;
              }
            } catch {
              // Se ignoran errores de lectura de perfiles individuales para no bloquear el listado
            }
          }),
        );
        setGuardiansMap(profileMap);
      }

      // 3. Consulta de esquemas reales para cálculo de arancel proyectado (solo si alumnos cargaron bien)
      try {
        const feeSnap = await getDocs(collection(db, 'feeSchedules'));
        if (!feeSnap.empty) {
          const schedules = feeSnap.docs.map((docSnap) => ({
            id: docSnap.id,
            ...(docSnap.data() as Omit<FeeScheduleDefinition, 'id'>),
          }));

          const activeCount = loadedStudents.filter((s) => s.status === 'active').length;
          const calc = calculateFamilyFee(activeCount, schedules, Timestamp.now());
          setFeeCalculation(calc);
          setFeeScheduleStatus('loaded');
        } else {
          setFeeCalculation(null);
          setFeeScheduleStatus('none');
        }
      } catch {
        setFeeCalculation(null);
        setFeeScheduleStatus('error');
      }
    } catch (loadError) {
      setError(getFamilyErrorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, [familyId]);

  useFocusEffect(
    useCallback(() => {
      void loadFamilyData();
    }, [loadFamilyData]),
  );

  const activeStudentsCount = useMemo(
    () => students.filter((s) => s.status === 'active').length,
    [students],
  );

  const withdrawnStudentsCount = useMemo(
    () => students.filter((s) => s.status === 'withdrawn').length,
    [students],
  );

  const primaryPayerLink = useMemo(
    () => guardianLinks.find((link) => link.isPrimaryPayer && link.status === 'active'),
    [guardianLinks],
  );

  const primaryPayerGuardian = primaryPayerLink
    ? guardiansMap[primaryPayerLink.guardianId] ?? null
    : null;

  const isArchived = family?.status === 'archived';
  const isLegacyArchived = isArchived && !family?.archivedAt;

  async function executeStatusChange(nextStatus: 'active' | 'archived') {
    if (!family || saving) return;
    setSaving(true);
    setError(null);

    try {
      await updateFamilyStatus(family.id, nextStatus);
      setFamily({ ...family, status: nextStatus });
    } catch (statusError) {
      setError(getFamilyErrorMessage(statusError));
    } finally {
      setSaving(false);
    }
  }

  function handleArchivePrompt() {
    const confirmationMessage = activeStudentsCount > 0
      ? `Esta familia tiene ${activeStudentsCount} alumno(s) activo(s). Al archivarla, no se podrán agregar más alumnos ni nuevos responsables.`
      : '¿Estás seguro de que querés archivar esta familia?';

    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined' && window.confirm(confirmationMessage)) {
        void executeStatusChange('archived');
      }
    } else {
      Alert.alert('Archivar familia', confirmationMessage, [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Archivar',
          style: 'destructive',
          onPress: () => void executeStatusChange('archived'),
        },
      ]);
    }
  }

  function handleReactivatePrompt() {
    if (isLegacyArchived) return;

    const confirmationMessage = '¿Confirmás que querés reactivar esta familia? Podrás volver a gestionar sus alumnos y responsables.';

    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined' && window.confirm(confirmationMessage)) {
        void executeStatusChange('active');
      }
    } else {
      Alert.alert('Reactivar familia', confirmationMessage, [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Reactivar',
          onPress: () => void executeStatusChange('active'),
        },
      ]);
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
          <ActivityIndicator color={COLORS.primary} style={{ marginTop: SPACING.xl }} />
        ) : family ? (
          <>
            {/* 1. ESTADO Y RESUMEN GENERAL DE LA FAMILIA */}
            <Card>
              <View style={{ gap: SPACING.sm }}>
                <View
                  style={{
                    flexDirection: 'row',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: SPACING.xs,
                  }}
                >
                  <AppText style={{ fontWeight: '700', fontSize: 16 }}>
                    ID: {family.id}
                  </AppText>
                  <View
                    style={{
                      paddingHorizontal: SPACING.sm,
                      paddingVertical: 2,
                      borderRadius: RADIUS.sm,
                      backgroundColor: isArchived
                        ? `${COLORS.danger}20`
                        : `${COLORS.success}20`,
                      borderWidth: 1,
                      borderColor: isArchived
                        ? COLORS.danger
                        : COLORS.success,
                    }}
                  >
                    <AppText
                      style={{
                        color: isArchived ? COLORS.danger : COLORS.success,
                        fontWeight: '700',
                        fontSize: 12,
                      }}
                    >
                      {isArchived ? 'ARCHIVADA' : 'ACTIVA'}
                    </AppText>
                  </View>
                </View>

                <AppText style={{ color: COLORS.textSecondary, fontSize: 13 }}>
                  Alta: {formatTimestamp(family.createdAt)} · Actualizado: {formatTimestamp(family.updatedAt)}
                </AppText>

                {isArchived ? (
                  <View
                    style={{
                      backgroundColor: COLORS.surfaceLight,
                      padding: SPACING.sm,
                      borderRadius: RADIUS.sm,
                      marginTop: SPACING.xs,
                      gap: 4,
                    }}
                  >
                    <AppText style={{ color: COLORS.textSecondary, fontSize: 13 }}>
                      Esta familia está archivada. Toda su información permanece visible en modo consulta, pero no se pueden agregar nuevos alumnos ni responsables.
                    </AppText>
                    {isLegacyArchived ? (
                      <AppText style={{ color: COLORS.danger, fontSize: 12, fontWeight: '700', marginTop: 2 }}>
                        Registro histórico archivado: esta familia no posee fecha de baja registrada (archivedAt). No admite reactivación automática y requiere revisión administrativa.
                      </AppText>
                    ) : null}
                  </View>
                ) : null}

                <View style={{ marginTop: SPACING.sm }}>
                  {isArchived ? (
                    <AppButton
                      title={
                        isLegacyArchived
                          ? 'Reactivación no disponible (registro histórico)'
                          : 'Reactivar familia'
                      }
                      onPress={isLegacyArchived ? undefined : handleReactivatePrompt}
                      loading={saving}
                      disabled={saving || isLegacyArchived}
                    />
                  ) : (
                    <AppButton
                      title="Archivar familia"
                      onPress={handleArchivePrompt}
                      loading={saving}
                      disabled={saving}
                    />
                  )}
                </View>
              </View>
            </Card>

            {/* 2. ALUMNOS VINCULADOS */}
            <View style={{ marginTop: SPACING.sm, marginBottom: SPACING.xs }}>
              <AppText
                style={{
                  fontSize: 18,
                  fontWeight: '700',
                }}
              >
                Alumnos {studentsError ? '' : `(${students.length})`}
              </AppText>
              {!studentsError ? (
                <AppText style={{ color: COLORS.textSecondary, fontSize: 13, marginTop: 2 }}>
                  {activeStudentsCount} activo(s) · {withdrawnStudentsCount} retirado(s)
                </AppText>
              ) : null}
            </View>

            <Card>
              <View style={{ gap: SPACING.sm }}>
                {studentsError ? (
                  <View style={{ gap: SPACING.xs }}>
                    <AppText style={{ color: COLORS.danger, fontWeight: '700' }}>
                      No se pudo cargar la lista de alumnos
                    </AppText>
                    <AppText style={{ color: COLORS.textSecondary, fontSize: 13 }}>
                      {studentsError}
                    </AppText>
                    <AppButton
                      title="Reintentar carga de alumnos"
                      onPress={() => void loadFamilyData()}
                    />
                  </View>
                ) : students.length === 0 ? (
                  <AppText style={{ color: COLORS.textSecondary }}>
                    Esta familia todavía no tiene alumnos registrados.
                  </AppText>
                ) : (
                  students.map((student) => {
                    const studentActive = student.status === 'active';
                    return (
                      <View
                        key={student.id}
                        style={{
                          backgroundColor: COLORS.surfaceLight,
                          padding: SPACING.sm,
                          borderRadius: RADIUS.sm,
                          gap: 4,
                        }}
                      >
                        <View
                          style={{
                            flexDirection: 'row',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                          }}
                        >
                          <AppText style={{ fontWeight: '700', fontSize: 15 }}>
                            {student.firstName} {student.lastName}
                          </AppText>
                          <AppText
                            style={{
                              fontSize: 12,
                              fontWeight: '700',
                              color: studentActive
                                ? COLORS.success
                                : COLORS.textSecondary,
                            }}
                          >
                            {getStudentStatusLabel(student.status)}
                          </AppText>
                        </View>
                        <AppText style={{ color: COLORS.textSecondary, fontSize: 13 }}>
                          {getCategoryName(student.categoryId)}
                        </AppText>
                      </View>
                    );
                  })
                )}

                {!studentsError ? (
                  <View style={{ gap: SPACING.xs, marginTop: SPACING.xs }}>
                    {!isArchived ? (
                      <AppButton
                        title="Agregar alumno"
                        onPress={() => router.push(`/admin/families/${family.id}/students/new`)}
                      />
                    ) : null}
                    <AppButton
                      title={students.length > 0 ? 'Gestionar alumnos' : 'Ver módulo de alumnos'}
                      onPress={() => router.push(`/admin/families/${family.id}/students`)}
                    />
                  </View>
                ) : null}
              </View>
            </Card>

            {/* 3. RESPONSABLES Y PAGADOR PRINCIPAL */}
            <View style={{ marginTop: SPACING.sm, marginBottom: SPACING.xs }}>
              <AppText
                style={{
                  fontSize: 18,
                  fontWeight: '700',
                }}
              >
                Responsables y Cobranzas
              </AppText>
              <AppText style={{ color: COLORS.textSecondary, fontSize: 13, marginTop: 2 }}>
                Identificación del pagador y vínculos familiares registrados
              </AppText>
            </View>

            {guardiansError ? (
              <Card>
                <View style={{ gap: SPACING.xs }}>
                  <AppText style={{ color: COLORS.danger, fontWeight: '700' }}>
                    No se pudieron cargar los responsables vinculados
                  </AppText>
                  <AppText style={{ color: COLORS.textSecondary, fontSize: 13 }}>
                    {guardiansError}
                  </AppText>
                  <AppButton
                    title="Reintentar carga de responsables"
                    onPress={() => void loadFamilyData()}
                  />
                </View>
              </Card>
            ) : (
              <>
                {/* 3A. BLOQUE DESTACADO: PAGADOR PRINCIPAL */}
                <Card>
                  <View style={{ gap: SPACING.xs }}>
                    <View
                      style={{
                        flexDirection: 'row',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        marginBottom: 4,
                      }}
                    >
                      <View
                        style={{
                          paddingHorizontal: SPACING.sm,
                          paddingVertical: 2,
                          borderRadius: RADIUS.sm,
                          backgroundColor: `${COLORS.primary}25`,
                          borderWidth: 1,
                          borderColor: COLORS.primary,
                        }}
                      >
                        <AppText
                          style={{
                            color: COLORS.primary,
                            fontWeight: '700',
                            fontSize: 11,
                            letterSpacing: 0.5,
                          }}
                        >
                          PAGADOR PRINCIPAL
                        </AppText>
                      </View>
                      <AppText style={{ color: COLORS.textSecondary, fontSize: 11 }}>
                        Exclusivo cobranzas
                      </AppText>
                    </View>

                    {primaryPayerLink ? (
                      <View style={{ gap: 2 }}>
                        <AppText style={{ fontWeight: '700', fontSize: 16 }}>
                          {primaryPayerGuardian
                            ? [primaryPayerGuardian.firstName, primaryPayerGuardian.lastName]
                                .filter(Boolean)
                                .join(' ') || 'Responsable sin nombre'
                            : `ID: ${primaryPayerLink.guardianId}`}
                        </AppText>
                        <AppText style={{ color: COLORS.textSecondary, fontSize: 13 }}>
                          Relación: {primaryPayerLink.relationship}
                        </AppText>
                        {primaryPayerGuardian?.phone ? (
                          <AppText style={{ fontSize: 13 }}>
                            Teléfono: {primaryPayerGuardian.phone}
                          </AppText>
                        ) : null}
                        {primaryPayerGuardian?.email ? (
                          <AppText style={{ fontSize: 13 }}>
                            Email: {primaryPayerGuardian.email}
                          </AppText>
                        ) : null}
                      </View>
                    ) : (
                      <AppText style={{ color: COLORS.textSecondary, fontSize: 13 }}>
                        No hay un pagador principal designado para esta familia. Podés asignarlo en la gestión de responsables.
                      </AppText>
                    )}
                  </View>
                </Card>

                {/* 3B. LISTADO DE RESPONSABLES FAMILIARES */}
                <Card>
                  <View style={{ gap: SPACING.sm }}>
                    <AppText style={{ fontWeight: '700', fontSize: 14 }}>
                      Vínculos familiares registrados ({guardianLinks.length})
                    </AppText>

                    {guardianLinks.length === 0 ? (
                      <AppText style={{ color: COLORS.textSecondary }}>
                        No hay responsables vinculados a esta familia.
                      </AppText>
                    ) : (
                      guardianLinks.map((link) => {
                        const profile = guardiansMap[link.guardianId];
                        const isPayer = Boolean(link.isPrimaryPayer);
                        const linkActive = link.status === 'active';

                        return (
                          <View
                            key={link.guardianId}
                            style={{
                              backgroundColor: COLORS.surfaceLight,
                              padding: SPACING.sm,
                              borderRadius: RADIUS.sm,
                              gap: 2,
                            }}
                          >
                            <View
                              style={{
                                flexDirection: 'row',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                              }}
                            >
                              <AppText style={{ fontWeight: '700', fontSize: 14 }}>
                                {profile
                                  ? [profile.firstName, profile.lastName].filter(Boolean).join(' ') ||
                                    'Sin nombre registrado'
                                  : link.guardianId}
                              </AppText>
                              <AppText
                                style={{
                                  fontSize: 12,
                                  fontWeight: '700',
                                  color: linkActive
                                    ? COLORS.success
                                    : COLORS.textSecondary,
                                }}
                              >
                                {linkActive ? 'Activo' : 'Revocado'}
                              </AppText>
                            </View>
                            <AppText style={{ color: COLORS.textSecondary, fontSize: 13 }}>
                              Relación: {link.relationship} {isPayer ? '· (Pagador actual)' : ''}
                            </AppText>
                            {profile?.phone ? (
                              <AppText style={{ color: COLORS.textSecondary, fontSize: 12 }}>
                                Tel: {profile.phone}
                              </AppText>
                            ) : null}
                          </View>
                        );
                      })
                    )}

                    <View style={{ marginTop: SPACING.xs }}>
                      <AppButton
                        title={isArchived ? 'Consultar responsables' : 'Gestionar responsables'}
                        onPress={() => router.push(`/admin/families/${family.id}/guardians`)}
                      />
                    </View>
                  </View>
                </Card>
              </>
            )}

            {/* 4. CUENTA CORRIENTE & ARANCEL PROYECTADO */}
            <View style={{ marginTop: SPACING.sm, marginBottom: SPACING.xs }}>
              <AppText
                style={{
                  fontSize: 18,
                  fontWeight: '700',
                }}
              >
                Arancel Proyectado
              </AppText>
            </View>

            <Card>
              <View style={{ gap: SPACING.sm }}>
                {feeScheduleStatus === 'loading' ? (
                  <ActivityIndicator color={COLORS.primary} />
                ) : feeScheduleStatus === 'loaded' && feeCalculation ? (
                  activeStudentsCount === 0 ? (
                    <View style={{ gap: 4 }}>
                      <AppText style={{ fontWeight: '700', fontSize: 15 }}>
                        $ 0 / mes
                      </AppText>
                      <AppText style={{ color: COLORS.textSecondary, fontSize: 13 }}>
                        La familia no posee alumnos con ficha activa. Sin arancel proyectado.
                      </AppText>
                    </View>
                  ) : (
                    <View style={{ gap: 4 }}>
                      <AppText
                        style={{
                          fontSize: 22,
                          fontWeight: '700',
                          color: COLORS.primary,
                        }}
                      >
                        $ {(feeCalculation.amountCents / 100).toLocaleString('es-AR')}
                        <AppText style={{ fontSize: 14, color: COLORS.textSecondary }}> / mes</AppText>
                      </AppText>
                      <AppText style={{ color: COLORS.textSecondary, fontSize: 13 }}>
                        Estimado para {activeStudentsCount} alumno(s) activo(s) según escala vigente ({feeCalculation.schedule.id}).
                      </AppText>
                    </View>
                  )
                ) : feeScheduleStatus === 'none' ? (
                  <AppText style={{ color: COLORS.textSecondary, fontSize: 13 }}>
                    No hay esquemas arancelarios vigentes registrados en el sistema.
                  </AppText>
                ) : (
                  <AppText style={{ color: COLORS.textSecondary, fontSize: 13 }}>
                    No se pudo consultar el esquema arancelario para este período.
                  </AppText>
                )}

                <View
                  style={{
                    backgroundColor: COLORS.surfaceLight,
                    padding: SPACING.sm,
                    borderRadius: RADIUS.sm,
                    marginTop: SPACING.xs,
                  }}
                >
                  <AppText style={{ color: COLORS.textSecondary, fontSize: 12 }}>
                    Las reversiones se registran desde los movimientos de pago de la cuenta corriente.
                  </AppText>
                </View>
              </View>
            </Card>

            <FamilyLedgerSection ledger={ledger} familyId={family.id} active={family.status === 'active'} />
          </>
        ) : null}

        {error ? (
          <AppText style={{ color: COLORS.danger, marginTop: SPACING.md }}>
            {error}
          </AppText>
        ) : null}

        {!loading && error && !family ? (
          <AppButton
            title="Reintentar"
            onPress={() => void loadFamilyData()}
          />
        ) : null}
      </ScrollView>
    </Screen>
  );
}
