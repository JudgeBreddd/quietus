import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/badge';

export function DocsView() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Docs & Quick Guide</h1>
        <p className="text-sm text-muted-foreground">
          The gateway to a stable stack: a plain-English guide to every knob in Quietus.
        </p>
      </div>

      <Card className="border-primary/30 bg-primary/5">
        <CardHeader>
          <CardTitle>Mission Statement</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2.5 text-xs leading-relaxed text-muted-foreground">
          <p>
            Self-hosted Docker operators need reliable automation that respects custom Compose stacks without breaking databases or flooding chat with routine alerts. Blind auto-updaters overwrite breaking major releases, notify-only watchers create manual chores, and cookie-cutter management panels ignore hand-built Compose files, proxy labels, and host conventions.
          </p>
          <p>
            Quietus closes that gap with one unified control plane. It connects to your existing Docker Compose folders and detect-only watchers (What's Up Docker (WUD), Docker Image Update Notifier (DIUN), or custom webhooks), routes every stack through an explicit update tier (<code>unassigned</code>, <code>auto-all</code>, <code>auto-minor</code>, <code>agent-only</code>, or <code>pinned</code>), backs up databases and volumes before modifying containers, and rolls back automatically when health checks fail. When an upgrade or crash requires judgment, a sequential work queue hands the job to an ephemeral sandboxed agent restricted to a scoped HTTP API with no host filesystem or Docker socket access.
          </p>
          <p className="text-foreground/90">
            Quietus gives operators full Compose lifecycle control, host-wide image hygiene, comment-preserving bulk label macros, and quiet self-healing that escalates only when human intervention is genuinely required.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>1. How much should Quietus update by itself?</CardTitle>
          <CardDescription>Every new container starts in Unassigned so nothing changes until you classify it.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2.5 text-sm">
          <div className="flex flex-wrap items-start gap-2 rounded-md border border-border p-3">
            <Badge variant="default">Update everything <span className="ml-1 font-mono opacity-70">auto-all</span></Badge>
            <p className="text-xs text-muted-foreground">
              <strong className="text-foreground">Hands-off utilities:</strong> Quietus automatically updates any new version (patch, minor, or major). A new major version of a Postgres database is tried on a copy first, then its data is moved; if anything is missing, the old version comes back. Best for stateless tools like Homepage, Node Exporter, cAdvisor, Diun, Socket Proxy, or dashboards you don't store critical data in.
            </p>
          </div>
          <div className="flex flex-wrap items-start gap-2 rounded-md border border-border p-3">
            <Badge variant="default">Small updates only <span className="ml-1 font-mono opacity-70">auto-minor</span></Badge>
            <p className="text-xs text-muted-foreground">
              <strong className="text-foreground">Most everyday apps (recommended default):</strong> Quietus backs up and auto-updates safe bug-fix and minor releases (e.g. <code>2.1.0 → 2.2.0</code>), rolling back if health fails. When a big <strong>major</strong> version drops (<code>2.x → 3.0</code>), it queues a sandboxed AI agent to read release notes, back up, upgrade, and verify. An app tagged <code>protected</code> gets the small updates too; a major one waits for you. Best for services like n8n, Vaultwarden, Traefik, Pi-hole, Tududi, Home Assistant, Audiobookshelf, Immich, Nextcloud.
            </p>
          </div>
          <div className="flex flex-wrap items-start gap-2 rounded-md border border-border p-3">
            <Badge variant="secondary">Agent checks each one <span className="ml-1 font-mono opacity-70">agent-only</span></Badge>
            <p className="text-xs text-muted-foreground">
              <strong className="text-foreground">Sensitive apps:</strong> Never auto-updated directly. Every update goes through the sandboxed agent queue with release-note checks, backup, and rollback.
            </p>
          </div>
          <div className="flex flex-wrap items-start gap-2 rounded-md border border-border p-3">
            <Badge variant="outline">Never update <span className="ml-1 font-mono opacity-70">pinned</span></Badge>
            <p className="text-xs text-muted-foreground">
              <strong className="text-foreground">Stay put (databases & special pins):</strong> Quietus ignores update alerts for this stack. Best for standalone Postgres, MySQL, Redis, Valkey, or anything locked to a specific version.
            </p>
          </div>
          <div className="flex flex-wrap items-start gap-2 rounded-md border border-border p-3">
            <Badge variant="warning">Only watch <span className="ml-1 font-mono opacity-70">unassigned</span></Badge>
            <p className="text-xs text-muted-foreground">
              <strong className="text-foreground">Inbox (notify-only):</strong> Quietus watches health and shows it on Overview, but will never update or auto-heal it until you assign one of the tiers above.
            </p>
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>2. Behavior Tags (mix & match)</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-xs text-muted-foreground">
            <p><strong className="text-foreground">blue-green:</strong> For stateless web apps only (no backup: the container is replaced in place and health-checked; add shadow-dry-run to test the image first). Do not put on databases.</p>
            <p><strong className="text-foreground">protected:</strong> Marks a crown-jewel service (disables blue/green shortcut and forces backup-first). Another stack that would write to its data is refused, unless you list it in Settings under Trusted Writers.</p>
            <p><strong className="text-foreground">shadow-dry-run:</strong> Boots the new image in an isolated internal network (read-only bind mounts, no host ports) to verify startup/health before touching the live stack.</p>
            <p><strong className="text-foreground">window:HH-HH:</strong> Restricts auto-updates to a local machine time window (e.g. <code>window:02-05</code> for 02:00-05:00, or <code>window:22-04</code> overnight). Updates detected outside the window wait and run automatically when the window opens (set <code>TZ</code> in Quietus's compose file to match your timezone).</p>
            <p><strong className="text-foreground">http-probe:</strong> Tells Quietus to check your HTTP Health Probe URL in addition to Docker's status.</p>
            <p><strong className="text-foreground">no-auto-heal:</strong> Quietus will not spawn an agent if this stack stops or goes unhealthy (good for apps you intentionally turn off, like Palworld or Ollama).</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>3. Agent API Levels (L0-L3)</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-xs text-muted-foreground">
            <p>Sandboxed agents never get <code>docker.sock</code> or host files. They only call Quietus's API, capped by this level (and you can edit every level in <strong>Agents & API</strong>):</p>
            <p><strong className="text-foreground">L0 Read-Only:</strong> Can only read logs, compose files, and runbooks; cannot change anything.</p>
            <p><strong className="text-foreground">L1 Safe Ops:</strong> Can restart, back up, restore, and check health. Good default for routine fixes.</p>
            <p><strong className="text-foreground">L2 Stack Ops:</strong> Can also install the waiting update (backup first, rolled back if it fails), edit <code>docker-compose.yml</code>/<code>.env</code> (saving a <code>.bak</code> first), run compose up, and run allowlisted app commands (like Nextcloud <code>occ upgrade</code>). Needed for major upgrades.</p>
            <p><strong className="text-foreground">L3 Custom:</strong> Adds your own custom command templates allowlisted in Agents & API.</p>
            <p>Stop, recreate, pull and remove are off at every level until you tick them there.</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>4. Pluggable Watchers (WUD / DIUN)</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-xs text-muted-foreground">
            <p>Quietus does <strong>not</strong> install WUD or DIUN for you; it plugs into whichever watcher you already run (or want to run alongside it).</p>
            <p>Pick your watcher in <strong>Settings</strong>, copy the webhook URL shown there, and paste it into WUD or DIUN. Whenever a newer image tag is published, your watcher notifies Quietus and Quietus executes the right tier rule.</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>5. Backups (zstd vs Restic) & OAuth Mounts</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-xs text-muted-foreground">
            <p><strong className="text-foreground">Where backups go:</strong> Whatever host folder you mounted to <code>/backups</code> in Quietus's compose file (e.g., a NAS or backup drive). <strong>Plain zstd</strong> writes one compressed file per backup; <strong>Restic</strong> stores deduplicated, encrypted snapshots in <code>/backups/restic</code>.</p>
            <p><strong className="text-foreground">OAuth Mount:</strong> Instead of popping up a browser login, OAuth Mount passes your already-logged-in host CLI folder (like <code>$HOME/.claude</code> or <code>$HOME/.codex</code>) into the sandbox container so it reuses your subscription automatically.</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>6. Docker Compose Basics (Quick Cheat Sheet)</CardTitle>
            <CardDescription>The five Compose rules everyone forgets when writing a stack by hand.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2.5 text-xs text-muted-foreground">
            <p>
              <strong className="text-foreground">Ports are always <code>HOST:CONTAINER</code>:</strong> In <code>"3012:3000"</code>, <code>3012</code> is the port you open in your browser on the server, and <code>3000</code> is the fixed port the app listens on inside the container. Only change the <em>left</em> number when avoiding a conflict (use <strong>Find Free Port</strong> in the editor).
            </p>
            <p>
              <strong className="text-foreground">Don't mix <code>environment:</code> styles:</strong> Pick either key-value (<code>TZ: "America/Chicago"</code>) OR list dashes (<code>- TZ=America/Chicago</code>) inside one block, never both. The live YAML checker in the editor flags this immediately.
            </p>
            <p>
              <strong className="text-foreground"><code>PUID</code> &amp; <code>PGID</code>:</strong> Your Linux user and group ID on the host (usually <code>1000</code> and <code>1000</code>; check with <code>id</code>). Setting them in <code>.env</code> tells containers to write volume files owned by your user instead of <code>root</code>.
            </p>
            <p>
              <strong className="text-foreground">Volumes &amp; Docker socket:</strong> Always <code>HOST_PATH:CONTAINER_PATH</code>. Add <code>:ro</code> at the end for read-only mounts (e.g. <code>/var/run/docker.sock:/var/run/docker.sock:ro</code> for watchers like WUD or DIUN).
            </p>
            <p>
              <strong className="text-foreground"><code>.env</code> substitution:</strong> Values written in <code>.env</code> as <code>MY_VAR=hello</code> can be referenced in <code>docker-compose.yml</code> as <code>${'{MY_VAR}'}</code> so secrets stay out of your Compose YAML.
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>7. Operator FAQ (Real-World Questions)</CardTitle>
            <CardDescription>Quick answers to the most common setup and day-to-day questions.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-xs text-muted-foreground">
            <p>
              <strong className="text-foreground">How do I pick the update level of an app?</strong> Open a stack and look under <em>Updates</em>: one choice is marked <em>Suggested</em>, with the reason. In short: use <strong>auto-minor</strong> (or <strong>auto-all</strong> + <code>blue-green</code>) for stateless utilities; <strong>auto-minor</strong> for database/stateful apps (backs up before updating and hands majors to the agent); <strong>agent-only</strong> for critical crown-jewel apps; and <strong>pinned</strong> for game servers or apps you only update manually.
            </p>
            <p>
              <strong className="text-foreground">How do I stop or remove one container inside a multi-container stack?</strong> An app with more than one part has <strong>Stop / Start / Restart</strong> beside each part. To remove one service permanently, delete or comment it out in <em>Settings files</em>, click <strong>Save &amp; Recreate Stack</strong>, then press <strong>Remove leftovers</strong> under More actions.
            </p>
            <p>
              <strong className="text-foreground">Where do the WUD / DIUN webhook lines go, and how do I see updates right away?</strong> Copy the snippet in <strong>Settings &gt; Pluggable Watcher</strong> into WUD's <code>docker-compose.yml</code> under <code>environment:</code> (or <code>diun.yml</code> for DIUN). To pull all pending updates from WUD immediately without waiting for its next scan, paste <code>http://&lt;host-ip&gt;:&lt;wud-port&gt;</code> (or <code>http://user:pass@&lt;host-ip&gt;:&lt;wud-port&gt;</code> if Basic Auth is enabled) into <strong>WUD REST API URL</strong> and click <strong>Pull from WUD Now</strong>.
            </p>
            <p>
              <strong className="text-foreground">What do I put in the Host OAuth File Path, and how do I test the agent?</strong> Enter the <em>absolute</em> host path to your CLI credentials folder (expand <code>$HOME/.claude</code>, <code>$HOME/.codex</code>, or <code>$HOME/.gemini</code> to its full path; do not type <code>~</code> or <code>$HOME</code> literally because Docker mounts host paths as-is). To test safely, pick any <strong>L0</strong> or <strong>L1</strong> (read-only) stack, press <strong>Ask the agent</strong> under More actions, and watch the run in <strong>Queue &amp; Work Log</strong>.
            </p>
            <p>
              <strong className="text-foreground">Where is the "Learn My Stacks" template generator?</strong> Open <strong>Stacks &gt; + New Stack</strong> and click <strong>Generate from My Stacks</strong>. Quietus scans your existing <code>/stacks/*/docker-compose.yml</code> files for your networks, proxy/Sablier labels, timezone, and volume paths. Type your new Stack Name and Image <em>first</em>, then click a template button to pre-fill everything automatically.
            </p>
            <p>
              <strong className="text-foreground">Why does Data Backups show 0 after I edited config files?</strong> Editing a file writes a <code>.bak</code> config snapshot right inside that stack's folder. <strong>Data Backups</strong> (and the <strong>Backup</strong> button) create compressed volume or database snapshots under <code>/backups</code> (using plain <code>zstd</code> by default, or Restic if <code>RESTIC_PASSWORD</code> is set in Quietus's <code>.env</code>).
            </p>
            <p>
              <strong className="text-foreground">Which images in Host Images are actually safe to delete?</strong> <strong>Dangling / Safe</strong> contains only untagged <code>&lt;none&gt;:&lt;none&gt;</code> orphan build layers (safe to clear with <strong>Delete All Dangling</strong>). <strong>Unused Tagged</strong> lists named images with no active container (such as Dockerfile base images or ephemeral CLI/test runners): review these before deleting, and click <strong>Pin</strong> on any tool image you want locked into <strong>Reserved</strong>. <strong>Reserved</strong> (downed stacks, Quietus sandboxes, pinned images) and <strong>In Use</strong> never show a delete button.
            </p>
            <p>
              <strong className="text-foreground">What are Orphan Volumes?</strong> Volumes Docker named itself for an image's data folder and that no container uses, running or stopped: the same ones <code>docker volume prune</code> removes. They stay behind when a container is recreated. Deleting one deletes its data for good. A <em>named</em> volume is never listed, because a stack that is down still owns it.
            </p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
