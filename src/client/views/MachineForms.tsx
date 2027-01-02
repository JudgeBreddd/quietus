import { type ReactNode, useContext, useEffect, useState } from 'react';
import { CheckCircle2, Copy, Plus } from 'lucide-react';
import { guessAddress, HELPER, joinCommand, plainFolder, removeCommand } from '@shared/add-machine';
import { type HelperPlace, MACHINE_LEVEL_NAMES, MACHINE_LEVELS, type MachineLevel, type MachineView } from '@shared/machine-levels';
import { Dialog, DialogContent } from '@/components/dialog';
import { Input } from '@/components/inputs';
import { Button } from '@/components/ui/button';
import { api, apiFor } from '@/lib/api';
import { confirmAction, promptText } from '@/lib/confirm';
import { MachinesContext } from '@/lib/machine';
import { copyText } from '@/lib/utils';

const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const LEVEL_DOES: Record<MachineLevel, string> = {
  watch: 'Look at its apps, and change nothing.',
  everyday: 'Also start, stop, update and back up. No files, settings, restores or deleting.',
  everything: 'All that it does on this machine.',
};

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block space-y-1 text-sm">
      <span className="block font-medium">{label}</span>
      {children}
      {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

function LevelField({ value, onChange }: { value: MachineLevel; onChange: (l: MachineLevel) => void }) {
  return (
    <Field label="What this Quietus may do there" hint={LEVEL_DOES[value]}>
      <select className="h-9 w-full cursor-pointer rounded-md border border-border bg-background px-2 text-sm" value={value} onChange={(e) => onChange(MACHINE_LEVELS.find((l) => l === e.target.value) ?? value)}>
        {[...MACHINE_LEVELS].reverse().map((l) => (
          <option key={l} value={l}>{MACHINE_LEVEL_NAMES[l]}</option>
        ))}
      </select>
    </Field>
  );
}

const Failed = ({ text }: { text: string | null }) => text && <p role="alert" className="break-words text-sm text-danger">{text}</p>;

/** A command for the other machine, with its button. */
function Command({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  return (
    <div className="space-y-2">
      <pre tabIndex={0} data-testid="command" className="max-h-56 overflow-auto rounded-md border border-border bg-muted p-3 font-mono text-xs break-all whitespace-pre-wrap">{text}</pre>
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" aria-label={label} onClick={() => void copyText(text).then(setCopied)}>
          <Copy className="h-3.5 w-3.5" /> Copy
        </Button>
        <span role="status" className="text-xs text-muted-foreground">{copied ? 'Copied.' : copied === false ? 'This browser does not let it be copied. Select the text instead.' : ''}</span>
      </div>
    </div>
  );
}

/** The command with a fresh key, and whether the machine came. The key lives only here: closed, it is gone. */
function JoinSteps({ id, name, keyText, version, stacks, first }: { id: string; name: string; keyText: string; version: string; stacks: string; first?: ReactNode }) {
  const here = useContext(MachinesContext).find((m) => m.id === id)?.state === 'connected';
  if (here)
    return (
      <p role="status" data-testid="joined" className="flex items-center gap-2 text-sm font-medium">
        <CheckCircle2 className="h-4 w-4 text-ok" aria-hidden /> {name} is connected.
      </p>
    );
  return (
    <div className="space-y-4">
      {first}
      <p className="text-sm">Run this on {name}, in a terminal. It needs Docker. If Docker says you may not, put <code>sudo</code> in front.</p>
      <Command text={joinCommand({ key: keyText, version, stacks })} label="Copy the command" />
      <p className="text-xs text-muted-foreground">The command holds a key that is shown only now. It lets in one machine, within 24 hours. Treat it as a password until then. If you lose it, make a new one under Manage.</p>
      <p role="status" className="text-sm text-muted-foreground">Waiting for {name}. This changes by itself when it connects.</p>
    </div>
  );
}

const StacksField = ({ value, onChange }: { value: string; onChange: (s: string) => void }) => (
  <Field label="Folder with its apps" hint="Where the compose files are, or will be, on that machine.">
    <Input value={value} onChange={(e) => onChange(e.target.value)} spellCheck={false} />
  </Field>
);
const BAD_FOLDER = 'Write the folder as a full path, such as /opt/stacks, without spaces.';

/** The addresses as typed, in the order to try. */
const addressList = (text: string): string[] => text.split(/[\s,]+/).filter(Boolean);

/** For when this Quietus gets another address: connected machines hear the new list at once, and keep it. */
export async function changeAddresses(): Promise<void> {
  const { addresses } = await api.machines();
  for (let text = addresses.join(', '), why = ''; ; ) {
    const typed = await promptText({ title: 'Where other machines reach this Quietus', description: 'Connected machines hear it at once. Add a new address before the old one stops working.', ...(why ? { details: [why] } : {}), input: { label: 'Addresses, the first is tried first', initial: text }, confirmLabel: 'Save', tone: 'warn' });
    if (typed === null) return;
    try {
      await api.setMachineAddresses(addressList(typed));
      return;
    } catch (e) {
      [text, why] = [typed, words(e)];
    }
  }
}

/** The button, and everything up to the new machine showing. */
export function AddMachine() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}><Plus className="h-3.5 w-3.5" /> Add machine</Button>
      <Dialog open={open} onOpenChange={setOpen}>
        {open && (
          <DialogContent className="max-w-xl" title="Add a machine" description="A Linux machine with Docker. One command there, and its apps show up here." initialFocus={() => document.getElementById('machine-name')}>
            <AddForm onDone={() => setOpen(false)} />
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

function AddForm({ onDone }: { onDone: () => void }) {
  const [name, setName] = useState('');
  const [level, setLevel] = useState<MachineLevel>('everything');
  const [address, setAddress] = useState(() => guessAddress(window.location));
  const [stacks, setStacks] = useState<string>(HELPER.stacks);
  const [version, setVersion] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<{ id: string; key: string } | null>(null);
  useEffect(() => {
    void api.machines().then(
      (r) => {
        setVersion(r.version);
        if (r.addresses.length) setAddress(r.addresses.join(', '));
      },
      (e: unknown) => setError(words(e)),
    );
  }, []);

  async function make() {
    setError(null);
    if (!plainFolder(stacks.trim())) return setError(BAD_FOLDER);
    setBusy(true);
    try {
      await api.setMachineAddresses(addressList(address));
      setMade(await api.addMachine(name.trim(), level));
    } catch (e) {
      setError(words(e));
    } finally {
      setBusy(false);
    }
  }

  if (made && version)
    return (
      <div className="space-y-4">
        <JoinSteps id={made.id} name={name.trim()} keyText={made.key} version={version} stacks={stacks.trim()} />
        <div className="flex justify-end"><Button variant="outline" onClick={onDone}>Close</Button></div>
      </div>
    );
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void make();
      }}
    >
      <Field label="Name"><Input id="machine-name" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder="attic" autoComplete="off" /></Field>
      <LevelField value={level} onChange={setLevel} />
      <Field label="Address of this Quietus" hint="How the new machine reaches it, with the port. More than one: put a comma between them, the first is tried first. Not one behind a reverse proxy.">
        <Input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="192.168.1.10:8088" spellCheck={false} />
      </Field>
      <StacksField value={stacks} onChange={setStacks} />
      <Failed text={error} />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" onClick={onDone}>Cancel</Button>
        <Button type="submit" disabled={busy || !version || !name.trim() || !address.trim()}>{busy ? 'Making it…' : 'Make the command'}</Button>
      </div>
    </form>
  );
}

