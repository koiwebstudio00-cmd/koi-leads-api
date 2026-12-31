import { runSchemaMigrations } from './schema-migrations.ts'

// Staging/production migrations and traffic are independent opt-ins. A runtime
// service can use a previously migrated schema without storing migration secrets.
export async function prepareRadar(
  env: NodeJS.ProcessEnv,
  probe: () => Promise<boolean>,
  migrate = runSchemaMigrations,
) {
  try {
    if (env.KOI_RADAR_MIGRATE === 'true') {
      if (!env.KOI_MIGRATION_DATABASE_URL?.trim()) return false
      if (!(await migrate(env))) return false
    }
    return env.KOI_RADAR_ENABLED === 'true' && (await probe()) === true
  } catch {
    return false
  }
}
