import { useCallback, useState } from 'react';
import { ActivityIndicator, ScrollView, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';

import AppButton from '../../../../../components/ui/AppButton';
import AppText from '../../../../../components/ui/AppText';
import Card from '../../../../../components/ui/Card';
import Header from '../../../../../components/ui/Header';
import Input from '../../../../../components/ui/Input';
import Screen from '../../../../../components/ui/Screen';
import useTheme from '../../../../../hooks/useTheme';
import { getFamily } from '../../../../../features/families/services/families.service';
import {
  createFamilyGuardianLinkIdempotencyKey,
  createFamilyGuardianLink,
  getFamilyGuardianLink,
  listGuardianProfiles,
  listFamilyGuardianLinks,
  revokeFamilyGuardianLink,
  updateFamilyGuardianLink,
} from '../../../../../features/families/services/guardians.service';
import { getFamilyErrorMessage } from '../../../../../features/families/utils/family-error';
import type { Family } from '../../../../../features/families/types/family.types';
import type { FamilyGuardianLink } from '../../../../../features/families/types/family-guardian-link.types';
import type { Guardian } from '../../../../../features/families/types/guardian.types';
import { RADIUS, SPACING } from '../../../../../theme';

type GuardianLinkRecord = {
  link: FamilyGuardianLink;
  guardian: Guardian | null;
};

export default function FamilyGuardiansScreen() {
  const router = useRouter();
  const { familyId } = useLocalSearchParams<{ familyId: string }>();
  const { COLORS } = useTheme();
  const [family, setFamily] = useState<Family | null>(null);
  const [records, setRecords] = useState<GuardianLinkRecord[]>([]);
  const [guardians, setGuardians] = useState<Guardian[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [guardianSearch, setGuardianSearch] = useState('');
  const [selectedGuardianId, setSelectedGuardianId] = useState<string | null>(null);
  const [newRelationship, setNewRelationship] = useState('');
  const [creatingLink, setCreatingLink] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createLinkIdempotencyKey, setCreateLinkIdempotencyKey] = useState(
    createFamilyGuardianLinkIdempotencyKey,
  );

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const loadedFamily = await getFamily(familyId);
      if (!loadedFamily) {
        setFamily(null);
        setRecords([]);
        setError('No se encontró la familia solicitada.');
        return;
      }
      setFamily(loadedFamily);
      const [links, guardiansList] = await Promise.all([
        listFamilyGuardianLinks(loadedFamily.id),
        listGuardianProfiles(),
      ]);
      setGuardians(guardiansList);
      const guardiansById = new Map(guardiansList.map((guardian) => [guardian.id, guardian]));
      const loadedRecords = links.map((link) => ({
        link,
        guardian: guardiansById.get(link.guardianId) ?? null,
      }));
      setRecords(loadedRecords);
    } catch (loadError) {
      setError(getFamilyErrorMessage(loadError));
    } finally {
      setLoading(false);
      setRetrying(false);
    }
  }, [familyId]);

  useFocusEffect(
    useCallback(() => {
      void loadData();
    }, [loadData]),
  );

  async function handleRetry() {
    setRetrying(true);
    await loadData();
  }

  function updateRecord(updatedLink: FamilyGuardianLink) {
    setRecords((current) => current.map((record) => (
      record.link.guardianId === updatedLink.guardianId
        ? { ...record, link: updatedLink }
        : record
    )));
  }

  const linkedGuardianIds = new Set(records.map((record) => record.link.guardianId));
  const normalizedSearch = guardianSearch.trim().toLocaleLowerCase();
  const availableGuardians = guardians.filter((guardian) => {
    if (guardian.status !== 'active' || linkedGuardianIds.has(guardian.id)) return false;
    if (!normalizedSearch) return true;
    const searchText = [
      guardian.firstName,
      guardian.lastName,
      guardian.phone,
      guardian.email,
    ].filter(Boolean).join(' ').toLocaleLowerCase();
    return searchText.includes(normalizedSearch);
  });

  async function handleCreateLink() {
    if (!family || family.status !== 'active' || !selectedGuardianId || creatingLink) return;
    if (!newRelationship.trim() || newRelationship.trim().length > 80) {
      setCreateError('La relación es obligatoria y no puede superar los 80 caracteres.');
      return;
    }
    setCreatingLink(true);
    setCreateError(null);
    try {
      await createFamilyGuardianLink({
        familyId: family.id,
        guardianId: selectedGuardianId,
        relationship: newRelationship.trim(),
      }, createLinkIdempotencyKey);
      setSelectedGuardianId(null);
      setNewRelationship('');
      setGuardianSearch('');
      setCreateLinkIdempotencyKey(createFamilyGuardianLinkIdempotencyKey());
      await loadData();
    } catch (createError) {
      setCreateError(getFamilyErrorMessage(createError));
    } finally {
      setCreatingLink(false);
    }
  }

  const isFamilyActive = family?.status === 'active';

  return (
    <Screen>
      <Header
        title="Responsables de la familia"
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
              Familia: {family.id} · {isFamilyActive ? 'Activa' : 'Archivada'}
            </AppText>

            {isFamilyActive ? (
              <Card>
                <View style={{ gap: SPACING.md }}>
                  <AppText>
                    Seleccioná una ficha administrativa existente. El ID del perfil no representa una cuenta ni concede acceso a la aplicación.
                  </AppText>
                  <AppButton
                    title="Registrar responsable nuevo"
                    onPress={() => router.push(
                      `/admin/guardians/new?familyId=${encodeURIComponent(family.id)}`,
                    )}
                  />
                  <Input
                    label="Buscar responsable"
                    placeholder="Nombre, apellido, teléfono o email"
                    value={guardianSearch}
                    onChangeText={(value) => {
                      setGuardianSearch(value);
                      setSelectedGuardianId(null);
                      setCreateError(null);
                    }}
                  />
                  {selectedGuardianId ? (
                    <AppText style={{ fontWeight: '700' }}>
                      Seleccionado: {guardians.find((guardian) => guardian.id === selectedGuardianId)?.firstName}{' '}
                      {guardians.find((guardian) => guardian.id === selectedGuardianId)?.lastName}
                    </AppText>
                  ) : null}
                  {availableGuardians.length === 0 ? (
                    <AppText>
                      {guardians.some((guardian) => guardian.status === 'active' && !linkedGuardianIds.has(guardian.id))
                        ? 'No hay responsables activos que coincidan con la búsqueda.'
                        : 'No hay otros responsables activos disponibles para vincular.'}
                    </AppText>
                  ) : availableGuardians.slice(0, 20).map((guardian) => (
                    <AppButton
                      key={guardian.id}
                      title={`${guardian.firstName ?? 'Sin nombre'} ${guardian.lastName ?? ''}${guardian.phone ? ` · ${guardian.phone}` : ''}${guardian.email ? ` · ${guardian.email}` : ''}`}
                      onPress={() => {
                        setSelectedGuardianId(guardian.id);
                        setCreateError(null);
                      }}
                      disabled={creatingLink}
                    />
                  ))}
                  {availableGuardians.length > 20 ? (
                    <AppText>Mostrando 20 resultados. Escribí más para filtrar.</AppText>
                  ) : null}
                  {selectedGuardianId ? (
                    <>
                      <Input
                        label="Relación con la familia (máximo 80 caracteres)"
                        placeholder="Ej.: madre, padre, tutor"
                        value={newRelationship}
                        onChangeText={setNewRelationship}
                      />
                      {createError ? (
                        <AppText style={{ color: COLORS.danger }}>{createError}</AppText>
                      ) : null}
                      <AppButton
                        title="Vincular responsable"
                        onPress={() => void handleCreateLink()}
                        loading={creatingLink}
                        disabled={creatingLink}
                      />
                    </>
                  ) : null}
                </View>
              </Card>
            ) : (
              <Card>
                <View style={{ gap: SPACING.xs }}>
                  <AppText style={{ fontWeight: '700', color: COLORS.textSecondary }}>
                    Familia archivada · Modo consulta
                  </AppText>
                  <AppText style={{ color: COLORS.textSecondary, fontSize: 13 }}>
                    Esta familia está archivada. La información de los responsables permanece visible exclusivamente en modo consulta. No se pueden dar de alta nuevos vínculos, modificar relaciones ni revocar vínculos existentes.
                  </AppText>
                </View>
              </Card>
            )}

            {records.length === 0 ? (
              <Card>
                <AppText>Esta familia todavía no tiene vínculos con responsables.</AppText>
              </Card>
            ) : records.map((record) => (
              <GuardianLinkCard
                key={record.link.guardianId}
                record={record}
                familyActive={isFamilyActive}
                onUpdated={updateRecord}
              />
            ))}
          </>
        ) : null}
        {error ? (
          <AppText style={{ color: COLORS.danger, marginTop: SPACING.md }}>{error}</AppText>
        ) : null}
        {!loading && error ? (
          <AppButton
            title="Reintentar"
            onPress={() => void handleRetry()}
            loading={retrying}
            disabled={retrying}
          />
        ) : null}
      </ScrollView>
    </Screen>
  );
}