/** Name, level, a new key, and removing one machine. It holds on to the machine it was opened for, by its id. */
export function ManageMachine({ machine: opened, onClose }: { machine: MachineView; onClose: () => void }) {
  const now = useContext(MachinesContext).find((m) => m.id === opened.id);
  const [part, setPart] = useState<'change' | 'key' | 'remove'>('change');
  /** Being removed here, or removed: its box stays when the machine leaves the list. */
  const [held, setHeld] = useState(false);
  const m = now ?? opened;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-xl" title={part === 'key' ? `A new key for ${m.name}` : part === 'remove' ? `Remove ${m.name}` : `Manage ${m.name}`}>
        {!now && !held ? (
          <p role="status" className="text-sm">This machine is not in the list any more.</p>
        ) : part === 'change' ? (
          <ChangeForm machine={m} onKey={() => setPart('key')} onRemove={() => setPart('remove')} />
        ) : part === 'key' ? (
          <NewKey machine={m} />
        ) : (
          <RemoveForm machine={m} onHeld={setHeld} />
        )}
        <div className="mt-4 flex justify-end"><Button variant="outline" onClick={onClose}>Close</Button></div>
      </DialogContent>
    </Dialog>
  );
}

function ChangeForm({ machine: m, onKey, onRemove }: { machine: MachineView; onKey: () => void; onRemove: () => void }) {
  const [name, setName] = useState(m.name);
  const [level, setLevel] = useState(m.level);
  const [state, setState] = useState<{ busy?: boolean; saved?: boolean; error?: string }>({});
  return (
    <div className="space-y-5">
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          setState({ busy: true });
          void api.changeMachine(m.id, { name: name.trim(), level }).then(() => setState({ saved: true }), (err: unknown) => setState({ error: words(err) }));
        }}
      >
        <Field label="Name"><Input value={name} maxLength={40} onChange={(e) => setName(e.target.value)} autoComplete="off" /></Field>
        <LevelField value={level} onChange={setLevel} />
        <Failed text={state.error ?? null} />
        <div className="flex items-center gap-2">
          <Button type="submit" size="sm" disabled={state.busy || !name.trim() || (name.trim() === m.name && level === m.level)}>Save</Button>
          <span role="status" className="text-xs text-ok">{state.saved ? 'Saved.' : ''}</span>
        </div>
      </form>
      <div className="space-y-2 border-t border-border pt-4">
        <p className="text-xs text-muted-foreground">If it lost its data folder, its key ended or somebody else saw it: a new key ends the old one.</p>
        <Button size="sm" variant="outline" onClick={onKey}>New key</Button>
      </div>
      <div className="space-y-2 border-t border-border pt-4">
        <p className="text-xs text-muted-foreground">Its apps keep running, without Quietus.</p>
        <Button size="sm" variant="destructive" className="text-danger" onClick={onRemove}>Remove this machine</Button>
      </div>
    </div>
  );
}

