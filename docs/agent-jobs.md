# Trabajos privados por MCP

Una solicitud de chat crea un trabajo cuando el cliente conectado llama a `jobs.enqueue` y recibe un ID. El agente que lo reserva ejecuta la tarea. Koi guarda las reservas, el resultado y la auditoría. El servidor de la cola no llama a proveedores, genera contenido, registra contactos, aprueba mensajes ni realiza envíos. El presupuesto es cero. Ningún proveedor queda conectado o programado al instalar esta fase.

## Habilitación y reversión

1. Probar primero en un entorno aislado con copia recuperable. Requiere Radar v2 y PostgreSQL 15 o superior. Aplicar por el runner las migraciones `20261216220000_agent_jobs.sql`, `20261216230000_agent_job_limits.sql`, `20261216233000_agent_research.sql` y `20261216234500_research_recovery.sql` sobre el piloto completo. Verificar el historial del runner antes de migrar. La segunda migración desactiva todos los equipos, libera reservas anteriores vinculadas y aparta los trabajos abiertos para revisión privada. No inventa una oferta para el histórico. Las tablas privadas usan RLS sin políticas de acceso directo.
2. Mantener `KOI_RADAR_ENABLED=true` y configurar `KOI_AGENT_JOBS_ENABLED=true` al iniciar la API. El valor predeterminado oculta las herramientas y las excluye de la oferta OAuth. Con operador privilegiado habilitar únicamente el equipo aprobado mediante la consulta parametrizada `insert into koi_private.agent_job_enabled(workspace_id) values ($1) on conflict do nothing`. Sin esa fila la base rechaza incluso llamadas RPC directas.
3. Asignar una credencial distinta a cada cliente. Para OAuth registrar ID, redirección HTTPS exacta y scopes explícitos en `KOI_MCP_CLIENTS`. Requiere consentimiento nuevo de administrador. El acceso dura 15 minutos y la sesión hasta siete días. Para stdio usar `scripts/mcp-stdio.ts` con JWT propio y capacidad privada de corta duración, almacenados fuera del chat. Nunca compartir credenciales entre procesos ni otorgar permisos para envíos.
4. Verificar `tools/list` con cada identidad y probar un trabajo ficticio. Para cortar el acceso también a RPC, borrar primero la habilitación mediante `delete from koi_private.agent_job_enabled where workspace_id=$1`. Revocar las autorizaciones nuevas, desactivar el flag y reiniciar. Las reservas de Radar vencen solas. Conservar la migración y el historial al volver a la versión anterior de la API. El flag HTTP por sí solo no deshabilita una RPC de Supabase.

## Asignaciones y límites

El alta de rutinas sigue reservada a administradores con `jobs.enqueue`. Para listar, reservar o gestionar trabajos se exige además una asignación exacta por credencial, tipo, nicho, país y oferta. Un operador de base autorizado debe comprobar el equipo y el ID de credencial antes de ejecutar esta consulta parametrizada. No hay permisos implícitos, comodines ni asignación automática al volver a autorizar OAuth.

```sql
insert into koi_private.agent_job_lanes(agent,kind,niche,country,offer)
select id,$3,$4,$5,$6 from koi_private.prospect_agents
where workspace_id=$1 and id=$2 and not revoked and expires>now();
```

Cada credencial puede tener un único trabajo en curso. El límite diario de altas por equipo es 10 por defecto. Se configura entre 1 y 100 en `koi_private.agent_job_enabled.daily_limit`. Las cancelaciones cuentan para el cupo. Para cancelar un trabajo pendiente o activo, el operador de base puede ejecutar `select koi_private.cancel_agent_job($1,$2)` con equipo y trabajo. Esta función privada libera la reserva vinculada. No se concede a usuarios ni a agentes. Un ejecutor puede detener su propio trabajo con `jobs.fail` y motivo `needs_human_review` o `blocked`. Ambos requieren revisión humana y quedan fuera de la cola automática.

## Desde el chat

Ejemplo de petición para un administrador conectado con permiso `jobs.enqueue`. “Buscá hasta cinco escuelas de oratoria de Argentina en fuentes públicas y contrastalas con Radar. No contactes a nadie. Devolveme el identificador del trabajo”. El cliente llama a `tools/call` con estos parámetros y un UUID nuevo.

```json
{
  "name": "jobs.enqueue",
  "arguments": {
    "request_id": "ed55f309-8307-47d6-97a0-967f765caf42",
    "payload": {
      "kind": "research_prospects",
      "niche": "escuelas-oratoria",
      "country": "AR",
      "offer": "A",
      "count": 5,
      "allowed_sources": ["radar", "public_web"],
      "budget": 0,
      "send": false
    }
  }
}
```

