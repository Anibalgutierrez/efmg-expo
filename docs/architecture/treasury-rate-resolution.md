# EFMG 2.0 — Contratos puros de tarifas y descuento familiar fijo

## Alcance de tarifas

Este contrato resuelve las tarifas de los alumnos que el llamador ya determinó como cobrables para un período. No consulta Firestore, no determina elegibilidad, no aplica descuentos y no crea cargos.

## Entradas de tarifas

- `familyId` y período en formato `YYYY-MM`.
- Lista explícita de alumnos cobrables, cada uno con `studentId` y `categoryId`.
- Versiones generales, por categoría e individuales disponibles para resolver el período.
- Cada versión contiene `id`, `effectivePeriod`, `revision`, `amountCents`, `currency`, `reason`, `changedBy` y `changedAt`. La única moneda admitida es `ARS`; los importes son enteros positivos en centavos.

La función no busca alumnos ni agrega otros alumnos de la familia. Solo calcula los IDs recibidos. Rechaza IDs repetidos, metadatos inválidos, revisiones o importes inválidos y monedas distintas de ARS.

## Resolución de tarifas

Para cada alumno, se toma la última versión cuya `effectivePeriod` no sea posterior al período pedido, en este orden:

1. Tarifa individual del alumno.
2. Tarifa de su `categoryId`.
3. Tarifa general.

Las versiones futuras nunca se aplican. El resultado por alumno devuelve `source`, `versionId`, `effectivePeriod`, `revision`, importe, moneda y categoría. Si algún alumno no tiene tarifa aplicable, el resultado familiar queda `blocked` y contiene los alumnos sin tarifa; no devuelve un subtotal parcial.

Si la lista de alumnos cobrables está vacía, el resultado tiene subtotal cero y lista vacía. Esto no ordena crear un cargo de importe cero.

## Resultado familiar de tarifas

Cuando todas las tarifas se resuelven, `resolveFamilyTariffSubtotal()` devuelve los importes por alumno y su suma en `subtotalCents`. Se comprueba que la suma siga siendo un entero seguro. Descuentos, snapshots persistidos, elegibilidad, permisos y escritura de cargos pertenecen a etapas posteriores.

## Descuento familiar fijo

El dominio puro de descuento recibe el subtotal ya resuelto y una lista de versiones de descuento de una única familia. Acepta importes fijos enteros positivos en centavos ARS. No admite porcentajes ni exenciones.

Cada versión contiene `id`, `familyId`, `effectivePeriod`, `revision`, `amountCents`, `currency: 'ARS'`, `changedBy` y `changedAt`. Los IDs y revisiones deben ser únicos en el conjunto de versiones recibido; la familia, los períodos, la moneda, los importes y los metadatos de auditoría se validan antes de seleccionar. Para el período solicitado se elige la versión con la última vigencia que no sea futura. Si varias versiones tienen la misma vigencia, se elige la revisión mayor.

Si no hay una versión vigente, el descuento es cero y el subtotal queda intacto. Esta ausencia no representa una exención y no requiere crear una versión de descuento cero.

El descuento se resta después de calcular el subtotal de todos los alumnos cobrables recibidos por el dominio de tarifas. Si el descuento es igual o mayor al subtotal, el resultado queda `blocked`, conserva la trazabilidad de la versión y no contiene un importe neto. Se requiere intervención administrativa explícita; el dominio no crea una exención ni calcula un cargo en ese caso.

El resultado de un descuento configurado conserva ID de versión, período efectivo, revisión, importe y responsable del cambio. Los valores devueltos son datos de cálculo en memoria; este contrato no escribe cargos ni altera snapshots históricos.

## Persistencia

Las versiones de entrada son contratos puros en memoria. Esta etapa no cambia los documentos existentes, las callables de escritura ni las reglas de Firestore. La persistencia y la inclusión de moneda en los escritores se resolverán durante la integración autorizada del modelo. Los contratos históricos de `FamilyDiscount` y los cargos existentes permanecen sin cambios.