function GuardianLinkCard({
  record,
  familyActive,
  onUpdated,
}: {
  record: GuardianLinkRecord;
  familyActive: boolean;
  onUpdated: (link: FamilyGuardianLink) => void;
}) {
  const router = useRouter();
  const { COLORS } = useTheme();
  const [relationship, setRelationship] = useState(record.link.relationship);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  async function handleSaveRelationship() {
    if (!familyActive) return;
    if (!relationship.trim() || relationship.trim().length > 80) {
      setError('La relación es obligatoria y no puede superar los 80 caracteres.');
      return;
    }
    setSaving(true);
    setError(null);
    setSuccess(null);
    try {
      await updateFamilyGuardianLink(record.link.familyId, record.link.guardianId, {
        relationship: relationship.trim(),
      });
      const updatedLink = await getFamilyGuardianLink(
        record.link.familyId,
        record.link.guardianId,
      );
      if (!updatedLink) {
        throw new Error('No se pudo volver a consultar el vínculo actualizado.');
      }
      onUpdated(updatedLink);
      setRelationship(updatedLink.relationship);
      setSuccess('Relación actualizada.');
    } catch (updateError) {
      setError(getFamilyErrorMessage(updateError));
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleStatus() {
    if (!familyActive) return;
    const isActive = record.link.status === 'active';
    if (!isActive && (!familyActive || record.guardian?.status !== 'active')) {
      setError('Para reactivar el vínculo, la familia y el perfil del responsable deben estar activos.');
      return;
    }
    setSaving(true);
    setError(null);
    setSuccess(null);
    try {
      if (isActive) {
        await revokeFamilyGuardianLink(record.link.familyId, record.link.guardianId);
      } else {
        await updateFamilyGuardianLink(record.link.familyId, record.link.guardianId, {
          status: 'active',
        });
      }
      const updatedLink = await getFamilyGuardianLink(
        record.link.familyId,
        record.link.guardianId,
      );
      if (!updatedLink) {
        throw new Error('No se pudo volver a consultar el estado actualizado del vínculo.');
      }
      onUpdated(updatedLink);
      setSuccess(isActive ? 'Vínculo revocado.' : 'Vínculo reactivado.');
    } catch (statusError) {
      setError(getFamilyErrorMessage(statusError));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <View style={{ gap: SPACING.md }}>
        <AppText style={{ fontSize: 18, fontWeight: '700' }}>
          {record.guardian?.firstName || record.guardian?.lastName
            ? `${record.guardian.firstName ?? ''} ${record.guardian.lastName ?? ''}`.trim()
            : 'Responsable sin nombre disponible'}
        </AppText>
        {record.guardian?.phone ? <AppText>Teléfono: {record.guardian.phone}</AppText> : null}
        {record.guardian?.email ? <AppText>Email: {record.guardian.email}</AppText> : null}
        <AppText>ID del perfil: {record.link.guardianId}</AppText>
        <AppButton
          title="Administrar cuenta"
          onPress={() => router.push(
            `/admin/guardians/${encodeURIComponent(record.link.guardianId)}?familyId=${encodeURIComponent(record.link.familyId)}`,
          )}
        />
        <AppText>
          Perfil: {record.guardian
            ? record.guardian.status === 'active'
              ? 'Activo'
              : record.guardian.status === 'inactive' ? 'Inactivo' : 'Deshabilitado (anterior)'
            : 'No disponible'}
        </AppText>
        <AppText>
          Vínculo familiar: {record.link.status === 'active' ? 'Activo' : 'Revocado'}
        </AppText>
        <AppText>Relación actual: {record.link.relationship}</AppText>
        <AppText>Vínculo creado: {record.link.createdAt.toDate().toLocaleString()}</AppText>

        {familyActive ? (
          <>
            <Input
              label="Relación con la familia (máximo 80 caracteres)"
              value={relationship}
              onChangeText={setRelationship}
            />
            <AppButton
              title="Guardar relación"
              onPress={() => void handleSaveRelationship()}
              loading={saving}
              disabled={saving || relationship.trim() === record.link.relationship}
            />
            <AppButton
              title={record.link.status === 'active' ? 'Revocar vínculo' : 'Reactivar vínculo'}
              onPress={() => void handleToggleStatus()}
              loading={saving}
              disabled={
                saving
                || (
                  record.link.status === 'revoked'
                  && (!familyActive || record.guardian?.status !== 'active')
                )
              }
            />
          </>
        ) : (
          <View
            style={{
              backgroundColor: COLORS.surfaceLight,
              padding: SPACING.sm,
              borderRadius: RADIUS.sm,
              marginTop: SPACING.xs,
            }}
          >
            <AppText style={{ color: COLORS.textSecondary, fontSize: 13 }}>
              Familia archivada · Vínculo en modo consulta (modificaciones y revocaciones deshabilitadas).
            </AppText>
          </View>
        )}

        {record.link.status === 'revoked' && record.guardian?.status === 'disabled' ? (
          <AppText>
            No se puede reactivar mientras el perfil del responsable esté deshabilitado.
          </AppText>
        ) : null}
        {error ? <AppText style={{ color: COLORS.danger }}>{error}</AppText> : null}
        {success ? <AppText style={{ color: COLORS.success }}>{success}</AppText> : null}
      </View>
    </Card>
  );
}