Usar un nicho genérico en minúsculas ASCII con guiones, sin datos personales. País de dos letras mayúsculas. Oferta obligatoria A o B. Incluir siempre `radar` y opcionalmente `public_web` o `official_registry` sin repetir. Las fichas deben tener categoría, país y oferta coincidentes. Se compara la categoría en minúsculas con espacios convertidos a guiones. Si faltan campos, solicitar clasificación humana antes de cerrar. La lista delimita la instrucción. Koi no controla la navegación de un proveedor externo. Configurar en cada cliente acceso gratuito únicamente a fuentes autorizadas o limitarlo a Radar. No incluir URL, secretos, nombres de personas, texto libre ni ID de usuario o equipo.

| Rutina | Entrada y cierre |
| --- | --- |
| research_prospects | De 1 a 20. Buscar coincidencias con Radar antes de proponer. Referencias a fichas encontradas. |
| enrich_prospect | Una ficha, `prospect_id` obligatorio. Guardar observación con evidencia en Radar y referenciar `observation`. |
| draft_prospect | Una ficha con `prospect_id`. Usar el borrador de Radar para revisión humana y referenciar `draft`. |
| review_prospect | Una ficha con `prospect_id`. Revisar la evidencia sin aprobar ni contactar. |
| report_daily | De 1 a 20. Entregar en el chat el resumen basado en las referencias verificadas. La cola solo guarda referencias. |

## Coordinación

Dot, Grok Bot, Claude/Cowork, ChatGPT y Codex pueden seguir este mismo protocolo si su cliente admite MCP y ejecución programada. Configurar en cada cliente compatible una o dos consultas diarias, por ejemplo a las 9 y 16 de Buenos Aires. Si carece de programación, iniciar la consulta manualmente. Sin un ejecutor conectado el trabajo queda pendiente.

- Permisos independientes para `jobs.list`, `jobs.claim`, `jobs.renew`, `jobs.release`, `jobs.complete` y `jobs.fail`. Una capacidad asociada a un operador o administrador puede ejecutar solo lo concedido. Crear rutinas exige además rol administrador. OAuth remoto conserva la restricción existente a administradores. Los permisos de Radar se conceden por separado.
- Listar con `{"status":"queued","offset":0}` en páginas de 50. Reservar con `{"request_id":"<uuid>","kind":"research_prospects"}` o un `id` concreto. Si devuelve null, detenerse. La siguiente consulta usa un nuevo UUID. Cada escritura usa un UUID distinto. Ante duda por corte de red repetir exactamente la misma petición. La clave está asociada a la credencial y al hash de la petición. La repetición devuelve el estado actual sin repetir la operación. El servidor filtra también por `niche`, `country` y `offer` cuando se indican. La clave diaria combina equipo, fecha de Buenos Aires y tipo con la ficha en tareas individuales o con nicho y país en lotes. Cambiar el contenido sobre la misma clave genera conflicto.
- Para una ficha específica se requiere también `claim`. La reserva de Radar se hace dentro de la misma transacción. No volver a reservarla por separado. Usar la revisión devuelta para `observe` o `draft`, incluir `job_id` y `epoch` en la llamada y guardar la revisión nueva. El cierre comprueba la escritura y el evento de la misma credencial y revisión posteriores a la reserva. Para revisión e informe leer cada ficha mediante `prospects` con solo `id`, `job_id` y `epoch`. Referenciar la revisión leída con evidencia `source`. Esa lectura demuestra acceso a la ficha y su fuente durante el intento. La evaluación cualitativa sigue a cargo de una persona. Para búsquedas usar `prospects`, `duplicates` y, si corresponde, `propose`. La lectura de una ficha anterior no se acredita como investigación. El alcance de la cola no da acceso al contenido de una ficha.
- Guardar `id`, `epoch` y `deadline`. Mientras se trabaja renovar antes de 30 minutos con `{"request_id":"<uuid>","id":"<job>","epoch":1}`. Detenerse si se pierde la reserva. Se admiten como máximo dos renovaciones por intento, hasta 90 minutos desde la reserva inicial. La renovación no consume intentos. Para devolver el trabajo usar la misma forma con `jobs.release`. Para fallos transitorios agregar `reason` entre `timeout`, `invalid_source` y `unavailable`. Vencimiento, devolución y fallo transitorio consumen un intento con espera de 5 y 10 minutos. El tercer intento sin éxito queda fallido. El estado al vencer se calcula sin cron.
- Para completar agregar `"refs":[{"prospect_id":"<uuid>","revision":3,"evidence":"source"}]` con revisiones actuales, sin repetir fichas. La única excepción al cierre con referencias es el descarte documentado de investigación. Si faltan resultados verificables, usar `needs_human_review`. La evidencia se valida contra la ficha en el momento del cierre. No se guarda una copia del contenido. Revisar los resultados antes de cualquier actuación humana.

## Verificación y próxima interfaz

Ejecutar `npm run typecheck`, `npm test` y `npm run test:postgres` en un clúster **descartable nuevo** en loopback según `test/postgres.integration.ts`. Las migraciones históricas crean roles de clúster, por lo que una base nueva dentro de un clúster ya usado no basta. La prueba mantiene una transacción abierta y verifica que otra conexión reserva la segunda fila.

