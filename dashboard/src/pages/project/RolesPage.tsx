import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../../lib/api';
import { Button, Card, ErrorBox, Input, Spinner, labelCls } from '../../components/ui';

interface DbRole {
  name: string;
  login: boolean;
}

export default function RolesPage() {
  const [roles, setRoles] = useState<DbRole[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setRoles(await api<DbRole[]>('/api/v1/roles'));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load roles');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!name.trim() || password.length < 8) return;
    setCreating(true);
    setCreateError(null);
    try {
      await api('/api/v1/roles', { method: 'POST', body: { name: name.trim(), password } });
      setName('');
      setPassword('');
      await load();
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : 'Failed to create role');
    } finally {
      setCreating(false);
    }
  }

  async function remove(roleName: string) {
    if (!window.confirm(`Drop role "${roleName}"?`)) return;
    try {
      await api(`/api/v1/roles/${roleName}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to drop role');
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Database roles</h2>
        <p className="mb-4 text-xs leading-relaxed text-zinc-500">
          Postgres roles are database-global, not per-project: a role created here exists for
          the whole database and is not scoped to any project. Roles are created as{' '}
          <code className="font-mono">LOGIN</code> roles, never superusers. The names{' '}
          <code className="font-mono">postgres</code> and{' '}
          <code className="font-mono">forgebase</code> (and the database user ForgeBase
          itself runs as) are reserved and cannot be created or dropped. System roles (
          <code className="font-mono">pg_*</code>) are hidden from the list. Creating a role
          needs the <code className="font-mono">CREATEROLE</code> privilege on the database
          user — grant it once as the Postgres superuser on a fresh install if the API
          reports a permission error.
        </p>
        <form onSubmit={create} className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <div>
              <label className={labelCls} htmlFor="role-name">Role name</label>
              <Input id="role-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="app_readonly" pattern="[a-z0-9_]+" title="Lowercase letters, digits and underscores only" />
            </div>
            <div>
              <label className={labelCls} htmlFor="role-password">Password (min 8 chars)</label>
              <Input id="role-password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
          </div>
          <ErrorBox error={createError} />
          <Button type="submit" disabled={creating || !name.trim() || password.length < 8}>
            {creating ? 'Creating…' : 'Create role'}
          </Button>
        </form>
      </Card>

      <Card>
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Roles</h2>
        <ErrorBox error={error} />
        {loading ? (
          <Spinner label="Loading roles…" />
        ) : roles.length === 0 ? (
          <p className="text-sm text-zinc-400">No custom roles yet.</p>
        ) : (
          <ul className="space-y-1">
            {roles.map((r) => (
              <li key={r.name} className="flex items-center justify-between gap-2 rounded-md border border-zinc-800 px-3 py-2 text-sm">
                <span className="font-mono text-xs text-zinc-200">
                  {r.name} <span className="text-zinc-500">· {r.login ? 'login' : 'no login'}</span>
                </span>
                <Button variant="danger" onClick={() => remove(r.name)}>Drop</Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
