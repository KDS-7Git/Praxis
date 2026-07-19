# Cyber Range — free cybersecurity learning with real labs

The flagship differentiator: hands-on cybersecurity, free, with **actual vulnerable environments**
to attack — not just reading. This is the part existing platforms gate or omit. It is also the
part with the most safety responsibility, so isolation is a first-class design concern.

## Learning philosophy

Every concept is taught **offense + defense + why**: exploit it in a lab, then fix it, then
understand the root cause. Tracks map to real goals:

| Track | Covers | Ends with |
|-------|--------|-----------|
| Web Exploitation | OWASP Top 10 hands-on: SQLi, XSS, SSRF, IDOR, auth bypass, deserialization | A multi-stage web CTF |
| Binary & Reversing | stack/heap basics, ROP intro, static/dynamic analysis | crackme + pwn challenges |
| Network & Recon | scanning, enumeration, MITM, traffic analysis | attack a small network range |
| Pentest Methodology | recon → foothold → privesc → report | full boot-to-root box + a written report |
| Bug Bounty | recon at scale, common real-world bugs, responsible disclosure & report writing | a mock disclosure |
| Crypto | classic breaks, padding oracles, hashing pitfalls | crypto CTF set |
| Blue Team / Fundamentals | logging, detection, hardening the very boxes you just broke | harden a vulnerable box |

Progression is **capture-the-flag style**: each lab has flags; submitting a flag proves you did
the work, feeds the heatmap, and updates the skill graph like any other solve.

## Lab architecture

A lab is a declarative template that the **Lab Orchestrator** instantiates on demand, per user,
in isolation, with a lifetime.

```
labs/templates/<lab-id>/
  manifest.yaml        # metadata, difficulty, flags, hints, category
  docker-compose.yml   # the vulnerable environment (isolated network)
  flags/               # flag definitions (per-instance randomized where possible)
  guide/               # learning material, objectives, hint ladder
  solution/            # walkthrough (gated, revealed after solve or on request)
```

```
User clicks "Start lab"
      │
      ▼
Lab Orchestrator ── creates ──▶ isolated Docker network + containers (unique per user/instance)
      │                          · no route to host or LAN (egress firewalled)
      │                          · CPU/RAM/time quotas, auto-teardown TTL
      ▼
Web terminal / VPN ──▶ user attacks the instance ──▶ submits flag ──▶ verified ──▶ progress++
```

### Isolation & safety (non-negotiable)

- **Network jail:** each lab runs in its own Docker network with **no egress** to the internet,
  the host, or your LAN by default (internal network + egress firewall). The vulnerable box can't
  be used as a pivot to your real machines.
- **Blast-radius limits:** per-instance CPU/memory/pids quotas, read-only host mounts, dropped
  Linux capabilities, seccomp profile, non-root where possible.
- **Ephemeral:** every instance has a TTL and is destroyed + recreated fresh; no state leaks
  between sessions or users.
- **Upgrade path for untrusted code:** for labs where the *user* runs arbitrary exploits, the
  design allows swapping Docker for **Firecracker microVMs / gVisor** for kernel-level isolation.
  This is why the orchestrator is a separate service with a narrow interface.
- **On a Pi:** heavy labs are marked `requires: pc` and only offered in profiles where a PC
  worker exists; lightweight web labs still run on the Pi.

### Access to a running lab

- **Web-based terminal** (ttyd/wetty over the reverse proxy) for CLI labs — nothing to install.
- **Browser** straight to the vulnerable web app for web labs.
- **Per-lab WireGuard** profile for network/pentest labs that need a real attacker box (Kali
  container) inside the jail.

## Lab & content generation

- A library of **hand-authored, verified** core labs ships first (safety and quality matter too
  much to fully trust generation on day one).
- The AI layer then **assists**: generating new challenge variants (randomized flags/params),
  writing guides and hint ladders, and drafting new labs from a spec — but **every generated lab
  is validated in a sandbox** (does it build? is the flag actually capturable? does the intended
  exploit work?) before it's published to `labs/templates/`.
- Generated walkthroughs are cached, versioned, and reviewable — not produced live per user.

## Ethics & scope

Praxis teaches offensive security **for defense, CTFs, and authorized testing**. Labs are
self-contained targets you own. Content consistently pairs every technique with responsible-use
framing, legal context (authorization, scope, disclosure), and the defensive fix. No content
targets real third-party systems.
