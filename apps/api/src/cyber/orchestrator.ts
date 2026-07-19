import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { query } from '../db.js';
import { config } from '../config.js';
import { upsertNothing } from '../dialect.js';
import { LABS_DIR, readManifest, getLab, sha256 } from './service.js';

const exec = promisify(execFile);
const docker = (args: string[]) => exec('docker', args, { timeout: 120_000 });

/**
 * Docker-backed lab orchestrator. Each instance runs in its own per-instance
 * network with dropped capabilities, resource quotas, no-new-privileges, bound
 * only to 127.0.0.1, and a TTL. docs/CYBERSEC_LABS.md describes the production
 * hardening (egress firewall + Firecracker/gVisor microVMs) this upgrades to.
 */

async function imageExists(image: string): Promise<boolean> {
  const { stdout } = await docker(['images', '-q', image]);
  return stdout.trim().length > 0;
}

async function ensureImage(slug: string): Promise<string> {
  const image = `praxis-lab-${slug}`;
  if (!(await imageExists(image))) {
    await docker(['build', '-t', image, join(LABS_DIR, slug)]);
  }
  return image;
}

export async function startLab(userId: number, slug: string) {
  const lab = await getLab(userId, slug);
  if (!lab) throw Object.assign(new Error('Lab not found'), { statusCode: 404 });
  const manifest = await readManifest(slug);
  if (!manifest) throw Object.assign(new Error('Lab template missing'), { statusCode: 500 });

  // Reuse an existing running instance if present.
  const existing = await query(
    `select id, access_url from lab_instances where user_id=$1 and lab_id=$2 and status='running'`,
    [userId, lab.id],
  );
  if (existing.rows.length) return { instanceId: existing.rows[0].id, accessUrl: existing.rows[0].access_url, reused: true };

  const image = await ensureImage(slug);
  const token = randomBytes(4).toString('hex');
  const name = `praxis-lab-${slug}-${token}`;
  const network = `praxis-net-${token}`;
  const port = 20000 + Math.floor(Math.random() * 20000);
  const accessUrl = `http://localhost:${port}/`;

  const expiresAt = new Date(Date.now() + config.labDefaultTtlMin * 60_000).toISOString();
  try {
    await docker(['network', 'create', network]).catch(() => {});
    await docker([
      'run', '-d', '--rm',
      '--name', name,
      '--network', network,
      '-p', `127.0.0.1:${port}:${manifest.containerPort}`,
      '--memory=256m', '--cpus=0.5', '--pids-limit=256',
      '--cap-drop=ALL', '--security-opt', 'no-new-privileges',
      '-e', `FLAG=${manifest.flag}`,
      image,
    ]);
    const inst = await query<{ id: number }>(
      `insert into lab_instances (user_id, lab_id, status, container, network, access_url, expires_at)
       values ($1,$2,'running',$3,$4,$5,$6) returning id`,
      [userId, lab.id, name, network, accessUrl, expiresAt],
    );
    return { instanceId: inst.rows[0].id, accessUrl, expiresAt, reused: false };
  } catch (err) {
    // Never leave an orphaned container/network if run or the DB insert failed.
    await docker(['rm', '-f', name]).catch(() => {});
    await docker(['network', 'rm', network]).catch(() => {});
    throw err;
  }
}

export async function stopLab(userId: number, instanceId: number) {
  const res = await query(
    `select container, network from lab_instances where id=$1 and user_id=$2 and status='running'`,
    [instanceId, userId],
  );
  const row = res.rows[0];
  if (row) {
    await docker(['rm', '-f', row.container]).catch(() => {});
    await docker(['network', 'rm', row.network]).catch(() => {});
    await query(`update lab_instances set status='torn_down' where id=$1`, [instanceId]);
  }
  return { ok: true };
}

export async function listInstances(userId: number) {
  const res = await query(
    `select li.id, l.slug, l.title, li.status, li.access_url, li.started_at, li.expires_at
       from lab_instances li join labs l on l.id=li.lab_id
      where li.user_id=$1 and li.status='running' order by li.started_at desc`,
    [userId],
  );
  return res.rows.map((r) => ({
    instanceId: r.id, slug: r.slug, title: r.title, status: r.status,
    accessUrl: r.access_url, startedAt: new Date(r.started_at).toISOString(),
    expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
  }));
}

/** Tear down expired instances. Called by the scheduler. */
export async function reapExpiredLabs(): Promise<number> {
  const res = await query(
    `select id, container, network from lab_instances where status='running' and expires_at < now()`,
  );
  for (const r of res.rows) {
    await docker(['rm', '-f', r.container]).catch(() => {});
    await docker(['network', 'rm', r.network]).catch(() => {});
    await query(`update lab_instances set status='expired' where id=$1`, [r.id]);
  }
  return res.rows.length;
}

export async function submitFlag(userId: number, slug: string, flag: string) {
  const res = await query('select id, flag_hash, title, category, points from labs where slug=$1', [slug]);
  const lab = res.rows[0];
  if (!lab) return { correct: false, error: 'Lab not found' };
  const correct = sha256(flag.trim()) === lab.flag_hash;
  await query('insert into flag_submissions (user_id, lab_id, correct) values ($1,$2,$3)', [userId, lab.id, correct]);
  if (correct) {
    await query(
      `insert into lab_solves (user_id, lab_id) values ($1,$2) ${upsertNothing('user_id, lab_id', 'lab_id')}`,
      [userId, lab.id],
    );
    // Feed the unified heatmap / activity: a captured flag counts as practice.
    await query(
      `insert into problems (platform, platform_problem_id, name, tags)
       values ('lab',$1,$2,$3) ${upsertNothing('platform, platform_problem_id', 'name')}`,
      [slug, lab.title, ['lab', lab.category]],
    );
    await query(
      `insert into submissions (user_id, platform, platform_submission_id, platform_problem_id, verdict, submitted_at)
       values ($1,'lab',$2,$3,'OK',now())
       ${upsertNothing('user_id, platform, platform_submission_id', 'verdict')}`,
      [userId, `${slug}-${userId}`, slug],
    );
  }
  return { correct, points: correct ? lab.points : 0 };
}
