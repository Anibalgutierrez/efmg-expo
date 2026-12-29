# EFMG 2.0 — Arquitectura técnica

Estado: arquitectura inicial
Base funcional: EFMG 2.0 — Alcance funcional del MVP, versión 1.0, 14/11/2026.

## 1. Principios

- Aplicación nueva, sin reproducir la estructura funcional de EFMG Social.
- Reutilizar componentes técnicos y lógica de dominio solamente después de validarlos.
- Seguridad aplicada en servidor y reglas de Firebase; la interfaz nunca es la autoridad.
- Separación entre identidad, autorización, vínculos y permisos.
- Lenguaje y operaciones simples para familias y administración.
- Desarrollo y validación primero con emuladores.
- No migrar, borrar ni modificar datos reales sin un plan aprobado.

## 2. Plataforma

- Expo + React Native + TypeScript.
- Expo Router para navegación.
- Firebase Authentication para identidad.
- Cloud Firestore para datos.
- Cloud Functions para operaciones sensibles y reglas de negocio.
- Firebase Storage para imágenes y archivos.
- Firebase Emulator Suite para desarrollo y pruebas.

## 3. Organización de la aplicación

- app/: rutas y composición de pantallas.
- src/features/: módulos funcionales independientes.
- src/core/: configuración, sesión, autorización y utilidades compartidas.
- src/shared/: componentes visuales y elementos reutilizables.
- functions/src/: operaciones de servidor y reglas de dominio.
- tests/: pruebas unitarias, de integración y de emuladores.

La interfaz no ejecutará escrituras sensibles directamente en Firestore.

## 4. Identidad y acceso

1. Firebase Authentication identifica a la persona.
2. Una cuenta autenticada no obtiene acceso al club automáticamente.
3. Administración habilita la cuenta y verifica su identidad.
4. Administración crea y mantiene los vínculos entre adultos y familias.
5. El servidor verifica el estado de la cuenta, los vínculos y los permisos antes de permitir operaciones.
6. Las reglas de Firestore y Storage limitan también las lecturas directas.
7. Revocar un acceso debe tener efecto sin depender únicamente de cerrar sesión.

No se utilizará el rol del perfil visual como mecanismo de autorización.

## 5. Dominios funcionales

- Identidad y acceso.
- Familias y responsables.
- Alumnos e inscripciones.
- Fichas deportivas.
- Tesorería.
- Feed y publicaciones.
- Comunicaciones y notificaciones.
- Asistencia.
- Administración y permisos.

Cada dominio tendrá responsabilidades y contratos definidos. Se evitarán dependencias circulares.

## 6. Operaciones de servidor

Cloud Functions será la frontera para operaciones que requieran autorización, validaciones de negocio, auditoría o consistencia entre documentos.

El cliente podrá realizar lecturas expresamente autorizadas y actualizaciones limitadas de datos personales permitidos por el alcance funcional.

## 7. Tesorería

Se conservará el dominio financiero existente únicamente cuando sus contratos y comportamiento coincidan con las reglas funcionales aprobadas.

No se habilitará la generación ordinaria de cuotas hasta integrar y validar completamente el nuevo modelo económico y la cobertura histórica.

Pagos originales, reversiones, correcciones y movimientos auditados conservarán su trazabilidad.

## 8. Pruebas y seguridad

- Pruebas unitarias de dominio.
- Pruebas de permisos y reglas de Firestore/Storage.
- Pruebas de Cloud Functions.
- Pruebas integrales con emuladores.
- Verificación de accesos permitidos y denegados.
- Ninguna prueba de desarrollo debe escribir en producción.

## 9. Orden de construcción

1. Fundamentos, sesión, autorización y permisos.
2. Familias, responsables y alumnos.
3. Fichas deportivas.
4. Tesorería integrada.
5. Feed, publicaciones y moderación.
6. Comunicaciones y notificaciones.
7. Entrenadores y asistencia.
8. Pruebas integrales y preparación de puesta en marcha.

## 10. Protección del sistema anterior

La aplicación anterior y sus datos no se eliminarán como parte de la construcción.

La reutilización, migración o retiro de cada componente se decidirá después de verificarlo. Los cambios reales de Firebase requerirán un plan independiente y autorización expresa.
