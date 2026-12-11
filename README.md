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

Requiere Node.js 20.12+ y un MongoDB local. Única dependencia: el driver `mongodb`.

```bash
npm install
cp .env.example .env     # opcional: los valores por defecto ya apuntan al Mongo local
docker start lisamarah-mongo
npm start
```

Abrir `http://localhost:3000`.

### Base de datos

- Configuración en `core/.env` (ignorado por git; plantilla en `.env.example`): `MONGODB_URI` (por defecto `mongodb://127.0.0.1:27018`, el Mongo de Docker sin autenticación) y `MONGODB_DB` (`torch_craft`). El contenedor aloja bases de otros proyectos: este usa solo la suya.
- Colecciones: `rates`, `users`, `sessions` (caducan solas), `stands`, `products`, `stockOrders`, `reservations`, `sales`. Índices únicos respaldan el correo y la referencia de pago móvil repetida.
- El dominio sigue siendo puro sobre un estado en memoria; `db.js` lo carga al arrancar y guarda solo los documentos que cambian tras cada operación. Está pensado para **un solo proceso** (la demo en una laptop): no sirve para varias instancias a la vez.
- Al primer arranque con la base vacía se cargan los datos de ejemplo. Si Mongo falla al guardar, la API responde 503 y lo pendiente se reintenta solo.
- La tasa del día se carga al arrancar y cada 10 min si falta la de hoy, desde DolarApi Venezuela (BCV). El organizador puede traerla de nuevo o fijarla a mano; sin API rige la última guardada.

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

La vista de emprendedor incluye **⌨ Probar CalKit**, una superficie calculator-first aislada del POS canónico.

CalKit permite calcular, registrar rápidamente un monto, descartar una cuenta y anular el último registro mediante un evento compensatorio. Su ledger vive solo en el dispositivo y funciona dentro del shell offline.

**Límite intencional:** un registro de CalKit no es una venta confirmada ni un pago. No descuenta inventario, no entra a la cola de sincronización y no altera el cierre del día. El experimento prueba si un gesto familiar de calculadora reduce todavía más la fricción de captura.

## Colaboración

La rúbrica exige commits de los 3 integrantes desde sus propias cuentas. Antes del corte, cada integrante debe realizar al menos un cambio real y verificable; por ejemplo:

- integrante 1: UX/textos o estilos;
- integrante 2: datos de productos/stands y guion de demo;
- integrante 3: prueba adicional o mejora de reporte.

No reescriban la autoría de otra persona: cada commit debe salir de su propia cuenta.
