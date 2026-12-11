# IW Feria Offline

Implementación del **Reto B Senior — Sistema para la feria de la IW** para Hello World Cup 2026.

## Qué demuestra

- Roles de **organizador** y **emprendedor**.
- Catálogo e inventario: el cupo vendible baja inmediatamente al registrar una venta.
- Precios en USD y Bs con **tasa del día editable**.
- Pago en efectivo, pago móvil y divisas.
- **Vuelto mixto** sugerido en USD + Bs.
- Reporte diario por stand y reporte general.
- Detección local y central de referencias de pago móvil repetidas.
- PWA que sigue abriendo y vendiendo sin internet.
- Cola de ventas con IDs únicos y sincronización idempotente al volver la conexión.
- Reserva de stock por terminal para impedir que dos dispositivos vendan la misma última unidad offline.
- Vista pública de catálogo por `/?catalog=stand-a` o `/?catalog=stand-b`, lista para ser enlazada desde un QR.

## Ejecutar

Requiere Node.js 20+ y no instala dependencias.

```bash
npm start
```

Abrir `http://localhost:3000`.

Pruebas:

```bash
npm test
```

## Demo de 3 minutos

1. Entrar como **Emprendedor** y elegir un stand.
2. Pulsar **Preparar stock offline**. Esto reserva hasta 2 unidades por producto para ese terminal.
3. Registrar una venta en efectivo o divisas y mostrar el vuelto mixto.
4. Registrar un pago móvil con una referencia; repetir la misma referencia para mostrar el bloqueo.
5. Pulsar **Simular corte** (o cortar la red real) y registrar una venta: queda en cola.
6. Pulsar **Volver online** (o restaurar la red): la venta se sincroniza una sola vez.
7. Entrar como **Organizador** y mostrar el reporte por stand, general, tasa del día e inventario restante.

## Cómo resuelve el giro

La dificultad real no es solo “guardar offline”; es evitar duplicar ventas y evitar sobreventa concurrente.

Antes de quedar offline, cada terminal obtiene **cupos de stock reservados**. Esas unidades no pueden ser reservadas por otra laptop. La venta consume primero el cupo local y, al reconectar, el servidor acepta cada venta por un ID idempotente. Reintentar la misma cola no duplica la venta.

Esto permite demostrar explícitamente:

- sin internet se sigue vendiendo;
- al volver, no se pierden ventas;
- reintentos no duplican;
- la última unidad solo puede pertenecer al cupo offline de un terminal.

## Colaboración

La rúbrica exige commits de los 3 integrantes desde sus propias cuentas. Antes del corte, cada integrante debe realizar al menos un cambio real y verificable; por ejemplo:

- integrante 1: UX/textos o estilos;
- integrante 2: datos de productos/stands y guion de demo;
- integrante 3: prueba adicional o mejora de reporte.

No reescriban la autoría de otra persona: cada commit debe salir de su propia cuenta.
