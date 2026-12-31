# Radar y fábrica de regalos · control de publicación

Usar una instalación aislada y sin despachos. La rama de revisión no habilita el despliegue. No adjuntar capturas con contactos reales, tickets, secretos, audios o archivos del lote al PR.

## Estado de la entrega

La interfaz del [PR de frontend 7](https://github.com/koiwebstudio00-cmd/casadey-agent/pull/7) quedó publicada en `6db51bd10c082678488fc8f90aa1164bfd3e3039`. El coordinador confirmó Vercel READY, Inicio y Seguimientos con sesión, navegación sin Radar y página no encontrada en `/prospeccion`. Conservar esa versión como retorno de la interfaz antes de activar el piloto.

El código de la API revisado es `396568e8f0302719675015ea937bac117de70e8a` del [PR 5](https://github.com/koiwebstudio00-cmd/koi-leads-api/pull/5). La activación, la migración de destino y la importación de datos siguen pendientes. Mantener `KOI_RADAR_ENABLED=false`, `KOI_RADAR_MIGRATE=false` y `VITE_KOI_RADAR_ENABLED` ausente o en `false`. La [cola general agent_jobs del PR 7 de API](https://github.com/koiwebstudio00-cmd/koi-leads-api/pull/7) corresponde a una segunda fase y queda fuera de estas nueve migraciones.

### Tres confirmaciones pendientes de Cacho

- [ ] **Recuperación de la base.** Registrar fecha y alcance del respaldo o PITR y demostrar la restauración en una copia aislada. Verificar también los objetos de Storage que queden fuera del respaldo.
- [ ] **Servicios y configuración.** Confirmar las variables de API y regalos, permisos y TLS del usuario de máquina, controles de activación y servicios que Dokploy volvería a desplegar. Declarar expresamente `KOI_WORKER_KIND=gifts` en el servicio de regalos. Mantenerlo detenido hasta validar el esquema.
- [ ] **Reversión en Dokploy.** Identificar SHA e imagen inmutable de la API y de cada worker actual, acceso a logs y pasos probados para volver a esas imágenes. El SHA, las imágenes y los logs del backend productivo aún no se verificaron.

## Conciliación de Studio previa a Radar

La revisión de solo lectura comunicada por el equipo de infraestructura explica la diferencia completa. El repositorio tiene **43 archivos históricos** (38 coincidencias exactas, 3 alias y 2 cambios ya materializados). Supabase tiene **42 registros oficiales** (38 coincidencias exactas, 3 alias y 1 registro adicional). Las 38 coincidencias son de versión y nombre. Las excepciones se verificaron por contenido y catálogo.

| Archivo o versión del repositorio | Registro oficial | Evidencia informada |
|---|---|---|
| `20261215120000_lead_ad_attribution.sql` | `20261215130617` | Mismo MD5 del SQL. |
| `20261215143000_lead_ad_account_link.sql` | `20261215130656` | Mismo MD5 del SQL. |
| `20261215183000_koi_studio_tasks_owner_agenda.sql` | `20261215132704` | Solo se omitieron BEGIN y COMMIT. El informe de catálogo registra 7/7 coincidencias por hash. El archivo local declara seis funciones. |
| `20261112120000_koi_chat_inbox_actions.sql` | Sin fila propia | Existen `koi_conversations.deleted_at`, índice `koi_conversation_live` y trigger `conversation_reopen`. La función del trigger coincide por hash. La definición posterior de `chat_command` proviene de `20261112163856_koi_whatsapp_identity.sql`. |
| `20261112140000_koi_stats_and_stage_history.sql` | Sin fila propia | Se verificaron `koi_lead_stage_events`, RLS, política `stage_events_member_read`, trigger `koi_lead_stage_history` y coincidencia de las funciones `lead_stage_history` y `koi_stats_command`. |
| Sin archivo independiente | `koi_fix_chat_claim_phone` | El cambio queda cubierto por `20261112013328_koi_manual_dispatch.sql` y `20261112163856_koi_whatsapp_identity.sql`. |

El informe no individualiza la séptima comparación de agenda. Las seis definiciones del archivo son `task_overdue`, `task_labels`, `agenda_items`, `studio_task_command`, `koi_studio_task_command` y `owner_agenda_worker`.

Los controles de catálogo de `confirmedStudio` pasan según la revisión. Consultan los nombres de las migraciones de cuenta publicitaria y agenda, columnas, funciones, tablas y el rol de campañas. La conciliación completa anterior complementa ese control. Si cambia el catálogo desde la revisión, investigar la diferencia antes de avanzar.

**No reejecutar los 43 históricos.** El historial oficial pertenece a `supabase_migrations.schema_migrations`. En la primera instalación sobre esta base, `studioBaseline` registra los 43 nombres preexistentes en `public.koi_schema_migrations` bajo bloqueo de sesión. El ensayo aislado confirmó 43 marcados, 9 aplicados y 0 aplicados al repetir. El instalador no necesita que se inventen filas en el historial oficial. Conservar el informe del instalador y detener la entrega si difiere del conjunto esperado.

## Ensayo de importación recibido

El agente de validación usó el parser del SHA de API indicado, PGlite 0.5.15 y los 52 archivos SQL en una base local aislada. La vista previa del CSV real procesó 1.657 filas y dejó **cero filas persistidas**. El ensayo de confirmación, repetición idempotente y retiro se hizo aparte con tres filas ficticias.

| Resultado de la vista previa | Filas |
|---|---:|
| Nuevas (`new`) | 1.561 |
| Descartadas (`discard`) | 81 |
| Conflictos (`conflict`) | 13 |
| Enriquecimiento propuesto (`enrich`) | 2 |
| Total | 1.657 |

El resultado describe la base aislada. El cotejo independiente contra el CRM real encontró 943 coincidencias exactas, 160 ambiguas con CRM, 2 ambiguas internas, 1 cliente excluido y 551 sin coincidencia. Son poblaciones de referencia distintas. No usar las 1.561 altas simuladas como lista de importación. Revisar ambos enriquecimientos y separar los siete grupos de correos compartidos entre marcas antes de cualquier vinculación. Mantener las bajas y las exclusiones. La ausencia de coincidencia no autoriza contacto. La carga real requiere una decisión separada.

## Validación local

- [ ] Con Node 24, FFmpeg, fuentes Liberation y dependencias de ambos repositorios, correr `npm run typecheck` y `node --test --test-concurrency=2 test/*.test.ts`. Para reproducir la actualización histórica, con el commit 5dad68e disponible, ejecutar `KOI_TEST_LEGACY=1 node --test test/schema-migrations.test.ts test/prospect.test.ts`.
- [ ] En el frontend correr `npm run verify` y `KOI_API_REPOSITORY=../koi-leads-api KOI_CHROMIUM=/usr/bin/chromium npm run test:e2e -- prospect.spec.ts --workers=1`. El cliente y la API usan datos ficticios, sesión sintética y PostgreSQL embebido. El lector de la prueba automatizada utiliza HTML de prueba.
- [ ] Probar aparte el lector HTTPS con fuentes autorizadas, sin `KOI_GIFT_SNAPSHOT_DIR`. Confirmar que el resultado tenga `offline=false`, dominio y referencia correctos, enlaces verificables, costo cero y estado de revisión. Comprobar que el MP4 sea reproducible y que la guía no responda precios ausentes.
- [ ] En dos conexiones simultáneas a PostgreSQL pedir la misma revisión con agentes distintos. Verificar una reserva, un conflicto y un solo evento al repetir el mismo identificador de petición. Comprobar el rechazo de cambios de destinatario, reejecuciones obsoletas y comandos fuera de alcance.

## Base y reversión

- [ ] Previa autorización, comprobar el proyecto y el historial oficial en `supabase_migrations.schema_migrations`, además del registro local si ya existe. Restaurar una copia en un proyecto aislado y verificar el procedimiento de restauración. Detener las escrituras de Radar y sus workers, inventariar trabajos, enlaces activos y políticas de presupuesto. Revisar cualquier trabajo pago pendiente antes de reanudarlo.
- [ ] Aplicar únicamente las nueve migraciones del piloto en orden desde `20261216120000_prospeccion.sql` hasta `20261216210000_radar_reconcile.sql` con una conexión directa o de sesión. Reservar `KOI_MIGRATION_DATABASE_URL` para el paso autorizado. La migración 20 añade historial y reservas. La 21 reinstala las funciones del piloto que cambiaron sin cambiar de nombre, respeta topes personalizados y exige volver a verificar fichas sin evento de verificación. Las bajas previas bloquean el contacto. El proceso confirma cada archivo por separado.
- [ ] Verificar en la copia que existan `public.koi_radar_v2(text,jsonb)`, `public.koi_demo_v2(uuid)`, `public.koi_mcp_current(text,text,jsonb)` y `koi_private.radar_worker_v2(text,jsonb)`. Recargar el catálogo de PostgREST si hace falta. Con dos usuarios de organizaciones distintas comprobar aislamiento de lista, historial, métricas, reuniones y adjuntos. La API nueva exige estas rutas versionadas. Si faltan, no iniciar el piloto.
- [ ] Repetir la actualización. Debe aplicar cero archivos. Si un archivo falla, mantener acceso y colas cerrados, comprobar el último nombre confirmado, corregir la causa y reintentar en la copia. Para revertir una actualización ya confirmada, usar una restauración validada con conciliación de escrituras posteriores. Evitar recuperar versiones que vuelvan a servir enlaces dados de baja.

## Dokploy

- [ ] Crear servicios separados para API y regalos con la misma revisión. La API usa `Dockerfile`. Para regalos usar `Dockerfile.worker`, comando de imagen por defecto, `KOI_WORKER_KIND=gifts`, una réplica, sin dominio ni puerto público. Comprobar la variable antes de arrancar. Si se omite, la imagen selecciona campañas.
- [ ] En regalos, configurar `KOI_WORKER_DATABASE_URL` con un usuario de máquina dedicado, membresía de `koi_campaign_worker` y vínculo único de ese login al workspace en `koi_private.machine_bindings` con `kind='worker'`. Verificar TLS y `KOI_DATABASE_CA_FILE`. No copiar credenciales de proveedores de mensajería al worker.
- [ ] En ambos procesos fijar `NODE_ENV=production`, `KOI_COACH_PAID=false`, sin clave de generación y sin directorio de capturas. Definir `KOI_GIFT_HOSTS` con nombres exactos separados por comas. Configurar DNS y salida HTTPS directa solo a destinos públicos permitidos. Mantener desactivado `KOI_GIFT_MANAGED_PROXY`, reservado para ensayos con red administrada. Confirmar espacio temporal, memoria de FFmpeg, límites del proxy de entrada y retención de medios privados.
- [ ] Verificar `/health` en API y el HEALTHCHECK de Docker en regalos. El archivo `/tmp/koi-gift-worker-heartbeat` se actualiza tras consultar la cola. Se considera vencido después de 180 segundos. Con dos trabajos de prueba dar de baja el primero y confirmar que se cancela y el segundo pasa a revisión. Verificar también que un enlace deja de responder tras la baja en CRM.
- [ ] Desplegar la interfaz después de validar API y worker. Probar login, permisos y navegación en móvil con las cuentas de staging. Cargar la pista autorizada una sola vez desde Fábrica y verificar el audio de un MP4 nuevo si corresponde.

## Habilitaciones separadas

- [ ] Mantener inactivos los envíos y los proveedores pagos. Aprobar contenido no autoriza crear un enlace, contactar ni importar en producción. Validar con el responsable consentimiento, derechos de publicación, supresiones y revocación.
- [ ] Para MCP, configurar `KOI_MCP_ORIGIN` y `KOI_MCP_CLIENTS` solo con orígenes, redirecciones y permisos confirmados. Revocar sesiones en la interfaz al retirar un cliente. Probar OAuth, PKCE, reducción de alcance y rotación con cada cliente real. La configuración local no acredita una conexión con un asistente externo.
- [ ] Obtener autorización explícita antes de desplegar, importar datos reales, publicar, enviar o consumir servicios pagos.

## Secuencia operativa desde Studio con agenda

1. Antes del merge, registrar en Dokploy SHA e imagen de cada servicio, configuración de despliegue automático, acceso a logs y procedimiento probado para volver a la imagen previa. Pausar el despliegue automático de servicios asociados al mismo repo. Conservar la interfaz ya publicada con el piloto desactivado. Si falta alguno de esos controles, detener la publicación.
2. Tras la aprobación del PR 5, publicar la API con `KOI_RADAR_ENABLED=false`, `KOI_RADAR_MIGRATE=false` y sin credencial de migración. Mantener los workers existentes en sus imágenes comprobadas. Exigir GET /health 200 con imports, campaigns-v1 y whatsapp-instances-v1, sin radar-v2. Un POST vacío a /api/prospect, /api/public/demo y /api/mcp debe dar 503. Probar lectura autenticada de leads, inbox y agenda sin acciones de escritura. Validar navegación, login y ausencia del piloto en la interfaz ya publicada. El worker de ingestión ya no dispara migraciones al reiniciar.
3. Verificar en el dashboard de Supabase fecha, alcance y disponibilidad de respaldo o PITR. Registrar el punto de recuperación y restaurar en un entorno aislado sin integraciones externas. Verificar conteos, permisos, funciones y adjuntos. Hacer respaldo por separado de los objetos de Storage si corresponde. Sin recuperación comprobada no se modifica la base.
4. En la copia confirmar que sigue vigente la conciliación anterior. Consultar `select version,name from supabase_migrations.schema_migrations order by version` y `select to_regclass('public.koi_schema_migrations'),to_regclass('koi_private.prospect_candidates')`. Comparar las definiciones con pg_get_functiondef y las columnas con information_schema. Para la primera instalación se esperan el historial hasta agenda y las dos tablas consultadas ausentes. La marca de tiempo puede diferir. Confirmar el nombre de ad-account y de agenda y todos los objetos de confirmedStudio en src/schema-migrations.ts. El instalador registra como preexistentes los archivos hasta 20261215183000 inclusive bajo bloqueo, sin ejecutar de nuevo 20261215143000 ni 20261215183000. Si hay diferencias, detener y revisar el historial. No editar a mano el registro ni ejecutar todo el directorio.
5. Ejecutar con una sola instancia de la imagen de API y credencial temporal, `KOI_RADAR_ENABLED=false` y `KOI_RADAR_MIGRATE=true`. Para un proceso aislado sin abrir HTTP usar `node --input-type=module -e 'import {runSchemaMigrations} from "./src/schema-migrations.ts"; if(process.env.KOI_RADAR_MIGRATE!=="true" || !await runSchemaMigrations(process.env))process.exitCode=1'`. Para esta base exigir `schema_migrations_applied` con `baselined=43`, `executedBaseline=false` y exactamente los archivos 20261216 con sufijos 120000_prospeccion, 130000_prospect_mcp, 150000_mcp_remote, 160000_gift_recovery, 170000_radar_withdraw, 180000_gift_music, 190000_gift_discovery, 200000_radar_activity y 210000_radar_reconcile, en ese orden para una instalación inicial. Para una actualización de los siete anteriores se esperan solo los últimos dos. Repetir y comprobar cero cambios. Repetir en destino solo tras aprobación y respaldo actualizado.
6. Retirar la credencial y fijar `KOI_RADAR_MIGRATE=false`. Con migración solicitada y sin KOI_MIGRATION_DATABASE_URL, Radar queda cerrado. El servicio normal con `KOI_RADAR_ENABLED=true` consulta koi_radar_schema_v2 mediante PostgREST al arrancar. Exigir radar-v2 en /health. Habilitar `KOI_RADAR_ENABLED=true` también en regalos y comprobar su salud. Solo después recompilar con `VITE_KOI_RADAR_ENABLED=true`. Mantener MCP externo y pagos apagados hasta sus validaciones independientes.
7. Ante un fallo, cerrar el acceso API, parar regalos y revertir la interfaz. Revocar enlaces y sesiones antes de volver a cualquier versión que pueda servirlos. Volver a las imágenes verificadas. Conservar las extensiones aditivas sin uso hasta conciliar los cambios de terceros y decidir una restauración. Si hubo escrituras posteriores al respaldo, ensayar su recuperación en la copia antes del cambio de base.
