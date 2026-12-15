# Estadísticas de Meta Ads

`GET /api/crm/stats/meta` consulta la Marketing API (Graph Insights) en el servidor y cruza el resultado con los leads del espacio. No usa el token de Zernio. Las credenciales quedan en el entorno de la API.

El panel de `https://leads.koistudio.com.ar` está en el repositorio `koi-leads-web`, que no forma parte de este proyecto. Hasta que esa pantalla sume una vista que llame a este endpoint, el informe existe en la API y no aparece solo en Estadísticas. La vista de Anuncios a WhatsApp y la de Instagram siguen igual.

## Qué devuelve

Misma sesión que el resto del CRM y el mismo período que WhatsApp e Instagram: `from` y `to` en ISO, días completos de Argentina, `to` exclusivo. `refresh=1` fuerza una consulta nueva si la anterior tiene más de 15 segundos. `account=act_…` limita a una cuenta configurada.

La respuesta trae, por moneda:

- totales de la cuenta (el alcance es el del período, no la suma de los anuncios);
- serie diaria de inversión, impresiones, clics, resultados de Meta y leads del CRM cruzados;
- filas de campaña, conjunto y anuncio con inversión, impresiones, alcance, clics, CTR, CPC, CPM, resultados, costo por resultado, leads cruzados y costo por lead cruzado.

`results` es un solo tipo de acción de Meta, en este orden: formulario (`onsite_conversion.lead_grouped`), `lead`, lead de pixel, lead web, lead offsite, o conversación de mensajería iniciada. No se suman entre sí porque Meta repite el mismo evento con varios nombres. El costo por resultado es inversión dividida por ese número.

Los estados son `ready`, `partial`, `not_configured`, `expired`, `permission_required` y `unavailable`. Un token ausente o vencido responde 200 con ese estado para que la pantalla pueda explicarlo. Si el token falla y había una consulta de los últimos minutos guardada en el proceso, se muestran esos números con `stale: true`.

La caché de insights dura 5 minutos por período y cuenta. Los leads se leen en cada pedido. No hay un worker periódico: la primera apertura después del vencimiento de la caché llama a Meta.

## Cómo conseguir el token

1. En [Meta for Developers](https://developers.facebook.com/apps/) crear una app de tipo Business, o usar la app del estudio si ya existe.
2. En el Business Manager, crear un usuario del sistema con acceso a las cuentas publicitarias de Koi (Cubiko, Toki, Zyro y las demás que paguen anuncios). El rol puede ser de solo lectura.
3. Generar un token de ese usuario del sistema. Para informes alcanza el permiso `ads_read`. No hace falta `ads_management`: ese permiso permite crear y pausar anuncios, y esta integración no escribe nada.
4. Pegar el token en `META_ACCESS_TOKEN` y los ids en `META_AD_ACCOUNT_IDS` (`act_123` o `123`, separados por coma). Opcionalmente `META_APP_SECRET` para que cada llamada lleve `appsecret_proof`, y `META_WORKSPACE_ID` si no están configurados el espacio de Zernio ni el de Evolution.
5. Reiniciar la API. No hace falta migrar la base.

Un token de usuario corto (una o dos horas) sirve para probar. Para el servidor hace falta un token que no caduque en la hora: el del usuario del sistema no vence por el login de una persona. La alternativa es un token de usuario de larga duración (unos 60 días) renovado antes del vencimiento. Cuando vence, el informe pasa a `expired` y no corta el resto de la API.

La versión de Graph por defecto es `v25.0` (vigente hasta febrero de 2027). `META_GRAPH_VERSION=v27.0` usa la versión publicada en noviembre de 2026. Los días de la inversión son los de la zona horaria de la cuenta publicitaria; el selector del panel usa días de Argentina. Si la cuenta no está en Argentina, los bordes del día pueden no coincidir con Ads Manager.

## Cómo se cruzan los leads

Los leads no tienen campaña, anuncio ni UTM como columnas. Guardan `source` (texto libre, hasta 250 caracteres), `product` (`cubiko`, `zyro`, `toki`, `estudio` o vacío) y `extra` (columnas de una importación que no mapearon a teléfono, nombre, empresa o email; la clave queda como `7:utm_campaign`).

Un lead del período cuenta para una fila si:

1. el origen o alguna columna extra trae el id del anuncio, del conjunto o de la campaña que Meta devolvió para esas fechas; o
2. el origen, o `utm_campaign` cuando no es numérico, coincide con el nombre de una campaña y ese nombre es único en el período.

El producto no atribuye. Todos los leads de Cubiko no se asignan a la campaña que dice Cubiko. Un id que no tuvo entrega en el período queda como huérfano y no se le inventa costo. Un origen `facebook`, `instagram`, `meta` o un `fbclid` sin id entra en `matching.metaSourcedUnmatched`.

Si Inbox está configurado, las consultas de WhatsApp ya guardadas en `stats_first_touch` se suman aparte (`inboxConsultations`). No se mezclan con los leads del CRM: una conversación puede ser el mismo contacto que un lead y contarla dos veces inflaría el costo. El costo por consulta de WhatsApp ya existe en Anuncios a WhatsApp; acá se repite al lado de la inversión de toda la cuenta, no solo de los anuncios click-to-WhatsApp.

`matching.gaps` lista estos límites en cada respuesta.

## Qué no hace

- No descarga leads de formularios instantáneos de Meta. Esos contactos entran al CRM solo si alguien los importa o los carga a mano, y el cruce depende de que el archivo traiga el id.
- No modifica campañas, presupuestos ni estados.
- No comparte la caché entre reinicios del proceso. Después de un deploy, la primera consulta vuelve a llamar a Meta.
