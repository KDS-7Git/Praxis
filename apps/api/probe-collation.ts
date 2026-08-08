import { query } from './src/db.js';
import { D } from './src/dialect.js';
const one = async (label: string, sql: string) => {
  try { const r = await query<any>(sql); console.log(label, '=> OK', JSON.stringify(r.rows.slice(0, 3))); }
  catch (e) { console.log(label, '=> THROWS', e instanceof Error ? e.message : e); }
};
await one('version', 'select version() as v, @@collation_server as cs, @@collation_connection as cc');
await one('db default', "select default_character_set_name c, default_collation_name l from information_schema.schemata where schema_name = database()");
await one('col collations', "select table_name t, column_name c, collation_name l from information_schema.columns where table_schema=database() and table_name in ('embeddings','lessons','resources','problems','plans','app_settings') and collation_name is not null order by table_name, column_name");
console.log('asText emits:', D.asText('l.id'));
await one('embeddings join (asText, the real backfill probe)', `select count(*) n from lessons l where not exists (select 1 from embeddings e where e.source_type='lesson' and e.source_id=${D.asText('l.id')})`);
await one('resources join (asText)', `select count(*) n from resources r where not exists (select 1 from embeddings e where e.source_type='resource' and e.source_id=${D.asText('r.id')})`);
process.exit(0);
