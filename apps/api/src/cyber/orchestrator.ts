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

/**
 * Is this container actually running right now?
 *
 * Containers are started with `--rm`, so a crash or an OOM kill makes the container VANISH while
 * the `lab_instances` row still says 'running' for the rest of its TTL. Without this check the UI
 * shows a green "Live at ..." banner and a countdown for a lab that is gone.
 */
async function containerAlive(name: string): Promise<boolean> {
  try {
    const { stdout } = await docker(['inspect', '-f', '{{.State.Running}}', name]);
    return stdout.trim() === 'true';
  } catch {
    return false; // `docker inspect` exits non-zero when the container no longer exists.
  }
}

/** Mark an instance row dead, and best-effort clean up whatever is left of it. */
async function reconcileDead(id: number, container: string, network: string) {
  await docker(['rm', '-f', container]).catch(() => {});
  await docker(['network', 'rm', network]).catch(() => {});
  await query(`update lab_instances set status='torn_down' where id=$1`, [id]);
}

/**
 * Wait until the lab's mapped port actually answers.
 *
 * `docker run -d` returns as soon as the container is created, which is well before the app inside
 * it binds its port. Returning then means the user opens the URL and gets a connection refused on
 * a lab we just told them was live. The lab generator already polls like this before publishing.
 */
async function waitForPort(port: number, timeoutMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2500) });
      // Any HTTP answer means the socket is being served — 401/402/404 are all "up" for a lab.
      if (res.status > 0) return true;
    } catch { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 700));
  }
  return false;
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

  // Reuse an existing running instance — but only if its container is genuinely still up.
  // Handing back the row unconditionally is what made "Restart" a no-op after a crash: the row
  // said running, so every start returned the URL of a container that no longer existed.
  const existing = await query<{ id: number; access_url: string; container: string; network: string }>(
    `select id, access_url, container, network from lab_instances where user_id=$1 and lab_id=$2 and status='running'`,
    [userId, lab.id],
  );
  for (const row of existing.rows) {
    if (await containerAlive(row.container)) return { instanceId: row.id, accessUrl: row.access_url, reused: true };
    await reconcileDead(row.id, row.container, row.network);
  }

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
    // Only record the instance once it actually serves traffic. Otherwise the client gets a "Live"
    // banner for a URL that refuses connections, or for a container that already crash-looped out.
    if (!(await waitForPort(port))) {
      throw Object.assign(new Error('The lab container started but never began serving on its port. It may have crashed on boot — try again.'), { statusCode: 503 });
    }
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
  // No matching running row: say so instead of reporting a stop that never happened.
  if (!row) return { ok: false, error: 'That lab instance is not running.' };

  // A failed `rm -f` used to be swallowed while the row was flipped to torn_down anyway, which
  // left the container alive and holding its port, now invisible to the app. Keep the row as-is
  // when removal fails so the next reap (or stop) tries again.
  const removed = await docker(['rm', '-f', row.container]).then(() => true).catch(() => false);
  if (!removed && (await containerAlive(row.container))) {
    return { ok: false, error: 'Could not stop the lab container. Check that Docker is responding.' };
  }
  await docker(['network', 'rm', row.network]).catch(() => {});
  await query(`update lab_instances set status='torn_down' where id=$1`, [instanceId]);
  return { ok: true };
}

export async function listInstances(userId: number) {
  const res = await query(
    `select li.id, l.slug, l.title, li.status, li.access_url, li.started_at, li.expires_at, li.container, li.network
       from lab_instances li join labs l on l.id=li.lab_id
      where li.user_id=$1 and li.status='running' order by li.started_at desc`,
    [userId],
  );
  // Reconcile against Docker before answering. `--rm` containers disappear when they crash, and a
  // row that still says 'running' rendered as a green "Live" card with a ticking countdown.
  const live: typeof res.rows = [];
  for (const r of res.rows) {
    if (await containerAlive(r.container)) live.push(r);
    else await reconcileDead(r.id, r.container, r.network);
  }
  return live.map((r) => ({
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
  // Was this lab already captured? Everything downstream — the points we report and whether this
  // submission counts as activity — depends on it. Resubmitting a flag you already hold is not a
  // new solve, and reporting it as one is what let the flag streak be farmed by retyping a flag.
  const prior = await query(
    'select 1 as hit from lab_solves where user_id=$1 and lab_id=$2',
    [userId, lab.id],
  );
  const firstSolve = correct && prior.rows.length === 0;

  // Log the attempt for rate-limiting/forensics, but only count a correct one once: the streak in
  // getCyberOverview reads this table, and a duplicate row there grew the streak while the heatmap
  // beside it (which is deduped per user+lab) stayed blank for the same day.
  if (!correct || firstSolve) {
    await query('insert into flag_submissions (user_id, lab_id, correct) values ($1,$2,$3)', [userId, lab.id, correct]);
  }
  if (firstSolve) {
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
  // `alreadySolved` lets the client say "correct — you'd already captured this one" instead of
  // toasting "+300 points" for a re-solve that awarded nothing.
  return { correct, points: firstSolve ? lab.points : 0, alreadySolved: correct && !firstSolve };
}
