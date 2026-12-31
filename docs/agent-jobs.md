# Trabajos privados por MCP

Una solicitud de chat crea un trabajo cuando el cliente conectado llama a `jobs.enqueue` y recibe un ID. El agente que lo reserva ejecuta la tarea. Koi guarda las reservas, el resultado y la auditoría. El servidor de la cola no llama a proveedores, genera contenido, registra contactos, aprueba mensajes ni realiza envíos. El presupuesto es cero. Ningún proveedor queda conectado o programado al instalar esta fase.

## Habilitación y reversión

1. Probar primero en un entorno aislado con copia recuperable. Requiere Radar v2 y PostgreSQL 15 o superior. Aplicar por el runner la migración incremental `20261216220000_agent_jobs.sql` sobre el piloto completo. Verificar el historial del runner antes de migrar. Las tablas privadas usan RLS sin políticas de acceso directo.
2. Mantener `KOI_RADAR_ENABLED=true` y configurar `KOI_AGENT_JOBS_ENABLED=true` al iniciar la API. El valor predeterminado oculta las herramientas y las excluye de la oferta OAuth. Con operador privilegiado habilitar únicamente el equipo aprobado mediante la consulta parametrizada `insert into koi_private.agent_job_enabled(workspace_id) values ($1) on conflict do nothing`. Sin esa fila la base rechaza incluso llamadas RPC directas.
3. Asignar una credencial distinta a cada cliente. Para OAuth registrar ID, redirección HTTPS exacta y scopes explícitos en `KOI_MCP_CLIENTS`. Requiere consentimiento nuevo de administrador. El acceso dura 15 minutos y la sesión hasta siete días. Para stdio usar `scripts/mcp-stdio.ts` con JWT propio y capacidad privada de corta duración, almacenados fuera del chat. Nunca compartir credenciales entre procesos ni otorgar permisos para envíos.
4. Verificar `tools/list` con cada identidad y probar un trabajo ficticio. Para cortar el acceso también a RPC, borrar primero la habilitación mediante `delete from koi_private.agent_job_enabled where workspace_id=$1`. Revocar las autorizaciones nuevas, desactivar el flag y reiniciar. Las reservas de Radar vencen solas. Conservar la migración y el historial al volver a la versión anterior de la API. El flag HTTP por sí solo no deshabilita una RPC de Supabase.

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
      "count": 5,
      "allowed_sources": ["radar"],
      "budget": 0,
      "send": false
    }
  }
}
```

Usar un nicho genérico en minúsculas ASCII con guiones, sin datos personales. País de dos letras mayúsculas. Fuentes admitidas sin repetir entre `radar`, `public_web` y `official_registry`. La lista delimita la instrucción. Koi no controla la navegación de un proveedor externo. Configurar en cada cliente acceso gratuito únicamente a fuentes autorizadas o limitarlo a Radar. No incluir URL, secretos, nombres de personas, texto libre ni ID de usuario o equipo.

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
- Listar con `{"status":"queued","offset":0}` en páginas de 50. Reservar con `{"request_id":"<uuid>","kind":"research_prospects"}` o un `id` concreto. Si devuelve null, detenerse. La siguiente consulta usa un nuevo UUID. Cada escritura usa un UUID distinto. Ante duda por corte de red repetir exactamente la misma petición. La clave está asociada a la credencial y al hash de la petición. La repetición devuelve el estado actual sin repetir la operación. La rutina diaria es única por equipo, fecha de Buenos Aires, tipo y nicho, y por ficha para tareas individuales. Cambiar país o cantidad sobre la misma clave genera conflicto.
- Para una ficha específica se requiere también `claim`. La reserva de Radar se hace dentro de la misma transacción. No volver a reservarla por separado. Usar la revisión devuelta para `observe` o `draft` y guardar la revisión nueva. Para búsquedas usar `prospects`, `duplicates` y, si corresponde, `propose`. El alcance de la cola no da acceso al contenido de una ficha.
- Guardar `id`, `epoch` y `deadline`. Mientras se trabaja renovar antes de 30 minutos con `{"request_id":"<uuid>","id":"<job>","epoch":1}`. Detenerse si se pierde la reserva. La renovación no consume intentos. Para devolver el trabajo usar la misma forma con `jobs.release`. Para fallos agregar `reason` entre `timeout`, `blocked`, `invalid_source` y `unavailable`. Vencimiento, devolución y fallo consumen un intento con espera de 5 y 10 minutos. El tercer intento sin éxito queda fallido. El estado al vencer se calcula sin cron.
- Para completar agregar `"refs":[{"prospect_id":"<uuid>","revision":3,"evidence":"source"}]` con revisiones actuales, sin repetir fichas. Se permiten listas vacías en búsquedas e informes sin hallazgos. La evidencia se valida contra la ficha en el momento del cierre. No se guarda una copia del contenido. Revisar los resultados antes de cualquier actuación humana.

## Verificación y próxima interfaz

Ejecutar `npm run typecheck`, `npm test` y `npm run test:postgres` en un clúster **descartable nuevo** en loopback según `test/postgres.integration.ts`. Las migraciones históricas crean roles de clúster, por lo que una base nueva dentro de un clúster ya usado no basta. La prueba mantiene una transacción abierta y verifica que otra conexión reserva la segunda fila.

Una próxima vista de Radar puede mostrar estado, intento, plazo y enlaces a las fichas autorizadas. Requiere definir acceso humano específico y textos de consentimiento de los nuevos permisos. No colocar capacidades de agentes ni secretos de API en el frontend.