## Propuestas públicas vinculadas a una búsqueda

Para `research_prospects` se requieren `radar` y `public_web` como fuentes, asignación exacta y los permisos existentes `jobs.claim`, `prospects`, `propose` y `jobs.complete` para el flujo completo. El formato anterior de `propose` sigue disponible fuera de una búsqueda. Durante la reserva usar este formato con el ID y el intento devueltos por Koi.

```json
{
  "name": "propose",
  "arguments": {
    "job_id": "2c012798-477e-410b-ac3b-53328fd560f1",
    "epoch": 1,
    "request_id": "6fb83fc5-74bb-42f9-acd3-12a1cb83207c",
    "business": {
      "company": "Escuela de ejemplo",
      "category": "escuelas-oratoria",
      "country": "AR",
      "offer": "A",
      "source_url": "https://escuela.example/cursos",
      "channels": {
        "website": "https://escuela.example",
        "instagram": "@escuela",
        "linkedin": "https://linkedin.com/company/escuela",
        "youtube": "https://youtube.com/@escuela"
      }
    }
  }
}
```

Usar únicamente canales empresariales públicos. Al menos uno de los cuatro debe corresponder a la fuente HTTPS, sin parámetros, secretos ni vínculos personales. Se admite un teléfono comercial internacional y un buzón genérico opcionales. No incluir nombres de particulares. El agente debe inspeccionar la fuente autorizada. Koi verifica correspondencia y registra el enlace, sin descargarlo ni certificar su titularidad. Las huellas y el resultado quedan en el registro privado de la ejecución. Las fichas nuevas quedan sin verificar, sin aprobación y con consentimiento desconocido. No se crea un lead CRM.

- `new` y `enriched` devuelven `prospect_id` y `revision` para cerrar con `evidence: "source"`. Agregar un destino nuevo requiere además los permisos de Radar `claim` y `observe`, coincidencia previa de canal y empresa, ficha sin verificar, sin actividad ni reserva y una fuente correspondiente al canal añadido. No se reemplazan campos existentes.
- `skipped` oculta la identidad y la causa de descarte. Si no hubo resultados aceptados, cerrar con `"refs": [], "zero": {"reason": "no_new_match", "proposal_request_id": "<request_id del descarte>"}` además de los datos de reserva y un request_id nuevo. Sin evidencia real, pasar a revisión humana. Se permiten hasta 60 intentos de propuesta por trabajo y hasta la cantidad de altas o enriquecimientos solicitada.
- Los operadores deben revisar los trabajos antiguos que usen exclusivamente Radar antes de habilitar búsquedas públicas. No se amplían sus fuentes automáticamente.

## Recuperar búsquedas interrumpidas

Una alta o un enriquecimiento en Radar persiste aunque el agente no llegue a cerrar la búsqueda. Después del primer cambio confirmado, el mismo agente puede renovar y terminar durante su reserva. Si la reserva vence, se devuelve o falla, el trabajo pasa a `needs_human_review` sin reintento automático. Los descartes sin cambios conservan la política normal de reintentos.

1. Consultar `jobs.list` con `{"status":"needs_human_review"}` desde una credencial autorizada. El código `recovery: "partial_research"` y `retry_at: null` identifican la interrupción. El panel diario agrupa estos casos con otras revisiones y fallos.
2. Una persona autorizada debe contrastar las fichas y fuentes de Radar con los recibos privados `agent_findings` del trabajo y su intento original. No volver a proponer los mismos canales, editar el intento, borrar recibos ni liberar manualmente el cupo.
3. Tras verificar los resultados, el operador puede cancelar el trabajo mediante la función privada documentada arriba. La cancelación conserva fichas y recibos. La operación no acredita resultados parciales como cierres ni habilita contactos. Si hace falta otra búsqueda, respetar las reglas de deduplicación y el cupo diario.

La migración conserva los cierres anteriores y aparta para revisión las búsquedas abiertas que ya tienen hallazgos de otro intento. Para una reserva todavía vigente del intento original se conserva la posibilidad de cierre.

## Resumen de administración

`GET /api/agent-jobs/summary` usa el JWT habitual del administrador y no acepta filtros ni identificadores. Requiere los dos flags de API y la habilitación del equipo en la base. Responde con `Cache-Control: no-store`. El día de Buenos Aires corresponde a la fecha de alta del trabajo. Solo se cuentan altas y enriquecimientos incluidos en cierres confirmados.

```json
{"day":"2026-12-31","queued":2,"leased":1,"completed":3,"review":1,"cancelled":0,"new":4,"enriched":1}
```

La vista puede ocultarse ante 403 o 404. Ante 401 renovar la sesión según el flujo vigente. Ante error temporal ofrecer reintento y nunca presentar ceros inventados. El contrato no incluye credenciales, destinos, datos de las fichas ni acciones de escritura.
