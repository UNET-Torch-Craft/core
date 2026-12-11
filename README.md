# IW Feria Offline

Implementación del **Reto B Senior — Sistema para la feria de la IW** para Hello World Cup 2026.


## Experiencia guiada por la exploración de mercado

La exploración en la feria mostró que muchos emprendimientos **sí logran cobrar**, pero el registro se rompe cuando llega la presión de venta: memoria, papel, mensajes, conteo posterior o herramientas separadas.

Por eso la experiencia prioriza:

1. **Tocar lo vendido.**
2. **Elegir cómo pagaron y dónde quedó el dinero.**
3. **Cobrar y seguir atendiendo.**
4. Al final, obtener un **cierre del día** con ventas, destinos del dinero, medios de pago, productos más vendidos e inventario restante.

La promesa de producto es: **Tú vendes. El sistema recuerda lo demás.**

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
3. Registrar una venta y mostrar que, además del método, queda guardado **dónde cayó el dinero**.
4. Mostrar el vuelto mixto y registrar un pago móvil; repetir la misma referencia para mostrar el bloqueo.
5. Pulsar **Simular corte** (o cortar la red real) y registrar una venta: queda en cola.
6. Pulsar **Volver online** (o restaurar la red): la venta se sincroniza una sola vez.
7. Entrar como **Organizador** y mostrar el **cierre del día**: total, destino del dinero, método, productos más vendidos, reporte por stand e inventario restante.

## Cómo resuelve el giro

La dificultad real no es solo “guardar offline”; es evitar duplicar ventas y evitar sobreventa concurrente.

Antes de quedar offline, cada terminal obtiene **cupos de stock reservados**. Esas unidades no pueden ser reservadas por otra laptop. La venta consume primero el cupo local y, al reconectar, el servidor acepta cada venta por un ID idempotente. Reintentar la misma cola no duplica la venta.

Esto permite demostrar explícitamente:

- sin internet se sigue vendiendo;
- al volver, no se pierden ventas;
- reintentos no duplican;
- la última unidad solo puede pertenecer al cupo offline de un terminal.

## Experimento CalKit

La vista de emprendedor incluye **Probar CalKit**, una prueba de concepto calculator-first accesible en `/calkit.html`.

La PoC permite calcular como de costumbre, **registrar + continuar**, descartar una cuenta, ver el total/cantidad del día y anular el último registro sin borrar evidencia. El ledger se guarda localmente y la página queda en el shell offline del PWA.

**Límite intencional:** un registro CalKit es una captura operacional, no una venta confirmada ni un pago. No descuenta inventario, no entra a la cola de sincronización y no altera los reportes canónicos. El objetivo es probar si capturar desde un gesto familiar produce feedback y registros útiles antes de enriquecerlos con producto/pago.

## Colaboración

La rúbrica exige commits de los 3 integrantes desde sus propias cuentas. Antes del corte, cada integrante debe realizar al menos un cambio real y verificable; por ejemplo:

- integrante 1: UX/textos o estilos;
- integrante 2: datos de productos/stands y guion de demo;
- integrante 3: prueba adicional o mejora de reporte.

No reescriban la autoría de otra persona: cada commit debe salir de su propia cuenta.
