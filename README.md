# Koi Leads API

Backend independiente de Koi Leads, con Node.js 24 y TypeScript. Este repositorio contiene únicamente la API, sus contratos, pruebas y migraciones; el frontend React/Vite se publica por separado y consume la API por HTTP.

## Implementado

- Autenticación con Supabase y autorización por membresía del espacio, conservando RLS del usuario.
- Bases de leads con nombre, edición, búsqueda y paginación.
- Edición de contactos, tabla global, pipeline, etiquetas, responsables, próximas acciones, notas e historial.
- Duplicación de campañas como borradores y avance automático a Contactado tras un envío aceptado.
- Importación CSV/XLSX: vista previa, preparación guardada, edición, selección, deduplicación y confirmación transaccional e idempotente. Límite de 5.000 filas y 10 MiB.
- Estado de la conexión Evolution desde el servidor, con clave privada, timeout y errores sanitizados.

- Campañas de texto, selección, variables, vista previa y arranque idempotente.
- Cola PostgreSQL, worker independiente, horarios/límites persistentes y pausa/reanudación/cancelación.
- Webhooks autenticados, entrega/lectura, bajas y recuperación conservadora de envíos inciertos.
- Conversaciones individuales de WhatsApp en vivo, con historial, texto y archivos mediante el worker. [Guía de operación](docs/gestion-whatsapp.md#conversaciones).

Para activar el worker y el webhook en Dokploy: **[guía de despliegue de campañas](docs/despliegue-campanas.md)**. El código no habilita envíos por sí solo; `KOI_SEND_ENABLED` comienza en `false`. `src/import-worker.ts` sigue siendo exclusivo del análisis de archivos; el nuevo proceso de campañas es `src/worker.ts`.

La agenda diaria corre en ese mismo worker y también empieza apagada. Para enviarla hay que poner `KOI_DAILY_AGENDA_ENABLED=true` y, en Configuración de la app, activarla con el número de WhatsApp del dueño. El mensaje sale solo a ese número, más un push al usuario que guardó el ajuste. `KOI_OWNER_WHATSAPP` puede fijar el mismo número; si no coincide con el de Configuración, no se envía nada.

Para llevar Inbox Zernio al servidor, ver **[configuración y estado de producción](docs/inbox-produccion.md)**: explica los accesos existentes, API, worker, frontend y verificaciones pendientes.

La ampliación multimedia de Inbox incorpora adjuntos, notas de voz y reacciones. Las tres migraciones ya están aplicadas en Supabase Koi. Para publicar la API y el worker y validar cada canal, consultar la [guía de Inbox multimedia](docs/inbox-multimedia.md).

## Estadísticas de canales

El panel de anuncios a WhatsApp vincula la inversión con las consultas recibidas en el inbox oficial. El panel de Instagram consulta las métricas de la cuenta profesional para el período elegido. Las conexiones, cobertura y verificaciones se describen en [Estadísticas de WhatsApp e Instagram](docs/estadisticas-canales.md).

## Desarrollo

Requiere Node.js 24.14.0 y npm.

```sh
npm ci
cp .env.example .env
# Completar .env localmente.
npm run dev
```

```sh
npm run verify
```

Las pruebas usan datos sintéticos y PostgreSQL embebido (PGlite); no requieren credenciales remotas. `src/contracts` contiene el contrato de importaciones y de estado Evolution. No hay imports hacia carpetas externas al repositorio. Cambios futuros del contrato HTTP deben coordinarse con el frontend.

## Estructura y mantenimiento

- `src/index.ts`: entrada HTTP; conecta CRM, importaciones, campañas, conversaciones, Inbox y estadísticas. Al arrancar aplica las migraciones pendientes.
- `src/schema-migrations.ts`: registro en `public.koi_schema_migrations`, bloqueo de asesoría y línea de base del historial ya aplicado a mano.
- `src/worker-entry.ts`: entrada Docker de campañas o chats según `KOI_WORKER_KIND`; los comandos npm también permiten iniciar cada worker directamente.
- `src/inbox/ingest-worker.ts` y `src/inbox/worker-health.ts`: proceso y comprobación de salud de Inbox.
- `src/import-worker.ts`: análisis de archivos en un hilo iniciado por el servicio de importaciones.
- `scripts`: aprovisionamiento de los roles y credenciales de los workers; se usan en las guías de operación.
- `test`: pruebas, fixtures y servidor sintético usado por los recorridos del frontend. `test/helpers/inbox-reply-window.ts` contrasta la política SQL; no forma parte de la imagen productiva.
- `supabase/migrations`, `supabase/bootstrap.sql` y `certs`: historial necesario para reconstruir y probar la base, alta inicial de administrador y certificado de conexión.

La revisión del 21/11/2026 no encontró módulos de ejecución desconectados de estas entradas. Se trasladó la referencia de la ventana de respuesta a las pruebas y se retiró la primera versión del informe de chats, reemplazada por la v2. Las guías de despliegue y el historial de migraciones se conservan. Las verificaciones fechadas de este README describen entregas históricas.

## Configuración

Copiar `.env.example` y completar los valores en el entorno del servidor. No subir `.env` a GitHub.

| Variable | Valor o propósito |
| --- | --- |
| `PORT` | `3001` |
| `KOI_APP_ORIGIN` | `https://leads.koistudio.com.ar` en producción |
| `KOI_SUPABASE_URL` | URL del proyecto Koi aprobado, indicada en `.env.example` |
| `KOI_SUPABASE_PUBLISHABLE_KEY` | Clave publishable de Supabase; no service role |
| `EVOLUTION_PUBLIC_URL` | Origen HTTPS de Evolution, sin barra final |
| `EVOLUTION_API_KEY` | Clave existente de Evolution, solo en el servidor |
| `EVOLUTION_INSTANCE_NAME` | Nombre exacto de la instancia conectada |
| `KOI_EVOLUTION_WORKSPACE_ID` | UUID del espacio Koi, distinto de la referencia de Supabase |
| `KOI_MIGRATION_DATABASE_URL` | Conexión directa o Session Pooler (puerto 5432) con permiso para crear tablas. La API la usa al arrancar. No es el Transaction Pooler (6543) ni un login de Inbox. `KOI_ADMIN_DATABASE_URL` vale igual |
| `META_ACCESS_TOKEN` | Solo en el worker de ingreso. Completa el nombre real del anuncio. Si falta, el worker sigue sin llamar a Meta |

Las cuatro variables de Evolution se completan juntas. Si todas están vacías, la API funciona y devuelve `not_configured`; una configuración parcial impide el arranque. La API verifica cada token con Supabase y nunca usa una clave `service_role` para saltar RLS.

Para escuchar archivos recibidos en el chat local con la base del estudio, configurá `KOI_RELAY_CHAT_MEDIA=true` en la API. La descarga se hace desde la API de Koi con la sesión del usuario. Esta opción solo se admite con un origen local.

## Despliegue desde GitHub en Dokploy

1. Crear o abrir la Application `koi-api`.
2. Source: **GitHub**, repositorio **koiwebstudio00-cmd/koi-leads-api**, rama **main**, Build Path **/**.
3. Build Type: **Dockerfile**. Docker File: **Dockerfile**. Docker Context Path: **.**. Sin build stage.
4. Cargar las variables de producción de la tabla anterior en **Environment**. Las credenciales son variables de ejecución, no argumentos de build.
5. Domain: **api-leads.koistudio.com.ar**, path **/**, puerto interno **3001**, HTTPS/Let's Encrypt. El DNS debe apuntar al VPS.
6. Deploy y comprobar `https://api-leads.koistudio.com.ar/health`.

La imagen no contiene archivos `.env`, tests ni código del frontend. Sí incluye `supabase/migrations`. Corre como usuario `node`. Al arrancar, `koi-api` aplica sola las migraciones que todavía no están en `public.koi_schema_migrations`.

En el repositorio del frontend configurar antes del build:

```env
VITE_KOI_API_URL=https://api-leads.koistudio.com.ar/api
```

El frontend también necesita su URL y clave publishable de Supabase. Nunca debe recibir la clave Evolution.

## Base de datos

Al arrancar, la API toma un advisory lock de Postgres para que otra réplica o el worker de ingreso no migren al mismo tiempo. Cada archivo pendiente corre en su propia transacción. Si uno falla, esa transacción se revierte, el error queda en el log y la API igual empieza a escuchar: un archivo mal formado no tira el servicio.

La primera vez el historial viejo no se vuelve a ejecutar. Esas migraciones ya se aplicaron a mano y no tienen registro. Si existe `public.koi_lead_ad_origins`, el arranque marca como aplicadas todas las versiones hasta `20261215120000_lead_ad_attribution.sql` inclusive, sin ejecutarlas, y después aplica solo las más nuevas (por ejemplo `20261215143000_lead_ad_account_link.sql`). Si esa tabla no existe, aplica `20261215120000_lead_ad_attribution.sql` y luego las posteriores.

Hace falta `KOI_MIGRATION_DATABASE_URL` en el servicio `koi-api` de Dokploy: la misma conexión directa o Session Pooler que `KOI_ADMIN_DATABASE_URL`, puerto 5432, con un rol que pueda crear tablas. Los logins `koi_inbox_gateway` y `koi_inbox_ingest` no pueden. El Transaction Pooler (6543) tampoco sirve para el lock. La imagen ya define `KOI_DATABASE_CA_FILE`. Si la variable no está, la API arranca y deja `schema_migrations_skipped` en el log. Podés repetir la misma variable en el worker de ingreso; si no está ahí, migra igual la API.

El worker de ingreso completa los nombres de anuncios que todavía son solo el titular, usando `META_ACCESS_TOKEN`. Sin ese token no llama a Meta y el ingreso de mensajes sigue. No hace falta ejecutar `scripts/backfill-ad-names.ts` en el despliegue.

`supabase/bootstrap.sql` es una plantilla para asignar un administrador existente en Auth; no cambia contraseñas ni envía invitaciones.

La migración `koi_retire_legacy_access` cerró el acceso por API de las tablas del proyecto anterior, conservando sus datos. Las migraciones posteriores se agregan como archivos nuevos. El arranque de la API las aplica; no hace falta correrlas a mano.

## Verificación operativa y rollback

- `/health` confirma el proceso, no la conexión con Supabase o Evolution.
- `/api/workspace` y `/api/integrations/evolution/status` requieren `Authorization: Bearer <sesión Supabase>`.
- Las operaciones protegidas sin sesión deben responder 401.
- Validar login, una importación y estado de WhatsApp con la app antes de considerar completa la conexión productiva.
- Registrar el SHA de cada despliegue. Para revertir código, redesplegar el último commit que haya funcionado desde Dokploy. No borrar datos ni revertir migraciones automáticamente.

El servicio no está desplegado por el solo hecho de publicar este repositorio.

## Validación de esta separación — 2026-11-05

- `npm ci`: instalación reproducible; auditoría sin vulnerabilidades reportadas.
- `npm run verify`: tipos correctos y 29 tests aprobados, incluyendo migraciones reales en PGlite, aislamiento por espacio e importación de 5.000 filas.
- `docker build -t koi-leads-api:standalone .`: imagen construida desde la raíz de este repositorio.
- Contenedor con red externa deshabilitada y configuración sintética: health 200, endpoint protegido 401, análisis CSV en worker y usuario no root.
- Contratos HTTP sin cambios respecto del frontend existente. Sin dependencias de carpetas externas.

Estas comprobaciones no constituyen una prueba productiva contra Evolution ni envían mensajes.

## Contactos y campañas — 6/11/2026

La migración koi_contact_editing_cold_outreach está aplicada en Supabase. El consentimiento es un dato histórico opcional: no excluye contactos de la vista previa, del inicio ni del worker. Se mantienen las bajas explícitas y la validación de variables del mensaje.

PATCH /api/leads/:id permite editar nombre, teléfono, empresa, email y origen. Normaliza el teléfono, rechaza duplicados y exige revision para detectar ediciones concurrentes. RLS limita la escritura a miembros del espacio y los grants solo permiten editar esos cinco campos. Una edición se refleja en todas las bases; las campañas iniciadas conservan su snapshot.

Validación: pruebas de contactos, aislamiento, edición concurrente y paso por el worker con consentimiento unknown en test/contacts.test.ts; recorrido de edición e inicio en las pruebas integradas del frontend.

## CRM comercial — 6/11/2026

Migración aplicada: `20261106173832_koi_lead_pipeline.sql`. Agrega etapa, etiquetas, responsable del mismo workspace, próxima acción y fecha, y notas con autor derivado de la sesión. Conserva los contactos; etapa inicial Nuevo. El avance Nuevo → Contactado es automático tras un envío aceptado; las demás etapas se gestionan manualmente.

`GET /api/crm/leads`, `GET /api/crm/board` y `GET /api/crm/options` consultan los contactos globales y filtros; `/api/crm/leads/:id` obtiene la ficha o actualiza seguimiento con PATCH y revision. `/api/crm/leads/:id/notes` permite GET paginado y POST con Idempotency-Key; `/api/crm/leads/:id/history` consulta campañas iniciadas. Páginas de 30 filas. RLS aísla cada workspace; la consulta de responsables solo expone miembros del espacio del usuario.

`POST /api/campaigns/:id/duplicate` con Idempotency-Key copia a borrador y limpia startsAt. No inicia envíos. La revisión y confirmación usan el flujo existente.

Validación: `npm run verify` (50 tests); pruebas de deduplicación entre bases, paginación, filtros, concurrencia, notas idempotentes y aislamiento en `test/crm.test.ts`. Consulta autenticada verificada contra Supabase: 2 leads y 7 columnas. Los recorridos del frontend usan PGlite y proveedores simulados.


## Avance automático del pipeline
Cada envío aceptado cambia Nuevo a Contactado en la misma transacción. Los fallidos, pendientes, omitidos o inciertos no avanzan. Las etapas posteriores se conservan. La migración koi_pipeline_contacted_automation reconcilia el historial existente. Kanban y tabla consultan actualizaciones cada 10 segundos mientras estén visibles, sin interrumpir escritura o arrastre.

## Entrega consolidada — 9/11/2026

Migraciones de esta entrega, aplicadas al proyecto Koi el 6/11/2026:

| Archivo | Cambio |
| --- | --- |
| `20261106164809_koi_contact_editing_cold_outreach.sql` | Edición con revision y consentimiento informativo; conserva bajas explícitas. |
| `20261106173832_koi_lead_pipeline.sql` | Campos CRM, notas, consultas paginadas y aislamiento por workspace. |
| `20261106175306_koi_pipeline_contacted_automation.sql` | Nuevo → Contactado al aceptar un envío y reconciliación del historial. |

El trigger actualiza la etapa dentro de la transacción que registra el resultado del worker. El rol interno solo puede modificar stage conforme a su política RLS. Un resultado aceptado no garantiza entrega o lectura. Los reintentos del mismo resultado no repiten el cambio y ninguna etapa posterior retrocede.

Para desarrollo local, configurar `KOI_APP_ORIGIN=http://localhost:5173`, iniciar la API con `npm run dev` y el frontend en otra terminal. El worker se inicia por separado con `npm run worker` y requiere la configuración de la guía de despliegue. Los procesos locales quedan detenidos al cerrar esta entrega. Un commit no despliega servicios. En Dokploy las migraciones se aplican cuando arranca la API.


## Gestión de leads y dos campañas

Migraciones aplicadas en producción el 10/11/2026:

- `20261110024130_koi_lead_management.sql`: producto (`cubiko`, `zyro`, `toki`, `estudio` o sin asignar), resumen de inicio, altas idempotentes, edición/eliminación masiva con revisión y actualización explícita de campos al importar.
- `20261110024132_koi_two_campaigns.sql`: dos cupos activos por workspace y reparto de trabajo entre campañas elegibles. Programadas, en ejecución y pausadas ocupan cupo. Terminar o cancelar libera el cupo. Cada campaña admite hasta 100 destinatarios; no limita la cantidad total de borradores, campañas históricas ni leads registrados.

Los envíos conservan el número principal y sus límites existentes: 100 intentos diarios compartidos entre campañas, 2 por minuto, 60 por hora y al menos 30 segundos de separación. Los límites más estrictos de cada configuración siguen aplicándose. Las bajas explícitas se vuelven a comprobar antes de cada envío. Dos campañas activas no implican dos mensajes simultáneos desde el mismo número.

`POST /api/crm/leads` crea un lead; `POST /api/crm/bulk` actualiza o elimina una selección explícita (hasta 5.000 por operación). Ambos requieren `Idempotency-Key`; la selección exige `id` y `revision`. La eliminación conserva historial, quita membresías y omite envíos pendientes; rechaza contactos con envíos en curso o inciertos. Volver a crear un teléfono eliminado restaura la ficha. Las importaciones conservan datos existentes salvo campos y producto expresamente seleccionados, con vista previa y control de revisión.

`GET /api/crm/summary` cuenta contactos únicos, contactos con al menos un envío aceptado y campañas por estado. Aceptación no equivale a entrega ni lectura.

En una instalación que todavía tenga pendiente la segunda migración, una campaña activa con más de 100 destinatarios impide aplicarla. Hay que terminarla o cancelarla antes de migrar. Consultar el orden de actualización en la [guía de despliegue](docs/despliegue-campanas.md#1-migraciones).

Verificación: `npm run verify`; `npm run test:postgres` utiliza exclusivamente PostgreSQL local en `127.0.0.1:55439`, crea una base descartable y comprueba inicios concurrentes, exclusión mutua del worker, reparto entre campañas y el flujo de Conversaciones. Los datos y proveedores de prueba son sintéticos. Los recorridos de navegador se ejecutan desde el frontend con `KOI_API_REPOSITORY` apuntando a este repositorio.

Resultado de validación local de la entrega con Conversaciones: 60 pruebas de API/migraciones y 9 de PostgreSQL real aprobadas.

## Seguimientos e inbox — 10/11/2026

Migración aplicada: `20261110112004_koi_followups_inbox.sql`.

- Los mensajes entrantes nuevos, no históricos, avanzan Nuevo/Contactado a Respondió. No retroceden etapas posteriores ni convierten bajas en interés. Se reconciliaron respuestas no históricas ya guardadas.
- La métrica de contactados y lastContactAt incluyen campañas y chats aceptados; un mismo lead cuenta una sola vez. Aceptado no implica entregado ni leído.
- El lead es la referencia del responsable. Cambiarlo actualiza todos sus chats; asignar desde un chat vinculado actualiza la ficha y sus otros chats. Sin lead, el chat conserva asignación independiente. La asignación es opcional y no restringe la visibilidad del equipo.
- GET /api/conversations admite owner=all|mine|unassigned y pendingReply=true|false, combinados con filtros existentes. Pendiente significa que el último mensaje no histórico relevante es entrante; un saliente solo lo resuelve al quedar aceptado. Leer no resuelve una respuesta pendiente y las bajas no aparecen en esa vista.
- GET /api/crm/tasks admite view=pending|today|overdue|completed, owner=all|mine|unassigned, leadId, search y page. Páginas de 30. Hoy usa Argentina; Vencidas incluye fechas y horas ya pasadas.
- POST /api/crm/tasks exige Idempotency-Key y leadId/title/dueAt (fecha nullable). PATCH /api/crm/tasks/:id exige revision y permite título, fecha y estado pending/completed. RLS, controles de revisión y permisos por columna protegen las tareas.
- Las próximas acciones previas se migran a tareas. La próxima acción de la ficha/tabla/Kanban resume la tarea pendiente más próxima. Las tareas heredan el responsable actual del lead; completar no borra el historial y permite reabrir.

Validación: 65 pruebas de API, 78 de frontend y 18 recorridos de navegador cubiertos en las ejecuciones de la entrega. Pruebas sintéticas; no se realizaron envíos reales. El arranque local usa la base Supabase existente; API y frontend se ejecutan aparte del worker productivo.

## Mensajes guardados — 10/11/2026

/mensajes es la biblioteca compartida del estudio: título, categoría editable y texto de hasta 4000 caracteres. Incluye búsqueda literal por título/contenido/categoría, filtro por categoría, paginación de 30, copiar al portapapeles, editar y archivar/restaurar. Las sugerencias son Apertura, Seguimiento, Negativa, Objeciones, Propuesta y Cierre; se admiten categorías propias.

Los textos se copian tal como se guardan, sin sustituir variables ni iniciar envíos. El editor de campañas y el chat permiten elegir un mensaje guardado y editar el borrador. En campañas se sustituyen las variables en la vista previa; el chat las completa con la ficha vinculada. No se agregan mensajes de ejemplo a los datos reales.

API: GET/POST /api/crm/messages y PATCH /api/crm/messages/:id. La creación requiere Idempotency-Key; la edición requiere revision para evitar sobrescrituras concurrentes. Persistencia compartida con RLS por workspace, disponible para miembros del equipo. Requiere la migración 20261110114637_koi_saved_messages.sql, aplicada al Supabase de Koi, y frontend/API actualizados. Los servicios locales siguen en localhost:5173 y 127.0.0.1:3001; esta entrega no despliega frontend ni API productivos.

## Importación y datos de prospectos

El normalizador acepta un apóstrofo de planilla al comienzo del teléfono y valida el número resultante. `GET /api/lead-lists/:id/leads` devuelve producto y columnas importadas adicionales (`extra`) junto a los datos de contacto. El listado conserva la paginación de 50 y el filtro por teléfono.

Los dos cambios de esquema de esta entrega se aplicaron al proyecto Supabase de Koi, en orden: `20261110112004_koi_followups_inbox.sql` y `20261110114637_koi_saved_messages.sql`. En otro entorno, aplicarlos en ese orden antes de iniciar la API actualizada.

## Selección de destinatarios de campaña

GET /api/crm/campaign-recipients consulta una base del espacio con filtros de búsqueda, provincia e historial de contacto. Devuelve 25 filas por página y hasta 100 IDs elegibles para formar tandas a través de todas las páginas. El historial usa envíos aceptados de campañas y chats. Requiere la migración 20261110175455_koi_campaign_recipient_picker.sql.

## Revisión de campañas y formatos entrantes de WhatsApp

- `20261111133426_koi_campaign_review_and_reply_link.sql` separa la revisión de fallidos e inciertos de la ejecución de la cola. Los resultados pendientes aparecen en el filtro `status=review` de destinatarios y en `reviewPending` del progreso. El cierre manual conserva el motivo y evita el reenvío. La migración vincula chats a leads por teléfono exacto o variante argentina `54`/`549` inequívoca y reconcilia respuestas entrantes guardadas.
- `20261111140358_koi_chat_rich_inbound.sql` agrega reacciones por mensaje, referencias de citas y soporte de stickers entrantes. Las reacciones quedan fuera de los mensajes y de los pendientes de respuesta. El endpoint autenticado de adjuntos admite WebP de hasta 4 MiB para lectura.

Aplicar primero las migraciones pendientes en orden y desplegar API, worker y frontend según la [guía de campañas](docs/despliegue-campanas.md#1-migraciones). El flujo de eventos entrantes está en la [guía de WhatsApp](docs/gestion-whatsapp.md#reacciones-stickers-y-respuestas-citadas). Pasaron 73 pruebas de API y el recorrido integrado de chat con webhooks sintéticos.

## Despacho manual independiente — 12/11/2026

Los chats manuales quedan fuera de los intervalos, cupos y horarios de campaña. Usan un worker propio con prioridad por número, sin consumir presupuesto de campañas. Requiere una migración nueva y sustituir el worker mixto por dos servicios compatibles. [Configuración, permisos, despliegue y reversión](docs/envio-manual-inmediato.md). Implementado localmente; pendiente de despliegue productivo.

## Chats de WhatsApp por número y estadísticas — 12/11/2026

Migraciones nuevas, en este orden y una sola vez cada una:
- `20261112120000_koi_chat_inbox_actions.sql`: borrado lógico de chats (`deleted_at`), chats sin mensajes fuera de la bandeja, marcar como no leído y apertura sin crear registros.
- `20261112140000_koi_stats_and_stage_history.sql`: historial de cambios de etapa (`koi_lead_stage_events`) y la función `koi_stats_command`. El historial empieza desde esta migración; no se reconstruye el pasado.

Cambios de comportamiento:
- `POST /api/conversations` (abrir) ya no crea conversaciones. Solo devuelve un chat existente con mensajes.
- El primer mensaje a un lead sin chat se envía con `POST /api/conversations/drafts/messages` (202). Crea la conversación junto con el mensaje. Exige `Idempotency-Key`, `leadId`, `instanceId` y `text` o archivo.
- `GET /api/conversations/by-lead/:leadId` lista los chats con mensajes de un lead.
- `POST /api/conversations/:id/unread` marca el último mensaje entrante como no leído.
- `POST /api/conversations/:id/delete` oculta el chat (borrado lógico). Si el contacto vuelve a escribir, el chat reaparece con su historial.
- `GET /api/crm/stats?from=…&to=…` (ISO 8601 con offset, máximo 400 días) devuelve `kpis`, `campaignRecipients`, `funnel` (foto actual de etapas) y `daily` por día en hora de Tucumán. Los indicadores de periodo son: contactados (envío saliente aceptado o destinatario de campaña aceptado), interesados, ganados, perdidos y errores (chats y destinatarios fallidos). La fecha usada para contactados es la de creación del mensaje o la de última actualización del destinatario.

Validación local: `npm run typecheck` sin errores y 84 pruebas aprobadas, incluidas las de `test/chat-inbox.test.ts` y `test/stats.test.ts` sobre PGlite. `test/postgres.integration.ts` requiere Postgres real y no se corrió en esta entrega.

## Bandeja local y selector de números — 20/11/2026

Se agrega `/api/conversations/index` para cargar todos los resúmenes y actualizar chats individuales. La migración `20261120010432_koi_chat_inbox_index.sql` ya está aplicada y verificada en Supabase. El frontend usa un selector desplegable de cuentas con contadores y filtros locales. Pendiente publicar API y luego frontend; no se hizo push. [Arquitectura, pruebas y orden de publicación](docs/bandeja-chats-local.md). Los workers existentes siguen funcionando sin cambios.

## Inbox con Zernio — base de etapa 1, 20/11/2026

Migración local y contratos para cuentas, identidades, conversaciones, mensajes y cola independiente. El CRM admite contactos sociales sin teléfono y los flujos EvoAPI conservan su validación telefónica. La política estricta de 24 horas está probada en TypeScript y SQL. No se aplicó la migración remota ni se activó la conexión/envío Zernio.

Ver [estado y límites de etapa 1](docs/inbox-etapa-1.md) y [plan completo](docs/plan-implementacion-inbox-zernio.md).

## Inbox — componentes compartidos, etapa 2

El frontend ya reutiliza la UI de Conversaciones mediante componentes independientes del transporte EvoAPI. Esta etapa no cambia la API ni agrega migraciones; Inbox y la integración Zernio continúan pendientes de las etapas siguientes. Validación: 90 pruebas frontend y 14 recorridos Chrome aprobados. [Detalle, contratos y límites](docs/inbox-etapa-2.md).

## Inbox — conexiones y recepción Zernio, etapa 3

Backend opcional de conexión/reconexión, webhook firmado y worker independiente de recepción e historial. Normaliza los IDs del proveedor, deduplica, conserva fechas, reanuda páginas y actualiza mediante el punto de avance incremental. El frontend permite gestionar cuentas desde Configuración. El worker se ejecuta con `npm run worker:inbox-ingest` o `Dockerfile.inbox-ingest`; no envía mensajes ni reemplaza los workers EvoAPI.

Migración local `20261120115127_koi_inbox_ingestion.sql`. Validación: 115 pruebas backend, 90 frontend y 17 recorridos Chrome aprobados. Sin activación remota ni cuentas reales conectadas. La pestaña de chats ya está implementada localmente en etapa 4; el almacenamiento permanente de medios sigue pendiente. [Implementación, variables, permisos y pasos de activación](docs/inbox-etapa-3.md).


## Inbox — lectura y Realtime, etapa 4

Pestaña Inbox independiente con filtros locales, selector de cuentas, historial/adjuntos, borradores, contador por usuario, archivado y panel CRM. Consulta autenticada con `koi_inbox_query`; Realtime publica solo cuentas y resúmenes, con reconciliación y respaldo periódico. Migra localmente `20261120115133_koi_inbox_read_model.sql`, después de etapas 1 y 3. El envío sigue deshabilitado hasta etapa 5.

Validación local: 122 pruebas backend, 95 frontend y 18 recorridos Chrome aprobados entre regresiones e Inbox. Sin migración remota, cuentas reales, commit, push ni despliegue. [API, límites, pruebas y orden de activación](docs/inbox-etapa-4.md).

## Inbox — envío de texto, etapa 5

Implementado en `dev`: cola durable, ventana de 24 horas comprobada al aceptar y despachar, idempotencia, conciliación de webhooks y resultados inciertos. El mismo proceso de Inbox despacha en ciclos independientes del historial. Migración `20261120123733` aplicada con autorización explícita; API y worker locales tienen `KOI_INBOX_SEND_ENABLED=true`. No se enviaron mensajes de prueba a contactos reales. [Contratos, pruebas y activación](docs/inbox-etapa-5.md).

## Entorno dev y Supabase aplicado — 20/11/2026

Código en `dev`. Las cuatro migraciones Inbox están aplicadas en el proyecto Koi y sus archivos tienen las versiones remotas; API/frontend locales preparados, sin push ni despliegue. Zernio tiene las cuentas WhatsApp e Instagram registradas y el worker local importa el historial y tiene habilitado el despacho de texto. `npm run setup:inbox -- --sync-accounts` prepara los dos accesos limitados de PostgreSQL y adopta cuentas existentes; `npm run worker:inbox-ingest` carga `.env.inbox-worker`. Falta el webhook HTTPS público para recibir eventos inmediatos desde Zernio. [Estado, variables y pasos para abrir Inbox](docs/inbox-dev.md). Este estado reemplaza las notas anteriores de migraciones pendientes.


## Inbox publicado — 20/11/2026

API y worker Inbox en Dokploy (`d3e5f0e`), frontend en Vercel (`34efeea`), webhook Zernio activo y envío de texto habilitado con regla de 24 horas. Los procesos locales fueron detenidos; producción no depende de la computadora. Se verificaron recepción técnica firmada, procesamiento remoto, interfaz autenticada y regresión de Conversaciones. El usuario hará después la prueba con mensajes reales. [Versiones, configuración, evidencias y reversión](docs/inbox-produccion.md). Este cierre reemplaza los estados de piloto/despliegue pendiente de las notas históricas anteriores.

## Notificaciones Web Push

La API entrega avisos a los dispositivos que cada miembro habilita en Configuración → Aplicación. El título muestra el contacto y el canal (WP, IG o el nombre de la instancia seguido de « . evo»). El cuerpo muestra hasta 120 caracteres del mensaje, incluidos los tres puntos del recorte. Al tocar el aviso se abre el hilo correspondiente.

Desde las 09:00 de Argentina se revisan los pendientes cada minuto. Los seguimientos comerciales corresponden al responsable del lead o, si está sin asignar, a quien creó el seguimiento. Las tareas de proyecto se comparten con el equipo del espacio. Cada dispositivo recibe un aviso por tarea, fecha local y estado. Un seguimiento con hora puede pasar de «para hoy» a «vencida» el mismo día. Una tarea de proyecto con fecha vence al día siguiente. El toque abre el seguimiento o la entrega.

### Activación

1. Aplicar la migración `web_push_notifications` en el destino. Usar un login PostgreSQL dedicado para la conexión de la API. Concederle los siguientes permisos, reemplazando `koi_push_api` por su nombre real.

   ```sql
   grant usage on schema koi_private to koi_push_api;
   grant execute on function koi_private.push_device(text,uuid,uuid,jsonb),
     koi_private.push_schedule(), koi_private.push_claim(),
     koi_private.push_finish(uuid,uuid,text) to koi_push_api;
   ```

2. Generar una pareja VAPID estable en el entorno de secretos con `npx --no-install web-push generate-vapid-keys`. Configurar `KOI_PUSH_DATABASE_URL`, `KOI_PUSH_PUBLIC_KEY`, `KOI_PUSH_PRIVATE_KEY` y `KOI_PUSH_SUBJECT` (por ejemplo, un URI `mailto:` del estudio) en la API. La conexión usa la CA PostgreSQL configurada por `KOI_DATABASE_CA_FILE`. El navegador obtiene la clave pública a través de la API autenticada.
3. Publicar la API con al menos una réplica activa de forma continua y luego el frontend por HTTPS. La cola persiste en PostgreSQL, con reintentos y descarte de suscripciones vencidas. El proceso de envío corre en las réplicas de la API.
4. En un dispositivo de prueba, activar el permiso desde Configuración, cerrar la ventana y enviar un mensaje entrante por cada cuenta. Verificar el contacto, el canal, la vista previa del mensaje y el hilo al tocar el aviso. Para tareas, crear una para hoy y otra vencida y verificar sus avisos después de las 09:00. En iOS/iPadOS 16.4 o posterior, abrir Koi Leads desde la pantalla de inicio para activar Web Push.