function NewKey({ machine: m }: { machine: MachineView }) {
  const [stacks, setStacks] = useState<string>(HELPER.stacks);
  const [made, setMade] = useState<{ key: string; version: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function make() {
    setError(null);
    if (!plainFolder(stacks.trim())) return setError(BAD_FOLDER);
    if (m.state === 'connected' && !(await confirmAction({ title: `End the connection of ${m.name}?`, description: 'It works now. With a new key its old one ends at once, and it is off until you start its helper again with the new one.', confirmLabel: 'Make a new key' }))) return;
    try {
      const { version } = await api.machines();
      setMade({ version, key: (await api.newMachineKey(m.id)).key });
    } catch (e) {
      setError(words(e));
    }
  }
  if (made)
    return (
      <JoinSteps
        id={m.id} name={m.name} keyText={made.key} version={made.version} stacks={stacks.trim()}
        first={(
          <div className="space-y-2 text-sm">
            <p>If a helper is still there, remove it first. Its data and backups stay.</p>
            <Command text={removeCommand()} label="Copy the command that removes the old helper" />
            <p className="text-xs text-muted-foreground">Started from a compose file? Then only put the new key in <code>QUIETUS_JOIN</code> there and run <code>docker compose up -d</code>.</p>
            <Command text={made.key} label="Copy only the key" />
          </div>
        )}
      />
    );
  return (
    <div className="space-y-4">
      <p className="text-sm">The old key ends at once. Then you start the helper on {m.name} again with the new one.</p>
      <StacksField value={stacks} onChange={setStacks} />
      <Failed text={error} />
      <Button size="sm" onClick={() => void make()}>Make a new key</Button>
    </div>
  );
}

/** What stays, and the command for when Quietus cannot do it. */
function ByHand({ place }: { place: HelperPlace | null }) {
  return (
    <div className="space-y-2">
      <Command text={removeCommand(place?.container)} label="Copy the command that removes the helper" />
      {!place && <p className="text-xs text-muted-foreground">{HELPER.container} is the name from the Add machine command. If you gave it another, use that.</p>}
    </div>
  );
}

/** What a refused or broken removal says about the helper: it may still go, or it said itself that it stays. Any other answer says nothing. */
const MAY_GO = new Set(['helper-unsure', 'helper-leaving', 'helper-still-there', 'link-failed']);
const STAYS = new Set(['helper-busy', 'helper-stays']);
const MAYBE_GONE = 'Its helper may be gone already. If it is still there, this command removes it.';

function RemoveForm({ machine: m, onHeld }: { machine: MachineView; onHeld: (held: boolean) => void }) {
  const [place, setPlace] = useState<HelperPlace | null>(null);
  const [state, setState] = useState<'ask' | 'removing' | 'forgetting' | 'removed' | 'forgotten'>('ask');
  const [error, setError] = useState<string | null>(null);
  // A removal was asked for, and its end is not known.
  const [unsure, setUnsure] = useState(false);
  const busy = state === 'removing' || state === 'forgetting';
  // Its link ends before the answer comes: what is under way stays on screen.
  const reach = state === 'removing' || m.state === 'connected';
  const may = reach && m.level === 'everything';
  useEffect(() => {
    if (reach) void apiFor(m.id).helperPlace().then(setPlace, () => undefined);
  }, [m.id, reach]);

  async function go(how: 'removed' | 'forgotten') {
    setState(how === 'removed' ? 'removing' : 'forgetting');
    setError(null);
    onHeld(true);
    try {
      if (how === 'removed') setPlace(await api.removeMachine(m.id));
      else await api.forgetMachine(m.id);
      setState(how);
    } catch (e) {
      setError(words(e));
      const { code, status } = e as { code?: string; status?: number };
      // No status: this Quietus itself did not answer.
      if (how === 'removed' && (status === undefined || MAY_GO.has(code ?? ''))) setUnsure(true);
      else if (how === 'removed' && STAYS.has(code ?? '')) setUnsure(false);
      setState('ask');
      onHeld(false);
    }
  }

  const stays = (
    <p className="text-sm break-words">
      Its apps keep running. Its data folder and backups stay on {m.name}: <span className="font-mono text-xs">{place?.dataFolder ?? `${HELPER.data}, unless you chose another`}</span>.
    </p>
  );
  if (state === 'removed' || state === 'forgotten')
    return (
      <div role="status" data-testid="machine-removed" className="space-y-3">
        <p className="flex items-center gap-2 text-sm font-medium"><CheckCircle2 className="h-4 w-4 text-ok" aria-hidden /> {state === 'removed' ? `${m.name} is removed, and its helper is gone.` : `${m.name} is off the list.`}</p>
        {stays}
        {state === 'forgotten' && m.joinedAt && (
          <>
            <p className="text-sm">{unsure ? MAYBE_GONE : 'If its helper is still there, it goes on updating its apps. This command removes it.'}</p>
            <ByHand place={place} />
          </>
        )}
        <p className="text-xs text-muted-foreground">If you started it from a compose file, delete that file too, or the next <code>docker compose up</code> starts it again.</p>
      </div>
    );
  return (
    <div className="space-y-4">
      {stays}
      {may ? (
        <p className="text-sm">Quietus removes its own container on {m.name}, and nothing else.</p>
      ) : (
        m.joinedAt && !unsure && <p className="text-sm">{reach ? `It is set to "${MACHINE_LEVEL_NAMES[m.level]}", so its helper may not be removed from here.` : `${m.name} cannot be reached now, so its helper cannot be removed from here.`} This only takes it off the list, and then shows the command that removes the helper.</p>
      )}
      {state === 'removing' && <p role="status" className="text-sm">This takes up to about 20 seconds, because Quietus waits to see that its helper is really gone.</p>}
      <Failed text={error} />
      {(unsure || (error && may)) && !busy && (
        <>
          <p className="text-sm">{unsure ? MAYBE_GONE : `${m.name} is still in the list. To remove its helper by hand, run this there, and then take it off the list.`}</p>
          <ByHand place={place} />
        </>
      )}
      <div className="flex flex-wrap gap-2">
        {may && <Button variant="destructive" className="text-danger" disabled={busy} onClick={() => void go('removed')}>{state === 'removing' ? 'Removing…' : error ? 'Try again' : 'Remove machine'}</Button>}
        {(!may || error) && <Button variant={may ? 'outline' : 'destructive'} className={may ? '' : 'text-danger'} disabled={busy} onClick={() => void go('forgotten')}>Only take it off the list</Button>}
      </div>
    </div>
  );
}
