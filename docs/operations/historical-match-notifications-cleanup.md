# Limpieza futura de notificaciones históricas de Partidos

Este procedimiento es una preparación. No se ejecutó y no forma parte de la app cliente. Requiere una autorización posterior y acceso administrativo confiable a Firestore.

## Alcance

Solo documentos cuyo `type` sea `match` y cuya ruta sea exactamente `users/{uid}/notifications/{notificationId}`. No borrar otras notificaciones ni documentos de otras colecciones llamados `notifications`.

## Procedimiento de revisión

1. Acordar una ventana de mantenimiento y confirmar que no haya productores administrativos escribiendo notificaciones durante la limpieza. Las reglas del cliente ya deben impedir nuevas notificaciones `match`.
2. Usar un entorno administrativo confiable y fijar explícitamente el proyecto `futbolguemes`; abortar si el proyecto efectivo no coincide. No usar credenciales de la app Expo ni el proyecto predeterminado implícito.
3. Hacer una consulta de solo lectura con Firebase Admin SDK sobre el collection group `notifications` filtrando `type == 'match'`.
4. Antes de cualquier borrado, validar que cada referencia tenga exactamente la ruta `users/{uid}/notifications/{notificationId}`. Si aparece cualquier otra forma de ruta, detenerse y reportarla.
5. Informar el total y el desglose por usuario sin imprimir el contenido de los documentos. Guardar la lista de rutas coincidentes para revisión y pedir aprobación explícita del recuento.
6. Si la política de retención lo requiere, realizar y verificar una exportación de respaldo antes de borrar. No asumir que la eliminación es reversible.
7. Tras la aprobación, borrar únicamente las referencias revisadas en lotes de hasta 450 documentos. Reconsultar entre lotes; no reutilizar una lista antigua si cambió el conjunto.
8. Consultar nuevamente `type == 'match'`, aplicar la misma validación de ruta y confirmar que el recuento restante sea cero. Si no es cero, detenerse y reconciliar el resultado antes de reintentar.

## Condiciones de parada

- El proyecto activo no es exactamente `futbolguemes`.
- No se puede establecer la identidad administrativa o hay otro escritor activo.
- La consulta no puede completar el recuento, aparecen rutas fuera del alcance o el recuento cambia entre revisión y ejecución.
- Hay errores parciales o el resultado final es incierto. En esos casos, no repetir a ciegas: volver a consultar y reconciliar manualmente.
