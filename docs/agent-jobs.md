# Trabajos privados por MCP

Una solicitud de chat crea un trabajo cuando el cliente conectado llama a `jobs.enqueue` y recibe un ID. El agente que lo reserva ejecuta la tarea. Koi guarda las reservas, el resultado y la auditoría. El servidor de la cola no llama a proveedores, genera contenido, registra contactos, aprueba mensajes ni realiza envíos. El presupuesto es cero. Ningún proveedor queda conectado o programado al instalar esta fase.

## Habilitación y reversión

1. Probar primero en un entorno aislado con copia recuperable. Requiere Radar v2 y PostgreSQL 15 o superior. Aplicar por el runner las migraciones `20261216220000_agent_jobs.sql` y `20261216230000_agent_job_limits.sql` sobre el piloto completo. Verificar el historial del runner antes de migrar. La segunda migración desactiva todos los equipos, libera reservas anteriores vinculadas y aparta los trabajos abiertos para revisión privada. No inventa una oferta para el histórico. Las tablas privadas usan RLS sin políticas de acceso directo.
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

Ejemplo de petición para un administrador conectado con permiso `jobs.enqueue`. “Buscá hasta cinco escuelas de oratoria de Argentina en Radar. No contactes a nadie. Devolveme el identificador del trabajo”. El cliente llama a `tools/call` con estos parámetros y un UUID nuevo.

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
      "allowed_sources": ["radar"],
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
- Para una ficha específica se requiere también `claim`. La reserva de Radar se hace dentro de la misma transacción. No volver a reservarla por separado. Usar la revisión devuelta para `observe` o `draft`, incluir `job_id` y `epoch` en la llamada y guardar la revisión nueva. El cierre comprueba la escritura y el evento de la misma credencial y revisión posteriores a la reserva. Para búsqueda, revisión e informe leer cada ficha mediante `prospects` con solo `id`, `job_id` y `epoch`. Referenciar la revisión leída con evidencia `source`. Esa lectura demuestra acceso a la ficha y su fuente durante el intento. La evaluación cualitativa sigue a cargo de una persona. Para búsquedas usar `prospects`, `duplicates` y, si corresponde, `propose`. La propuesta actual no carga país ni categoría, por lo que una ficha nueva sin clasificar no sirve como evidencia hasta su clasificación en Radar. El alcance de la cola no da acceso al contenido de una ficha.
- Guardar `id`, `epoch` y `deadline`. Mientras se trabaja renovar antes de 30 minutos con `{"request_id":"<uuid>","id":"<job>","epoch":1}`. Detenerse si se pierde la reserva. Se admiten como máximo dos renovaciones por intento, hasta 90 minutos desde la reserva inicial. La renovación no consume intentos. Para devolver el trabajo usar la misma forma con `jobs.release`. Para fallos transitorios agregar `reason` entre `timeout`, `invalid_source` y `unavailable`. Vencimiento, devolución y fallo transitorio consumen un intento con espera de 5 y 10 minutos. El tercer intento sin éxito queda fallido. El estado al vencer se calcula sin cron.
- Para completar agregar `"refs":[{"prospect_id":"<uuid>","revision":3,"evidence":"source"}]` con revisiones actuales, sin repetir fichas. No se admite cerrar sin referencias. Si faltan resultados verificables, usar `needs_human_review`. La evidencia se valida contra la ficha en el momento del cierre. No se guarda una copia del contenido. Revisar los resultados antes de cualquier actuación humana.

## Verificación y próxima interfaz

Ejecutar `npm run typecheck`, `npm test` y `npm run test:postgres` en un clúster **descartable nuevo** en loopback según `test/postgres.integration.ts`. Las migraciones históricas crean roles de clúster, por lo que una base nueva dentro de un clúster ya usado no basta. La prueba mantiene una transacción abierta y verifica que otra conexión reserva la segunda fila.

Una próxima vista de Radar puede mostrar estado, intento, plazo y enlaces a las fichas autorizadas. Requiere definir acceso humano específico y textos de consentimiento de los nuevos permisos. No colocar capacidades de agentes ni secretos de API en el frontend.
